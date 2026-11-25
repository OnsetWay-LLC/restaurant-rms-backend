import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { FinancialStatementsService } from '../reports/financial-statements.service';
import { OutputTaxLedgerService } from '../tax-ledger/output-tax-ledger.service';
import type { ClassifiedOutputLine } from '../tax-ledger/output-tax-ledger.types';
import { TaxReturnsRepository } from '../tax-returns/tax-returns.repository';

import { TaxEngineRepository } from './tax-engine.repository';
import type { SpecialGroupRate } from './tax-engine.repository';
import type {
  ReturnClass,
  ReturnFacts,
  SalesLineFact,
  SpecialLineFact,
  TemplateDef,
} from './tax-engine.types';

const Z = new Decimal(0);
const fmt = (d: Decimal): string =>
  d.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);

/* the facts of an empty book: used by the preview with sample facts */
export function emptyFacts(from: string, to: string): ReturnFacts {
  return {
    period: { from, to },
    configured_rates: [],
    sales: {
      available: true,
      documents: 0,
      lines: [],
      gl_net_sales: '0',
      gl_output_tax: '0',
    },
    purchases: [],
    customs: [],
    special: [],
    adjustments: { registrant: '0', department: '0', count: 0 },
    prior: null,
    gl: {
      vat_accounts_mapped: true,
      net_sales: '0',
      output_tax: '0',
      input_tax: '0',
      opening_balance: '0',
    },
  };
}

interface UsedSources {
  sales: boolean;
  purchases: boolean;
  customs: boolean;
  special: boolean;
  specialPurchases: boolean;
  specialSales: boolean;
}

function usedSources(def: TemplateDef): UsedSources {
  const codes = new Set<string>();

  for (const box of def.boxes) {
    for (const spec of [box.value, box.tax]) {
      if (spec && spec.kind === 'data' && spec.source) codes.add(spec.source);
    }
  }

  const has = (prefix: string): boolean =>
    [...codes].some((c) => c.startsWith(prefix));
  const specialSales = [...codes].some((c) =>
    [
      'special.sales',
      'special.sales_zero_rated',
      'special.exports',
      'special.sales_exempt',
    ].includes(c),
  );

  return {
    sales: has('sales.') || specialSales,
    purchases: has('purchases.'),
    customs:
      has('imports.') ||
      codes.has('special.imports') ||
      codes.has('special.exempt_purchases_and_imports'),
    special: has('special.'),
    specialPurchases:
      codes.has('special.purchases') ||
      codes.has('special.exempt_purchases_and_imports'),
    specialSales,
  };
}

/* how the owner reports the group of a line */
function reportClass(
  line: ClassifiedOutputLine,
  classes: Map<string, ReturnClass>,
): SalesLineFact['report_class'] {
  if (line.treatment === 'standard' || line.treatment === 'unknown')
    return line.treatment;

  const mapped = line.tax_group_code
    ? classes.get(line.tax_group_code)
    : undefined;

  /* a group mapped "standard" cannot make a zero-rated / exempt line standard-rated */
  return mapped !== undefined && mapped !== 'standard'
    ? mapped
    : line.treatment;
}

function specialTax(
  group: SpecialGroupRate | undefined,
  value: Decimal,
  qty: Decimal,
): Decimal {
  if (!group) return Z;

  return group.calc_method === 'specific'
    ? qty.times(group.rate)
    : value.times(group.rate).dividedBy(100);
}

const asTreatment = (value: string): 'standard' | 'zero_rated' | 'exempt' =>
  value === 'zero_rated' || value === 'exempt' ? value : 'standard';

/*
 * T2_TAX_RETURN: gathers everything the engine may read (sales ledger
 * lines, purchase documents, customs declarations, special-tax lines,
 * adjustments, the previous return, the ledger) for one period. Only the
 * sources the template really uses are read.
 */
@Injectable()
export class TaxFactsService {
  constructor(
    private readonly engineRepo: TaxEngineRepository,
    private readonly returnsRepo: TaxReturnsRepository,
    private readonly statements: FinancialStatementsService,
    private readonly outputLedger: OutputTaxLedgerService,
  ) {}

