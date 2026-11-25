import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';
import { isValidDate } from '../fiscal/fiscal-calendar';

import type {
  AssignTemplateDto,
  AvailableTemplatesQueryDto,
  CloneTemplateDto,
  CreateTemplateDto,
  ListRegimesQueryDto,
  ListTemplatesQueryDto,
  PreviewTemplateDto,
  RegimeDto,
  RegimeRateDto,
  TemplateBodyDto,
  UpdateRegimeDto,
} from './dto/tax-template.dto';
import { evaluateReturn } from './tax-engine';
import { TaxEngineRepository } from './tax-engine.repository';
import type {
  AssignmentRow,
  RegimeRateRow,
  RegimeRow,
} from './tax-engine.repository';
import type {
  BoxDef,
  CellSpec,
  CheckDef,
  DueDateRule,
  EngineResult,
  PenaltyRule,
  ReturnFacts,
  TemplateDef,
} from './tax-engine.types';
import { ExpressionError, FUNCTION_NAMES } from './tax-expression';
import { SOURCE_CATALOG } from './tax-source-catalog';
import type { SourceInfo } from './tax-source-catalog';
import { boxRows, templateRow } from './tax-template.installer';
import { rowToDef } from './tax-template.mapper';
import type { TemplateRow } from './tax-template.mapper';
import { hasErrors, validateTemplate } from './tax-template-validator';
import type { TemplateIssue } from './tax-template-validator';
import { emptyFacts, TaxFactsService } from './tax-facts.service';

export const TEMPLATE_VIEW = 'acc.tax-template.view';
export const TEMPLATE_MANAGE = 'acc.tax-template.manage';
const RETURN_VIEW = 'acc.trial-balance.view';

const SAMPLE_KEYS = new Set([
  'period',
  'configured_rates',
  'sales',
  'purchases',
  'customs',
  'special',
  'adjustments',
  'prior',
  'gl',
]);

export interface TemplateSummary {
  id: string;
  code: string;
  version: number;
  status: string;
  country_code: string;
  tax_kind: string;
  name_ar: string;
  name_en: string;
  official_form_code: string | null;
  period_months: number | null;
  is_system: boolean;
  boxes: number;
  activated_at: Date | null;
  updated_at: Date | null;
}

export interface TemplateView {
  template: TemplateDef;
  issues: TemplateIssue[];
}

export interface RegimeView extends RegimeRow {
  rates: RegimeRateRow[];
}

export interface PreviewView {
  mode: 'books' | 'sample';
  template: {
    id: string | null;
    code: string;
    version: number;
    status: string;
  };
  issues: TemplateIssue[];
  result: EngineResult;
  facts: {
    period: { from: string; to: string };
    sales_lines: number;
    purchase_lines: number;
    customs_lines: number;
    special_lines: number;
    adjustments: number;
  };
}

export interface AvailableTemplate {
  code: string;
  version: number;
  name_ar: string;
  name_en: string;
  country_code: string;
  tax_kind: string;
  official_form_code: string | null;
  period_months: number | null;
  /* branch: assigned to this branch; country: to its country; default: no assignment exists, shown by the country of the template */
  via: 'branch' | 'country' | 'default';
}

function bad(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): UnprocessableEntityException {
  return new UnprocessableEntityException({ code, message, ...extra });
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function optString(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;

  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return String(value);
  }

  return null;
}

@Injectable()
export class TaxTemplatesService {
  constructor(
    private readonly repository: TaxEngineRepository,
    private readonly facts: TaxFactsService,
    private readonly access: BookAccessService,
    private readonly booksService: BooksService,
  ) {}

  /* ------------------------------ catalog ----------------------------- */

  catalog(): {
    data_sources: SourceInfo[];
    functions: readonly string[];
    cell_kinds: string[];
    return_classes: string[];
    due_date_rules: DueDateRule['type'][];
  } {
    return {
      data_sources: SOURCE_CATALOG,
      functions: FUNCTION_NAMES,
      cell_kinds: ['data', 'formula', 'manual', 'prior', 'constant'],
      return_classes: [
        'standard',
        'zero_rated',
        'export',
        'non_taxable',
        'exempt',
      ],
      due_date_rules: [
        'end_of_month_after',
        'days_after_period_end',
        'months_after_same_day',
      ],
    };
  }

  /* ------------------------------ regimes ----------------------------- */

