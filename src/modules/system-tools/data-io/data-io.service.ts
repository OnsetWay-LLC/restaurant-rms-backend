import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { DatabaseService } from '../../../database/database.service';
import { SysAuditService } from '../audit/sys-audit.service';
import { EXPORTERS } from '../export/exporters';
import { ImportService } from '../import/import.service';
import { IMPORTERS } from '../import/importers';
import type { UploadedImportFile } from '../import/import.types';

import {
  DATA_ENTITIES,
  DATA_ENTITY_MAP,
  SENSITIVE_SERVICE_KEYS,
} from './data-entities';
import { N3_SERVICE_IMPORT_BLOCKED } from './data-entities.n3';
import type { DataEntityDef } from './data-entities';
import { EntityEngineService } from './entity-engine.service';
import type { DuplicatePolicy, EngineReport } from './entity-engine.service';
import type { DataImportOptionsDto } from './data-io.dto';

const APP = 'app';

export interface DataEntityInfo {
  key: string;
  title: string;
  title_ar: string;
  module: string;
  kind: 'master' | 'transaction';
  engine: 'table' | 'service';
  supports_export: boolean;
  supports_import: boolean;
  supports_upsert: boolean;
  is_sensitive: boolean;
  is_active: boolean;
  view_permission: string | null;
  import_permission: string | null;
  can_export: boolean;
  can_import: boolean;
  depends_on: string[];
  natural_key: string[];
  columns: {
    name: string;
    required: boolean;
    type: string;
    description_ar: string;
    example: string;
  }[];
  template_url: string | null;
  export_url: string | null;
  /* N3: false when a table the entity needs is missing (older database) */
  available?: boolean;
  /* N3: why an entity has no import (transactions with posting / stock effects) */
  import_blocked_reason?: { en: string; ar: string } | null;
}

export interface ServiceImportResult {
  engine: 'service';
  atomic: false;
  report: unknown;
}

@Injectable()
export class DataIoService {
  private readonly guard: PermissionGuard;
  private readonly maxRows: number;

  constructor(
    reflector: Reflector,
    config: ConfigService,
    private readonly databaseService: DatabaseService,
    private readonly engine: EntityEngineService,
    private readonly legacyImport: ImportService,
    private readonly audit: SysAuditService,
  ) {
    this.guard = new PermissionGuard(reflector);

    const rows = Number(config.get<string>('IMPORT_MAX_ROWS') ?? '2000');

    this.maxRows = Number.isFinite(rows)
      ? Math.min(20000, Math.max(10, rows))
      : 2000;
  }

