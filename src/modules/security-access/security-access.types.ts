export interface SecurityPermissionRecord {
  id: string;
  code: string;
  name: string;
  owner_module: string;
  description: string | null;
  is_active: boolean;
}

export interface SecurityRoleRecord {
  id: string;
  code: string;
  name: string;
  description: string | null;
  is_system_role: boolean;
  is_active: boolean;
  requires_mfa: boolean;
  parent_role_id: string | null;
}

export type RolePermissionEffect = 'allow' | 'deny';

export interface RolePermissionRecord {
  permission_id: string;
  permission_code: string;
  permission_name: string;
  owner_module: string;
  effect: RolePermissionEffect;
}

export type SecurityScopeType = 'tenant' | 'branch' | 'station';

export interface UserRoleScopeAssignmentRecord {
  id: string;
  user_id: string;
  role_id: string;
  scope_type: SecurityScopeType;
  branch_id: string | null;
  station_id: string | null;
  effective_from: Date;
  effective_to: Date | null;
  created_by: string | null;
  created_at: Date;
  updated_by: string | null;
  updated_at: Date | null;
}

/*
 * Applications currently available to internal restaurant users.
 *
 * customer-web is intentionally not included here because it is a
 * customer-facing application with its own customer authentication flow.
 */
export type SecurityApplicationCode = 'restaurant' | 'pos' | 'kds';

export interface SecurityApplicationAccess {
  code: SecurityApplicationCode;

  /*
   * true when the application access permission is effective
   * at restaurant-wide / tenant scope.
   */
  tenant_access: boolean;

  /*
   * Final branch access after:
   *
   * Role inheritance
   * +
   * ALLOW / DENY
   * +
   * Tenant / branch scope resolution
   */
  branch_ids: string[];
}
