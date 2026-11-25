import { Controller, Get, UseGuards } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import {
  ALL_DEFINITIONS,
  ReportEngineService,
} from '../catalog/report-engine.service';
import { OUTPUT_FORMATS } from '../output/output.types';
import type { OutputFormat } from '../output/output.types';
import { CustomReportsService } from '../output/custom-reports.service';

export interface ReportCoverageRow {
  code: string;
  kind: 'builder' | 'export' | 'endpoint' | 'custom';
  group: string;
  module: string;
  title: string;
  title_ar: string;
  permission: string;
  /* how POST /reports/output/report/:code produces the file */
  via: 'engine' | 'hub' | 'bridge' | 'custom';
  formats: readonly OutputFormat[];
  /* the caller holds the permission (the row is runnable for them) */
  can_run: boolean;
  endpoint: string | null;
}

export interface ReportCoverage {
  total: number;
  by_kind: Record<'builder' | 'export' | 'endpoint' | 'custom', number>;
  all_exportable: boolean;
  rows: ReportCoverageRow[];
}

const HUB_CODES = new Set([
  'acc.trial_balance_levels',
  'acc.year_over_year',
  'acc.post_closing_tb',
  'tax.sales_tax',
  'tax.declaration_summary',
  'acc.trial_balance',
  'acc.general_ledger',
  'acc.income_statement',
  'acc.balance_sheet',
  'acc.cash_flow',
  'acc.equity_changes',
]);

/*
 * T1_REPORTS_IO: one table that answers "is every report of the catalog
 * exportable as PDF / Word / Excel / CSV / HTML": the catalog (builders,
 * exports, endpoints), the data-driven custom reports, and for each the path
 * that writes the file. Read-only.
 */
@Controller('reports/output')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReportCoverageController {
  constructor(
    private readonly engine: ReportEngineService,
    private readonly custom: CustomReportsService,
  ) {}

  @Get('coverage')
  @RequirePermission('report.print', { scope: 'any' })
  async coverage(
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ReportCoverage> {
    const rows: ReportCoverageRow[] = ALL_DEFINITIONS().map((def) => ({
      code: def.code,
      kind: def.source.kind,
      group: def.group,
      module: def.module,
      title: def.title,
      title_ar: def.title_ar,
      permission: def.permission,
      via:
        def.source.kind === 'endpoint'
          ? HUB_CODES.has(def.code)
            ? 'hub'
            : 'bridge'
          : 'engine',
      formats: OUTPUT_FORMATS,
      can_run: this.engine.holds(user, def.permission),
      endpoint:
        def.source.kind === 'endpoint' ? `/api/v1${def.source.path}` : null,
    }));

    for (const r of await this.custom.list(false)) {
      rows.push({
        code: r.code,
        kind: 'custom',
        group: r.group_key,
        module: r.module,
        title: r.title,
        title_ar: r.title_ar,
        permission: '',
        via: 'custom',
        formats: OUTPUT_FORMATS,
        can_run: this.custom.scopeOf(user, r) !== null,
        endpoint: null,
      });
    }

    const count = (kind: ReportCoverageRow['kind']): number =>
      rows.filter((r) => r.kind === kind).length;

    return {
      total: rows.length,
      by_kind: {
        builder: count('builder'),
        export: count('export'),
        endpoint: count('endpoint'),
        custom: count('custom'),
      },
      all_exportable: rows.every(
        (r) => r.formats.length === OUTPUT_FORMATS.length,
      ),
      rows,
    };
  }
}
