import {
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import {
  assertBranchInScope,
  isBranchInScope,
} from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { fetchRestaurantToday } from '../inventory/batches/batch-status';
import { ApprovalsService } from '../approvals/approvals.service';
import type {
  ApprovalActor,
  ApprovalDocument,
} from '../approvals/approvals.types';
import { NotificationsService } from '../notifications/notifications.service';
import type { NotifyInput } from '../notifications/notifications.types';
import { SupplyLinksPolicyService } from '../inventory/warehouse-supply-links/supply-links-policy.service';
import { UomConversionService } from '../uom/uom-conversion.service';

import type { CreateTemplateDto } from './dto/create-template.dto';
import type { CreateTransferDto } from './dto/create-transfer.dto';
import type { ListTransfersQueryDto } from './dto/list-transfers-query.dto';
import type { SourceStockQueryDto } from './dto/source-stock-query.dto';
import type { TransferLineDto } from './dto/transfer-line.dto';
import type { UpdateTransferLineDto } from './dto/update-transfer-line.dto';
import type { UpdateTransferDto } from './dto/update-transfer.dto';

import { lineBalance } from './transfer-calc';
import { TransfersRepository } from './transfers.repository';
import {
  parentApprovalLevels,
  TrfSettingsService,
} from './trf-settings.service';

import type {
  SourceStockItem,
  Transfer,
  TransferDetail,
  TransferLine,
  TransferLineView,
  TransferListResult,
  TransferStatus,
  TransferTemplate,
  TrfWarehouseRow,
} from './transfers.types';

const INCOMPATIBLE_UOM_CODES = new Set([
  'CONVERSION_PATH_NOT_FOUND',
  'DENSITY_NOT_APPLICABLE',
  'DENSITY_NOT_DEFINED',
]);

function getErrorCode(error: HttpException): string | undefined {
  const response = error.getResponse();

  if (typeof response === 'object' && response !== null && 'code' in response) {
    const code = (response as { code?: unknown }).code;

    return typeof code === 'string' ? code : undefined;
  }

  return undefined;
}

interface PreparedLine {
  item_id: string;
  qty_entered: string;
  uom_entered_id: string;
  requested_qty: string;
  batch_id: string | null;
  from_location_id: string | null;
  notes: string | null;
}

interface Shortage {
  line_id: string | null;
  /* every line of that item (the shortage is per item over all its lines) */
  line_ids?: string[];
  item_id: string;
  requested_qty: string;
  available_qty: string;
}

/*
 * TRF — transfer requests: draft → submit (availability + soft
 * reservation) → approve (single level, team lead) / reject → draft,
 * cancel before goods issue. Vouchers: TransferVouchersService.
 */
@Injectable()
export class TransfersService implements OnModuleInit {
  constructor(
    private readonly transfersRepository: TransfersRepository,
    private readonly uomConversionService: UomConversionService,
    private readonly notifications: NotificationsService,
    private readonly supplyLinks: SupplyLinksPolicyService,
    private readonly approvals: ApprovalsService,
    private readonly trfSettings: TrfSettingsService,
  ) {}

  /*
   * FR-TRF-004 / 005 — the approvals inbox asks for the value and the
   * extra (parent-branch) level of each pending transfer.
   */
  onModuleInit(): void {
    this.approvals.registerExtrasLoader('trf_transfer', (db, id) =>
      this.trfSettings.extrasOf(db, id),
    );
  }

  /*
   * FR-TRF-001 / 002 — draft (with optional lines).
   */
  async createTransfer(
    dto: CreateTransferDto,
    actorUserId: string,
    scope: DataScope,
    templateId: string | null = null,
  ): Promise<TransferDetail> {
    const { source, destination } = await this.getWarehousePair(
      dto.source_warehouse_id,
      dto.destination_warehouse_id,
      scope,
    );

    const lines: PreparedLine[] = [];

    for (const line of dto.lines ?? []) {
      lines.push(await this.prepareLine(source.id, line));
    }

    const id = await this.transfersRepository.transaction(async (trx) => {
      const number = await this.transfersRepository.nextNumber(
        trx,
        'TRQ',
        source.branch_id,
      );

      const transfer = await this.transfersRepository.insertTransfer(trx, {
        transfer_number: number,
        source_warehouse_id: source.id,
        destination_warehouse_id: destination.id,
        source_branch_id: source.branch_id,
        destination_branch_id: destination.branch_id,
        status: 'draft',
        notes: dto.notes?.trim() ?? null,
        template_id: templateId,
        created_by: actorUserId,
      });

      for (const [index, line] of lines.entries()) {
        await this.transfersRepository.insertLine(trx, {
          ...line,
          transfer_id: transfer.id,
          line_no: index + 1,
        });
      }

      await this.logEvent(
        trx,
        transfer.id,
        'created',
        null,
        'draft',
        actorUserId,
      );

      return transfer.id;
    });

    return this.getDetail(id);
  }

  /*
   * Picker for a new request: what the source warehouse can send to the
   * target (2026-10-21). The requester only needs the permission on the
   * target branch (or restaurant-wide); shelves and batches are chosen
   * by the sender at goods issue.
   */
  async sourceStock(
    query: SourceStockQueryDto,
    scope: DataScope,
  ): Promise<SourceStockItem[]> {
    const { source, destination } = await this.getWarehousePair(
      query.source_warehouse_id,
      query.target_warehouse_id,
      scope,
    );

    assertBranchInScope(scope, destination.branch_id);

    return this.transfersRepository.sourceStock(
      source.id,
      query.search?.trim() || null,
      query.limit ?? 200,
    );
  }

  async listTransfers(
    query: ListTransfersQueryDto,
    scope: DataScope,
    actorUserId?: string,
  ): Promise<TransferListResult> {
    const createdBy =
      query.created_by === 'me' ? actorUserId : query.created_by?.trim();

    if (createdBy && !/^[0-9a-f-]{36}$/i.test(createdBy)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_CREATED_BY',
        message: "created_by must be 'me' or a user id.",
      });
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const filters = {
      status: query.status,
      source_warehouse_id: query.source_warehouse_id,
      destination_warehouse_id: query.destination_warehouse_id,
      branch_id: query.branch_id,
      search: query.search?.trim() || undefined,
      overdue_only: query.is_overdue ?? false,
      created_by: createdBy || undefined,
      limit,
      offset: (page - 1) * limit,
    };

    const [items, total] = await Promise.all([
      this.transfersRepository.findMany(filters, scope),
      this.transfersRepository.count(filters, scope),
    ]);

    return { items, total, page, limit };
  }

  async getTransfer(id: string, scope: DataScope): Promise<TransferDetail> {
    await this.getVisibleTransfer(id, scope);

    return this.getDetail(id);
  }

  async updateTransfer(
    id: string,
    dto: UpdateTransferDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TransferDetail> {
    const current = await this.getVisibleTransfer(id, scope);

    const sourceId = dto.source_warehouse_id ?? current.source_warehouse_id;
    const destinationId =
      dto.destination_warehouse_id ?? current.destination_warehouse_id;

    const { source, destination } = await this.getWarehousePair(
      sourceId,
      destinationId,
      scope,
    );

    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.lockInStatus(trx, id, ['draft']);

      const changes: Record<string, unknown> = {
        source_warehouse_id: source.id,
        destination_warehouse_id: destination.id,
        source_branch_id: source.branch_id,
        destination_branch_id: destination.branch_id,
        updated_at: new Date(),
        updated_by: actorUserId,
      };

      if (dto.notes !== undefined) {
        changes.notes = dto.notes?.trim() || null;
      }

      await this.transfersRepository.updateTransfer(trx, transfer.id, changes);

      /*
       * Shelves of the old source do not belong to the new one.
       */
      if (source.id !== transfer.source_warehouse_id) {
        const lines = await this.transfersRepository.findLines(
          trx,
          transfer.id,
        );

        for (const line of lines) {
          if (line.from_location_id) {
            await this.transfersRepository.updateLine(trx, line.id, {
              from_location_id: null,
            });
          }
        }
      }
    });

    return this.getDetail(id);
  }

  async addLine(
    id: string,
    dto: TransferLineDto,
    scope: DataScope,
  ): Promise<TransferDetail> {
    const current = await this.getVisibleTransfer(id, scope);
    const prepared = await this.prepareLine(current.source_warehouse_id, dto);

    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.lockInStatus(trx, id, ['draft']);

      await this.transfersRepository.insertLine(trx, {
        ...prepared,
        transfer_id: transfer.id,
        line_no: await this.transfersRepository.nextLineNo(trx, transfer.id),
      });
    });

    return this.getDetail(id);
  }

  async updateLine(
    id: string,
    lineId: string,
    dto: UpdateTransferLineDto,
    scope: DataScope,
  ): Promise<TransferDetail> {
    const current = await this.getVisibleTransfer(id, scope);

    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.lockInStatus(trx, id, ['draft']);
      const line = await this.getLine(trx, transfer.id, lineId);

      const merged: TransferLineDto = {
        item_id: line.item_id,
        qty: dto.qty ?? Number(line.qty_entered),
        uom_id: dto.uom_id ?? line.uom_entered_id,
        batch_id:
          dto.batch_id === undefined
            ? (line.batch_id ?? undefined)
            : (dto.batch_id ?? undefined),
        from_location_id:
          dto.from_location_id === undefined
            ? (line.from_location_id ?? undefined)
            : (dto.from_location_id ?? undefined),
        notes:
          dto.notes === undefined
            ? (line.notes ?? undefined)
            : (dto.notes?.trim() ?? undefined),
      };

      const prepared = await this.prepareLine(
        current.source_warehouse_id,
        merged,
      );

      await this.transfersRepository.updateLine(trx, line.id, {
        qty_entered: prepared.qty_entered,
        uom_entered_id: prepared.uom_entered_id,
        requested_qty: prepared.requested_qty,
        batch_id: prepared.batch_id,
        from_location_id: prepared.from_location_id,
        notes: prepared.notes,
      });
    });

    return this.getDetail(id);
  }

  async deleteLine(
    id: string,
    lineId: string,
    scope: DataScope,
  ): Promise<TransferDetail> {
    await this.getVisibleTransfer(id, scope);

    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.lockInStatus(trx, id, ['draft']);
      const line = await this.getLine(trx, transfer.id, lineId);

      await this.transfersRepository.deleteLine(trx, line.id);
    });

    return this.getDetail(id);
  }

  /*
   * FR-TRF-003 / BR-TRF-03 — full quantity available at submission
   * (blocked / expired batches and other transfers' reservations
   * excluded), then reserved until issue / reject / cancel.
   */
  async submitTransfer(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TransferDetail> {
    await this.getVisibleTransfer(id, scope);

    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.lockInStatus(trx, id, ['draft']);
      const lines = await this.transfersRepository.findLines(trx, transfer.id);

      if (lines.length === 0) {
        throw new UnprocessableEntityException({
          code: 'TRANSFER_HAS_NO_LINES',
          message: 'Add at least one line before submitting.',
        });
      }

      const shortages = await this.checkAvailability(trx, transfer, lines);

      if (shortages.length > 0) {
        throw new ConflictException({
          code: 'INSUFFICIENT_STOCK',
          message: 'The source warehouse does not have the full quantity.',
          shortages,
        });
      }

      for (const line of lines) {
        await this.transfersRepository.updateLine(trx, line.id, {
          reserved_qty: line.requested_qty,
        });
      }

      /*
       * APR — the owner switched approval off for transfers: submitted
       * and approved in one step (stock stays reserved for the issue).
       */
      /*
       * FR-TRF-004 / 005 — value + parent-branch snapshot, then the chain
       * of THIS request (value tiers + mandatory parent-branch level).
       */
      const snapshot = await this.trfSettings.snapshotForApproval(
        trx,
        transfer,
      );
      const mode = (
        await this.approvals.resolveFor(trx, this.approvalDocument(snapshot))
      ).mode;

      if (mode === 'none') {
        await this.transfersRepository.updateTransfer(trx, transfer.id, {
          status: 'approved',
          submitted_at: new Date(),
          submitted_by: actorUserId,
          approved_at: new Date(),
          approved_by: actorUserId,
        });

        await this.logEvent(
          trx,
          transfer.id,
          'approved',
          transfer.status,
          'approved',
          actorUserId,
          'No approval required (approval setup).',
        );

        return;
      }

      await this.transfersRepository.updateTransfer(trx, transfer.id, {
        status: 'pending_approval',
        submitted_at: new Date(),
        submitted_by: actorUserId,
      });

      await this.logEvent(
        trx,
        transfer.id,
        'submitted',
        transfer.status,
        'pending_approval',
        actorUserId,
      );
    });

    return this.getDetail(id);
  }

  /*
   * FR-TRF-004 / 005 + APR — the click is the signature. With the
   * owner's policy: every level in order, by its roles / users; the
   * last one approves. Without: one level by trf.transfer_request.approve
   * on the source branch. The requester never signs.
   */
  async approveTransfer(
    id: string,
    actor: ApprovalActor,
    note: string | null = null,
  ): Promise<TransferDetail> {
    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.lockInStatus(trx, id, ['pending_approval']);

      const result = await this.approvals.sign(
        trx,
        this.approvalDocument(transfer),
        actor,
        'approved',
        note,
        { forbidSelfInPermissionMode: true },
      );

      if (!result.is_final) {
        await this.logEvent(
          trx,
          transfer.id,
          'approval_signed',
          transfer.status,
          transfer.status,
          actor.userId,
          `Level ${result.level_no} of ${result.total_levels}`,
        );

        await this.notifyNextApprovers(trx, transfer, actor.userId);
        return;
      }

      await this.transfersRepository.updateTransfer(trx, transfer.id, {
        status: 'approved',
        approved_at: new Date(),
        approved_by: actor.userId,
      });

      await this.logEvent(
        trx,
        transfer.id,
        'approved',
        transfer.status,
        'approved',
        actor.userId,
        note?.trim() || null,
      );
    });

    return this.getDetail(id);
  }

  /*
   * FR-TRF-006 / BR-TRF-06 — back to draft with a reason; the
   * reservation is released. Signed like an approval (APR).
   */
  async rejectTransfer(
    id: string,
    reason: string,
    actor: ApprovalActor,
  ): Promise<TransferDetail> {
    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.lockInStatus(trx, id, ['pending_approval']);

      await this.approvals.sign(
        trx,
        this.approvalDocument(transfer),
        actor,
        'rejected',
        reason,
        { forbidSelfInPermissionMode: true },
      );

      await this.transfersRepository.clearReservations(trx, transfer.id);

      await this.transfersRepository.updateTransfer(trx, transfer.id, {
        status: 'draft',
        rejected_at: new Date(),
        rejected_by: actor.userId,
        rejection_reason: reason.trim(),
        submitted_at: null,
        submitted_by: null,
      });

      await this.logEvent(
        trx,
        transfer.id,
        'rejected',
        transfer.status,
        'draft',
        actor.userId,
        reason.trim(),
      );
    });

    return this.getDetail(id);
  }

  approvalDocument(transfer: Transfer): ApprovalDocument {
    return {
      type: 'trf_transfer',
      id: transfer.id,
      number: transfer.transfer_number,
      branchId: transfer.source_branch_id,
      requesterIds: [transfer.created_by, transfer.submitted_by],
      amount: transfer.estimated_value ?? null,
      extraLevels: parentApprovalLevels(transfer),
    };
  }

  /*
   * APR — the next level's users (the previous level's notification is
   * closed).
   */
  private async notifyNextApprovers(
    trx: Knex.Transaction,
    transfer: Transfer,
    actorUserId: string,
  ): Promise<void> {
    const userIds = await this.approvals.currentApprovers(
      trx,
      this.approvalDocument(transfer),
    );
    const entity = {
      kind: 'transfer',
      id: transfer.id,
      label: transfer.transfer_number,
    };

    await this.notifications.resolve(trx, entity, [
      'transfer.pending_approval',
    ]);

    if (!userIds || userIds.length === 0) {
      return;
    }

    await this.notifications.notify(trx, {
      type: 'transfer.pending_approval',
      params: {
        transfer_number: transfer.transfer_number,
        source_warehouse_name: await this.notifications.warehouseName(
          trx,
          transfer.source_warehouse_id,
        ),
        destination_warehouse_name: await this.notifications.warehouseName(
          trx,
          transfer.destination_warehouse_id,
        ),
        reason: null,
      },
      entity,
      branchId: transfer.source_branch_id,
      actorUserId,
      recipients: { userIds },
      groupKey: `transfer.pending_approval:${transfer.source_branch_id ?? '-'}`,
    });
  }

  /*
   * FR-TRF-023 — cancel before the goods issue.
   */
  async cancelTransfer(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TransferDetail> {
    await this.getVisibleTransfer(id, scope);

    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.lockInStatus(trx, id, [
        'draft',
        'pending_approval',
        'approved',
      ]);

      await this.transfersRepository.clearReservations(trx, transfer.id);

      await this.transfersRepository.updateTransfer(trx, transfer.id, {
        status: 'cancelled',
        cancelled_at: new Date(),
        cancelled_by: actorUserId,
        cancel_reason: reason.trim(),
      });

      await this.logEvent(
        trx,
        transfer.id,
        'cancelled',
        transfer.status,
        'cancelled',
        actorUserId,
        reason.trim(),
      );
    });

    return this.getDetail(id);
  }

  /*
   * FR-TRF-026 — templates.
   */
  async createTemplate(
    dto: CreateTemplateDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TransferTemplate> {
    const { source, destination } = await this.getWarehousePair(
      dto.source_warehouse_id,
      dto.destination_warehouse_id,
      scope,
    );

    for (const line of dto.lines) {
      await this.prepareLine(source.id, line);
    }

    return this.transfersRepository.insertTemplate({
      name: dto.name.trim(),
      source_warehouse_id: source.id,
      destination_warehouse_id: destination.id,
      lines: JSON.stringify(
        dto.lines.map((line) => ({
          item_id: line.item_id,
          qty: line.qty,
          uom_id: line.uom_id,
        })),
      ),
      notes: dto.notes?.trim() ?? null,
      created_by: actorUserId,
    });
  }

  listTemplates(): Promise<TransferTemplate[]> {
    return this.transfersRepository.findTemplates();
  }

  async deleteTemplate(id: string, actorUserId: string): Promise<void> {
    await this.getActiveTemplate(id);
    await this.transfersRepository.softDeleteTemplate(id, actorUserId);
  }

  async createFromTemplate(
    templateId: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TransferDetail> {
    const template = await this.getActiveTemplate(templateId);

    return this.createTransfer(
      {
        source_warehouse_id: template.source_warehouse_id,
        destination_warehouse_id: template.destination_warehouse_id,
        notes: template.notes ?? undefined,
        lines: template.lines.map((line) => ({
          item_id: line.item_id,
          qty: line.qty,
          uom_id: line.uom_id,
        })),
      },
      actorUserId,
      scope,
      template.id,
    );
  }

  /*
   * Detail with the computed reconciliation of each line.
   */
  async getDetail(id: string): Promise<TransferDetail> {
    const [view, lines, vouchers, events] = await Promise.all([
      this.transfersRepository.findViewById(id),
      this.transfersRepository.findLineViews(id),
      this.transfersRepository.findVouchers(id),
      this.transfersRepository.findEvents(id),
    ]);

    if (!view) {
      throw this.transferNotFound();
    }

    const approval = await this.approvals.describe(
      this.transfersRepository.db,
      this.approvalDocument(view),
      view.status === 'pending_approval',
    );

    return {
      ...view,
      lines: lines.map((line) => this.withBalance(line)),
      vouchers,
      events,
      approval,
    };
  }

  withBalance(line: TransferLineView): TransferLineView {
    const balance = lineBalance(line);

    return {
      ...line,
      in_transit_qty: balance.inTransit.toFixed(4),
      rejected_pending_qty: balance.rejectedPending.toFixed(4),
      awaiting_receipt_qty: balance.awaitingReceipt.toFixed(4),
    };
  }

  /*
   * Visible when the source OR destination branch is in scope.
   */
  async getVisibleTransfer(id: string, scope: DataScope): Promise<Transfer> {
    const transfer = await this.transfersRepository.findById(id);

    if (!transfer) {
      throw this.transferNotFound();
    }

    if (
      !isBranchInScope(scope, transfer.source_branch_id) &&
      !isBranchInScope(scope, transfer.destination_branch_id)
    ) {
      assertBranchInScope(scope, transfer.source_branch_id);
    }

    return transfer;
  }

  async lockInStatus(
    trx: Knex.Transaction,
    id: string,
    allowed: TransferStatus[],
  ): Promise<Transfer> {
    const transfer = await this.transfersRepository.lockById(trx, id);

    if (!transfer) {
      throw this.transferNotFound();
    }

    if (!allowed.includes(transfer.status)) {
      throw new ConflictException({
        code: 'INVALID_TRANSFER_STATUS',
        message: `Not allowed while the transfer is ${transfer.status}.`,
        status: transfer.status,
        allowed_statuses: allowed,
      });
    }

    return transfer;
  }

  async logEvent(
    trx: Knex.Transaction,
    transferId: string,
    eventType: string,
    fromStatus: string | null,
    toStatus: string | null,
    actorUserId: string,
    notes: string | null = null,
    voucherId: string | null = null,
  ): Promise<void> {
    await this.transfersRepository.insertEvent(trx, {
      transfer_id: transferId,
      event_type: eventType,
      from_status: fromStatus,
      to_status: toStatus,
      voucher_id: voucherId,
      notes,
      created_by: actorUserId,
    });

    await this.notifyEvent(trx, transferId, eventType, actorUserId, notes);
  }

  /*
   * NTF — every status step of a transfer goes through logEvent, so the
   * notifications are decided here, inside the step's transaction.
   */
  private async notifyEvent(
    trx: Knex.Transaction,
    transferId: string,
    eventType: string,
    actorUserId: string,
    notes: string | null,
  ): Promise<void> {
    const handled = [
      'submitted',
      'approved',
      'rejected',
      'cancelled',
      'goods_issued',
      'received_with_rejection',
      'fully_received',
      'recalled',
      'reversed',
    ];

    if (!handled.includes(eventType)) {
      return;
    }

    const transfer = await this.transfersRepository.lockById(trx, transferId);

    if (!transfer) {
      return;
    }

    const entity = {
      kind: 'transfer',
      id: transfer.id,
      label: transfer.transfer_number,
    };
    const source = transfer.source_branch_id;
    const destination = transfer.destination_branch_id;
    const params = {
      transfer_number: transfer.transfer_number,
      source_warehouse_name: await this.notifications.warehouseName(
        trx,
        transfer.source_warehouse_id,
      ),
      destination_warehouse_name: await this.notifications.warehouseName(
        trx,
        transfer.destination_warehouse_id,
      ),
      reason: notes,
    };
    const send = (
      type: string,
      branchId: string | null,
      recipients: NotifyInput['recipients'],
      extra: Partial<NotifyInput> = {},
    ): Promise<unknown> =>
      this.notifications.notify(trx, {
        type,
        params,
        entity,
        branchId,
        actorUserId,
        recipients,
        ...extra,
      });
    const on = (code: string, branchId: string | null) => ({
      code,
      branchId,
    });

    switch (eventType) {
      case 'submitted': {
        const approvers = await this.approvals.currentApprovers(
          trx,
          this.approvalDocument(transfer),
        );

        await send(
          'transfer.pending_approval',
          source,
          approvers
            ? { userIds: approvers }
            : { permissions: [on('trf.transfer_request.approve', source)] },
          {
            excludeUserIds: [transfer.created_by],
            groupKey: `transfer.pending_approval:${source ?? '-'}`,
          },
        );
        return;
      }

      case 'approved':
        await this.notifications.resolve(trx, entity, [
          'transfer.pending_approval',
        ]);
        await send('transfer.approved', source, {
          userIds: [transfer.created_by, transfer.submitted_by],
        });
        return;

      case 'rejected':
        await this.notifications.resolve(trx, entity, [
          'transfer.pending_approval',
        ]);
        await send('transfer.rejected', source, {
          userIds: [transfer.created_by],
        });
        return;

      case 'cancelled':
        await this.notifications.resolve(trx, entity);
        return;

      case 'goods_issued':
        await send(
          'transfer.shipped_to_me',
          destination,
          { permissions: [on('trf.goods_receipt.create', destination)] },
          { groupKey: `transfer.shipped_to_me:${destination ?? '-'}` },
        );
        return;

      case 'received_with_rejection':
        await send('transfer.variance_to_classify', destination, {
          permissions: [
            on('trf.variance.classify', source),
            on('trf.variance.classify', destination),
          ],
        });
        return;

      case 'fully_received':
        await this.notifications.resolve(trx, entity, [
          'transfer.shipped_to_me',
          'transfer.variance_to_classify',
        ]);
        await send('transfer.received', destination, {
          userIds: [transfer.created_by],
          permissions: [on('trf.goods_issue.create', source)],
        });
        return;

      case 'recalled':
        await this.notifications.resolve(trx, entity);
        await send('transfer.recalled', destination, {
          permissions: [on('trf.goods_receipt.create', destination)],
        });
        return;

      case 'reversed':
        await send('transfer.reversed', source, {
          userIds: [transfer.created_by],
          permissions: [
            on('trf.goods_issue.create', source),
            on('trf.goods_receipt.create', destination),
          ],
        });
        return;
    }
  }

  transferNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'TRANSFER_NOT_FOUND',
      message: 'Transfer not found.',
    });
  }

  private async checkAvailability(
    trx: Knex.Transaction,
    transfer: Transfer,
    lines: TransferLine[],
  ): Promise<Shortage[]> {
    const today = await fetchRestaurantToday(trx);
    const shortages: Shortage[] = [];
    const totals = new Map<string, Decimal>();
    const lineIdsByItem = new Map<string, string[]>();

    for (const line of lines) {
      lineIdsByItem.set(line.item_id, [
        ...(lineIdsByItem.get(line.item_id) ?? []),
        line.id,
      ]);
      totals.set(
        line.item_id,
        (totals.get(line.item_id) ?? new Decimal(0)).plus(line.requested_qty),
      );

      if (line.batch_id || line.from_location_id) {
        const available = new Decimal(
          await this.transfersRepository.sumUsableStock(
            trx,
            transfer.source_warehouse_id,
            line.item_id,
            today,
            line.from_location_id,
            line.batch_id,
          ),
        );

        if (available.lt(line.requested_qty)) {
          shortages.push({
            line_id: line.id,
            item_id: line.item_id,
            requested_qty: new Decimal(line.requested_qty).toFixed(4),
            available_qty: Decimal.max(available, 0).toFixed(4),
          });
        }
      }
    }

    for (const [itemId, requested] of totals) {
      const usable = new Decimal(
        await this.transfersRepository.sumUsableStock(
          trx,
          transfer.source_warehouse_id,
          itemId,
          today,
          null,
          null,
        ),
      );
      const reserved = new Decimal(
        await this.transfersRepository.sumReservedByOthers(
          trx,
          transfer.source_warehouse_id,
          itemId,
          transfer.id,
        ),
      );
      const available = usable.minus(reserved);

      if (available.lt(requested)) {
        const itemLineIds = lineIdsByItem.get(itemId) ?? [];

        shortages.push({
          line_id: itemLineIds[0] ?? null,
          line_ids: itemLineIds,
          item_id: itemId,
          requested_qty: requested.toFixed(4),
          available_qty: Decimal.max(available, 0).toFixed(4),
        });
      }
    }

    return shortages;
  }

  private async prepareLine(
    sourceWarehouseId: string,
    dto: TransferLineDto,
  ): Promise<PreparedLine> {
    const item = await this.transfersRepository.findItem(dto.item_id);

    if (!item || item.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'ITEM_NOT_FOUND_OR_INACTIVE',
        message: 'Item not found or inactive.',
        item_id: dto.item_id,
      });
    }

    const qty = new Decimal(dto.qty);

    if (!qty.gt(0)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_QTY',
        message: 'qty must be greater than zero.',
        item_id: dto.item_id,
      });
    }

    const baseQty =
      dto.uom_id === item.base_uom_id
        ? qty
        : await this.convertToBase(item.id, dto.uom_id, item.base_uom_id, qty);

    if (dto.batch_id) {
      const batch = await this.transfersRepository.findBatch(dto.batch_id);

      if (!batch || batch.item_id !== item.id) {
        throw new NotFoundException({
          code: 'BATCH_NOT_FOUND',
          message: 'Batch not found for this item.',
          batch_id: dto.batch_id,
        });
      }
    }

    if (dto.from_location_id) {
      const location = await this.transfersRepository.findLocation(
        dto.from_location_id,
      );

      if (!location || location.warehouse_id !== sourceWarehouseId) {
        throw new UnprocessableEntityException({
          code: 'LOCATION_NOT_IN_WAREHOUSE',
          message: 'This shelf does not belong to the source warehouse.',
        });
      }
    }

    return {
      item_id: item.id,
      qty_entered: qty.toFixed(4),
      uom_entered_id: dto.uom_id,
      requested_qty: baseQty.toFixed(4),
      batch_id: dto.batch_id ?? null,
      from_location_id: dto.from_location_id ?? null,
      notes: dto.notes?.trim() ?? null,
    };
  }

  private async getLine(
    trx: Knex.Transaction,
    transferId: string,
    lineId: string,
  ): Promise<TransferLine> {
    const lines = await this.transfersRepository.findLines(trx, transferId);
    const line = lines.find((row) => row.id === lineId);

    if (!line) {
      throw new NotFoundException({
        code: 'TRANSFER_LINE_NOT_FOUND',
        message: 'Transfer line not found.',
      });
    }

    return line;
  }

  /*
   * BR-TRF-01 — two different, non-system warehouses; the user sees at
   * least one side.
   */
  private async getWarehousePair(
    sourceId: string,
    destinationId: string,
    scope: DataScope,
  ): Promise<{ source: TrfWarehouseRow; destination: TrfWarehouseRow }> {
    if (sourceId === destinationId) {
      throw new UnprocessableEntityException({
        code: 'SAME_WAREHOUSE',
        message: 'Source and destination must be different warehouses.',
      });
    }

    const [source, destination] = await Promise.all([
      this.transfersRepository.findWarehouse(sourceId),
      this.transfersRepository.findWarehouse(destinationId),
    ]);

    if (!source || !destination) {
      throw new NotFoundException({
        code: 'WAREHOUSE_NOT_FOUND',
        message: 'Warehouse not found',
      });
    }

    if (source.is_system || destination.is_system) {
      throw new UnprocessableEntityException({
        code: 'SYSTEM_WAREHOUSE_LOCKED',
        message: 'System warehouses are used by the transfer vouchers only.',
      });
    }

    if (source.archived_at || destination.archived_at) {
      throw new UnprocessableEntityException({
        code: 'WAREHOUSE_ARCHIVED',
        message: 'An archived warehouse cannot be used in a new transfer.',
      });
    }

    if (
      !isBranchInScope(scope, source.branch_id) &&
      !isBranchInScope(scope, destination.branch_id)
    ) {
      assertBranchInScope(scope, source.branch_id);
    }

    /*
     * Pending_Changes D10 — only along an active supply link.
     */
    await this.supplyLinks.assertWarehouseLink(source.id, destination.id);

    return { source, destination };
  }

  private async getActiveTemplate(id: string): Promise<TransferTemplate> {
    const template = await this.transfersRepository.findTemplate(id);

    if (!template || !template.is_active) {
      throw new NotFoundException({
        code: 'TEMPLATE_NOT_FOUND',
        message: 'Transfer template not found.',
      });
    }

    return template;
  }

  private async convertToBase(
    itemId: string,
    fromUnitId: string,
    baseUnitId: string,
    qty: Decimal,
  ): Promise<Decimal> {
    try {
      const result = await this.uomConversionService.convert({
        item_id: itemId,
        from_unit_id: fromUnitId,
        to_unit_id: baseUnitId,
        qty: qty.toNumber(),
      });

      const converted = new Decimal(result.qty_converted).toDecimalPlaces(
        4,
        Decimal.ROUND_HALF_UP,
      );

      if (!converted.gt(0)) {
        throw new UnprocessableEntityException({
          code: 'INVALID_CONVERSION_FACTOR',
          message: 'Conversion produced an invalid quantity.',
        });
      }

      return converted;
    } catch (error) {
      if (error instanceof HttpException) {
        const code = getErrorCode(error);

        if (code && INCOMPATIBLE_UOM_CODES.has(code)) {
          throw new UnprocessableEntityException({
            code: 'INCOMPATIBLE_UOM',
            message: 'The unit cannot be converted to the item base unit.',
          });
        }
      }

      throw error;
    }
  }
}
