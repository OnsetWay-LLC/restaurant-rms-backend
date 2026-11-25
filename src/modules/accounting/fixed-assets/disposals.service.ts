import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { AuditLogService } from '../../system-tools/audit/audit-log.service';

import { CostCenterTagsService } from '../cost-centers/cost-center-tags.service';
import { FiscalRepository } from '../fiscal/fiscal.repository';
import type { PostingLineInput } from '../journal-entries/journal-entries.types';
import { PostingService } from '../journal-entries/posting.service';
import { AccScopeService } from '../n7/n7-scope.service';
import { invalid, monthStart, parseAmount } from '../n7/n7.common';

import type {
  DisposalDecisionDto,
  DisposeAssetDto,
  ListDisposalsQueryDto,
} from './dto/fixed-assets.dto';
import { FixedAssetsRepository } from './fixed-assets.repository';
import { checkAccount } from './fixed-assets.service';
import type { DisposalRow, DisposalView } from './fixed-assets.types';

const SOURCE_MODULE = 'acc_fixed_assets';
const UPDATE = 'acc.fixed_asset.update';
const APPROVE = 'acc.fixed_asset.approve';

/*
 * BR-ACC-09 - disposing of an asset always needs a finance manager:
 *   request (acc.fixed_asset.update)  -> asset becomes `disposal_pending`
 *   approve (acc.fixed_asset.approve) -> the entry is posted, asset `disposed`
 * The approver cannot be the requester unless acc_settings.allow_self_approval.
 *
 * Entry: Dr proceeds account, Dr accumulated depreciation, Dr loss / Cr gain,
 *        Cr asset cost. Depreciation of the disposal month and later is not
 *        charged (the planned rows are cancelled); earlier months must be
 *        posted first.
 */
@Injectable()
export class DisposalsService {
  constructor(
    private readonly repository: FixedAssetsRepository,
    private readonly fiscalRepository: FiscalRepository,
    private readonly posting: PostingService,
    private readonly tags: CostCenterTagsService,
    private readonly scope: AccScopeService,
    private readonly auditLog: AuditLogService,
  ) {}

