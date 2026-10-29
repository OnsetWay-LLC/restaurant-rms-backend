import { createHash, randomBytes } from 'node:crypto';

import {
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { MailService } from '../../../mail/mail.service';
import { PurchaseSettingsService } from '../common/purchase-settings.service';

import type { PublicRfqQuoteDto } from './dto/public-rfq-quote.dto';
import { RfqsRepository } from './rfqs.repository';
import { RfqsService } from './rfqs.service';
import type { RfqView } from './rfqs.types';

const APP = 'app';

export function hashRfqToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

interface InviteRow {
  rfq_id: string;
  supplier_id: string;
  token_expires_at: Date | null;
  email_status: string;
  supplier_name: string;
  supplier_email: string | null;
}

/*
 * FR-PUR-004 — each invited supplier gets a personal, expiring link.
 * Only the sha256 of the token is stored. The link opens a public page
 * (no login) where the supplier sees the lines and sends prices.
 */
@Injectable()
export class RfqInvitationsService {
  private readonly logger = new Logger(RfqInvitationsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly repository: RfqsRepository,
    private readonly rfqs: RfqsService,
    private readonly settings: PurchaseSettingsService,
    private readonly mail: MailService,
    private readonly config: ConfigService,
  ) {}

  /* emails every invited supplier of a sent RFQ; failures are recorded, never thrown */
  async sendAll(rfqId: string): Promise<void> {
    const rows = await this.invites(rfqId);

    for (const row of rows) {
      await this.sendOne(rfqId, row.supplier_id);
    }
  }

  async resend(
    rfqId: string,
    supplierId: string,
    scope: DataScope,
  ): Promise<RfqView> {
    const view = await this.repository.findView(rfqId);

    if (!view) {
      throw new NotFoundException({
        code: 'RFQ_NOT_FOUND',
        message: 'RFQ was not found.',
      });
    }

    assertBranchInScope(scope, view.branch_id);

    if (view.status !== 'sent' && view.status !== 'quoted') {
      throw new UnprocessableEntityException({
        code: 'INVALID_STATUS',
        message: 'Invitations can only be re-sent while the RFQ is open.',
      });
    }

    const invited = await this.repository.supplierIds(rfqId);

    if (!invited.includes(supplierId)) {
      throw new UnprocessableEntityException({
        code: 'SUPPLIER_NOT_INVITED',
        message: 'This supplier is not invited to the RFQ.',
      });
    }

    await this.sendOne(rfqId, supplierId);

    return this.rfqs.get(rfqId, scope);
  }

  private async sendOne(rfqId: string, supplierId: string): Promise<void> {
    const knex = this.db.getConnection();
    const settings = await this.settings.get();
    const rfq = await this.repository.findView(rfqId);
    const target = await this.targetEmail(supplierId);
    const where = { rfq_id: rfqId, supplier_id: supplierId };
    const table = () => knex('pur_rfq_suppliers').withSchema(APP).where(where);

    if (!rfq) {
      return;
    }

    if (!target.email) {
      await table().update({ email_status: 'failed', email_to: null });

      return;
    }

    const token = randomBytes(32).toString('base64url');
    const expires = new Date(
      Date.now() + settings.rfq_link_valid_days * 86_400_000,
    );
    const base = (
      this.config.get<string>('FRONTEND_RFQ_BASE_URL') ?? ''
    ).replace(/\/+$/, '');

    if (!base) {
      this.logger.warn(
        'FRONTEND_RFQ_BASE_URL is not configured; RFQ email skipped.',
      );
      await table().update({ email_status: 'failed', email_to: target.email });

      return;
    }

    try {
      await this.mail.sendRfqInvitation(target.email, {
        rfqNumber: rfq.rfq_number,
        supplierName: target.name,
        link: `${base}/${token}`,
        deadline: rfq.deadline,
        expiresOn: expires.toISOString().slice(0, 10),
      });
      await table().update({
        token_hash: hashRfqToken(token),
        token_expires_at: expires,
        email_to: target.email,
        email_status: 'sent',
        sent_at: new Date(),
        viewed_at: null,
        responded_at: null,
      });
    } catch {
      await table().update({ email_status: 'failed', email_to: target.email });
    }
  }

  /* supplier email, else the primary contact, else any contact with an email */
  private async targetEmail(
    supplierId: string,
  ): Promise<{ email: string | null; name: string }> {
    const knex = this.db.getConnection();
    const supplier = await knex('pur_suppliers')
      .withSchema(APP)
      .select('name', 'email')
      .where({ id: supplierId })
      .first<{ name: string; email: string | null } | undefined>();

    if (supplier?.email?.trim()) {
      return { email: supplier.email.trim(), name: supplier.name };
    }

    const contact = await knex('pur_supplier_contacts')
      .withSchema(APP)
      .select('email')
      .where({ supplier_id: supplierId })
      .whereNotNull('email')
      .orderBy('is_primary', 'desc')
      .first<{ email: string } | undefined>();

    return { email: contact?.email ?? null, name: supplier?.name ?? '' };
  }

  private async invites(rfqId: string): Promise<InviteRow[]> {
    return this.db
      .getConnection()
      .from(`${APP}.pur_rfq_suppliers as rs`)
      .join(`${APP}.pur_suppliers as s`, 's.id', 'rs.supplier_id')
      .select<InviteRow[]>([
        'rs.rfq_id',
        'rs.supplier_id',
        'rs.token_expires_at',
        'rs.email_status',
        's.name as supplier_name',
        's.email as supplier_email',
      ])
      .where('rs.rfq_id', rfqId);
  }

  /* ------------------------------ public side --------------------- */

  private async resolve(token: string): Promise<InviteRow> {
    const row = await this.db
      .getConnection()
      .from(`${APP}.pur_rfq_suppliers as rs`)
      .join(`${APP}.pur_suppliers as s`, 's.id', 'rs.supplier_id')
      .select<InviteRow[]>([
        'rs.rfq_id',
        'rs.supplier_id',
        'rs.token_expires_at',
        'rs.email_status',
        's.name as supplier_name',
        's.email as supplier_email',
      ])
      .where('rs.token_hash', hashRfqToken(token))
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'RFQ_LINK_INVALID',
        message: 'This link is not valid.',
      });
    }

    if (row.token_expires_at && row.token_expires_at.getTime() < Date.now()) {
      throw new UnprocessableEntityException({
        code: 'RFQ_LINK_EXPIRED',
        message: 'This link has expired. Ask the buyer to send a new one.',
      });
    }

    return row;
  }

  async publicView(token: string): Promise<Record<string, unknown>> {
    const invite = await this.resolve(token);
    const knex = this.db.getConnection();
    const rfq = await this.repository.findView(invite.rfq_id);

    if (!rfq) {
      throw new NotFoundException({
        code: 'RFQ_LINK_INVALID',
        message: 'This link is not valid.',
      });
    }

    if (invite.email_status === 'sent') {
      await knex('pur_rfq_suppliers')
        .withSchema(APP)
        .where({ rfq_id: invite.rfq_id, supplier_id: invite.supplier_id })
        .update({ viewed_at: new Date(), email_status: 'viewed' });
    }

    const lines = await this.repository.findLineViews(invite.rfq_id);
    const quotes = await this.repository.findQuotes(invite.rfq_id);
    const mine = quotes.find(
      (quote) => quote.supplier_id === invite.supplier_id,
    );
    const profile = await knex('restaurant_profile')
      .withSchema(APP)
      .select('name')
      .first<{ name: string } | undefined>();

    return {
      restaurant_name: profile?.name ?? null,
      rfq_number: rfq.rfq_number,
      deadline: rfq.deadline,
      notes: rfq.notes,
      open: rfq.status === 'sent' || rfq.status === 'quoted',
      supplier_name: invite.supplier_name,
      lines: lines.map((line) => ({
        rfq_line_id: line.id,
        line_no: line.line_no,
        item_name: line.item_name,
        item_sku: line.item_sku,
        qty: line.qty,
        uom_symbol: line.uom_symbol,
        notes: line.notes,
      })),
      my_quote: mine
        ? {
            valid_until: mine.valid_until,
            payment_terms_days: mine.payment_terms_days,
            notes: mine.notes,
            lines: mine.lines.map((l) => ({
              rfq_line_id: l.rfq_line_id,
              unit_price: l.unit_price,
              tax_group_code: l.tax_group_code,
              lead_time_days: l.lead_time_days,
            })),
          }
        : null,
    };
  }

  async publicRespond(
    token: string,
    dto: PublicRfqQuoteDto,
  ): Promise<{ ok: true }> {
    const invite = await this.resolve(token);

    await this.rfqs.recordQuoteCore(
      invite.rfq_id,
      { ...dto, supplier_id: invite.supplier_id },
      null,
    );
    await this.db
      .getConnection()('pur_rfq_suppliers')
      .withSchema(APP)
      .where({ rfq_id: invite.rfq_id, supplier_id: invite.supplier_id })
      .update({ responded_at: new Date(), email_status: 'responded' });

    return { ok: true };
  }
}
