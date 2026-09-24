import type {
  AuthAccessTokenClaims,
  AuthSessionRecord,
  AuthUserRecord,
} from './auth.types';

import type { AuthorizationContext } from './authorization/authorization.types';

export interface AuthenticatedUserContext {
  claims: AuthAccessTokenClaims;

  user: AuthUserRecord;

  session: AuthSessionRecord;

  authorization: AuthorizationContext;
}
