import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import {
  removeHrFile,
  resolveHrFile,
  storageRoot,
} from '../../hr/documents/hr-file-storage';
import { AuditLogService } from '../../system-tools/audit/audit-log.service';

import { RfqInvitationsService } from './rfq-invitations.service';
import type { RfqAttachmentView } from './rfqs.types';
import {
  MAX_RFQ_FILES_PER_SUPPLIER,
  checkRfqFile,
  saveRfqFile,
} from './rfq-file-storage';
import type { UploadedRfqFile } from './rfq-file-storage';

const APP = 'app';

interface RfqHead {
  id: string;
  rfq_number: string;
  status: string;
  branch_id: string;
}

/*
 * FR-PUR-004 — files a supplier attaches to its answer. The public side is
 * opened by the link token; staff download through an authorized route.
 * Upload, delete and download are written to the audit log.
 */
@Injectable()
export class RfqAttachmentsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly invitations: RfqInvitationsService,
    private readonly audit: AuditLogService,
  ) {}

  /* ------------------------------ supplier side ------------------- */

  async upload(
    token: string,
    file: UploadedRfqFile | undefined,
  ): Promise<RfqAttachmentView> {
    const invite = await this.invitations.inviteOf(token);
    const rfq = await this.openRfq(invite.rfq_id);

    if (!file) {
      throw new UnprocessableEntityException({
        code: 'FILE_REQUIRED',
        message: 'Send the file in the "file" field.',
      });
    }

    const checked = checkRfqFile(file);
    const stored = await saveRfqFile(
      storageRoot(),
      rfq.id,
      checked.kind,
      file.buffer,
    );

    try {
      const row = await this.db.getConnection().transaction(async (trx) => {
        /* serialises the uploads of one supplier, so the limit holds */
        await trx('pur_rfq_suppliers')
          .withSchema(APP)
          .where({ rfq_id: rfq.id, supplier_id: invite.supplier_id })
          .forUpdate()
          .select('rfq_id');

        const count = await this.count(trx, rfq.id, invite.supplier_id);

        if (count >= MAX_RFQ_FILES_PER_SUPPLIER) {
          throw new UnprocessableEntityException({
            code: 'RFQ_ATTACHMENT_LIMIT',
            message: `A supplier can attach at most ${MAX_RFQ_FILES_PER_SUPPLIER} files.`,
          });
        }

        const [inserted] = await trx('pur_rfq_attachments')
          .withSchema(APP)
          .insert({
            rfq_id: rfq.id,
            supplier_id: invite.supplier_id,
            file_name: checked.name,
            stored_path: stored.path,
            content_type: stored.mime,
            size_bytes: file.size,
          })
          .returning<
            {
              id: string;
              file_name: string;
              size_bytes: number;
              content_type: string;
              uploaded_at: Date;
            }[]
          >(['id', 'file_name', 'size_bytes', 'content_type', 'uploaded_at']);

        return inserted;
      });

      await this.audit.record({
        module: 'purchasing',
        action: 'rfq_attachment.upload',
        entityType: 'pur_rfq',
        entityId: rfq.id,
        actorName: `Supplier: ${invite.supplier_name}`,
        branchId: rfq.branch_id,
        details: {
          attachment_id: row.id,
          file_name: row.file_name,
          size_bytes: row.size_bytes,
          supplier_id: invite.supplier_id,
          rfq_number: rfq.rfq_number,
        },
      });
      await this.invitations.notifyOwner(
        rfq.id,
        invite.supplier_name,
        'supplier_file_uploaded',
      );

      return row;
    } catch (error) {
      await removeHrFile(stored.path);

      throw error;
    }
  }

  async remove(token: string, attachmentId: string): Promise<{ ok: true }> {
    const invite = await this.invitations.inviteOf(token);
    const rfq = await this.openRfq(invite.rfq_id);
    const knex = this.db.getConnection();
    const row = await knex('pur_rfq_attachments')
      .withSchema(APP)
      .where({
        id: attachmentId,
        rfq_id: rfq.id,
        supplier_id: invite.supplier_id,
      })
      .first<
        { id: string; stored_path: string; file_name: string } | undefined
      >();

    if (!row) {
      throw new NotFoundException({
        code: 'RFQ_ATTACHMENT_NOT_FOUND',
        message: 'The attachment was not found.',
      });
    }

    await knex.transaction(async (trx) => {
      await trx('pur_rfq_attachments')
        .withSchema(APP)
        .where({ id: row.id })
        .delete();

      /* keep the quote's mode honest after the last file is gone */
      if ((await this.count(trx, rfq.id, invite.supplier_id)) === 0) {
        const quote = { rfq_id: rfq.id, supplier_id: invite.supplier_id };

        await trx('pur_rfq_quotes')
          .withSchema(APP)
          .where({ ...quote, quote_mode: 'both' })
          .update({ quote_mode: 'lines' });

        const fileOnly = await trx('pur_rfq_quotes')
          .withSchema(APP)
          .where({ ...quote, quote_mode: 'file' })
          .first<{ id: string } | undefined>('id');

        if (fileOnly) {
          await trx('pur_rfq_quotes')
            .withSchema(APP)
            .where({ id: fileOnly.id })
            .delete();
        }
      }
    });
    await removeHrFile(row.stored_path);
    await this.audit.record({
      module: 'purchasing',
      action: 'rfq_attachment.delete',
      entityType: 'pur_rfq',
      entityId: rfq.id,
      actorName: `Supplier: ${invite.supplier_name}`,
      branchId: rfq.branch_id,
      details: {
        attachment_id: row.id,
        file_name: row.file_name,
        supplier_id: invite.supplier_id,
        rfq_number: rfq.rfq_number,
      },
    });

    return { ok: true };
  }

  async listFor(
    rfqId: string,
    supplierId: string,
  ): Promise<RfqAttachmentView[]> {
    return this.db
      .getConnection()('pur_rfq_attachments')
      .withSchema(APP)
      .select('id', 'file_name', 'size_bytes', 'content_type', 'uploaded_at')
      .where({ rfq_id: rfqId, supplier_id: supplierId })
      .orderBy('uploaded_at', 'asc');
  }

  /* ------------------------------ staff side ---------------------- */

  async prepareDownload(
    rfqId: string,
    attachmentId: string,
    scope: DataScope,
    actorUserId: string,
  ): Promise<{ path: string; name: string; mime: string }> {
    const knex = this.db.getConnection();
    const row = await knex
      .from(`${APP}.pur_rfq_attachments as a`)
      .join(`${APP}.pur_rfqs as r`, 'r.id', 'a.rfq_id')
      .select<
        {
          id: string;
          file_name: string;
          stored_path: string;
          content_type: string;
          supplier_id: string;
          branch_id: string;
          rfq_number: string;
        }[]
      >([
        'a.id',
        'a.file_name',
        'a.stored_path',
        'a.content_type',
        'a.supplier_id',
        'r.branch_id',
        'r.rfq_number',
      ])
      .where({ 'a.id': attachmentId, 'a.rfq_id': rfqId })
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'RFQ_ATTACHMENT_NOT_FOUND',
        message: 'The attachment was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    await this.audit.record({
      module: 'purchasing',
      action: 'rfq_attachment.download',
      entityType: 'pur_rfq',
      entityId: rfqId,
      actorUserId,
      branchId: row.branch_id,
      details: {
        attachment_id: row.id,
        file_name: row.file_name,
        supplier_id: row.supplier_id,
        rfq_number: row.rfq_number,
      },
    });

    return {
      path: resolveHrFile(row.stored_path),
      name: row.file_name,
      mime: row.content_type,
    };
  }

  /* ------------------------------ helpers ------------------------- */

  private async count(
    db: ReturnType<DatabaseService['getConnection']>,
    rfqId: string,
    supplierId: string,
  ): Promise<number> {
    const row = await db('pur_rfq_attachments')
      .withSchema(APP)
      .where({ rfq_id: rfqId, supplier_id: supplierId })
      .count('id as count')
      .first<{ count: string } | undefined>();

    return Number(row?.count ?? 0);
  }

  private async openRfq(rfqId: string): Promise<RfqHead> {
    const rfq = await this.db
      .getConnection()('pur_rfqs')
      .withSchema(APP)
      .select('id', 'rfq_number', 'status', 'branch_id')
      .where({ id: rfqId })
      .first<RfqHead | undefined>();

    if (!rfq) {
      throw new NotFoundException({
        code: 'RFQ_LINK_INVALID',
        message: 'This link is not valid.',
      });
    }

    if (rfq.status !== 'sent' && rfq.status !== 'quoted') {
      throw new ConflictException({
        code: 'INVALID_RFQ_STATUS',
        message: `The RFQ is ${rfq.status}; files can only change while it is open.`,
        status: rfq.status,
      });
    }

    return rfq;
  }
}
