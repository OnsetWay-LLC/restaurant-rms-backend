import { Inject, Injectable, Logger } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import type { SettingsRow } from '../common/ein-types';
import { APP } from '../einvoicing.constants';

import type { EinvoiceAdapter } from './adapter.types';
import { metadataOf } from './country-profiles';
import type { CountryMetadata } from './country-profiles';

/* every adapter (real or planned stub) is provided under this token */
export const EIN_ADAPTERS = Symbol('EIN_ADAPTERS');

export interface AdapterListItem extends Partial<CountryMetadata> {
  country_code: string;
  display_name: string;
  implemented: boolean;
  /* interface_ready: settings can be saved, nothing can be enabled or sent yet */
  status: 'implemented' | 'interface_ready';
}

export interface BranchAdapter {
  branch_id: string;
  country_code: string;
  adapter: EinvoiceAdapter | null;
  settings: SettingsRow | null;
}

@Injectable()
export class EinvoiceAdapterRegistry {
  private readonly logger = new Logger(EinvoiceAdapterRegistry.name);
  private readonly adapters = new Map<string, EinvoiceAdapter>();

  constructor(
    private readonly databaseService: DatabaseService,
    @Inject(EIN_ADAPTERS) initial: EinvoiceAdapter[],
  ) {
    for (const adapter of initial) this.register(adapter);
  }

  /*
   * A real adapter replaces a planned stub of the same country; two real
   * adapters for one country are a programming error.
   */
  register(adapter: EinvoiceAdapter): void {
    const code = adapter.countryCode.toUpperCase();
    const existing = this.adapters.get(code);

    if (existing?.implemented && adapter.implemented) {
      throw new Error(`E-invoicing adapter for ${code} is already registered`);
    }

    if (existing?.implemented && !adapter.implemented) return;

    this.adapters.set(code, adapter);
    this.logger.debug(
      `Registered e-invoicing adapter ${code} (implemented=${String(adapter.implemented)})`,
    );
  }

  get(countryCode: string): EinvoiceAdapter | undefined {
    return this.adapters.get(countryCode.toUpperCase());
  }

  list(): AdapterListItem[] {
    return [...this.adapters.values()]
      .map((a) => ({
        country_code: a.countryCode,
        display_name: a.displayName,
        implemented: a.implemented,
        status: a.implemented
          ? ('implemented' as const)
          : ('interface_ready' as const),
        ...metadataOf(a.countryCode),
      }))
      .sort((a, b) => a.country_code.localeCompare(b.country_code));
  }

  /*
   * The adapter + settings of the country the branch is in. Adapter is null
   * when no adapter is registered for that country; settings is null when the
   * owner never configured it.
   */
  async getForBranch(branchId: string): Promise<BranchAdapter | null> {
    const branch = await this.databaseService
      .getConnection()('branches')
      .withSchema(APP)
      .where({ id: branchId })
      .select<{ country_code: string }[]>('country_code')
      .first();

    if (!branch) return null;

    const code = branch.country_code.toUpperCase();
    const settings = await this.databaseService
      .getConnection()('ein_country_settings')
      .withSchema(APP)
      .where({ country_code: code })
      .select<SettingsRow[]>('*')
      .first();

    return {
      branch_id: branchId,
      country_code: code,
      adapter: this.get(code) ?? null,
      settings: settings ?? null,
    };
  }
}
