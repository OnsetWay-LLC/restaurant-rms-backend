import { TaxFilingService } from './tax-filing.service';
import { emptyFacts } from './tax-facts.service';
import { GENERIC_VAT_TEMPLATE, JO_GST_TEMPLATE } from './tax-template.defaults';
import { TaxTemplatesService } from './tax-templates.service';
import type { TemplateBodyDto } from './dto/tax-template.dto';
import type { TemplateDef } from './tax-engine.types';

/* the template and filing services with fake repositories (no database) */

const user = { claims: { sub: 'u1' } } as never;

function body(
  def: TemplateDef,
  over: Partial<TemplateBodyDto> = {},
): TemplateBodyDto & { code: string } {
  return {
    code: 'MY_VAT',
    regime_code: null,
    country_code: def.country_code,
    tax_kind: def.tax_kind,
    name_ar: 'ن',
    name_en: 'n',
    official_form_code: null,
    period_months: def.period_months,
    due_date_rule: def.due_date_rule as unknown as Record<string, unknown>,
    penalty_rule: null,
    net_payable_expr: def.net_payable_expr,
    carry_box: def.carry_box,
    checks: [],
    sources: [],
    notes: null,
    boxes: def.boxes.map((b) => ({
      ...b,
      value: b.value as never,
      tax: b.tax as never,
    })),
    ...over,
  };
}

function templates(saved: {
  header?: Record<string, unknown>;
  boxes?: Record<string, unknown>[];
}): TaxTemplatesService {
  const repo = {
    templateExists: () => Promise.resolve(false),
    findRegimeByCode: () => Promise.resolve(undefined),
    transaction: (fn: (t: unknown) => unknown) => Promise.resolve(fn({})),
    insertTemplate: (
      _t: unknown,
      header: Record<string, unknown>,
      boxes: (id: string) => Record<string, unknown>[],
    ) => {
      saved.header = header;
      saved.boxes = boxes('new-id');

      return Promise.resolve('new-id');
    },
    findTemplate: () => Promise.resolve(undefined),
  };
  const access = { isRestaurantWide: () => true };

  return new TaxTemplatesService(
    repo as never,
    {} as never,
    access as never,
    {} as never,
  );
}

