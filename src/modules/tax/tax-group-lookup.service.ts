import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import { TaxRepository } from './tax.repository';

/*
 * TAX T-1b — used by the menu: a tax group code must be an active
 * tax group (FR-MNU-015). Codes are stored upper case.
 */
@Injectable()
export class TaxGroupLookupService {
  constructor(private readonly repository: TaxRepository) {}

  /*
   * undefined → not sent; null / '' → cleared; otherwise the checked
   * upper case code.
   */
  async normalize(
    code: string | null | undefined,
  ): Promise<string | null | undefined> {
    if (code === undefined) return undefined;

    const value = code?.trim().toUpperCase() ?? '';

    if (!value) return null;

    const group = await this.repository.findGroupByCode(value);

    if (!group) {
      throw new UnprocessableEntityException({
        code: 'TAX_GROUP_NOT_FOUND',
        message: `Tax group ${value} does not exist. Add it in the tax setup first.`,
        tax_group_code: value,
      });
    }

    if (!group.is_active) {
      throw new UnprocessableEntityException({
        code: 'TAX_GROUP_INACTIVE',
        message: `Tax group ${value} is inactive.`,
        tax_group_code: value,
      });
    }

    return value;
  }
}
