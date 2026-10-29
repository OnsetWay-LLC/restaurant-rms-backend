import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';

import { TaxRepository } from '../../tax/tax.repository';

import { MONEY_DP } from './purchasing.constants';

export interface PurchaseTaxLine {
  rate: Decimal;
  net: Decimal;
  tax: Decimal;
  total: Decimal;
}

/*
 * PUR — input VAT of a purchase line. Prices are WITHOUT tax; the rate
 * comes from the line's tax group (head office rate of the branch
 * country on the document date, or the branch override). An exempt /
 * zero-rated group has no tax (the two are the same). A tax group is
 * REQUIRED on every line — there is no "without tax" (the tax return
 * depends on it).
 */
@Injectable()
export class PurchaseTaxService {
  constructor(private readonly taxRepository: TaxRepository) {}

  /*
   * Every line must carry a tax group.
   */
  requireCodes(codes: (string | null | undefined)[]): void {
    codes.forEach((code, index) => {
      if (!code || !code.trim()) {
        throw new UnprocessableEntityException({
          code: 'TAX_GROUP_REQUIRED',
          message:
            'Every line needs a tax group (use the exempt group when there is no tax).',
          line_no: index + 1,
        });
      }
    });
  }

  /*
   * rate in percent per tax group code, for one branch on one date.
   */
  async ratesFor(
    codes: (string | null | undefined)[],
    branchId: string,
    date: string,
  ): Promise<Map<string, Decimal>> {
    const unique = [
      ...new Set(
        codes
          .filter((code): code is string => Boolean(code))
          .map((code) => code.trim().toUpperCase()),
      ),
    ];
    const rates = new Map<string, Decimal>();

    if (unique.length === 0) return rates;

    const branch = await this.taxRepository.findBranch(branchId);

    if (!branch?.country_code) {
      throw new UnprocessableEntityException({
        code: 'BRANCH_COUNTRY_UNDEFINED',
        message: 'The branch has no country, so the tax rate is unknown.',
      });
    }

    for (const code of unique) {
      const group = await this.taxRepository.findGroupByCode(code);

      if (!group || !group.is_active) {
        throw new UnprocessableEntityException({
          code: 'TAX_GROUP_NOT_FOUND',
          message: `Tax group ${code} does not exist or is inactive.`,
          tax_group_code: code,
        });
      }

      if (group.tax_treatment !== 'standard') {
        rates.set(code, new Decimal(0));
        continue;
      }

      const override = branch.is_head_office
        ? null
        : await this.taxRepository.branchRateOn(branch.id, group.id, date);
      const headOffice = override
        ? null
        : await this.taxRepository.rateOn(group.id, branch.country_code, date);
      const value = override?.rate_value ?? headOffice;

      if (value === null || value === undefined) {
        throw new UnprocessableEntityException({
          code: 'TAX_RATE_MISSING',
          message: `Tax group ${code} has no rate on ${date} for the branch country.`,
          tax_group_code: code,
          tax_date: date,
        });
      }

      rates.set(code, new Decimal(value));
    }

    return rates;
  }

  /*
   * net = qty × price (4 decimals); tax = net × rate (4 decimals,
   * half-up); total = net + tax.
   */
  line(
    qty: Decimal.Value,
    unitPrice: Decimal.Value,
    rate: Decimal,
  ): PurchaseTaxLine {
    const net = new Decimal(qty)
      .times(unitPrice)
      .toDecimalPlaces(MONEY_DP, Decimal.ROUND_HALF_UP);
    const tax = net
      .times(rate)
      .dividedBy(100)
      .toDecimalPlaces(MONEY_DP, Decimal.ROUND_HALF_UP);

    return { rate, net, tax, total: net.plus(tax) };
  }
}
