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
import { NotificationsService } from '../../notifications/notifications.service';
import { PurchaseSettingsService } from '../common/purchase-settings.service';

import type { PublicRfqQuoteDto } from './dto/public-rfq-quote.dto';
import { RfqsRepository } from './rfqs.repository';
import { RFQ_LANGUAGES } from './dto/send-rfq.dto';
import { RfqsService } from './rfqs.service';
import type { RfqView } from './rfqs.types';

const APP = 'app';

export function hashRfqToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface InviteRow {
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
    private readonly notifications: NotificationsService,
  ) {}

  /* emails every invited supplier of a sent RFQ; failures are recorded, never thrown */
  async sendAll(rfqId: string, language?: string): Promise<void> {
    const rows = await this.invites(rfqId);

    for (const row of rows) {
      await this.sendOne(rfqId, row.supplier_id, language);
    }
  }

  async resend(
    rfqId: string,
    supplierId: string,
    scope: DataScope,
    language?: string,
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

    await this.sendOne(rfqId, supplierId, language);

    return this.rfqs.get(rfqId, scope);
  }

  /* B28: the asked language, else the restaurant's first menu language, else English */
  private async mailLanguage(asked: string | undefined): Promise<string> {
    if (asked) return asked;

    const profile = await this.db
      .getConnection()('restaurant_profile')
      .withSchema(APP)
      .select<{ menu_languages: string[] | null }[]>('menu_languages')
      .first();
    const first = profile?.menu_languages?.[0];

    return first && (RFQ_LANGUAGES as readonly string[]).includes(first)
      ? first
      : 'en';
  }

  private async sendOne(
    rfqId: string,
    supplierId: string,
    askedLanguage?: string,
  ): Promise<void> {
    const language = await this.mailLanguage(askedLanguage);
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
      await table().update({
        email_status: 'failed',
        email_to: null,
        email_error: 'SUPPLIER_EMAIL_MISSING',
      });

      return;
    }

    const token = randomBytes(32).toString('base64url');
    const expires = new Date(
      Date.now() + settings.rfq_link_valid_days * 86_400_000,
    );
    const base = this.rfqBaseUrl();

    if (!base) {
      this.logger.warn('RFQ_BASE_URL is not configured; RFQ email skipped.');
      await table().update({
        email_status: 'failed',
        email_to: target.email,
        email_error: 'RFQ_BASE_URL_NOT_CONFIGURED',
      });

      return;
    }

    try {
      await this.mail.sendRfqInvitation(target.email, {
        rfqNumber: rfq.rfq_number,
        supplierName: target.name,
        link: `${base}/${token}`,
        deadline: rfq.deadline,
        expiresOn: expires.toISOString().slice(0, 10),
        language,
      });
      await table().update({
        token_hash: hashRfqToken(token),
        token_expires_at: expires,
        language,
        email_to: target.email,
        email_status: 'sent',
        sent_at: new Date(),
        viewed_at: null,
        responded_at: null,
        email_error: null,
      });
    } catch (error) {
      this.logger.error(
        `RFQ ${rfq.rfq_number} email to ${target.email} failed: ` +
          (error instanceof Error ? error.message : String(error)),
      );
      await table().update({
        email_status: 'failed',
        email_to: target.email,
        email_error: this.errorCode(error),
      });
    }
  }

  /*
   * Link prefix of the public RFQ page. RFQ_BASE_URL is the address of the
   * restaurant app (e.g. http://192.168.1.126:8080/apps/restaurant); the
   * link becomes <RFQ_BASE_URL>/public/rfq-responses/<token>. The old
   * FRONTEND_RFQ_BASE_URL (already the full prefix) still works.
   */
  private rfqBaseUrl(): string {
    const app = (this.config.get<string>('RFQ_BASE_URL') ?? '')
      .trim()
      .replace(/\/+$/, '');

    if (app) {
      return `${app}/public/rfq-responses`;
    }

    return (this.config.get<string>('FRONTEND_RFQ_BASE_URL') ?? '')
      .trim()
      .replace(/\/+$/, '');
  }

  private errorCode(error: unknown): string {
    const response = (
      error as { getResponse?: () => unknown } | undefined
    )?.getResponse?.();
    const code = (response as { code?: string } | undefined)?.code;

    return (code ?? 'EMAIL_DELIVERY_FAILED').slice(0, 100);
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

  /* the invitation behind a link token (valid, not expired) */
  inviteOf(token: string): Promise<InviteRow> {
    return this.resolve(token);
  }

  /*
   * Tells the creator of the RFQ that a supplier answered or attached a
   * file. A notification problem never breaks the supplier's action.
   */
  async notifyOwner(
    rfqId: string,
    supplierName: string,
    event: 'supplier_replied' | 'supplier_file_uploaded',
  ): Promise<void> {
    const rfq = await this.db
      .getConnection()('pur_rfqs')
      .withSchema(APP)
      .select('rfq_number', 'status', 'branch_id', 'created_by')
      .where({ id: rfqId })
      .first<
        | {
            rfq_number: string;
            status: string;
            branch_id: string;
            created_by: string | null;
          }
        | undefined
      >();

    if (!rfq?.created_by) return;

    await this.notifications.notifySafe({
      type: 'pur.document_status',
      params: {
        document_type: 'rfq',
        number: rfq.rfq_number,
        event,
        status: rfq.status,
        note: null,
        supplier_name: supplierName,
      },
      entity: { kind: 'pur_rfq', id: rfqId, label: rfq.rfq_number },
      branchId: rfq.branch_id,
      actorUserId: null,
      recipients: { userIds: [rfq.created_by] },
    });
  }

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

    if (
      invite.email_status === 'sent' ||
      invite.email_status === 'no_response'
    ) {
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
    const attachments = await knex('pur_rfq_attachments')
      .withSchema(APP)
      .select('id', 'file_name', 'size_bytes', 'content_type', 'uploaded_at')
      .where({ rfq_id: invite.rfq_id, supplier_id: invite.supplier_id })
      .orderBy('uploaded_at', 'asc');
    const profile = await knex('restaurant_profile')
      .withSchema(APP)
      .select('name')
      .first<{ name: string } | undefined>();

    const stored = await knex('pur_rfq_suppliers')
      .withSchema(APP)
      .where({ rfq_id: invite.rfq_id, supplier_id: invite.supplier_id })
      .select<{ language: string | null }[]>('language')
      .first();

    return {
      language: stored?.language ?? null,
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
      my_attachments: attachments,
      my_quote: mine
        ? {
            quote_mode: mine.quote_mode,
            total_amount: mine.total_amount,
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
    await this.notifyOwner(
      invite.rfq_id,
      invite.supplier_name,
      'supplier_replied',
    );

    return { ok: true };
  }
}
