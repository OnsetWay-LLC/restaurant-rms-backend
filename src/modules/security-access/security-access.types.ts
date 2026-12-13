export interface SecurityPermissionRecord {
  id: string;
  code: string;
  name: string;
  owner_module: string;
  description: string | null;
  is_active: boolean;
  /*
   * 4.4 — granted restaurant-wide only (not per branch).
   */
  tenant_only: boolean;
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
  archived_at?: Date | null;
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

/*
 * ============================================
 * USERS (FR-SEC-001 — read endpoints)
 * ============================================
 *
 * Secrets are never part of these shapes:
 * password_hash, pin_hash and mfa_secret_ref
 * are not selected by the repository.
 */
export type SecurityUserStatus = 'active' | 'suspended' | 'terminated';

export interface SecurityUserListItem {
  id: string;
  username: string;
  email: string | null;
  email_verified_at: Date | null;
  phone: string | null;
  full_name: string;
  status: SecurityUserStatus;
  default_branch_id: string | null;
  mfa_enabled: boolean;
  last_login_at: Date | null;
  created_at: Date;

  /*
   * Codes of the roles directly assigned to the user
   * through currently active scope assignments.
   */
  roles: string[];
}

/* A11: 'archived' = archived users only, 'all' = archived and not archived. */
export type SecurityUserListStatus = SecurityUserStatus | 'archived' | 'all';

export interface SecurityUserListFilters {
  search?: string;
  status?: SecurityUserListStatus;
  limit: number;
  offset: number;
}

export interface SecurityUserListResult {
  items: SecurityUserListItem[];
  total: number;
  page: number;
  limit: number;
}

export interface SecurityUserProfile {
  id: string;
  employee_id: string | null;
  username: string;
  email: string | null;
  email_verified_at: Date | null;
  phone: string | null;
  full_name: string;
  status: SecurityUserStatus;
  default_branch_id: string | null;
  locale_code: string | null;
  mfa_enabled: boolean;
  must_change_password: boolean;
  last_login_at: Date | null;
  locked_until: Date | null;
  deactivated_at: Date | null;
  deactivated_reason: string | null;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date | null;
}

/*
 * One row per scope assignment, joined with role and branch
 * so the frontend does not need extra lookups.
 */
export interface SecurityUserRoleAssignmentRow {
  assignment_id: string;

  role_id: string;
  role_code: string;
  role_name: string;

  scope_type: SecurityScopeType;

  branch_id: string | null;
  branch_code: string | null;
  branch_name: string | null;

  station_id: string | null;

  effective_from: Date;
  effective_to: Date | null;

  created_by: string | null;
  created_at: Date;
}

export interface SecurityUserRoleAssignment {
  assignment_id: string;

  role: {
    id: string;
    code: string;
    name: string;
  };

  scope_type: SecurityScopeType;

  branch: {
    id: string;
    code: string;
    name: string;
  } | null;

  station_id: string | null;

  is_active: boolean;

  effective_from: Date;
  effective_to: Date | null;

  created_by: string | null;
  created_at: Date;
}

/*
 * ============================================
 * USERS (FR-SEC-001 — create / update)
 * ============================================
 */
export type CreatedSecurityUser = SecurityUserProfile & {
  /*
   * false when the verification email could not be sent;
   * the OWNER can resend it.
   */
  verification_email_sent: boolean;
};

export interface CreateSecurityUserRecord {
  username: string;
  full_name: string;
  email: string;
  phone: string | null;
  default_branch_id: string | null;
  password_hash: string;
  password_changed_at: Date;
  must_change_password: boolean;
  status: SecurityUserStatus;
  created_by: string;
}

export interface UpdateSecurityUserRecord {
  full_name?: string;
  default_branch_id?: string | null;
  status?: SecurityUserStatus;
  deactivated_at?: Date | null;
  deactivated_reason?: string | null;
  updated_by: string;
  updated_at: Date;
}