  async listRegimes(query: ListRegimesQueryDto): Promise<RegimeView[]> {
    const regimes = await this.repository.listRegimes(query);
    const out: RegimeView[] = [];

    for (const regime of regimes)
      out.push({ ...regime, rates: await this.repository.ratesOf(regime.id) });

    return out;
  }

  async getRegime(id: string): Promise<RegimeView> {
    const regime = await this.mustRegime(id);

    return { ...regime, rates: await this.repository.ratesOf(id) };
  }

  async createRegime(
    dto: RegimeDto,
    user: AuthenticatedUserContext,
  ): Promise<RegimeView> {
    this.assertManage(user);

    if (await this.repository.findRegimeByCode(dto.code)) {
      throw new ConflictException({
        code: 'REGIME_CODE_EXISTS',
        message: 'A regime with this code already exists.',
      });
    }

    const row = await this.repository.transaction((trx) =>
      this.repository.insertRegime(trx, {
        ...dto,
        is_system: false,
        created_by: user.claims.sub,
      }),
    );

    return this.getRegime(row.id);
  }

  async updateRegime(
    id: string,
    dto: UpdateRegimeDto,
    user: AuthenticatedUserContext,
  ): Promise<RegimeView> {
    this.assertManage(user);
    await this.mustRegime(id);
    await this.repository.transaction((trx) =>
      this.repository.updateRegime(trx, id, {
        ...dto,
        updated_by: user.claims.sub,
      }),
    );

    return this.getRegime(id);
  }

  async addRate(
    id: string,
    dto: RegimeRateDto,
    user: AuthenticatedUserContext,
  ): Promise<RegimeView> {
    this.assertManage(user);
    await this.mustRegime(id);

    if (
      !isValidDate(dto.effective_from) ||
      (dto.effective_to && !isValidDate(dto.effective_to))
    ) {
      throw bad('INVALID_DATE', 'Rate dates must be real dates.');
    }

    if (dto.effective_to && dto.effective_to < dto.effective_from) {
      throw bad('INVALID_DATE_RANGE', 'effective_to is before effective_from.');
    }

    if (Number(dto.rate_value) > 100)
      throw bad('INVALID_RATE', 'A rate is a percent between 0 and 100.');

    await this.repository.transaction(async (trx) => {
      const existing = (await this.repository.ratesOf(id, trx)).filter(
        (r) => r.code === dto.code,
      );

      if (
        existing.some(
          (r) => String(r.effective_from).slice(0, 10) === dto.effective_from,
        )
      ) {
        throw new ConflictException({
          code: 'RATE_ALREADY_EXISTS',
          message: 'This rate code already has a rate starting on that date.',
        });
      }

      /* the previous open-ended rate of the code ends the day before */
      if (!dto.effective_to)
        await this.repository.closeOpenRate(
          trx,
          id,
          dto.code,
          dto.effective_from,
        );

      await this.repository.insertRate(trx, {
        regime_id: id,
        code: dto.code,
        name_ar: dto.name_ar,
        name_en: dto.name_en,
        treatment: dto.treatment,
        rate_value: dto.rate_value,
        effective_from: dto.effective_from,
        effective_to: dto.effective_to ?? null,
        source: dto.source ?? null,
        created_by: user.claims.sub,
      });
    });

    return this.getRegime(id);
  }

  async cancelRate(
    id: string,
    rateId: string,
    user: AuthenticatedUserContext,
  ): Promise<RegimeView> {
    this.assertManage(user);

    const rate = await this.repository.findRate(rateId);

    if (!rate || rate.regime_id !== id || rate.cancelled_at) {
      throw new NotFoundException({
        code: 'RATE_NOT_FOUND',
        message: 'Rate was not found.',
      });
    }

    await this.repository.transaction((trx) =>
      this.repository.cancelRate(trx, rateId),
    );

    return this.getRegime(id);
  }

  /* ------------------------------ templates --------------------------- */

  async list(query: ListTemplatesQueryDto): Promise<TemplateSummary[]> {
    const rows = await this.repository.listTemplates(query);
    const out: TemplateSummary[] = [];

    for (const row of rows) {
      const boxes = await this.repository.boxesOf(row.id);

      out.push({
        id: row.id,
        code: row.code,
        version: row.version,
        status: row.status,
        country_code: row.country_code,
        tax_kind: row.tax_kind,
        name_ar: row.name_ar,
        name_en: row.name_en,
        official_form_code: row.official_form_code,
        period_months: row.period_months,
        is_system: row.is_system,
        boxes: boxes.length,
        activated_at: row.activated_at,
        updated_at: row.updated_at,
      });
    }

    return out;
  }

