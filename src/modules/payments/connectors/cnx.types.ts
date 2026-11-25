export const CNX_AUTH_TYPES = [
  'none',
  'api_key_header',
  'api_key_query',
  'bearer',
  'basic',
  'oauth2_client_credentials',
] as const;
export type CnxAuthType = (typeof CNX_AUTH_TYPES)[number];

export const CNX_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type CnxMethod = (typeof CNX_METHODS)[number];

export const CNX_TRANSFORMS = [
  'string',
  'number',
  'boolean',
  'upper',
  'lower',
  'trim',
  'iso_date',
  'json',
] as const;
export type CnxTransform = (typeof CNX_TRANSFORMS)[number];

/* credential field names each auth type needs */
export const CNX_CREDENTIAL_FIELDS: Record<CnxAuthType, string[]> = {
  none: [],
  api_key_header: ['api_key'],
  api_key_query: ['api_key'],
  bearer: ['token'],
  basic: ['username', 'password'],
  oauth2_client_credentials: ['client_id', 'client_secret'],
};

export interface MappingRule {
  to: string;
  from?: string;
  value?: unknown;
  default?: unknown;
  transform?: CnxTransform;
  required?: boolean;
}

export interface ConnectorRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  base_url: string;
  auth_type: CnxAuthType;
  auth_config: Record<string, unknown>;
  credentials_enc: string | null;
  default_headers: Record<string, string>;
  timeout_ms: number;
  retry_max: number;
  retry_backoff_ms: number;
  enabled: boolean;
  created_by: string | null;
  created_at: Date;
  updated_by: string | null;
  updated_at: Date | null;
}

export interface EndpointRow {
  id: string;
  connector_id: string;
  code: string;
  name: string;
  method: CnxMethod;
  path: string;
  query_template: Record<string, unknown>;
  headers_template: Record<string, unknown>;
  body_template: unknown;
  request_mapping: MappingRule[];
  response_mapping: MappingRule[];
  success_statuses: number[];
  idempotent: boolean;
  is_active: boolean;
  created_at: Date;
  updated_at: Date | null;
}

export interface RequestLogRow {
  id: string;
  connector_id: string;
  endpoint_id: string | null;
  endpoint_code: string | null;
  trigger: 'test' | 'api' | 'system';
  method: string;
  url: string;
  request_headers: Record<string, string>;
  request_body: string | null;
  response_status: number | null;
  response_body: string | null;
  attempts: number;
  duration_ms: number;
  ok: boolean;
  error: string | null;
  correlation_id: string | null;
  created_by: string | null;
  created_at: Date;
}

export interface ConnectorCallResult {
  ok: boolean;
  dry_run: boolean;
  status: number | null;
  attempts: number;
  duration_ms: number;
  /* the response after response_mapping (or the parsed response when there is no mapping) */
  data: unknown;
  error: string | null;
  log_id: string | null;
  /* only for dry_run: the request exactly as it would be sent (secrets masked) */
  request: {
    method: string;
    url: string;
    headers: Record<string, string>;
    body: unknown;
  } | null;
}