describe('TaxTemplatesService', () => {
  it('saves a valid generic template as a draft version 1', async () => {
    const saved: {
      header?: Record<string, unknown>;
      boxes?: Record<string, unknown>[];
    } = {};
    const svc = templates(saved);
    const original = svc.create.bind(svc);

    /* get() reads the row back; the fake has none, so only check what was written */
    await original(body(GENERIC_VAT_TEMPLATE) as never, user).catch(
      () => undefined,
    );

    expect(saved.header?.code).toBe('MY_VAT');
    expect(saved.header?.version).toBe(1);
    expect(saved.header?.status).toBe('draft');
    expect(saved.header?.is_system).toBe(false);
    expect(saved.boxes?.length).toBe(GENERIC_VAT_TEMPLATE.boxes.length);
  });

  it('refuses a template with a bad formula and says which box', async () => {
    const saved: { header?: Record<string, unknown> } = {};
    const svc = templates(saved);
    const broken = body(GENERIC_VAT_TEMPLATE, {
      net_payable_expr: 'V("99") +',
    });
    let code = '';
    let issues: { code: string }[] = [];

    try {
      await svc.create(broken, user);
    } catch (error) {
      const res =
        (error as { response?: { code?: string; issues?: { code: string }[] } })
          .response ?? {};

      code = res.code ?? '';
      issues = res.issues ?? [];
    }

    expect(code).toBe('TEMPLATE_INVALID');
    expect(issues.length).toBeGreaterThan(0);
    expect(saved.header).toBeUndefined();
  });

  it('refuses an unknown data source and a duplicate box key', async () => {
    const svc = templates({});
    const def = JSON.parse(JSON.stringify(GENERIC_VAT_TEMPLATE)) as TemplateDef;

    def.boxes.push({ ...def.boxes[0] });
    def.boxes[1] = {
      ...def.boxes[1],
      value: { kind: 'data', source: 'sales.nothing' as never },
    };

    let codes: string[] = [];

    try {
      await svc.create(body(def), user);
    } catch (error) {
      codes = (
        (error as { response?: { issues?: { code: string }[] } }).response
          ?.issues ?? []
      ).map((i) => i.code);
    }

    expect(codes).toContain('DUPLICATE_BOX');
    expect(codes).toContain('UNKNOWN_SOURCE');
  });

  it('requires restaurant-wide access to change templates', async () => {
    const svc = new TaxTemplatesService(
      {} as never,
      {} as never,
      { isRestaurantWide: () => false } as never,
      {} as never,
    );
    let code = '';

    try {
      await svc.create(body(GENERIC_VAT_TEMPLATE), user);
    } catch (error) {
      code = (error as { response?: { code?: string } }).response?.code ?? '';
    }

    expect(code).toBe('SCOPE_OUT_OF_BOUNDS');
  });

  it('tests the formulas on invented facts without touching the books', async () => {
    const repo = {
      findTemplate: () =>
        Promise.resolve({
          id: 't1',
          regime_id: null,
          ...rowOf(GENERIC_VAT_TEMPLATE),
        }),
      boxesOf: () => Promise.resolve(boxRowsOf(GENERIC_VAT_TEMPLATE)),
      regimeCodes: () => Promise.resolve(new Map()),
    };
    const svc = new TaxTemplatesService(
      repo as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const facts = emptyFacts('2026-01-01', '2026-03-31');

    facts.sales.lines = [
      {
        document_type: 'pos_invoice',
        document_id: 'a',
        tax_group_code: 'STD',
        treatment: 'standard',
        report_class: 'standard',
        rate: '16.0000',
        net: '1000',
        base: '1000',
        tax: '160',
        item_id: null,
        quantity: null,
      },
    ];
    facts.sales.documents = 1;
    facts.sales.gl_net_sales = '1000';
    facts.sales.gl_output_tax = '160';
    facts.gl.output_tax = '160';

    const out = await svc.preview(
      't1',
      { from: '2026-01-01', to: '2026-03-31', sample_facts: facts as never },
      user,
    );

    expect(out.mode).toBe('sample');
    expect(out.facts.sales_lines).toBe(1);
    expect(Number(out.result.net_payable)).toBe(160);
  });

  it('rejects sample facts with unknown keys', async () => {
    const repo = {
      findTemplate: () =>
        Promise.resolve({
          id: 't1',
          regime_id: null,
          ...rowOf(GENERIC_VAT_TEMPLATE),
        }),
      boxesOf: () => Promise.resolve(boxRowsOf(GENERIC_VAT_TEMPLATE)),
      regimeCodes: () => Promise.resolve(new Map()),
    };
    const svc = new TaxTemplatesService(
      repo as never,
      {} as never,
      {} as never,
      {} as never,
    );
    let code = '';

    try {
      await svc.preview(
        't1',
        { from: '2026-01-01', to: '2026-03-31', sample_facts: { bogus: 1 } },
        user,
      );
    } catch (error) {
      code = (error as { response?: { code?: string } }).response?.code ?? '';
    }

    expect(code).toBe('SAMPLE_FACTS_INVALID');
  });
});

function rowOf(def: TemplateDef): Record<string, unknown> {
  return {
    code: def.code,
    version: def.version,
    status: 'draft',
    country_code: def.country_code,
    tax_kind: def.tax_kind,
    name_ar: def.name_ar,
    name_en: def.name_en,
    official_form_code: def.official_form_code,
    period_months: def.period_months,
    due_date_rule: def.due_date_rule,
    penalty_rule: def.penalty_rule,
    net_payable_expr: def.net_payable_expr,
    carry_box: def.carry_box,
    checks: def.checks,
    sources: def.sources,
    notes: def.notes,
    is_system: false,
  };
}

function boxRowsOf(def: TemplateDef): Record<string, unknown>[] {
  return def.boxes.map((b) => ({
    id: b.key,
    template_id: 't1',
    key: b.key,
    section: b.section,
    sort_order: b.sort_order,
    label_ar: b.label_ar,
    label_en: b.label_en,
    memo: b.memo,
    official_no: b.official_no,
    official_ref: b.official_ref,
    verification: b.verification,
    value_spec: b.value,
    tax_spec: b.tax,
    manual_group: b.manual_group,
    help_ar: b.help_ar,
    help_en: b.help_en,
  }));
}

describe('TaxFilingService', () => {
  function filing(rows: Record<string, unknown>[]): TaxFilingService {
    const repo = {
      taxPeriodSetting: () =>
        Promise.resolve({ months: 2, start: '2025-12-01' }),
    };
    const returnsRepo = { list: () => Promise.resolve(rows) };
    const tpl = { activeByCode: () => Promise.resolve(JO_GST_TEMPLATE) };
    const access = { assertRead: () => Promise.resolve() };
    const books = { motherBranchId: () => Promise.resolve('book') };

    return new TaxFilingService(
      repo as never,
      returnsRepo as never,
      {} as never,
      tpl as never,
      {} as never,
      {} as never,
      access as never,
      books as never,
    );
  }

  it('lists the periods of the year on the owner anchor with due dates and states', async () => {
    const svc = filing([
      {
        id: 'r1',
        status: 'approved',
        period_from: '2026-02-01',
        period_to: '2026-03-31',
        snapshot: { net_payable: '100' },
        filing_reference: 'ACK1',
        paid_amount: '100',
      },
      {
        id: 'r2',
        status: 'draft',
        period_from: '2026-04-01',
        period_to: '2026-05-31',
        snapshot: null,
        filing_reference: null,
        paid_amount: null,
      },
    ]);
    const cal = await svc.calendar(
      { year: 2026, template_code: 'JO_GST' },
      user,
    );

    expect(cal.period_months).toBe(2);
    expect(cal.anchored_on).toBe('2025-12-01');
    expect(cal.periods).toHaveLength(7);
    expect(cal.periods[0].from).toBe('2025-12-01');
    expect(cal.periods[1].from).toBe('2026-02-01');
    expect(cal.periods[1].due_date).toBe('2026-04-30');
    expect(cal.periods[1].state).toBe('paid');
    expect(cal.periods[2].state).toBe('draft');
    expect(cal.periods[3].state).toBe('not_started');
  });

  it('diffs two returns box by box', async () => {
    const detail = (net: string, vatTax: string) => ({
      computed: {
        net_payable: net,
        boxes: [
          {
            key: '1',
            label: 'x',
            label_en: 'Output',
            label_ar: 'م',
            tax: { amount: vatTax, source: 'ledger' },
          },
          {
            key: '2',
            label: 'y',
            value: { amount: '5.0000', source: 'manual' },
          },
        ],
      },
    });
    const returns = {
      get: (id: string) =>
        Promise.resolve(
          id === 'new'
            ? detail('120.0000', '120.0000')
            : detail('100.0000', '100.0000'),
        ),
    };
    const returnsRepo = {
      findById: () =>
        Promise.resolve({
          id: 'new',
          amends_id: 'old',
          book_branch_id: 'book',
        }),
    };
    const svc = new TaxFilingService(
      {} as never,
      returnsRepo as never,
      returns as never,
      {} as never,
      {} as never,
      {} as never,
      { assertRead: () => Promise.resolve() } as never,
      {} as never,
    );
    const out = await svc.diff('new', undefined, user);

    expect(out.against_id).toBe('old');
    expect(out.changes).toHaveLength(1);
    expect(out.changes[0].box).toBe('1');
    expect(out.changes[0].delta).toBe('20.0000');
    expect(out.net_payable.delta).toBe('20.0000');
  });
});