  async get(id: string): Promise<TemplateView> {
    const def = await this.defById(id);

    return { template: def, issues: validateTemplate(def) };
  }

  /* the definition of a template by id (used by the return service as well) */
  async defById(id: string): Promise<TemplateDef> {
    const row = await this.repository.findTemplate(id);

    if (!row)
      throw new NotFoundException({
        code: 'TEMPLATE_NOT_FOUND',
        message: 'Template was not found.',
      });

    return this.defOf(row);
  }

  /* the active template of a code */
  async activeByCode(code: string): Promise<TemplateDef> {
    const row = await this.repository.activeTemplate(code);

    if (!row) {
      throw new NotFoundException({
        code: 'TEMPLATE_NOT_ACTIVE',
        message: `No active tax return template has the code ${code}.`,
      });
    }

    return this.defOf(row);
  }

  async create(
    dto: CreateTemplateDto,
    user: AuthenticatedUserContext,
  ): Promise<TemplateView> {
    this.assertManage(user);

    if (await this.repository.templateExists(dto.code)) {
      throw new ConflictException({
        code: 'TEMPLATE_CODE_EXISTS',
        message:
          'A template with this code exists; clone it to start a new version.',
      });
    }

    const def = this.bodyToDef(dto, dto.code, 1);
    const id = await this.saveNew(def, user.claims.sub, null);

    return this.get(id);
  }

  async update(
    id: string,
    dto: TemplateBodyDto,
    user: AuthenticatedUserContext,
  ): Promise<TemplateView> {
    this.assertManage(user);

    const row = await this.mustRow(id);

    if (row.status !== 'draft') {
      throw new ConflictException({
        code: 'TEMPLATE_NOT_DRAFT',
        message:
          'Only a draft template can be edited; clone it to change an active one.',
      });
    }

    const def = this.bodyToDef(dto, row.code, row.version);

    this.assertValid(def);

    await this.repository.transaction(async (trx) => {
      const locked = await this.repository.lockTemplate(trx, id);

      if (!locked || locked.status !== 'draft') {
        throw new ConflictException({
          code: 'TEMPLATE_NOT_DRAFT',
          message: 'The template is no longer a draft.',
        });
      }

      const regimeId = await this.regimeIdOf(def.regime_code);
      const header = templateRow(def, regimeId);

      /* identity and origin of a draft never change by editing it */
      delete header.code;
      delete header.version;
      delete header.status;
      delete header.is_system;
      await this.repository.replaceTemplate(
        trx,
        id,
        header,
        boxRows(id, def),
        user.claims.sub,
      );
    });

    return this.get(id);
  }

