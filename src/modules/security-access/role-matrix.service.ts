import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../database/database.service';
import { buildCsv } from '../system-tools/common/csv-writer';
import type { CsvValue } from '../system-tools/common/csv-writer';
import { buildXlsx } from '../system-tools/common/xlsx-writer';

const APP = 'app';

interface RoleLite {
  id: string;
  code: string;
  name: string;
}

interface PermissionLite {
  id: string;
  code: string;
  name: string;
  owner_module: string | null;
}

interface GrantLite {
  role_id: string;
  permission_id: string;
  effect: string;
}

export interface RoleMatrix {
  roles: { code: string; name: string }[];
  rows: {
    permission: string;
    name: string;
    module: string | null;
    /* role code -> allow | deny (missing = not granted) */
    grants: Record<string, string>;
  }[];
}

/* FR-SEC-029: permission x role matrix (direct grants; inherited ones are not expanded) */
@Injectable()
export class RoleMatrixService {
  constructor(private readonly databaseService: DatabaseService) {}

  async build(): Promise<RoleMatrix> {
    const db = this.databaseService.getConnection();
    const [roles, permissions, grants] = await Promise.all([
      db('sec_roles')
        .withSchema(APP)
        .select<RoleLite[]>('id', 'code', 'name')
        .orderBy('code'),
      db('sec_permissions')
        .withSchema(APP)
        .where({ is_active: true })
        .select<PermissionLite[]>('id', 'code', 'name', 'owner_module')
        .orderBy('code'),
      db('sec_role_permissions')
        .withSchema(APP)
        .select<GrantLite[]>('role_id', 'permission_id', 'effect'),
    ]);
    const roleCode = new Map(roles.map((role) => [role.id, role.code]));
    const byPermission = new Map<string, Record<string, string>>();

    for (const grant of grants) {
      const code = roleCode.get(grant.role_id);

      if (!code) continue;

      const entry = byPermission.get(grant.permission_id) ?? {};

      entry[code] = grant.effect;
      byPermission.set(grant.permission_id, entry);
    }

    return {
      roles: roles.map((role) => ({ code: role.code, name: role.name })),
      rows: permissions.map((permission) => ({
        permission: permission.code,
        name: permission.name,
        module: permission.owner_module,
        grants: byPermission.get(permission.id) ?? {},
      })),
    };
  }

  private table(matrix: RoleMatrix): { headers: string[]; rows: CsvValue[][] } {
    return {
      headers: [
        'permission',
        'name',
        'module',
        ...matrix.roles.map((role) => role.code),
      ],
      rows: matrix.rows.map((row) => [
        row.permission,
        row.name,
        row.module,
        ...matrix.roles.map((role) => row.grants[role.code] ?? ''),
      ]),
    };
  }

  csv(matrix: RoleMatrix): Buffer {
    const { headers, rows } = this.table(matrix);

    return buildCsv(headers, rows);
  }

  xlsx(matrix: RoleMatrix): Buffer {
    const { headers, rows } = this.table(matrix);

    return buildXlsx(
      [
        {
          name: 'Role matrix',
          columns: headers.map((header, index) => ({
            header,
            width: index === 0 ? 38 : index === 1 ? 34 : 14,
          })),
          rows,
        },
      ],
      { rtl: false, tzOffsetMinutes: 0 },
    );
  }
}