  private db() {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ permissions ------------------------ */

  holds(user: AuthenticatedUserContext, code: string): boolean {
    try {
      this.guard.resolveDataScope(user.authorization.assignments, code);

      return true;
    } catch {
      return false;
    }
  }

  holdsTenant(user: AuthenticatedUserContext, code: string): boolean {
    const grants = user.authorization.assignments
      .filter((a) => a.scope_type === 'tenant')
      .flatMap((a) => a.permissions)
      .filter((g) => g.code === code);

    return (
      grants.some((g) => g.effect === 'allow') &&
      !grants.some((g) => g.effect === 'deny')
    );
  }

  /* ------------------------------ registry --------------------------- */

  private async inactiveKeys(): Promise<Set<string>> {
    const rows = await this.db()('dio_entity_settings')
      .withSchema(APP)
      .where({ is_active: false })
      .select<{ entity_key: string }[]>('entity_key');

    return new Set(rows.map((r) => r.entity_key));
  }

  async isActive(key: string): Promise<boolean> {
    return !(await this.inactiveKeys()).has(key);
  }

  sensitiveKeys(): Set<string> {
    const keys = new Set<string>(SENSITIVE_SERVICE_KEYS);

    for (const def of DATA_ENTITIES) {
      if (def.sensitive) keys.add(def.key);
    }

    return keys;
  }

  /* N3: entities whose import runs through a module service importer */
  isServiceImport(def: DataEntityDef): boolean {
    return (
      def.service_import === true && IMPORTERS.some((i) => i.key === def.key)
    );
  }

  private async missingTables(): Promise<Set<string>> {
    const needed = [
      ...new Set(DATA_ENTITIES.flatMap((d) => d.requires_tables ?? [])),
    ];

    if (needed.length === 0) return new Set<string>();

    const r: { rows: { table_name: string }[] } = await this.db().raw(
      'SELECT table_name FROM information_schema.tables WHERE table_schema = ? AND table_name = ANY(?::text[])',
      [APP, needed],
    );
    const present = new Set(r.rows.map((x) => x.table_name));

    return new Set(needed.filter((t) => !present.has(t)));
  }

  private fromTable(
    def: DataEntityDef,
    user: AuthenticatedUserContext,
    inactive: Set<string>,
    missing: Set<string>,
  ): DataEntityInfo {
    const importer = this.isServiceImport(def)
      ? IMPORTERS.find((i) => i.key === def.key)
      : undefined;

    if (importer) {
      return {
        key: def.key,
        title: def.title,
        title_ar: def.title_ar,
        module: def.module,
        kind: def.kind,
        engine: 'service',
        supports_export: true,
        supports_import: true,
        supports_upsert: false,
        is_sensitive: def.sensitive === true,
        is_active: !inactive.has(def.key),
        view_permission: def.permission_view,
        import_permission: importer.permission,
        can_export: this.holds(user, def.permission_view),
        can_import:
          this.holds(user, 'dio.import.run') &&
          (importer.permissionScope === 'any'
            ? this.holds(user, importer.permission)
            : this.holdsTenant(user, importer.permission)),
        depends_on: def.depends_on ?? [],
        natural_key: def.natural_key,
        columns: importer.columns.map((c) => ({
          name: c.name,
          required: c.required,
          type: 'text',
          description_ar: c.description_ar,
          example: c.example,
        })),
        template_url: `/api/v1/data-io/entities/${def.key}/template`,
        export_url: `/api/v1/exports/${def.key}`,
        available: (def.requires_tables ?? []).every((t) => !missing.has(t)),
        import_blocked_reason: null,
      };
    }

    return {
      key: def.key,
      title: def.title,
      title_ar: def.title_ar,
      module: def.module,
      kind: def.kind,
      engine: 'table',
      supports_export: true,
      supports_import: def.import,
      supports_upsert: def.upsert,
      is_sensitive: def.sensitive === true,
      is_active: !inactive.has(def.key),
      view_permission: def.permission_view,
      import_permission: def.permission_import ?? null,
      can_export: this.holds(user, def.permission_view),
      can_import:
        def.import &&
        def.permission_import !== undefined &&
        this.holds(user, 'dio.import.run') &&
        this.holdsTenant(user, def.permission_import),
      depends_on: def.depends_on ?? [],
      natural_key: def.natural_key,
      columns: this.engine.importColumns(def).map((c) => ({
        name: c.name,
        required: c.required === true,
        type: c.type === 'ref' ? `code:${c.ref?.table ?? ''}` : c.type,
        description_ar: c.desc,
        example: c.example,
      })),
      template_url: def.import
        ? `/api/v1/data-io/entities/${def.key}/template`
        : null,
      export_url: `/api/v1/exports/${def.key}`,
      available: (def.requires_tables ?? []).every((t) => !missing.has(t)),
      import_blocked_reason: def.import
        ? null
        : (def.import_blocked_reason ?? null),
    };
  }

  /* every entity: table-driven + the service-based exporters / importers */
  async entities(
    user: AuthenticatedUserContext,
    filter: { module?: string; kind?: string; include_inactive?: boolean },
  ): Promise<DataEntityInfo[]> {
    const inactive = await this.inactiveKeys();
    const sensitive = this.sensitiveKeys();
    const missing = await this.missingTables();
    const out: DataEntityInfo[] = DATA_ENTITIES.map((def) =>
      this.fromTable(def, user, inactive, missing),
    );
    const seen = new Set(out.map((e) => e.key));

    for (const exporter of EXPORTERS) {
      if (seen.has(exporter.key)) continue;

      const importer = IMPORTERS.find((i) => i.key === exporter.key);

      seen.add(exporter.key);
      out.push({
        key: exporter.key,
        title: exporter.title,
        title_ar: exporter.title_ar,
        module: exporter.module,
        kind: [
          'journal-entries',
          'pos-invoices',
          'pos-refunds',
          'purchase-orders',
          'supplier-invoices',
          'supplier-payments',
          'sales-invoices',
          'payroll-runs',
          'stock-balances',
          'trial-balance',
          'income-statement',
          'balance-sheet',
          'cash-flow',
          'equity-changes',
          'vat-return',
          'output-tax-ledger',
          'input-tax-ledger',
        ].includes(exporter.key)
          ? 'transaction'
          : 'master',
        engine: 'service',
        supports_export: true,
        supports_import: importer !== undefined,
        supports_upsert: false,
        is_sensitive: sensitive.has(exporter.key),
        is_active: !inactive.has(exporter.key),
        view_permission: exporter.permission,
        import_permission: importer?.permission ?? null,
        can_export: this.holds(user, exporter.permission),
        can_import:
          importer !== undefined &&
          this.holds(user, 'dio.import.run') &&
          (importer.permissionScope === 'any'
            ? this.holds(user, importer.permission)
            : this.holdsTenant(user, importer.permission)),
        depends_on: [],
        natural_key: [],
        columns: (importer?.columns ?? []).map((c) => ({
          name: c.name,
          required: c.required,
          type: 'text',
          description_ar: c.description_ar,
          example: c.example,
        })),
        template_url: importer
          ? `/api/v1/data-io/entities/${exporter.key}/template`
          : null,
        export_url: `/api/v1/exports/${exporter.key}`,
        available: true,
        import_blocked_reason: importer
          ? null
          : (N3_SERVICE_IMPORT_BLOCKED[exporter.key] ?? null),
      });
    }

    return out
      .filter((e) => (filter.include_inactive === true ? true : e.is_active))
      .filter((e) => (filter.module ? e.module === filter.module : true))
      .filter((e) => (filter.kind ? e.kind === filter.kind : true))
      .sort(
        (a, b) =>
          a.module.localeCompare(b.module) || a.key.localeCompare(b.key),
      );
  }

  async setActive(
    key: string,
    isActive: boolean,
    user: AuthenticatedUserContext,
    ip: string | null,
  ): Promise<{ entity_key: string; is_active: boolean }> {
    const known =
      DATA_ENTITY_MAP.has(key) || EXPORTERS.some((e) => e.key === key);

    if (!known) {
      throw new NotFoundException({
        code: 'ENTITY_NOT_FOUND',
        message: `There is no data entity '${key}'.`,
      });
    }

    await this.db()('dio_entity_settings')
      .withSchema(APP)
      .insert({
        entity_key: key,
        is_active: isActive,
        updated_at: new Date(),
        updated_by: user.claims.sub,
      })
      .onConflict('entity_key')
      .merge({
        is_active: isActive,
        updated_at: new Date(),
        updated_by: user.claims.sub,
      });
    await this.audit.record({
      actorUserId: user.claims.sub,
      action: 'dio.entity.configure',
      entityType: 'data_entity',
      entityId: key,
      details: { is_active: isActive },
      ip,
    });

    return { entity_key: key, is_active: isActive };
  }

  /* ------------------------------ template --------------------------- */

  template(
    key: string,
    format: 'xlsx' | 'csv',
    user: AuthenticatedUserContext,
  ) {
    const def = DATA_ENTITY_MAP.get(key);

    if (def && !this.isServiceImport(def)) {
      this.assertImport(user, def);

      return this.engine.template(def, format);
    }

    return this.legacyImport.template(key, format, user);
  }

  private assertImport(
    user: AuthenticatedUserContext,
    def: DataEntityDef,
  ): void {
    if (!def.import || !def.permission_import) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_NOT_SUPPORTED',
        message: `'${def.key}' can be exported but not imported.`,
      });
    }

    for (const [code, tenant] of [
      ['dio.import.run', false],
      [def.permission_import, true],
    ] as [string, boolean][]) {
      const ok = tenant ? this.holdsTenant(user, code) : this.holds(user, code);

      if (!ok) {
        throw new ForbiddenException({
          statusCode: 403,
          code: 'PERMISSION_DENIED',
          message: `Permission '${code}' is required.`,
          required_permission: code,
        });
      }
    }
  }

  /* ------------------------------- import ---------------------------- */

  async import(
    key: string,
    mode: 'validate' | 'commit',
    file: UploadedImportFile | undefined,
    dto: DataImportOptionsDto,
    user: AuthenticatedUserContext,
    ip: string | null,
  ): Promise<EngineReport | ServiceImportResult> {
    if (!(await this.isActive(key))) {
      throw new UnprocessableEntityException({
        code: 'ENTITY_INACTIVE',
        message: `The entity '${key}' is switched off for import / export.`,
      });
    }

    const policy: DuplicatePolicy = dto.on_duplicate ?? 'insert_only';
    const allOrNothing = dto.all_or_nothing !== false;
    const tableDef = DATA_ENTITY_MAP.get(key);
    const def =
      tableDef && !this.isServiceImport(tableDef) ? tableDef : undefined;

    if (!def) {
      /* service-based importer (inventory-items, suppliers, customers) */
      const importer = IMPORTERS.find((i) => i.key === key);

      if (!importer) {
        throw new NotFoundException({
          code: 'ENTITY_NOT_FOUND',
          message: `There is no importable entity '${key}'.`,
        });
      }

      if (!this.holds(user, 'dio.import.run')) {
        throw new ForbiddenException({
          statusCode: 403,
          code: 'PERMISSION_DENIED',
          message: "Permission 'dio.import.run' is required.",
          required_permission: 'dio.import.run',
        });
      }

      if (policy === 'upsert') {
        throw new UnprocessableEntityException({
          code: 'UPSERT_NOT_SUPPORTED',
          message: `'${key}' is created through its module rules; updating existing rows by import is not supported.`,
        });
      }

      const report: unknown =
        mode === 'validate'
          ? await this.legacyImport.validate(key, file, dto.sheet, user, ip)
          : await this.legacyImport.commit(
              key,
              file,
              dto.sheet,
              !allOrNothing,
              user,
              ip,
            );

      return { engine: 'service', atomic: false, report };
    }

    this.assertImport(user, def);

    if (!file || file.size === 0) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_FILE_REQUIRED',
        message: "Send the file in the multipart field 'file' (.xlsx or .csv).",
      });
    }

    const options = {
      on_duplicate: policy,
      all_or_nothing: allOrNothing,
      max_rows: this.maxRows,
    };
    let report: EngineReport | null = null;
    let failure: unknown = null;

    try {
      report = await this.engine.run(
        def,
        file.buffer,
        file.originalname,
        dto.sheet,
        options,
        mode === 'validate',
      );
    } catch (error) {
      failure = error;
    }

    const body =
      report ??
      (failure instanceof UnprocessableEntityException
        ? ((failure.getResponse() as { report?: EngineReport }).report ?? null)
        : null);

    await this.db()('dio_import_jobs')
      .withSchema(APP)
      .insert({
        entity_key: key,
        mode,
        file_name: file.originalname.slice(0, 255),
        file_sha256: body?.file_sha256 ?? null,
        on_duplicate: policy,
        all_or_nothing: allOrNothing,
        status: report
          ? mode === 'validate'
            ? 'validated'
            : 'committed'
          : body
            ? 'rejected'
            : 'failed',
        total_rows: body?.total_rows ?? 0,
        valid_rows: body?.valid_rows ?? 0,
        invalid_rows: body?.invalid_rows ?? 0,
        inserted: report?.inserted ?? 0,
        updated: report?.updated ?? 0,
        skipped: report?.skipped ?? 0,
        failed: body?.failed ?? 0,
        report: body
          ? JSON.stringify({ errors: body.errors.slice(0, 200) })
          : null,
        created_by: user.claims.sub,
        created_by_name: user.user.full_name,
      });
    await this.audit.record({
      actorUserId: user.claims.sub,
      action: mode === 'validate' ? 'import.validate' : 'import.commit',
      entityType: 'import',
      entityId: key,
      details: {
        engine: 'table',
        file: file.originalname,
        on_duplicate: policy,
        all_or_nothing: allOrNothing,
        rows: body?.total_rows ?? 0,
        inserted: report?.inserted ?? 0,
        updated: report?.updated ?? 0,
        skipped: report?.skipped ?? 0,
        outcome: report ? 'ok' : 'rejected',
      },
      ip,
    });

    if (failure) throw failure as Error;

    return report as EngineReport;
  }

  async importHistory(page: number, limit: number, key: string | undefined) {
    const build = () => {
      const q = this.db()('dio_import_jobs').withSchema(APP);

      if (key) void q.where({ entity_key: key });

      return q;
    };
    const [items, count] = await Promise.all([
      build()
        .select<Record<string, unknown>[]>('*')
        .orderBy('created_at', 'desc')
        .limit(limit)
        .offset((page - 1) * limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return { items, total: Number(count?.count ?? 0), page, limit };
  }
}