  async remove(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<{ deleted: true }> {
    this.assertManage(user);

    const row = await this.mustRow(id);

    if (row.status !== 'draft') {
      throw new ConflictException({
        code: 'TEMPLATE_NOT_DRAFT',
        message: 'Only a draft template can be deleted; archive an active one.',
      });
    }

    if ((await this.repository.returnsUsingTemplate(id)) > 0) {
      throw new ConflictException({
        code: 'TEMPLATE_IN_USE',
        message: 'Returns were prepared with this template.',
      });
    }

    await this.repository.transaction((trx) =>
      this.repository.deleteTemplate(trx, id),
    );

    return { deleted: true };
  }

  /* a new draft version of the same code, or a new template (another code / country) */
  async clone(
    id: string,
    dto: CloneTemplateDto,
    user: AuthenticatedUserContext,
  ): Promise<TemplateView> {
    this.assertManage(user);

    const source = await this.defById(id);
    const copy: TemplateDef = JSON.parse(JSON.stringify(source)) as TemplateDef;

    copy.id = null;
    copy.status = 'draft';
    copy.is_system = false;

    if (dto.new_code) {
      if (await this.repository.templateExists(dto.new_code)) {
        throw new ConflictException({
          code: 'TEMPLATE_CODE_EXISTS',
          message: 'A template with this code exists.',
        });
      }

      copy.code = dto.new_code;
      copy.version = 1;
      copy.name_ar = dto.name_ar ?? copy.name_ar;
      copy.name_en = dto.name_en ?? copy.name_en;
      copy.country_code = dto.country_code ?? copy.country_code;
      /* copies are the owner's: nothing in them is the authority's text any more */
      copy.boxes = copy.boxes.map((b): BoxDef => ({
        ...b,
        verification: 'user',
      }));
    } else {
      if (await this.repository.draftOf(source.code)) {
        throw new ConflictException({
          code: 'DRAFT_EXISTS',
          message:
            'This template already has a draft version; edit or delete it first.',
        });
      }

      copy.version = (await this.repository.maxVersion(source.code)) + 1;
    }

    const newId = await this.saveNew(copy, user.claims.sub, id);

    return this.get(newId);
  }

  async validate(
    id: string,
  ): Promise<{ valid: boolean; issues: TemplateIssue[] }> {
    const def = await this.defById(id);
    const issues = validateTemplate(def);

    return { valid: !hasErrors(issues), issues };
  }

  /* checks a template body without saving it */
  validateBody(
    dto: TemplateBodyDto & { code?: string },
  ): Promise<{ valid: boolean; issues: TemplateIssue[] }> {
    const def = this.bodyToDef(dto, dto.code ?? 'DRAFT_CHECK', 1);
    const issues = validateTemplate(def);

    return Promise.resolve({ valid: !hasErrors(issues), issues });
  }

  async activate(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<TemplateView> {
    this.assertManage(user);

    const def = await this.defById(id);

    if (def.status === 'active') return this.get(id);

    if (def.status === 'archived') {
      throw new ConflictException({
        code: 'TEMPLATE_ARCHIVED',
        message: 'An archived template cannot be activated; clone it.',
      });
    }

    this.assertValid(def);

    await this.repository.transaction(async (trx) => {
      const locked = await this.repository.lockTemplate(trx, id);

      if (!locked || locked.status !== 'draft') {
        throw new ConflictException({
          code: 'TEMPLATE_NOT_DRAFT',
          message: 'The template is no longer a draft.',
        });
      }

      const current = await this.repository.activeTemplate(def.code, trx);

      /* the previous version stays readable: returns prepared with it keep their snapshot */
      if (current)
        await this.repository.setTemplateStatus(
          trx,
          current.id,
          'archived',
          user.claims.sub,
        );

      await this.repository.setTemplateStatus(
        trx,
        id,
        'active',
        user.claims.sub,
      );
    });

    return this.get(id);
  }

  async archive(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<TemplateView> {
    this.assertManage(user);

    const row = await this.mustRow(id);

    if (row.status === 'draft') {
      throw new ConflictException({
        code: 'TEMPLATE_IS_DRAFT',
        message: 'Delete a draft instead of archiving it.',
      });
    }

    await this.repository.transaction((trx) =>
      this.repository.setTemplateStatus(trx, id, 'archived', user.claims.sub),
    );

    return this.get(id);
  }

  /*
   * Runs a template on the books of a period (nothing is saved), or on
   * invented facts ("sample_facts") to test the formulas.
   */
  async preview(
    id: string,
    dto: PreviewTemplateDto,
    user: AuthenticatedUserContext,
  ): Promise<PreviewView> {
    const def = await this.defById(id);

    if (!isValidDate(dto.from) || !isValidDate(dto.to) || dto.from > dto.to) {
      throw bad(
        'INVALID_DATE_RANGE',
        'The period must be real dates with from on or before to.',
      );
    }

    const issues = validateTemplate(def);

    if (hasErrors(issues)) {
      throw bad(
        'TEMPLATE_INVALID',
        'The template has errors; fix them before testing it.',
        { issues },
      );
    }

    let facts: ReturnFacts;

    if (dto.sample_facts) {
      const unknown = Object.keys(dto.sample_facts).filter(
        (k) => !SAMPLE_KEYS.has(k),
      );

      if (unknown.length > 0) {
        throw bad(
          'SAMPLE_FACTS_INVALID',
          `Unknown sample facts: ${unknown.join(', ')}.`,
          { allowed: [...SAMPLE_KEYS] },
        );
      }

      facts = {
        ...emptyFacts(dto.from, dto.to),
        ...(dto.sample_facts as unknown as Partial<ReturnFacts>),
        period: { from: dto.from, to: dto.to },
      };
    } else {
      const bookId =
        dto.book_branch_id ?? (await this.booksService.motherBranchId());

      await this.access.assertRead(user, RETURN_VIEW, bookId);
      facts = await this.facts.build(
        def,
        bookId,
        { from: dto.from, to: dto.to, branch_id: dto.branch_id },
        user,
      );
    }

    let result: EngineResult;

    try {
      result = evaluateReturn(def, facts, dto.manual_inputs ?? {});
    } catch (error) {
      if (error instanceof ExpressionError) {
        throw bad('EVALUATION_FAILED', error.message, {
          expression_error: error.code,
        });
      }

      if (dto.sample_facts) {
        throw bad(
          'SAMPLE_FACTS_INVALID',
          'The sample facts do not have the shape of the return facts.',
        );
      }

      throw error;
    }

    return {
      mode: dto.sample_facts ? 'sample' : 'books',
      template: {
        id: def.id,
        code: def.code,
        version: def.version,
        status: def.status,
      },
      issues,
      result,
      facts: {
        period: facts.period,
        sales_lines: facts.sales.lines.length,
        purchase_lines: facts.purchases.length,
        customs_lines: facts.customs.length,
        special_lines: facts.special.length,
        adjustments: facts.adjustments.count,
      },
    };
  }

  /* ------------------------------ assignments ------------------------- */

  listAssignments(): Promise<AssignmentRow[]> {
    return this.repository.listAssignments();
  }

  async assign(
    dto: AssignTemplateDto,
    user: AuthenticatedUserContext,
  ): Promise<AssignmentRow> {
    this.assertManage(user);

    if (!dto.country_code && !dto.branch_id) {
      throw bad(
        'ASSIGNMENT_SCOPE_REQUIRED',
        'Give a country, a branch or both.',
      );
    }

    if (
      !isValidDate(dto.effective_from) ||
      (dto.effective_to && !isValidDate(dto.effective_to))
    ) {
      throw bad('INVALID_DATE', 'Dates must be real dates.');
    }

    if (dto.effective_to && dto.effective_to < dto.effective_from) {
      throw bad('INVALID_DATE_RANGE', 'effective_to is before effective_from.');
    }

    if (!(await this.repository.activeTemplate(dto.template_code))) {
      throw bad(
        'TEMPLATE_NOT_ACTIVE',
        'Only an active template can be assigned.',
      );
    }

    return this.repository.transaction((trx) =>
      this.repository.insertAssignment(trx, {
        template_code: dto.template_code,
        country_code: dto.country_code ?? null,
        branch_id: dto.branch_id ?? null,
        effective_from: dto.effective_from,
        effective_to: dto.effective_to ?? null,
        note: dto.note ?? null,
        created_by: user.claims.sub,
      }),
    );
  }

  async unassign(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<{ cancelled: true }> {
    this.assertManage(user);

    if ((await this.repository.cancelAssignment(id)) === 0) {
      throw new NotFoundException({
        code: 'ASSIGNMENT_NOT_FOUND',
        message: 'Assignment was not found.',
      });
    }

    return { cancelled: true };
  }

  /*
   * The forms a branch files on a date: assigned to the branch, else to
   * its country, else (nothing assigned anywhere for it) every active
   * template of its country.
   */
  async available(
    query: AvailableTemplatesQueryDto,
  ): Promise<AvailableTemplate[]> {
    const on = query.on ?? new Date().toISOString().slice(0, 10);

    if (!isValidDate(on)) throw bad('INVALID_DATE', 'on must be a real date.');

    const country = query.branch_id
      ? await this.repository.branchCountry(query.branch_id)
      : null;
    const assigned = await this.repository.assignedCodes(
      query.branch_id ?? null,
      country,
      on,
    );
    const active = await this.repository.listTemplates({ status: 'active' });
    const byCode = new Map(active.map((t) => [t.code, t]));
    const pick = (
      codes: string[],
      via: AvailableTemplate['via'],
    ): AvailableTemplate[] =>
      codes
        .map((c) => byCode.get(c))
        .filter((t): t is TemplateRow => t !== undefined)
        .map((t) => ({
          code: t.code,
          version: t.version,
          name_ar: t.name_ar,
          name_en: t.name_en,
          country_code: t.country_code,
          tax_kind: t.tax_kind,
          official_form_code: t.official_form_code,
          period_months: t.period_months,
          via,
        }));

    if (assigned.branch.length > 0)
      return pick([...new Set(assigned.branch)], 'branch');
    if (assigned.country.length > 0)
      return pick([...new Set(assigned.country)], 'country');

    return pick(
      active
        .filter(
          (t) =>
            country === null ||
            t.country_code === country ||
            t.country_code === 'ZZ',
        )
        .map((t) => t.code),
      'default',
    );
  }

  /* ------------------------------ helpers ----------------------------- */

  private assertManage(user: AuthenticatedUserContext): void {
    if (!this.access.isRestaurantWide(user, TEMPLATE_MANAGE)) {
      throw new ForbiddenException({
        code: 'SCOPE_OUT_OF_BOUNDS',
        message: 'Managing tax return templates needs restaurant-wide access.',
      });
    }
  }

  private assertValid(def: TemplateDef): void {
    const issues = validateTemplate(def);

    if (hasErrors(issues)) {
      throw bad('TEMPLATE_INVALID', 'The template has errors.', { issues });
    }
  }

  private async mustRow(id: string): Promise<TemplateRow> {
    const row = await this.repository.findTemplate(id);

    if (!row)
      throw new NotFoundException({
        code: 'TEMPLATE_NOT_FOUND',
        message: 'Template was not found.',
      });

    return row;
  }

  private async mustRegime(id: string): Promise<RegimeRow> {
    const regime = await this.repository.findRegime(id);

    if (!regime)
      throw new NotFoundException({
        code: 'REGIME_NOT_FOUND',
        message: 'Regime was not found.',
      });

    return regime;
  }

  private async regimeIdOf(code: string | null): Promise<string | null> {
    if (code === null) return null;

    const regime = await this.repository.findRegimeByCode(code);

    if (!regime)
      throw bad('REGIME_NOT_FOUND', `Regime ${code} does not exist.`);

    return regime.id;
  }

  private async defOf(row: TemplateRow): Promise<TemplateDef> {
    const [boxes, regimes] = await Promise.all([
      this.repository.boxesOf(row.id),
      this.repository.regimeCodes(row.regime_id ? [row.regime_id] : []),
    ]);

    return rowToDef(
      row,
      boxes,
      row.regime_id ? (regimes.get(row.regime_id) ?? null) : null,
    );
  }

  private async saveNew(
    def: TemplateDef,
    actor: string,
    clonedFrom: string | null,
  ): Promise<string> {
    this.assertValid(def);

    const regimeId = await this.regimeIdOf(def.regime_code);

    return this.repository.transaction((trx) =>
      this.repository.insertTemplate(
        trx,
        {
          ...templateRow({ ...def, status: 'draft' }, regimeId),
          cloned_from_id: clonedFrom,
          created_by: actor,
        },
        (newId) => boxRows(newId, def),
      ),
    );
  }

  private bodyToDef(
    dto: TemplateBodyDto,
    code: string,
    version: number,
  ): TemplateDef {
    const penalty = dto.penalty_rule ? asObject(dto.penalty_rule) : null;
    const due = asObject(dto.due_date_rule);

    return {
      id: null,
      code,
      version,
      status: 'draft',
      regime_code: dto.regime_code ?? null,
      country_code: dto.country_code,
      tax_kind: dto.tax_kind,
      name_ar: dto.name_ar,
      name_en: dto.name_en,
      official_form_code: dto.official_form_code ?? null,
      period_months: dto.period_months ?? null,
      due_date_rule: {
        type: due.type as DueDateRule['type'],
        ...(due.months !== undefined ? { months: Number(due.months) } : {}),
        ...(due.days !== undefined ? { days: Number(due.days) } : {}),
      },
      penalty_rule: penalty
        ? ({
            rate_per_week: optString(penalty.rate_per_week) ?? '0',
            max_fraction: optString(penalty.max_fraction),
            source: optString(penalty.source),
          } satisfies PenaltyRule)
        : null,
      net_payable_expr: dto.net_payable_expr,
      carry_box: dto.carry_box ?? null,
      checks: (dto.checks ?? []).map((c): CheckDef => ({
        code: c.code,
        expr: c.expr,
        message_ar: c.message_ar,
        message_en: c.message_en,
        blocking: c.blocking,
      })),
      boxes: dto.boxes.map((b, index): BoxDef => ({
        key: b.key,
        section: b.section,
        sort_order: b.sort_order ?? (index + 1) * 10,
        label_ar: b.label_ar,
        label_en: b.label_en,
        memo: b.memo ?? false,
        official_no: b.official_no ?? null,
        official_ref: b.official_ref ?? null,
        verification: b.verification ?? 'user',
        value: (b.value ?? null) as unknown as CellSpec | null,
        tax: (b.tax ?? null) as unknown as CellSpec | null,
        manual_group: b.manual_group ?? null,
        help_ar: b.help_ar ?? null,
        help_en: b.help_en ?? null,
      })),
      sources: dto.sources ?? [],
      notes: dto.notes ?? null,
      is_system: false,
    };
  }
}
