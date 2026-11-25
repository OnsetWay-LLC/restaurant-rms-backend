import { Injectable } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { buildCsv } from '../../system-tools/common/csv-writer';
import { buildXlsx } from '../../system-tools/common/xlsx-writer';
import { ReportPrintService } from '../print/report-print.service';
import type { PrintedFile } from '../print/report-print.service';
import type { PrintCell, PrintColumn } from '../print/report-print.types';

const APP = 'app';

interface RoleRow {
  id: string;
  code: string;
  name: string;
}

interface PermRow {
  id: string;
  code: string;
  name: string;
  owner_module: string;
}

interface GrantRow {
  role_id: string;
  permission_id: string;
  effect: string;
}

export interface RoleMatrixFile {
  filename: string;
  contentType: string;
  data: Buffer;
}

export interface RoleMatrixData {
  roles: RoleRow[];
  permissions: PermRow[];
  cells: Map<string, string>;
}

/* SEC: role x permission matrix export (direct grants only, no inheritance) */
@Injectable()
export class RoleMatrixService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly printer: ReportPrintService,
  ) {}

  async load(): Promise<RoleMatrixData> {
    const db = this.databaseService.getConnection();
    const [roles, permissions, grants] = await Promise.all([
      db('sec_roles')
        .withSchema(APP)
        .where({ is_active: true })
        .select<RoleRow[]>('id', 'code', 'name')
        .orderBy('code'),
      db('sec_permissions')
        .withSchema(APP)
        .where({ is_active: true })
        .select<PermRow[]>('id', 'code', 'name', 'owner_module')
        .orderBy('code'),
      db('sec_role_permissions')
        .withSchema(APP)
        .select<GrantRow[]>('role_id', 'permission_id', 'effect'),
    ]);
    const cells = new Map<string, string>();

    for (const g of grants)
      cells.set(`${g.role_id}:${g.permission_id}`, g.effect);

    return { roles, permissions, cells };
  }

  private mark(data: RoleMatrixData, role: RoleRow, perm: PermRow): string {
    const effect = data.cells.get(`${role.id}:${perm.id}`);

    return effect === 'allow' ? 'allow' : effect === 'deny' ? 'deny' : '';
  }

  async export(
    format: 'xlsx' | 'csv' | 'html',
    lang: 'ar' | 'en',
    autoprint: boolean,
    user: AuthenticatedUserContext,
  ): Promise<RoleMatrixFile> {
    const data = await this.load();
    const stamp = new Date().toISOString().slice(0, 10);
    const headers = [
      lang === 'ar' ? 'الصلاحية' : 'Permission',
      lang === 'ar' ? 'الوحدة' : 'Module',
      lang === 'ar' ? 'الوصف' : 'Name',
      ...data.roles.map((r) => r.code),
    ];
    const rows: (string | null)[][] = data.permissions.map((p) => [
      p.code,
      p.owner_module,
      p.name,
      ...data.roles.map((r) => this.mark(data, r, p)),
    ]);

    if (format === 'csv') {
      return {
        filename: `role-matrix-${stamp}.csv`,
        contentType: 'text/csv; charset=utf-8',
        data: buildCsv(headers, rows),
      };
    }

    if (format === 'xlsx') {
      const buffer = buildXlsx(
        [
          {
            name: lang === 'ar' ? 'مصفوفة الصلاحيات' : 'Role matrix',
            columns: headers.map((header, index) => ({
              header,
              type: 'text' as const,
              width: index === 0 ? 40 : index < 3 ? 24 : 14,
            })),
            rows,
            freezeHeader: true,
            autoFilter: true,
          },
        ],
        { rtl: lang === 'ar' },
      );

      return {
        filename: `role-matrix-${stamp}.xlsx`,
        contentType:
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        data: buffer,
      };
    }

    const columns: PrintColumn[] = headers.map((label, index) => ({
      key: `c${String(index)}`,
      label,
      type: 'text' as const,
    }));
    const printable: Record<string, PrintCell>[] = rows.map((row) => {
      const out: Record<string, PrintCell> = {};

      row.forEach((value, index) => {
        out[`c${String(index)}`] =
          index >= 3
            ? value === 'allow'
              ? '✓'
              : value === 'deny'
                ? '✗'
                : ''
            : value;
      });

      return out;
    });
    const file: PrintedFile = await this.printer.render(
      {
        title:
          lang === 'ar'
            ? 'مصفوفة الأدوار والصلاحيات'
            : 'Role and permission matrix',
        description:
          lang === 'ar'
            ? 'الصلاحيات الممنوحة مباشرة لكل دور (✓ سماح، ✗ منع). لا يشمل الصلاحيات الموروثة.'
            : 'Permissions granted directly to each role (allow / deny). Inheritance is not included.',
        filters: [],
        columns,
        rows: printable,
        totals: null,
        note: null,
        lang,
        orientation: 'landscape',
      },
      user,
      {
        kind: 'role_matrix',
        reportCode: 'sec.role_matrix',
        branchId: null,
        params: { format },
        autoprint,
      },
    );

    return {
      filename: file.filename,
      contentType: file.contentType,
      data: file.data,
    };
  }
}
