export type AuthorizationScopeType = 'tenant' | 'branch' | 'station';

export type PermissionEffect = 'allow' | 'deny';

export interface AuthorizationPermissionGrant {
  code: string;
  effect: PermissionEffect;
}

export interface AuthorizationAssignment {
  assignment_id: string;

  role_id: string;
  role_code: string;
  role_name: string;

  requires_mfa: boolean;

  scope_type: AuthorizationScopeType;

  branch_id: string | null;
  station_id: string | null;

  permissions: AuthorizationPermissionGrant[];
}

export interface AuthorizationContext {
  user_id: string;

  roles: string[];

  assignments: AuthorizationAssignment[];

  /*
   * Branches التي لدى المستخدم Assignments
   * صريحة عليها.
   */
  allowed_branches: string[];

  /*
   * tenant scope في معماريتنا تعني:
   * صلاحية على مستوى Restaurant كاملة.
   *
   * لأن كل Restaurant عندنا لها DB مستقلة.
   */
  has_tenant_scope: boolean;

  /*
   * true إذا أي Role فعالة
   * requires_mfa = true.
   */
  requires_mfa: boolean;

  /*
   * Fingerprint ثابت للـauthorization state.
   */
  perm_hash: string;
}
