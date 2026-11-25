import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import type { Page, TemplateRow } from '../common/mkt-types';
import {
  renderTemplate,
  smsSegments,
  unknownVariables,
} from '../common/mkt-util';
import type {
  CreateTemplateDto,
  ListTemplatesQueryDto,
  TemplatePreviewDto,
  UpdateTemplateDto,
} from '../dto/marketing.dto';
import { APP } from '../marketing.constants';
import type { MessageLocale } from '../marketing.constants';

@Injectable()
export class TemplatesService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* every variable used must be a known one (FR-MKT-002) */
  private validateText(texts: (string | undefined | null)[]): void {
    const bad = new Set<string>();

    for (const t of texts) {
      if (t) unknownVariables(t).forEach((v) => bad.add(v));
    }

    if (bad.size > 0) {
      throw new UnprocessableEntityException({
        code: 'MKT_TEMPLATE_UNKNOWN_VARIABLE',
        message: `Unknown template variable(s): ${[...bad].join(', ')}.`,
      });
    }
  }

  async list(query: ListTemplatesQueryDto): Promise<Page<TemplateRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const base = (): Knex.QueryBuilder => {
      const q = this.db()('mkt_templates').withSchema(APP);

      if (query.channel) q.where({ channel: query.channel });
      if (query.is_active !== undefined)
        q.where({ is_active: query.is_active === 'true' });

      return q;
    };
    const [{ count }] = await base().count<{ count: string }[]>('id as count');
    const items = await base()
      .select<TemplateRow[]>('*')
      .orderBy('name', 'asc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  async get(id: string): Promise<TemplateRow> {
    const row = await this.db()('mkt_templates')
      .withSchema(APP)
      .where({ id })
      .select<TemplateRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'MKT_TEMPLATE_NOT_FOUND',
        message: 'Template was not found.',
      });
    }

    return row;
  }

  async create(
    dto: CreateTemplateDto,
    user: AuthenticatedUserContext,
  ): Promise<TemplateRow> {
    if (!dto.body_ar && !dto.body_en) {
      throw new UnprocessableEntityException({
        code: 'MKT_TEMPLATE_BODY_REQUIRED',
        message: 'Provide an Arabic or an English body.',
      });
    }

    this.validateText([
      dto.subject_ar,
      dto.subject_en,
      dto.body_ar,
      dto.body_en,
    ]);

    const clash = await this.db()('mkt_templates')
      .withSchema(APP)
      .where({ code: dto.code })
      .select<{ id: string }[]>('id')
      .first();

    if (clash) {
      throw new ConflictException({
        code: 'MKT_TEMPLATE_CODE_EXISTS',
        message: 'A template with this code already exists.',
      });
    }

    const [row] = await this.db()('mkt_templates')
      .withSchema(APP)
      .insert({
        code: dto.code,
        name: dto.name,
        channel: dto.channel,
        message_class: dto.message_class ?? 'marketing',
        subject_ar: dto.subject_ar ?? null,
        subject_en: dto.subject_en ?? null,
        body_ar: dto.body_ar ?? null,
        body_en: dto.body_en ?? null,
        created_by: user.claims.sub,
      })
      .returning<TemplateRow[]>('*');

    return row;
  }

  /*
   * Editing bumps the version. Messages already built keep the text they
   * were rendered with; messages not yet delivered use the new text.
   */
  async update(
    id: string,
    dto: UpdateTemplateDto,
    user: AuthenticatedUserContext,
  ): Promise<TemplateRow> {
    const before = await this.get(id);
    const next = {
      subject_ar: dto.subject_ar ?? before.subject_ar,
      subject_en: dto.subject_en ?? before.subject_en,
      body_ar: dto.body_ar ?? before.body_ar,
      body_en: dto.body_en ?? before.body_en,
    };

    this.validateText([
      next.subject_ar,
      next.subject_en,
      next.body_ar,
      next.body_en,
    ]);

    const patch: Record<string, unknown> = {
      updated_at: this.db().fn.now(),
      updated_by: user.claims.sub,
    };

    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.is_active !== undefined) patch.is_active = dto.is_active;
    if (dto.subject_ar !== undefined) patch.subject_ar = dto.subject_ar;
    if (dto.subject_en !== undefined) patch.subject_en = dto.subject_en;
    if (dto.body_ar !== undefined) patch.body_ar = dto.body_ar;
    if (dto.body_en !== undefined) patch.body_en = dto.body_en;

    const textChanged =
      dto.subject_ar !== undefined ||
      dto.subject_en !== undefined ||
      dto.body_ar !== undefined ||
      dto.body_en !== undefined;

    if (textChanged) patch.version = this.db().raw('version + 1');

    await this.db()('mkt_templates')
      .withSchema(APP)
      .where({ id })
      .update(patch);

    return this.get(id);
  }

  /* picks the body for a locale, falling back to the other language */
  pick(
    template: TemplateRow,
    locale: MessageLocale,
  ): { subject: string | null; body: string } {
    const body =
      (locale === 'ar' ? template.body_ar : template.body_en) ??
      template.body_ar ??
      template.body_en ??
      '';
    const subject =
      (locale === 'ar' ? template.subject_ar : template.subject_en) ??
      template.subject_ar ??
      template.subject_en;

    return { subject, body };
  }

  render(
    template: TemplateRow,
    locale: MessageLocale,
    vars: Record<string, string>,
  ): { subject: string | null; body: string } {
    const picked = this.pick(template, locale);

    return {
      subject: picked.subject ? renderTemplate(picked.subject, vars) : null,
      body: renderTemplate(picked.body, vars),
    };
  }

  /* every non-empty body of a marketing template must carry the opt-out */
  hasOptOut(template: TemplateRow): boolean {
    if (template.message_class === 'transactional') return true;
    if (template.channel === 'push') return true;

    const bodies = [template.body_ar, template.body_en].filter(
      (b): b is string => !!b,
    );

    return bodies.every((b) => /\{\{\s*unsubscribe_url\s*\}\}/.test(b));
  }

  async preview(id: string, dto: TemplatePreviewDto) {
    const template = await this.get(id);
    const locale = dto.locale ?? 'ar';
    const picked = this.pick(template, locale);
    const vars: Record<string, string> = {
      customer_name: dto.customer_name ?? 'Sample Customer',
      first_name: (dto.customer_name ?? 'Sample').split(' ')[0],
      restaurant_name: 'Restaurant',
      coupon_code: dto.coupon_code ?? 'SAMPLE10',
      unsubscribe_url: 'https://example.invalid/unsubscribe/sample',
      link_url: 'https://example.invalid/c/sample',
      occasion_label: '',
    };
    const body = renderTemplate(picked.body, vars);
    const sms = template.channel === 'sms' ? smsSegments(body) : null;

    return {
      template_id: id,
      locale,
      subject: picked.subject ? renderTemplate(picked.subject, vars) : null,
      body,
      opt_out_present: this.hasOptOut(template),
      sms,
    };
  }
}
