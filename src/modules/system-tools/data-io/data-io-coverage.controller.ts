import { Controller, Get, Query, UseGuards } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { EntitiesQueryDto } from './data-io.dto';
import { DataIoService } from './data-io.service';

export interface CoverageRow {
  key: string;
  title: string;
  title_ar: string;
  module: string;
  kind: 'master' | 'transaction';
  engine: 'table' | 'service';
  available: boolean;
  template: boolean;
  export: boolean;
  validate: boolean;
  commit: boolean;
  upsert: boolean;
  /* export-only entities: why there is no import */
  import_blocked_reason: { en: string; ar: string } | null;
  /* an import is supported but nothing explains the gap for an export-only entity */
  needs_decision: boolean;
}

export interface CoverageReport {
  total: number;
  with_import: number;
  export_only: number;
  needs_decision: number;
  rows: CoverageRow[];
}

/*
 * N3_EXPORTS: one table that answers "does import and export exist and work
 * for every entity": template, export, validate, commit. Read-only; the
 * flags come from the live registry, so a new entity shows up by itself.
 */
@Controller('data-io')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DataIoCoverageController {
  constructor(private readonly dataIo: DataIoService) {}

  @Get('coverage')
  @RequirePermission('dio.entity.view', { scope: 'any' })
  async coverage(
    @Query() query: EntitiesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CoverageReport> {
    const entities = await this.dataIo.entities(user, query);
    const rows: CoverageRow[] = entities.map((e) => {
      const blocked = e.import_blocked_reason ?? null;
      const available = e.available !== false;

      return {
        key: e.key,
        title: e.title,
        title_ar: e.title_ar,
        module: e.module,
        kind: e.kind,
        engine: e.engine,
        available,
        template: e.supports_import && e.template_url !== null,
        export: e.supports_export && available,
        validate: e.supports_import && available,
        commit: e.supports_import && available,
        upsert: e.supports_upsert,
        import_blocked_reason: e.supports_import ? null : blocked,
        needs_decision: !e.supports_import && blocked === null,
      };
    });

    return {
      total: rows.length,
      with_import: rows.filter((r) => r.commit).length,
      export_only: rows.filter((r) => !r.commit).length,
      needs_decision: rows.filter((r) => r.needs_decision).length,
      rows,
    };
  }
}