  async build(
    def: TemplateDef,
    bookId: string,
    query: { from: string; to: string; branch_id?: string },
    user: AuthenticatedUserContext,
  ): Promise<ReturnFacts> {
    const used = usedSources(def);
    const branchId = query.branch_id ?? null;
    const vat = await this.statements.getTaxReturn(
      {
        book_branch_id: bookId,
        from: query.from,
        to: query.to,
        branch_id: query.branch_id,
      },
      user,
    );
    const country =
      def.country_code === 'ZZ'
        ? ((await this.engineRepo.branchCountry(branchId ?? bookId)) ?? 'JO')
        : def.country_code;

    const [
      rates,
      classList,
      purchases,
      customs,
      adjustments,
      prior,
      groupRates,
      menuTags,
    ] = await Promise.all([
      used.sales
        ? this.returnsRepo.configuredRates(country, query.to)
        : Promise.resolve<number[]>([]),
      this.engineRepo.listReturnClasses(),
      used.purchases
        ? this.returnsRepo.purchaseLines(bookId, query.from, query.to, branchId)
        : Promise.resolve([]),
      used.customs
        ? this.engineRepo.customsFacts(bookId, query.from, query.to, branchId)
        : Promise.resolve([]),
      this.engineRepo.adjustmentTotals(
        bookId,
        def.code,
        query.from,
        query.to,
        branchId,
      ),
      this.engineRepo.priorFact(def.code, bookId, query.from),
      used.special
        ? this.engineRepo.specialRatesOn(query.to)
        : Promise.resolve(new Map<string, SpecialGroupRate>()),
      used.specialSales
        ? this.engineRepo.tagMap('menu_item')
        : Promise.resolve(new Map<string, string>()),
    ]);
    const classes = new Map(
      classList.map((c) => [c.tax_group_code, c.return_class]),
    );

    let salesLines: SalesLineFact[] = [];
    let ledgerFigures: ReturnFacts['sales']['ledger'];
    let documents = 0;
    let classified: ClassifiedOutputLine[] = [];

    if (used.sales) {
      const out = await this.outputLedger.forReturnWithLines(
        bookId,
        query.branch_id,
        vat,
      );

      classified = out.lines;
      ledgerFigures = out.figures;
      documents = out.figures.documents;
      salesLines = classified.map((l) => ({
        document_type: l.document_type,
        document_id: l.document_id,
        tax_group_code: l.tax_group_code,
        treatment: l.treatment,
        report_class: reportClass(l, classes),
        rate: l.rate,
        net: l.net_amount,
        base: l.base,
        tax: l.tax_amount,
        item_id: l.item_id ?? null,
        quantity: l.quantity ?? null,
      }));
    }

    const special: SpecialLineFact[] = [];

    if (used.special) {
      const groupCodes = await this.engineRepo.groupCodes();

      if (used.specialPurchases) {
        const lines = await this.engineRepo.specialPurchaseLines(
          bookId,
          query.from,
          query.to,
          branchId,
        );

        for (const l of lines) {
          const treatment = asTreatment(l.treatment);

          special.push({
            origin: 'purchase',
            document_type: 'invoice',
            document_id: l.document_id,
            special_group_code:
              groupCodes.get(l.special_group_id) ?? l.special_group_id,
            treatment,
            report_class: treatment,
            value: l.net_amount,
            tax: fmt(
              specialTax(
                groupRates.get(l.special_group_id),
                new Decimal(l.net_amount),
                new Decimal(l.qty),
              ),
            ),
            tax_estimated: true,
            review_status: l.review_status,
          });
        }
      }

      for (const c of customs) {
        if (c.special_group_code === null || c.declaration_type === 'export')
          continue;

        special.push({
          origin: 'import',
          document_type: 'customs_declaration',
          document_id: c.declaration_id,
          special_group_code: c.special_group_code,
          treatment: c.treatment,
          report_class: c.treatment,
          value: c.value,
          tax: c.special_tax,
          tax_estimated: false,
          review_status: c.review_status,
        });
      }

      if (used.specialSales) {
        for (const l of classified) {
          const groupId = l.item_id ? menuTags.get(l.item_id) : undefined;

          if (!groupId || l.treatment === 'unknown') continue;

          const cls = reportClass(l, classes);

          if (cls === 'unknown') continue;

          const net = new Decimal(l.net_amount);

          special.push({
            origin: 'sale',
            document_type: l.document_type,
            document_id: l.document_id,
            special_group_code: groupCodes.get(groupId) ?? groupId,
            treatment: l.treatment,
            report_class: cls,
            value: l.net_amount,
            tax: fmt(
              specialTax(
                groupRates.get(groupId),
                net,
                new Decimal(l.quantity ?? '0'),
              ),
            ),
            tax_estimated: true,
            review_status: 'n/a',
          });
        }
      }
    }

    return {
      period: { from: query.from, to: query.to },
      configured_rates: rates,
      sales: {
        available: used.sales,
        ledger: ledgerFigures,
        documents,
        lines: salesLines,
        gl_net_sales: vat.net_sales,
        gl_output_tax: vat.output_vat.net,
      },
      purchases,
      customs,
      special,
      adjustments,
      prior,
      gl: {
        vat_accounts_mapped: vat.vat_accounts_mapped,
        net_sales: vat.net_sales,
        output_tax: vat.output_vat.net,
        input_tax: vat.input_vat.net,
        opening_balance: vat.opening_balance,
      },
    };
  }
}