  async list(
    query: ListDisposalsQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<DisposalView[]> {
    const books = await this.scope.readableBookIds(
      user,
      'acc.fixed_asset.view',
    );

    return this.repository.listDisposals(books, query.status);
  }

  async request(
    assetId: string,
    dto: DisposeAssetDto,
    user: AuthenticatedUserContext,
  ): Promise<DisposalRow> {
    const current = await this.repository.findAsset(assetId);

    if (!current) throw this.assetNotFound();

    await this.scope.assertWrite(user, UPDATE, current.branch_id);

    const proceeds = parseAmount(dto.proceeds ?? '0', 'proceeds', true);

    if (proceeds.gt(0)) {
      if (!dto.proceeds_account_id) {
        throw invalid(
          'FA_PROCEEDS_ACCOUNT_REQUIRED',
          'proceeds_account_id is required when proceeds are above zero.',
        );
      }

      checkAccount(
        await this.repository.findAccounts([dto.proceeds_account_id]),
        dto.proceeds_account_id,
        current.branch_id,
        null,
        'Proceeds',
      );
    }

    if (dto.disposal_date < current.in_service_date) {
      throw invalid(
        'FA_DISPOSAL_BEFORE_SERVICE',
        'The disposal date cannot be before the in-service date.',
      );
    }

    const row = await this.repository.transaction(async (trx) => {
      const asset = await this.repository.findAsset(assetId, trx, true);

      if (!asset) throw this.assetNotFound();

      if (asset.status !== 'active' && asset.status !== 'fully_depreciated') {
        throw new ConflictException({
          code: 'FA_NOT_DISPOSABLE',
          message:
            'Only an active or fully depreciated asset can be disposed of.',
          status: asset.status,
        });
      }

      const disposal = await this.repository.insertDisposal(trx, {
        asset_id: assetId,
        previous_status: asset.status,
        disposal_date: dto.disposal_date,
        proceeds: proceeds.toFixed(4),
        proceeds_account_id: proceeds.gt(0) ? dto.proceeds_account_id : null,
        reason: dto.reason ?? null,
        requested_by: user.claims.sub,
      });

      await this.repository.updateAsset(trx, assetId, {
        status: 'disposal_pending',
        updated_by: user.claims.sub,
      });
      await this.repository.insertEvent(
        trx,
        assetId,
        'disposal_requested',
        {
          disposal_id: disposal.id,
          proceeds: proceeds.toFixed(4),
          date: dto.disposal_date,
        },
        user.claims.sub,
      );

      return disposal;
    });

    await this.auditLog.record({
      module: 'ACC',
      action: 'fixed_asset.disposal_request',
      entityType: 'fixed_asset',
      entityId: assetId,
      actorUserId: user.claims.sub,
      branchId: current.branch_id,
      details: { disposal_id: row.id },
    });

    return row;
  }

  async approve(
    disposalId: string,
    dto: DisposalDecisionDto,
    user: AuthenticatedUserContext,
  ): Promise<DisposalRow> {
    const head = await this.repository.findDisposal(disposalId);

    if (!head) throw this.disposalNotFound();

    const assetHead = await this.repository.findAsset(head.asset_id);

    if (!assetHead) throw this.assetNotFound();

    await this.scope.assertWrite(user, APPROVE, assetHead.branch_id);

    const result = await this.repository.transaction(async (trx) => {
      const disposal = await this.repository.findDisposal(
        disposalId,
        trx,
        true,
      );

      if (!disposal) throw this.disposalNotFound();

      this.assertPending(disposal);

      if (disposal.requested_by === user.claims.sub) {
        const settings = await this.fiscalRepository.getSettings(trx);

        if (!settings.allow_self_approval) {
          throw new ForbiddenException({
            code: 'SELF_APPROVAL_NOT_ALLOWED',
            message: 'A disposal must be approved by another user.',
          });
        }
      }

      const asset = await this.repository.findAsset(
        disposal.asset_id,
        trx,
        true,
      );

      if (!asset) throw this.assetNotFound();

      const pending = await this.repository.plannedBefore(
        trx,
        asset.id,
        monthStart(disposal.disposal_date),
      );

      if (pending.length > 0) {
        throw invalid(
          'FA_UNPOSTED_DEPRECIATION',
          'Post the depreciation of the earlier months before approving the disposal.',
          { months: pending.map((month) => month.slice(0, 7)) },
        );
      }

      const category = await this.repository.findCategory(
        asset.category_id,
        trx,
      );

      if (!category) {
        throw invalid(
          'FA_CATEGORY_NOT_FOUND',
          'The asset category was not found.',
        );
      }

      const cost = new Decimal(asset.acquisition_cost);
      const accumulated = new Decimal(asset.accumulated_depreciation);
      const proceeds = new Decimal(disposal.proceeds);
      const bookValue = cost.minus(accumulated);
      const gain = proceeds.minus(bookValue);

      if (!gain.isZero() && !category.gain_loss_account_id) {
        throw invalid(
          'FA_GAIN_LOSS_ACCOUNT_MISSING',
          'Set the gain / loss account on the asset category first.',
        );
      }

      const lines: PostingLineInput[] = [];
      let gainLossLine = 0;

      if (proceeds.gt(0) && disposal.proceeds_account_id) {
        lines.push({
          account_id: disposal.proceeds_account_id,
          branch_id: asset.branch_id,
          debit: proceeds.toFixed(4),
          description: 'Disposal proceeds',
        });
      }

      if (accumulated.gt(0)) {
        lines.push({
          account_id: category.accumulated_account_id,
          branch_id: asset.branch_id,
          debit: accumulated.toFixed(4),
          description: 'Accumulated depreciation removed',
        });
      }

      if (!gain.isZero() && category.gain_loss_account_id) {
        lines.push({
          account_id: category.gain_loss_account_id,
          branch_id: asset.branch_id,
          debit: gain.isNegative() ? gain.abs().toFixed(4) : undefined,
          credit: gain.isPositive() ? gain.toFixed(4) : undefined,
          description: gain.isPositive()
            ? 'Gain on disposal'
            : 'Loss on disposal',
        });
        gainLossLine = lines.length;
      }

      lines.push({
        account_id: category.asset_account_id,
        branch_id: asset.branch_id,
        credit: cost.toFixed(4),
        description: 'Asset cost removed',
      });

      const entry = await this.posting.postEntry(
        trx,
        {
          entry_date: disposal.disposal_date,
          entry_type: 'manual',
          description: `Disposal of ${asset.asset_number} ${asset.name}`,
          source_module: SOURCE_MODULE,
          source_event_id: `disp:${disposal.id}`,
          amounts_in: 'branch_currency',
          lines,
        },
        user.claims.sub,
      );

      if (gainLossLine > 0 && asset.cost_center_id) {
        await this.tags.tagEntryLines(
          trx,
          entry.id,
          asset.branch_id,
          [{ line_no: gainLossLine, cost_center_id: asset.cost_center_id }],
          user.claims.sub,
          'asset',
        );
      }

      await this.repository.cancelPlanned(trx, asset.id);
      await this.repository.updateAsset(trx, asset.id, {
        status: 'disposed',
        disposed_at: disposal.disposal_date,
        updated_by: user.claims.sub,
      });
      await this.repository.insertEvent(
        trx,
        asset.id,
        'disposed',
        {
          disposal_id: disposal.id,
          gain_loss: gain.toFixed(4),
          book_value: bookValue.toFixed(4),
        },
        user.claims.sub,
        entry.id,
      );

      return this.repository.updateDisposal(trx, disposal.id, {
        status: 'approved',
        decided_by: user.claims.sub,
        decided_at: new Date(),
        decision_note: dto.note ?? null,
        book_value: bookValue.toFixed(4),
        gain_loss: gain.toFixed(4),
        journal_entry_id: entry.id,
      });
    });

    await this.auditLog.record({
      module: 'ACC',
      action: 'fixed_asset.disposal_approve',
      entityType: 'fixed_asset',
      entityId: head.asset_id,
      actorUserId: user.claims.sub,
      branchId: assetHead.branch_id,
      severity: 'warning',
      details: { disposal_id: disposalId, gain_loss: result.gain_loss },
    });

    return result;
  }

  reject(
    disposalId: string,
    dto: DisposalDecisionDto,
    user: AuthenticatedUserContext,
  ): Promise<DisposalRow> {
    return this.close(disposalId, dto, user, 'rejected', APPROVE);
  }

  cancel(
    disposalId: string,
    dto: DisposalDecisionDto,
    user: AuthenticatedUserContext,
  ): Promise<DisposalRow> {
    return this.close(disposalId, dto, user, 'cancelled', UPDATE);
  }

  private async close(
    disposalId: string,
    dto: DisposalDecisionDto,
    user: AuthenticatedUserContext,
    status: 'rejected' | 'cancelled',
    permission: string,
  ): Promise<DisposalRow> {
    const head = await this.repository.findDisposal(disposalId);

    if (!head) throw this.disposalNotFound();

    const assetHead = await this.repository.findAsset(head.asset_id);

    if (!assetHead) throw this.assetNotFound();

    await this.scope.assertWrite(user, permission, assetHead.branch_id);

    const result = await this.repository.transaction(async (trx) => {
      const disposal = await this.repository.findDisposal(
        disposalId,
        trx,
        true,
      );

      if (!disposal) throw this.disposalNotFound();

      this.assertPending(disposal);

      await this.repository.updateAsset(trx, disposal.asset_id, {
        status: disposal.previous_status,
        updated_by: user.claims.sub,
      });
      await this.repository.insertEvent(
        trx,
        disposal.asset_id,
        `disposal_${status}`,
        { disposal_id: disposal.id, note: dto.note ?? null },
        user.claims.sub,
      );

      return this.repository.updateDisposal(trx, disposal.id, {
        status,
        decided_by: user.claims.sub,
        decided_at: new Date(),
        decision_note: dto.note ?? null,
      });
    });

    await this.auditLog.record({
      module: 'ACC',
      action: `fixed_asset.disposal_${status}`,
      entityType: 'fixed_asset',
      entityId: head.asset_id,
      actorUserId: user.claims.sub,
      branchId: assetHead.branch_id,
      details: { disposal_id: disposalId },
    });

    return result;
  }

  private assertPending(disposal: DisposalRow): void {
    if (disposal.status !== 'pending') {
      throw new ConflictException({
        code: 'FA_DISPOSAL_NOT_PENDING',
        message: 'This disposal request was already decided.',
        status: disposal.status,
      });
    }
  }

  private assetNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'FIXED_ASSET_NOT_FOUND',
      message: 'Fixed asset was not found.',
    });
  }

  private disposalNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'FA_DISPOSAL_NOT_FOUND',
      message: 'Disposal request was not found.',
    });
  }
}
