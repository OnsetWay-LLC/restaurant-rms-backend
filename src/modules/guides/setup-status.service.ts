import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../database/database.service';
import { TaxConfigService } from '../tax/tax-config.service';

type State = 'done' | 'todo' | 'blocked';

export const SETUP_SCOPES = [
  'accounting',
  'inventory',
  'hr',
  'pos',
  'kds',
] as const;

/* which steps each section checklist shows (the full list when no scope) */
const SCOPE_STEPS: Record<string, string[]> = {
  accounting: ['accounting_setup', 'tax'],
  inventory: ['inventory_opening', 'menu_priced'],
  hr: ['staff_users', 'hr_payroll_setup'],
  pos: [
    'payment_methods',
    'pos_terminal_paired',
    'shift_opened',
    'first_order',
  ],
  kds: ['kitchen_stations', 'printers', 'kitchen_routing'],
};

/* a step waits for the steps before it */
const NEEDS: Record<string, string[]> = {
  shift_opened: ['pos_terminal_paired'],
  first_order: ['shift_opened', 'menu_priced'],
  kitchen_routing: ['kitchen_stations', 'printers'],
  menu_priced: ['restaurant_profile'],
};

@Injectable()
export class SetupStatusService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly taxConfig: TaxConfigService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private async count(
    table: string,
    where: (b: ReturnType<SetupStatusService['q']>) => void = () => undefined,
  ): Promise<number> {
    try {
      const q = this.q(table);

      where(q);

      const row = await q.count<{ c: string }[]>({ c: '*' }).first();

      return Number(row?.c ?? 0);
    } catch {
      return 0;
    }
  }

  private q(table: string) {
    return this.db()(table).withSchema('app');
  }

  async status(branchId: string | null, scope: string | null) {
    const withBranch =
      (extra?: (q: ReturnType<SetupStatusService['q']>) => void) =>
      (q: ReturnType<SetupStatusService['q']>) => {
        if (branchId) void q.where({ branch_id: branchId });

        extra?.(q);
      };

    let taxOk = false;

    try {
      taxOk = Boolean((await this.taxConfig.getSettings()).tax_basis);
    } catch {
      taxOk = false;
    }

    const [
      profiles,
      priced,
      stations,
      printers,
      routes,
      users,
      terminals,
      shifts,
      invoices,
      payments,
      stock,
      qrOn,
      online,
      bookings,
      accBooks,
      payroll,
    ] = await Promise.all([
      this.count('restaurant_profile'),
      this.count('mnu_item_branch_prices', withBranch()),
      this.count(
        'kds_stations',
        withBranch((q) => void q.where({ is_active: true })),
      ),
      this.count(
        'kds_printers',
        withBranch((q) => void q.where({ is_active: true })),
      ),
      this.count('kds_station_routes', withBranch()),
      this.count('sec_users', (q) => void q.where({ status: 'active' })),
      this.count(
        'pos_terminals',
        withBranch((q) => void q.where({ status: 'active' })),
      ),
      this.count('ses_shifts', withBranch()),
      this.count('pos_invoices', withBranch()),
      this.count('pos_payments', withBranch()),
      this.count('inv_vouchers'),
      this.count(
        'qr_settings',
        withBranch((q) => void q.where({ qr_enabled: true })),
      ),
      this.count(
        'drc_branch_settings',
        withBranch((q) => void q.where({ online_enabled: true })),
      ),
      this.count(
        'drc_reservation_settings',
        withBranch((q) => void q.where({ enabled: true })),
      ),
      this.count('acc_books'),
      this.count('hr_payroll_settings'),
    ]);

    const done: Record<string, boolean> = {
      restaurant_profile: profiles > 0,
      tax: taxOk,
      menu_priced: priced > 0,
      kitchen_stations: stations > 0,
      printers: printers > 0,
      kitchen_routing: routes > 0,
      staff_users: users > 1,
      payment_methods: payments > 0,
      pos_terminal_paired: terminals > 0,
      shift_opened: shifts > 0,
      first_order: invoices > 0,
      inventory_opening: stock > 0,
      qr_or_online: qrOn > 0 || online > 0,
      bookings: bookings > 0,
      accounting_setup: accBooks > 0,
      hr_payroll_setup: payroll > 0,
    };
    const steps: Record<string, State> = {};
    const wanted =
      scope && SCOPE_STEPS[scope] ? SCOPE_STEPS[scope] : Object.keys(done);

    for (const key of wanted) {
      steps[key] = done[key]
        ? 'done'
        : (NEEDS[key] ?? []).some((n) => !done[n])
          ? 'blocked'
          : 'todo';
    }

    return {
      data: {
        steps,
        counts: {
          menu_items_priced: priced,
          printers,
          users,
        },
      },
    };
  }
}
