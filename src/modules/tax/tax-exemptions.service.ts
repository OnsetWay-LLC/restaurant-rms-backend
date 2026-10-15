import {
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { createReadStream } from 'node:fs';
import type { ReadStream } from 'node:fs';
import { access } from 'node:fs/promises';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import type { AuthorizationAssignment } from '../../auth/authorization/authorization.types';
import { hasPermissionForBranch } from '../../auth/authorization/permission-check';
import {
  removeHrFile,
  resolveHrFile,
  saveHrFile,
} from '../hr/documents/hr-file-storage';
import type { UploadedHrFile } from '../hr/documents/documents.types';
import { NotificationsService } from '../notifications/notifications.service';

import type {
  CreateExemptionDto,
  CreateExemptionReasonDto,
  ListExemptionsQueryDto,
  UpdateExemptionReasonDto,
} from './dto/exemption.dto';
import { TaxExemptionsRepository } from './tax-exemptions.repository';
import type {
  ExemptionReason,
  ExemptionRow,
} from './tax-exemptions.repository';
import { TaxRepository } from './tax.repository';

export type ExemptionView = Omit<ExemptionRow, 'file_path'> & {
  has_attachment: boolean;
};

function toView(row: ExemptionRow): ExemptionView {
  const { file_path: filePath, ...rest } = row;

  return { ...rest, has_attachment: filePath !== null };
}

/*
 * TAX part T-3 — invoice-level exemption (decision 2026-10-13, part 2).
 *
 * pending_approval → approved → used (by the engine, once)
 *                  → rejected · pending/approved → cancelled
 * Approved at once when the tax is within the branch threshold, or when
 * the requester can approve himself; otherwise tax.exemption.approve.
 */
@Injectable()
export class TaxExemptionsService {
  constructor(
    private readonly repository: TaxExemptionsRepository,
    private readonly taxRepository: TaxRepository,
    private readonly notifications: NotificationsService,
  ) {}

  /* ------------------------------ reasons ------------------------- */

  listReasons(activeOnly: boolean): Promise<ExemptionReason[]> {
    return this.repository.listReasons(activeOnly);
  }

  async createReason(
    dto: CreateExemptionReasonDto,
    actor: string,
  ): Promise<ExemptionReason> {
    if (
      await this.repository.findReason(this.repository.knex, { code: dto.code })
    ) {
      throw new ConflictException({
        code: 'EXEMPTION_REASON_CODE_EXISTS',
        message: `Reason ${dto.code} already exists.`,
      });
    }

    const id = await this.repository.insertReason({
      code: dto.code,
      name: dto.name.trim(),
      requires_certificate: dto.requires_certificate ?? true,
      requires_attachment: dto.requires_attachment ?? false,
      sort_order: dto.sort_order ?? 0,
      created_by: actor,
    });

    return this.getReason(id);
  }

  async updateReason(
    id: string,
    dto: UpdateExemptionReasonDto,
    actor: string,
  ): Promise<ExemptionReason> {
    await this.getReason(id);

    const data: Record<string, unknown> = {};

    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.requires_certificate !== undefined)
      data.requires_certificate = dto.requires_certificate;
    if (dto.requires_attachment !== undefined)
      data.requires_attachment = dto.requires_attachment;
    if (dto.is_active !== undefined) data.is_active = dto.is_active;
    if (dto.sort_order !== undefined) data.sort_order = dto.sort_order;

    if (Object.keys(data).length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one field is required.',
      });
    }

    await this.repository.updateReason(id, {
      ...data,
      updated_by: actor,
      updated_at: new Date(),
    });

    return this.getReason(id);
  }

  /* ------------------------------ exemptions ---------------------- */

  async create(
    dto: CreateExemptionDto,
    actor: string,
    assignments: AuthorizationAssignment[],
  ): Promise<ExemptionView> {
    const branch = await this.taxRepository.findBranch(dto.branch_id);

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    const reason = await this.repository.findReason(this.repository.knex, {
      code: dto.reason_code,
    });

    if (!reason || !reason.is_active) {
      throw new UnprocessableEntityException({
        code: 'EXEMPTION_REASON_NOT_FOUND',
        message: 'The exemption reason does not exist or is inactive.',
        reason_code: dto.reason_code,
      });
    }

    const certificate = dto.certificate_no?.trim() || null;

    if (reason.requires_certificate && !certificate) {
      throw new UnprocessableEntityException({
        code: 'EXEMPTION_CERTIFICATE_REQUIRED',
        message: 'This reason needs the certificate number.',
      });
    }

    const amount = new Decimal(dto.tax_amount);

    const id = await this.repository.knex.transaction(async (trx) => {
      const threshold = await this.repository.branchThreshold(trx, branch.id);
      const withinThreshold =
        threshold !== null && amount.lessThanOrEqualTo(threshold);
      const canApprove = hasPermissionForBranch(
        assignments,
        'tax.exemption.approve',
        branch.id,
      );
      const mode = withinThreshold ? 'threshold' : canApprove ? 'self' : null;
      const now = new Date();

      const exemptionId = await this.repository.insertExemption(trx, {
        branch_id: branch.id,
        reason_id: reason.id,
        entity_name: dto.entity_name.trim(),
        certificate_no: certificate,
        notes: dto.notes?.trim() || null,
        tax_amount: amount.toFixed(4),
        currency_code: branch.currency_code,
        status: mode ? 'approved' : 'pending_approval',
        approval_mode: mode,
        requested_by: actor,
        requested_at: now,
        decided_by: mode ? actor : null,
        decided_at: mode ? now : null,
      });

      if (!mode) {
        await this.notifications.notify(trx, {
          type: 'tax.exemption_pending',
          params: this.params(
            dto.entity_name.trim(),
            reason.name,
            amount,
            branch.currency_code,
            certificate,
          ),
          entity: {
            kind: 'tax_exemption',
            id: exemptionId,
            label: dto.entity_name.trim(),
          },
          branchId: branch.id,
          actorUserId: actor,
          recipients: {
            permissions: [
              { code: 'tax.exemption.approve', branchId: branch.id },
            ],
          },
          groupKey: `tax.exemption_pending:${branch.id}`,
        });
      }

      return exemptionId;
    });

    return this.view(id);
  }

  async list(
    query: ListExemptionsQueryDto,
    scope: DataScope,
  ): Promise<{
    items: ExemptionView[];
    total: number;
    page: number;
    limit: number;
  }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const result = await this.repository.listExemptions(
      {
        branch_id: query.branch_id,
        status: query.status,
        date_from: query.date_from,
        date_to: query.date_to,
        q: query.q?.trim() || undefined,
      },
      scope,
      limit,
      (page - 1) * limit,
    );

    return {
      items: result.items.map(toView),
      total: result.total,
      page,
      limit,
    };
  }

  async get(id: string, scope: DataScope): Promise<ExemptionView> {
    const row = await this.scoped(id, scope);

    return toView(row);
  }

  async approve(
    id: string,
    actor: string,
    scope: DataScope,
  ): Promise<ExemptionView> {
    await this.scoped(id, scope);

    await this.repository.knex.transaction(async (trx) => {
      const row = await this.locked(trx, id, ['pending_approval']);

      if (row.requested_by === actor) {
        throw new ForbiddenException({
          statusCode: HttpStatus.FORBIDDEN,
          code: 'CANNOT_APPROVE_OWN_EXEMPTION',
          message: 'The requester cannot approve the same exemption.',
        });
      }

      this.assertAttachment(row);

      await this.repository.updateExemption(trx, id, {
        status: 'approved',
        approval_mode: 'manual',
        decided_by: actor,
        decided_at: new Date(),
      });
      await this.decided(trx, row, 'tax.exemption_approved', actor, null);
    });

    return this.view(id);
  }

  async reject(
    id: string,
    reason: string,
    actor: string,
    scope: DataScope,
  ): Promise<ExemptionView> {
    await this.scoped(id, scope);

    await this.repository.knex.transaction(async (trx) => {
      const row = await this.locked(trx, id, ['pending_approval']);

      await this.repository.updateExemption(trx, id, {
        status: 'rejected',
        decided_by: actor,
        decided_at: new Date(),
        rejection_reason: reason.trim(),
      });
      await this.decided(
        trx,
        row,
        'tax.exemption_rejected',
        actor,
        reason.trim(),
      );
    });

    return this.view(id);
  }

  async cancel(
    id: string,
    actor: string,
    scope: DataScope,
  ): Promise<ExemptionView> {
    await this.scoped(id, scope);

    await this.repository.knex.transaction(async (trx) => {
      await this.locked(trx, id, ['pending_approval', 'approved']);
      await this.repository.updateExemption(trx, id, {
        status: 'cancelled',
        cancelled_by: actor,
        cancelled_at: new Date(),
      });
      await this.notifications.resolve(trx, { kind: 'tax_exemption', id });
    });

    return this.view(id);
  }

  /*
   * The certificate (PDF / JPG / PNG, 10 MB) — before the exemption is
   * used; replaces the previous file.
   */
  async attach(
    id: string,
    file: UploadedHrFile | undefined,
    scope: DataScope,
  ): Promise<ExemptionView> {
    if (!file) {
      throw new UnprocessableEntityException({
        code: 'FILE_REQUIRED',
        message: 'Send the certificate in the "file" field.',
      });
    }

    const current = await this.scoped(id, scope);

    if (!['pending_approval', 'approved'].includes(current.status)) {
      throw this.wrongStatus(current.status);
    }

    const saved = await saveHrFile(`tax-exemptions/${current.branch_id}`, file);
    const updated = await this.repository.updateExemption(
      this.repository.knex,
      id,
      {
        file_path: saved.path,
        file_name: saved.name,
        file_mime: saved.mime,
        file_size: saved.size,
      },
      ['pending_approval', 'approved'],
    );

    if (updated === 0) {
      await removeHrFile(saved.path);
      throw this.wrongStatus('changed');
    }

    await removeHrFile(current.file_path);

    return this.view(id);
  }

  async openFile(
    id: string,
    scope: DataScope,
  ): Promise<{ stream: ReadStream; name: string; mime: string }> {
    const row = await this.scoped(id, scope);
    const notFound = new NotFoundException({
      code: 'FILE_NOT_FOUND',
      message: 'This exemption has no certificate file.',
    });

    if (!row.file_path) throw notFound;

    const absolutePath = resolveHrFile(row.file_path);

    try {
      await access(absolutePath);
    } catch {
      throw notFound;
    }

    return {
      stream: createReadStream(absolutePath),
      name: row.file_name ?? 'certificate',
      mime: row.file_mime ?? 'application/octet-stream',
    };
  }

  /* ------------------------------ engine -------------------------- */

  /*
   * Used by TaxEngineService before the calculation.
   */
  async forEngine(id: string, branchId: string): Promise<ExemptionRow> {
    const row = await this.repository.findExemption(this.repository.knex, id);

    if (!row) {
      throw new UnprocessableEntityException({
        code: 'EXEMPTION_NOT_FOUND',
        message: 'The tax exemption was not found.',
      });
    }

    if (row.branch_id !== branchId) {
      throw new UnprocessableEntityException({
        code: 'EXEMPTION_BRANCH_MISMATCH',
        message: 'The exemption belongs to another branch.',
      });
    }

    if (row.status === 'used') {
      throw new ConflictException({
        code: 'EXEMPTION_ALREADY_USED',
        message: 'This exemption was already used by another invoice.',
        used_document_id: row.used_document_id,
      });
    }

    if (row.status !== 'approved') {
      throw new ConflictException({
        code: 'EXEMPTION_NOT_APPROVED',
        message: 'The exemption is not approved.',
        status: row.status,
      });
    }

    this.assertAttachment(row);

    return row;
  }

  /*
   * A real invoice (not a preview) consumes the exemption, in the
   * engine's transaction.
   */
  async consume(
    trx: Knex.Transaction,
    id: string,
    documentType: string,
    documentId: string,
    logId: string,
  ): Promise<void> {
    const updated = await this.repository.updateExemption(
      trx,
      id,
      {
        status: 'used',
        used_at: new Date(),
        used_document_type: documentType,
        used_document_id: documentId,
        calculation_log_id: logId,
      },
      ['approved'],
    );

    if (updated === 0) {
      throw new ConflictException({
        code: 'EXEMPTION_ALREADY_USED',
        message: 'This exemption was already used by another invoice.',
      });
    }
  }

  /* ------------------------------ helpers ------------------------- */

  private params(
    entityName: string,
    reasonName: string,
    amount: Decimal,
    currency: string,
    certificate: string | null,
  ): Record<string, unknown> {
    return {
      entity_name: entityName,
      reason_name: reasonName,
      certificate_no: certificate,
      tax_amount: amount.toFixed(2),
      currency_code: currency,
    };
  }

  private async decided(
    trx: Knex.Transaction,
    row: ExemptionRow,
    type: string,
    actor: string,
    reason: string | null,
  ): Promise<void> {
    await this.notifications.resolve(trx, {
      kind: 'tax_exemption',
      id: row.id,
    });
    await this.notifications.notify(trx, {
      type,
      params: {
        ...this.params(
          row.entity_name,
          row.reason_name,
          new Decimal(row.tax_amount),
          row.currency_code,
          row.certificate_no,
        ),
        reason,
      },
      entity: { kind: 'tax_exemption', id: row.id, label: row.entity_name },
      branchId: row.branch_id,
      actorUserId: actor,
      recipients: { userIds: [row.requested_by] },
    });
  }

  private assertAttachment(row: ExemptionRow): void {
    if (row.requires_attachment && !row.file_path) {
      throw new UnprocessableEntityException({
        code: 'EXEMPTION_ATTACHMENT_REQUIRED',
        message: 'This reason needs the certificate file.',
      });
    }
  }

  private async scoped(id: string, scope: DataScope): Promise<ExemptionRow> {
    const row = await this.repository.findExemption(this.repository.knex, id);

    if (!row) throw this.notFound();

    assertBranchInScope(scope, row.branch_id);

    return row;
  }

  private async locked(
    trx: Knex.Transaction,
    id: string,
    allowed: string[],
  ): Promise<ExemptionRow> {
    const row = await this.repository.findExemption(trx, id, true);

    if (!row) throw this.notFound();
    if (!allowed.includes(row.status)) throw this.wrongStatus(row.status);

    return row;
  }

  private async view(id: string): Promise<ExemptionView> {
    const row = await this.repository.findExemption(this.repository.knex, id);

    if (!row) throw this.notFound();

    return toView(row);
  }

  private async getReason(id: string): Promise<ExemptionReason> {
    const reason = await this.repository.findReason(this.repository.knex, {
      id,
    });

    if (!reason) {
      throw new NotFoundException({
        code: 'EXEMPTION_REASON_NOT_FOUND',
        message: 'Exemption reason was not found.',
      });
    }

    return reason;
  }

  private wrongStatus(status: string): ConflictException {
    return new ConflictException({
      code: 'INVALID_EXEMPTION_STATUS',
      message: `Not allowed while the exemption is ${status}.`,
      status,
    });
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'EXEMPTION_NOT_FOUND',
      message: 'The tax exemption was not found.',
    });
  }
}
