import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import type {
  CalculationLogQueryDto,
  ComputeLineDto,
  ComputeTaxDto,
} from './dto/compute.dto';
import { splitSpecialLine } from './special-tax';
import type { SpecialRule } from './special-tax';
import { TaxEngineRepository } from './tax-engine.repository';
import { TaxExemptionsService } from './tax-exemptions.service';
import type {
  BreakdownEntry,
  CalculationLogDetail,
  CalculationLogRow,
  ComputedLine,
  ComputeResult,
  ComputeTotals,
  TaxGroupSource,
} from './tax-engine.types';
import { TaxRepository } from './tax.repository';
import type { TaxGroup, TaxSettings } from './tax.types';

const ZERO = new Decimal(0);

function d4(value: Decimal): Decimal {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
}

function s4(value: Decimal): string {
  return d4(value).toFixed(4);
}

/*
 * BR-TAX-09: one rounding on the order total, ROUND_HALF_UP.
 */
function s2(value: Decimal): string {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

function configMissing(
  missing: string[],
  extra: object = {},
): ConflictException {
  return new ConflictException({
    code: 'TAX_CONFIG_MISSING',
    message: 'The tax setup is not complete; no tax is assumed.',
    missing,
    ...extra,
  });
}

interface ResolvedGroup {
  code: string;
  source: TaxGroupSource;
}

/*
 * TAX part T-2 — tax.compute (FR-TAX-001/002/003/006/012/015, BR-TAX-01).
 * The only place that calculates tax. Decisions 2026-10-13:
 * - one tax per line, basis from the head office: by item (item channel
 *   group → item → category chain) or by channel;
 * - rate: the branch override, else the head office rate of the branch
 *   country, on the sale day in branch time;
 * - inclusive: base = price / (1 + rate); exclusive: tax on top;
 * - service charge on the net amount of the lines it applies to; when
 *   taxable, it joins the sales tax base at each line's rate;
 * - tip outside every base; one rounding on the totals.
 */
@Injectable()
export class TaxEngineService {
  constructor(
    private readonly taxRepository: TaxRepository,
    private readonly repository: TaxEngineRepository,
    private readonly exemptions: TaxExemptionsService,
  ) {}

  /*
   * options.preview (POST /tax/compute): the screens' preview never
   * uses up an exemption, whatever source document is sent. The sales
   * modules call it inside the backend without preview.
   */
  async compute(
    dto: ComputeTaxDto,
    actor: string | null,
    options: { preview?: boolean } = {},
  ): Promise<ComputeResult> {
    const branch = await this.taxRepository.findBranch(dto.branch_id);

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    if (!branch.country_code) {
      throw new UnprocessableEntityException({
        code: 'BRANCH_COUNTRY_UNDEFINED',
        message: 'The branch has no country.',
      });
    }

    /*
     * Same rule as the menu: a branch sells only on its enabled channels.
     */
    const channels = await this.taxRepository.branchSalesChannels(branch.id);

    if (!channels.includes(dto.channel)) {
      throw new UnprocessableEntityException({
        code: 'CHANNEL_NOT_ENABLED',
        message: 'This sales channel is not enabled for the branch.',
        channel: dto.channel,
        sales_channels: channels,
      });
    }

    const settings = await this.taxRepository.getSettings();
    const basis = settings.tax_basis;
    const inclusive = settings.price_includes_tax;
    const missing: string[] = [];

    if (!basis) missing.push('tax_basis');
    if (inclusive === null) missing.push('price_includes_tax');
    if (!basis || inclusive === null) throw configMissing(missing);

    /*
     * T-3: invoice exemption — checked before anything is calculated.
     */
    const exemption = dto.exemption_id
      ? await this.exemptions.forEngine(dto.exemption_id, branch.id)
      : null;
    const at = dto.transaction_at ? new Date(dto.transaction_at) : new Date();
    const taxDate = await this.repository.localDate(at, branch.timezone_code);
    const lines = dto.lines.map((line, index) => ({
      ...line,
      line_no: line.line_no ?? index + 1,
    }));

    this.assertLines(lines);

    const groupsByLine = await this.resolveGroups(lines, dto.channel, basis);
    const groups = await this.loadGroups([
      ...new Set([...groupsByLine.values()].map((group) => group.code)),
    ]);
    const rates = new Map<
      string,
      { rate: Decimal; source: ComputedLine['rate_source'] }
    >();

    for (const group of groups.values()) {
      rates.set(group.code, await this.rateFor(group, branch, taxDate));
    }

    const scApplies =
      settings.service_charge_enabled &&
      settings.service_charge_channels.includes(dto.channel);
    const scRate = scApplies
      ? new Decimal(settings.service_charge_rate as string).dividedBy(100)
      : ZERO;
    const scTaxable = scApplies && settings.service_charge_taxable === true;
    const scExempt = await this.repository.serviceChargeExempt(
      lines.flatMap((line) => (line.item_id ? [line.item_id] : [])),
    );
    const scExemptCombos = await this.repository.serviceChargeExemptCombos(
      lines.flatMap((line) => (line.combo_id ? [line.combo_id] : [])),
    );

    /*
     * X5: special tax of tagged menu items (sales only). A tagged item with
     * no rate on the sale day is a setup error, never a silent zero.
     */
    const specialRaw = await this.repository.specialRulesFor(
      lines.flatMap((line) => (line.item_id ? [line.item_id] : [])),
      branch.country_code,
      taxDate,
    );
    const specialRules = new Map<string, SpecialRule>();

    for (const [itemId, rule] of specialRaw) {
      if (rule.rate === null) {
        throw configMissing(['special_tax_rate'], {
          special_group_code: rule.group_code,
          tax_date: taxDate,
        });
      }

      specialRules.set(itemId, {
        group_code: rule.group_code,
        calc_method: rule.calc_method,
        rate: rule.rate,
      });
    }

    const computed: ComputedLine[] = [];
    const specialByGroup = new Map<
      string,
      { rule: SpecialRule; baseD: Decimal; amountD: Decimal }
    >();
    let specialTotal = ZERO;
    let taxableTotal = ZERO;
    const salesByKey = new Map<
      string,
      BreakdownEntry & { baseD: Decimal; amountD: Decimal; exemptedD: Decimal }
    >();
    let subtotal = ZERO;
    let exemptedTotal = ZERO;
    let scBase = ZERO;
    let scTotal = ZERO;
    let salesTotal = ZERO;
    let linesTotal = ZERO;

    for (const line of lines) {
      const resolved = groupsByLine.get(line.line_no) as ResolvedGroup;
      const group = groups.get(resolved.code) as TaxGroup;
      const { rate, source } = rates.get(group.code) as {
        rate: Decimal;
        source: ComputedLine['rate_source'];
      };
      const r = rate.dividedBy(100);
      const taxable = group.tax_treatment !== 'exempt';
      const quantity = new Decimal(line.quantity);
      const unitPrice = new Decimal(line.unit_price);
      const discount = new Decimal(line.discount_amount ?? 0);
      const gross = d4(unitPrice.times(quantity).minus(discount));

      if (gross.isNegative()) {
        throw new UnprocessableEntityException({
          code: 'DISCOUNT_EXCEEDS_LINE',
          message: `The discount of line ${line.line_no} is more than its amount.`,
          line_no: line.line_no,
        });
      }

      let net = gross;
      let itemTax = ZERO;
      let special = ZERO;
      const specialRule = line.item_id
        ? specialRules.get(line.item_id)
        : undefined;

      if (specialRule) {
        const split = splitSpecialLine({
          rule: specialRule,
          quantity,
          gross,
          salesRate: r,
          taxable,
          inclusive,
        });

        if (split.net.isNegative()) {
          throw new UnprocessableEntityException({
            code: 'SPECIAL_TAX_EXCEEDS_PRICE',
            message: `The special tax of line ${line.line_no} is more than its price.`,
            line_no: line.line_no,
          });
        }

        net = split.net;
        special = split.special;
        itemTax = split.itemTax;
      } else if (taxable && r.greaterThan(0)) {
        if (inclusive) {
          net = d4(gross.dividedBy(r.plus(1)));
          itemTax = gross.minus(net);
        } else {
          itemTax = d4(net.times(r));
        }
      }

      const exemptFromSc = line.item_id
        ? scExempt.has(line.item_id)
        : line.combo_id
          ? scExemptCombos.has(line.combo_id)
          : false;
      const sc = scApplies && !exemptFromSc ? d4(net.times(scRate)) : ZERO;
      const scTax = scTaxable && taxable ? d4(sc.times(r)) : ZERO;
      /*
       * T-3: with an invoice exemption no sales tax is charged; with
       * tax-inclusive prices the customer pays the net price.
       */
      const exempted = exemption ? itemTax.plus(scTax) : ZERO;
      const salesTax = exemption ? ZERO : itemTax.plus(scTax);
      const salesBase = taxable
        ? net.plus(special).plus(scTaxable ? sc : ZERO)
        : ZERO;
      const lineTotal = exemption
        ? net.plus(special).plus(sc)
        : (inclusive ? gross : net.plus(special).plus(itemTax))
            .plus(sc)
            .plus(scTax);

      specialTotal = specialTotal.plus(special);
      taxableTotal = taxableTotal.plus(salesBase);

      if (specialRule) {
        const sg = specialByGroup.get(specialRule.group_code) ?? {
          rule: specialRule,
          baseD: ZERO,
          amountD: ZERO,
        };

        sg.baseD = sg.baseD.plus(net);
        sg.amountD = sg.amountD.plus(special);
        specialByGroup.set(specialRule.group_code, sg);
      }

      exemptedTotal = exemptedTotal.plus(exempted);

      subtotal = subtotal.plus(net);
      if (scApplies && !exemptFromSc) scBase = scBase.plus(net);
      scTotal = scTotal.plus(sc);
      salesTotal = salesTotal.plus(salesTax);
      linesTotal = linesTotal.plus(lineTotal);

      const key = `${group.code}|${rate.toFixed(4)}`;
      const entry = salesByKey.get(key) ?? {
        tax_type: 'sales_tax' as const,
        tax_group_code: group.code,
        tax_treatment: group.tax_treatment,
        rate: rate.toFixed(4),
        base: '0',
        amount: '0',
        baseD: ZERO,
        amountD: ZERO,
        exemptedD: ZERO,
      };

      entry.baseD = entry.baseD.plus(salesBase);
      entry.amountD = entry.amountD.plus(salesTax);
      entry.exemptedD = entry.exemptedD.plus(exempted);
      salesByKey.set(key, entry);

      computed.push({
        line_no: line.line_no,
        item_id: line.item_id ?? null,
        combo_id: line.combo_id ?? null,
        tax_group_code: group.code,
        tax_group_source: resolved.source,
        tax_treatment: group.tax_treatment,
        rate: rate.toFixed(4),
        rate_source: source,
        quantity: quantity.toFixed(4),
        unit_price: s4(unitPrice),
        discount_amount: s4(discount),
        gross_amount: s4(gross),
        net_amount: s4(net),
        service_charge_amount: s4(sc),
        service_charge_exempt: scApplies && exemptFromSc,
        sales_tax_amount: s4(salesTax),
        exempted_tax_amount: s4(exempted),
        special_tax_group_code: specialRule ? specialRule.group_code : null,
        special_tax_amount: s4(special),
        taxable_amount: s4(salesBase),
        line_total: s4(lineTotal),
      });
    }

    const breakdown: BreakdownEntry[] = [];

    /*
     * FR-TAX-003: no service charge line when it does not apply; a zero
     * line when it applies but every item is exempt.
     */
    if (scApplies) {
      breakdown.push({
        tax_type: 'service_charge',
        tax_group_code: null,
        tax_treatment: null,
        rate: new Decimal(settings.service_charge_rate as string).toFixed(4),
        base: s4(scBase),
        amount: s4(scTotal),
      });
    }

    /* X5: one line per special group (rate = the group rate: amount per unit or %) */
    for (const [code, sg] of specialByGroup) {
      breakdown.push({
        tax_type: 'special_tax',
        tax_group_code: code,
        tax_treatment: null,
        rate: new Decimal(sg.rule.rate).toFixed(4),
        base: s4(sg.baseD),
        amount: s4(sg.amountD),
      });
    }

    for (const entry of salesByKey.values()) {
      const { baseD, amountD, exemptedD, ...rest } = entry;

      breakdown.push({
        ...rest,
        base: s4(baseD),
        amount: s4(amountD),
        exempted_amount: s4(exemptedD),
      });
    }

    const tip = new Decimal(dto.tip_amount ?? 0);
    const grandRaw = linesTotal.plus(tip);
    const grand = grandRaw.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const taxRaw = scTotal.plus(salesTotal).plus(specialTotal);
    const raw: ComputeTotals = {
      subtotal: s4(subtotal),
      service_charge: s4(scTotal),
      special_tax: s4(specialTotal),
      taxable_amount: s4(taxableTotal),
      sales_tax: s4(salesTotal),
      tip: s4(tip),
      grand_total: s4(grandRaw),
    };
    /*
     * The shown parts add up to the rounded total: the rounding
     * difference stays in the subtotal (one rounding, BR-TAX-09).
     */
    const round2 = (value: Decimal) =>
      value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const shownSc = round2(scTotal);
    const shownSpecial = round2(specialTotal);
    const shownTax = round2(salesTotal);
    const shownTip = round2(tip);
    const totals: ComputeTotals = {
      subtotal: grand
        .minus(shownSc)
        .minus(shownSpecial)
        .minus(shownTax)
        .minus(shownTip)
        .toFixed(2),
      service_charge: shownSc.toFixed(2),
      special_tax: shownSpecial.toFixed(2),
      taxable_amount: round2(taxableTotal).toFixed(2),
      sales_tax: shownTax.toFixed(2),
      tip: shownTip.toFixed(2),
      grand_total: grand.toFixed(2),
    };
    /*
     * The invoice cannot exempt more tax than was approved.
     */
    if (
      exemption &&
      exemptedTotal
        .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
        .greaterThan(exemption.tax_amount)
    ) {
      throw new UnprocessableEntityException({
        code: 'EXEMPTION_AMOUNT_EXCEEDED',
        message: 'The invoice tax is more than the approved exemption.',
        approved_tax_amount: new Decimal(exemption.tax_amount).toFixed(2),
        exempted_amount: s2(exemptedTotal),
      });
    }

    const consume = Boolean(
      !options.preview &&
      exemption &&
      dto.source_document_id &&
      (dto.source_document_type ?? 'preview') !== 'preview',
    );
    const result: Omit<ComputeResult, 'calculation_log_id'> = {
      branch_id: branch.id,
      channel: dto.channel,
      tax_date: taxDate,
      currency_code: branch.currency_code,
      tax_basis: basis,
      price_includes_tax: inclusive,
      service_charge_taxable: scApplies
        ? settings.service_charge_taxable
        : null,
      lines: computed,
      breakdown,
      raw,
      totals,
      raw_amount: s4(taxRaw),
      rounded_amount: s2(taxRaw),
      rounding_adjustment: s4(grand.minus(grandRaw)),
      exemption: exemption
        ? {
            id: exemption.id,
            reason_code: exemption.reason_code,
            reason_name: exemption.reason_name,
            entity_name: exemption.entity_name,
            certificate_no: exemption.certificate_no,
            approved_tax_amount: new Decimal(exemption.tax_amount).toFixed(2),
            exempted_amount: s4(exemptedTotal),
            used: consume,
          }
        : null,
    };

    const logId = await this.repository.knex.transaction(async (trx) => {
      const id = await this.repository.insertLog(trx, {
        branch_id: branch.id,
        channel: dto.channel,
        source_document_type: dto.source_document_type ?? 'preview',
        source_document_id: dto.source_document_id ?? null,
        tax_date: taxDate,
        currency_code: branch.currency_code,
        request_payload: JSON.stringify(dto),
        response_payload: JSON.stringify(result),
        breakdown: JSON.stringify(breakdown),
        raw_amount: s4(taxRaw),
        rounded_amount: s2(taxRaw),
        rounding_adjustment: result.rounding_adjustment,
        client_occurred_at: dto.transaction_at ? at : null,
        created_by: actor,
        exemption_id: exemption?.id ?? null,
        exempted_amount: s4(exemptedTotal),
      });

      if (consume && exemption) {
        await this.exemptions.consume(
          trx,
          exemption.id,
          dto.source_document_type as string,
          dto.source_document_id as string,
          id,
        );
      }

      return id;
    });

    return { calculation_log_id: logId, ...result };
  }

  /* ------------------------------ calculation log ----------------- */

  async listLogs(query: CalculationLogQueryDto): Promise<{
    items: CalculationLogRow[];
    total: number;
    page: number;
    limit: number;
  }> {
    if (query.date_to < query.date_from) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE_RANGE',
        message: 'date_to cannot be before date_from.',
      });
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const result = await this.repository.listLogs({ ...query, page, limit });

    return { ...result, page, limit };
  }

  async getLog(id: string): Promise<CalculationLogDetail> {
    const row = await this.repository.findLog(id);

    if (!row) {
      throw new NotFoundException({
        code: 'CALCULATION_LOG_NOT_FOUND',
        message: 'Tax calculation was not found.',
      });
    }

    return row;
  }

  /* ------------------------------ helpers ------------------------- */

  private assertLines(lines: (ComputeLineDto & { line_no: number })[]): void {
    const seen = new Set<number>();

    for (const line of lines) {
      if (seen.has(line.line_no)) {
        throw new UnprocessableEntityException({
          code: 'DUPLICATE_LINE_NO',
          message: `line_no ${line.line_no} is repeated.`,
        });
      }

      seen.add(line.line_no);

      if (line.item_id && line.combo_id) {
        throw new UnprocessableEntityException({
          code: 'LINE_ITEM_AND_COMBO',
          message: `Line ${line.line_no} has both item_id and combo_id.`,
          line_no: line.line_no,
        });
      }
    }
  }

  /*
   * One tax group per line (decision 2).
   */
  private async resolveGroups(
    lines: (ComputeLineDto & { line_no: number })[],
    channel: string,
    basis: NonNullable<TaxSettings['tax_basis']>,
  ): Promise<Map<number, ResolvedGroup>> {
    const result = new Map<number, ResolvedGroup>();

    if (basis === 'channel') {
      const channelGroup = (await this.taxRepository.listChannelGroups()).find(
        (row) => row.channel === channel,
      );

      if (!channelGroup) {
        throw configMissing(['channel_tax_group'], { channel });
      }

      for (const line of lines) {
        result.set(line.line_no, {
          code: channelGroup.tax_group_code,
          source: 'channel',
        });
      }

      return result;
    }

    const itemIds = [
      ...new Set(lines.flatMap((l) => (l.item_id ? [l.item_id] : []))),
    ];
    const comboIds = [
      ...new Set(lines.flatMap((l) => (l.combo_id ? [l.combo_id] : []))),
    ];
    const items = new Map(
      (await this.repository.itemsByIds(itemIds)).map((row) => [row.id, row]),
    );
    const combos = new Map(
      (await this.repository.combosByIds(comboIds)).map((row) => [row.id, row]),
    );
    const itemChannel = new Map(
      (await this.repository.itemChannelGroups(itemIds, channel)).map((row) => [
        row.item_id,
        row.tax_group_code,
      ]),
    );
    const comboChannel = new Map(
      (await this.repository.comboChannelGroups(comboIds, channel)).map(
        (row) => [row.combo_id, row.tax_group_code],
      ),
    );
    const categories = new Map(
      (await this.repository.categories()).map((row) => [row.id, row]),
    );
    const fromCategory = (id: string | null): string | null => {
      let current = id ? categories.get(id) : undefined;

      for (let depth = 0; current && depth < 10; depth += 1) {
        if (current.tax_group_code) return current.tax_group_code;
        current = current.parent_category_id
          ? categories.get(current.parent_category_id)
          : undefined;
      }

      return null;
    };

    for (const line of lines) {
      let resolved: ResolvedGroup | null = null;

      if (line.tax_group_code?.trim()) {
        resolved = {
          code: line.tax_group_code.trim().toUpperCase(),
          source: 'line',
        };
      } else if (line.item_id) {
        const item = items.get(line.item_id);

        if (!item) {
          throw new UnprocessableEntityException({
            code: 'MENU_ITEM_NOT_FOUND',
            message: `Line ${line.line_no}: menu item was not found.`,
            line_no: line.line_no,
          });
        }

        const own = itemChannel.get(item.id);
        const category = fromCategory(item.category_id);

        if (own) resolved = { code: own, source: 'item_channel' };
        else if (item.default_tax_group_code)
          resolved = { code: item.default_tax_group_code, source: 'item' };
        else if (category) resolved = { code: category, source: 'category' };
      } else if (line.combo_id) {
        const combo = combos.get(line.combo_id);

        if (!combo) {
          throw new UnprocessableEntityException({
            code: 'COMBO_NOT_FOUND',
            message: `Line ${line.line_no}: combo was not found.`,
            line_no: line.line_no,
          });
        }

        const category = fromCategory(combo.category_id);
        const ownChannel = comboChannel.get(combo.id);

        if (ownChannel)
          resolved = { code: ownChannel, source: 'combo_channel' };
        else if (combo.default_tax_group_code)
          resolved = { code: combo.default_tax_group_code, source: 'combo' };
        else if (category) resolved = { code: category, source: 'category' };
      }

      if (!resolved) {
        throw new UnprocessableEntityException({
          code: 'LINE_TAX_GROUP_MISSING',
          message: `Line ${line.line_no} has no tax group (item, category or tax_group_code).`,
          line_no: line.line_no,
        });
      }

      result.set(line.line_no, resolved);
    }

    return result;
  }

  private async loadGroups(codes: string[]): Promise<Map<string, TaxGroup>> {
    const groups = new Map(
      (await this.repository.groupsByCodes(codes)).map((group) => [
        group.code,
        group,
      ]),
    );

    for (const code of codes) {
      const group = groups.get(code);

      if (!group) {
        throw new UnprocessableEntityException({
          code: 'UNKNOWN_TAX_CATEGORY',
          message: `Tax group ${code} does not exist.`,
          tax_group_code: code,
        });
      }

      if (!group.is_active) {
        throw new UnprocessableEntityException({
          code: 'TAX_GROUP_INACTIVE',
          message: `Tax group ${code} is inactive; update the menu item.`,
          tax_group_code: code,
        });
      }
    }

    return groups;
  }

  private async rateFor(
    group: TaxGroup,
    branch: { id: string; country_code: string; is_head_office: boolean },
    date: string,
  ): Promise<{ rate: Decimal; source: ComputedLine['rate_source'] }> {
    if (group.tax_treatment !== 'standard') {
      return { rate: ZERO, source: 'treatment' };
    }

    const override = branch.is_head_office
      ? null
      : await this.taxRepository.branchRateOn(branch.id, group.id, date);

    if (override) {
      return { rate: new Decimal(override.rate_value), source: 'branch' };
    }

    const headOffice = await this.taxRepository.rateOn(
      group.id,
      branch.country_code,
      date,
    );

    if (headOffice === null) {
      throw configMissing(['rate'], {
        tax_group_code: group.code,
        country_code: branch.country_code,
        tax_date: date,
      });
    }

    return { rate: new Decimal(headOffice), source: 'head_office' };
  }
}
