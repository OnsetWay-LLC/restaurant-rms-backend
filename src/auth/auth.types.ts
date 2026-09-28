export type AuthUserStatus = 'active' | 'suspended' | 'terminated';

export interface AuthUserRecord {
  id: string;

  employee_id: string | null;

  username: string;
  email: string | null;
  email_verified_at: Date | null;
  phone: string | null;
  full_name: string;

  password_hash: string | null;
  password_changed_at: Date | null;

  pin_hash: string | null;
  pin_changed_at: Date | null;

  mfa_enabled: boolean;
  mfa_secret_ref: string | null;

  default_branch_id: string | null;
  locale_code: string | null;

  status: AuthUserStatus;

  failed_login_count: number;
  locked_until: Date | null;
  last_login_at: Date | null;

  must_change_password: boolean;

  deactivated_at: Date | null;
  deactivated_reason: string | null;

  created_by: string | null;
  updated_by: string | null;

  created_at: Date;
  updated_at: Date | null;
}

export interface AuthAccessTokenPayload {
  sub: string;
  sid: string;
  rid: string;

  branch_id: string | null;

  allowed_branches: string[];

  roles: string[];

  perm_hash: string;

  mfa: boolean;
}

export interface AuthAccessTokenClaims extends AuthAccessTokenPayload {
  jti: string;
}

export interface LoginSuccessResponse {
  access_token: string;
  refresh_token: string;
  expires_at: string;

  session_id: string;

  user: {
    id: string;
    email: string | null;
    full_name: string;
    default_branch_id: string | null;
    must_change_password: boolean;
    mfa_enabled: boolean;
  };
}

export interface AuthSessionRecord {
  id: string;

  user_id: string;
  device_id: string | null;

  refresh_token_hash: string;

  issued_at: Date;
  expires_at: Date;

  revoked_at: Date | null;
  revoked_by: string | null;

  last_active_at: Date;

  ip_address: string | null;

  mfa_satisfied_at: Date | null;
}

export interface CreateAuthSessionRecord {
  id: string;

  user_id: string;
  device_id: string | null;

  refresh_token_hash: string;

  expires_at: Date;

  ip_address: string | null;

  mfa_satisfied_at?: Date | null;
}

export interface RefreshSuccessResponse {
  access_token: string;
  refresh_token: string;
  expires_at: string;
  session_id: string;
}

export interface LogoutSuccessResponse {
  success: true;
}

export type MfaChallengeAction = 'verify';

export interface MfaChallengeTokenPayload {
  sub: string;
  rid: string;

  device_id: string | null;

  challenge_id: string;

  action: MfaChallengeAction;

  purpose: 'mfa';
}

export interface MfaChallengeTokenClaims extends MfaChallengeTokenPayload {
  jti: string;
}

export interface MfaRequiredResponse {
  mfa_required: true;

  mfa_action: 'verify';

  method: 'email';

  destination: string;

  challenge_token: string;

  challenge_expires_at: string;

  code_expires_at: string;
}

export type LoginResponse = LoginSuccessResponse | MfaRequiredResponse;
