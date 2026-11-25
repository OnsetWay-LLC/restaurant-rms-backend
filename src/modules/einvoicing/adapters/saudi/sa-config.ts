import type { Environment } from '../../einvoicing.constants';
import type {
  AdapterSettings,
  FieldSpec,
  SettingsIssue,
} from '../adapter.types';

/*
 * Settings of the Saudi (ZATCA) adapter: the config keys, the credential keys
 * and their validation. Pure functions.
 */

export const SA_STAGES = ['developer-portal', 'simulation', 'core'] as const;
export type SaStage = (typeof SA_STAGES)[number];

export const SA_CURVES = ['secp256k1', 'prime256v1'] as const;
export type SaCurve = (typeof SA_CURVES)[number];

export const SA_INVOICE_TYPE_MASKS = ['1100', '1000', '0100'] as const;
export type SaInvoiceTypeMask = (typeof SA_INVOICE_TYPE_MASKS)[number];

export const SA_MOCK_RESULTS = ['accepted', 'warning', 'rejected'] as const;
export type SaMockResult = (typeof SA_MOCK_RESULTS)[number];

export const SA_BASE_HOST = 'https://gw-fatoora.zatca.gov.sa/e-invoicing';

/* UN/CEFACT 5305 exemption reason codes ZATCA accepts (VATEX-SA-*) */
export const SA_EXEMPTION_REASONS: Record<string, string> = {
  'VATEX-SA-29':
    'Financial services mentioned in Article 29 of the VAT Regulations',
  'VATEX-SA-29-7':
    'Life insurance services mentioned in Article 29 of the VAT Regulations',
  'VATEX-SA-30':
    'Real estate transactions mentioned in Article 30 of the VAT Regulations',
  'VATEX-SA-32': 'Export of goods',
  'VATEX-SA-33': 'Export of services',
  'VATEX-SA-34-1': 'The international transport of goods',
  'VATEX-SA-34-2': 'International transport of passengers',
  'VATEX-SA-34-3':
    'Services directly connected and incidental to a supply of international passenger transport',
  'VATEX-SA-34-4': 'Supply of a qualifying means of transport',
  'VATEX-SA-34-5':
    'Any services relating to Goods or passenger transportation, as defined in article twenty five of these Regulations',
  'VATEX-SA-35': 'Medicines and medical equipment',
  'VATEX-SA-36': 'Qualifying metals',
  'VATEX-SA-EDU': 'Private education to citizen',
  'VATEX-SA-HEA': 'Private healthcare to citizen',
  'VATEX-SA-MLTRY': 'Supply of qualified military goods',
};

export interface SaConfig {
  stage: SaStage;
  base_url: string | null;
  accept_language: 'en' | 'ar';
  timeout_ms: number;
  mock: boolean;
  mock_result: SaMockResult;
  invoice_mode: 'auto' | 'simplified_only';
  utc_offset_minutes: number;
  use_utc_timestamps: boolean;

  seller_name: string | null;
  seller_vat_number: string | null;
  seller_crn: string | null;
  seller_street: string | null;
  seller_building_number: string | null;
  seller_district: string | null;
  seller_city: string | null;
  seller_postal_code: string | null;

  zero_rated_reason_code: string | null;
  exempt_reason_code: string | null;

  /* onboarding */
  branch_name: string | null;
  industry: string | null;
  egs_solution_name: string | null;
  egs_model: string | null;
  egs_uuid: string | null;
  invoice_type_mask: SaInvoiceTypeMask;
  key_curve: SaCurve;
  csr_template_name: string | null;
}

function pickString(
  config: Record<string, unknown>,
  key: string,
): string | null {
  const value = config[key];

  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number') return String(value);

  return null;
}

function pickBool(config: Record<string, unknown>, key: string): boolean {
  const value = config[key];

  return value === true || value === 'true';
}

function pickOne<T extends string>(
  config: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const value = pickString(config, key);

  return allowed.find((a) => a === value) ?? fallback;
}

export function defaultStage(environment: Environment): SaStage {
  return environment === 'production' ? 'core' : 'developer-portal';
}

export function parseSaConfig(
  config: Record<string, unknown>,
  environment: Environment,
): SaConfig {
  const timeout = Number(config.timeout_ms);
  const offset = Number(config.utc_offset_minutes);

  return {
    stage: pickOne(config, 'zatca_stage', SA_STAGES, defaultStage(environment)),
    base_url: pickString(config, 'base_url'),
    accept_language: pickOne(
      config,
      'accept_language',
      ['en', 'ar'] as const,
      'en',
    ),
    timeout_ms: Number.isFinite(timeout) && timeout >= 1000 ? timeout : 30000,
    mock: pickBool(config, 'mock'),
    mock_result: pickOne(config, 'mock_result', SA_MOCK_RESULTS, 'accepted'),
    invoice_mode: pickOne(
      config,
      'invoice_mode',
      ['auto', 'simplified_only'] as const,
      'auto',
    ),
    utc_offset_minutes: Number.isFinite(offset) ? Math.trunc(offset) : 180,
    use_utc_timestamps: pickBool(config, 'use_utc_timestamps'),
    seller_name: pickString(config, 'seller_name'),
    seller_vat_number: pickString(config, 'seller_vat_number'),
    seller_crn: pickString(config, 'seller_crn'),
    seller_street: pickString(config, 'seller_street'),
    seller_building_number: pickString(config, 'seller_building_number'),
    seller_district: pickString(config, 'seller_district'),
    seller_city: pickString(config, 'seller_city'),
    seller_postal_code: pickString(config, 'seller_postal_code'),
    zero_rated_reason_code: pickString(config, 'zero_rated_reason_code'),
    exempt_reason_code: pickString(config, 'exempt_reason_code'),
    branch_name: pickString(config, 'branch_name'),
    industry: pickString(config, 'industry'),
    egs_solution_name: pickString(config, 'egs_solution_name'),
    egs_model: pickString(config, 'egs_model'),
    egs_uuid: pickString(config, 'egs_uuid'),
    invoice_type_mask: pickOne(
      config,
      'invoice_type_mask',
      SA_INVOICE_TYPE_MASKS,
      '1100',
    ),
    key_curve: pickOne(config, 'key_curve', SA_CURVES, 'secp256k1'),
    csr_template_name: pickString(config, 'csr_template_name'),
  };
}

/* ------------------------------- helpers ------------------------------- */

/* 15 digits, starts and ends with 3 */
export function isValidVat(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^3\d{13}3$/.test(value);
}

export function baseUrlOf(cfg: SaConfig): string {
  const base = cfg.base_url ?? `${SA_BASE_HOST}/${cfg.stage}`;

  return base.replace(/\/+$/, '');
}

/* the certificate template that the CSR must name for each environment */
export function templateNameOf(cfg: SaConfig): string {
  if (cfg.csr_template_name) return cfg.csr_template_name;

  switch (cfg.stage) {
    case 'core':
      return 'ZATCA-Code-Signing';
    case 'simulation':
      return 'PREZATCA-Code-Signing';
    case 'developer-portal':
      return 'TSTZATCA-Code-Signing';
  }
}

/* ------------------------------ field specs ------------------------------ */

export const SA_CREDENTIAL_FIELDS: FieldSpec[] = [
  {
    key: 'private_key',
    label: 'Device private key (PEM) - written by the generate-csr action',
    location: 'credentials',
    type: 'secret',
    required: false,
    help: 'EC private key of this solution unit. Never leaves the server; losing it means onboarding again.',
  },
  {
    key: 'csid_certificate',
    label: 'Compliance CSID (binarySecurityToken) - written by compliance-csid',
    location: 'credentials',
    type: 'secret',
    required: false,
  },
  {
    key: 'csid_secret',
    label: 'Compliance CSID secret - written by compliance-csid',
    location: 'credentials',
    type: 'secret',
    required: false,
  },
  {
    key: 'csid_request_id',
    label: 'Compliance request id - written by compliance-csid',
    location: 'credentials',
    type: 'secret',
    required: false,
  },
  {
    key: 'production_certificate',
    label: 'Production CSID (binarySecurityToken) - written by production-csid',
    location: 'credentials',
    type: 'secret',
    required: false,
  },
  {
    key: 'production_secret',
    label: 'Production CSID secret - written by production-csid',
    location: 'credentials',
    type: 'secret',
    required: false,
  },
  {
    key: 'production_request_id',
    label: 'Production CSID request id - written by production-csid',
    location: 'credentials',
    type: 'secret',
    required: false,
  },
];

function text(
  key: string,
  label: string,
  required: boolean,
  help?: string,
): FieldSpec {
  return { key, label, location: 'config', type: 'string', required, help };
}

export const SA_CONFIG_FIELDS: FieldSpec[] = [
  text(
    'seller_vat_number',
    'Seller VAT number, 15 digits starting and ending with 3 (default: restaurant profile tax number)',
    false,
  ),
  text(
    'seller_name',
    'Seller registered name (default: restaurant profile legal name)',
    false,
  ),
  text('seller_crn', 'Commercial registration number (CRN)', true),
  text('seller_street', 'Seller street name', true),
  text('seller_building_number', 'Seller building number (4 digits)', true),
  text('seller_district', 'Seller district', true),
  text('seller_city', 'Seller city', true),
  text('seller_postal_code', 'Seller postal code (5 digits)', true),
  {
    key: 'zatca_stage',
    label:
      'ZATCA environment (default: developer-portal for sandbox, core for production)',
    location: 'config',
    type: 'select',
    required: false,
    options: [...SA_STAGES],
  },
  {
    key: 'invoice_mode',
    label:
      'auto = B2B (buyer with a VAT number) is a standard invoice that is cleared, everything else simplified',
    location: 'config',
    type: 'select',
    required: false,
    options: ['auto', 'simplified_only'],
    default: 'auto',
  },
  {
    key: 'invoice_type_mask',
    label:
      'Invoice types of this unit for the CSR / compliance checks (1100 both, 1000 standard, 0100 simplified)',
    location: 'config',
    type: 'select',
    required: false,
    options: [...SA_INVOICE_TYPE_MASKS],
    default: '1100',
  },
  text('branch_name', 'Branch name (CSR organization unit)', false),
  text(
    'industry',
    'Industry / business category for the CSR',
    false,
    'For example Restaurants',
  ),
  text(
    'egs_solution_name',
    'Solution name in the EGS serial number (1-...)',
    false,
  ),
  text('egs_model', 'Model in the EGS serial number (2-...)', false),
  {
    key: 'key_curve',
    label:
      'Curve of the device key (secp256k1 is what the ZATCA SDK uses; prime256v1 = P-256)',
    location: 'config',
    type: 'select',
    required: false,
    options: [...SA_CURVES],
    default: 'secp256k1',
  },
  text(
    'csr_template_name',
    'Certificate template name override for the CSR',
    false,
  ),
  text(
    'zero_rated_reason_code',
    'VATEX-SA reason code for zero rated lines',
    false,
  ),
  text('exempt_reason_code', 'VATEX-SA reason code for exempt lines', false),
  {
    key: 'accept_language',
    label: 'Language of the ZATCA messages',
    location: 'config',
    type: 'select',
    required: false,
    options: ['en', 'ar'],
    default: 'en',
  },
  {
    key: 'utc_offset_minutes',
    label: 'Minutes east of UTC for IssueDate / IssueTime (Saudi Arabia = 180)',
    location: 'config',
    type: 'number',
    required: false,
    default: 180,
  },
  {
    key: 'use_utc_timestamps',
    label:
      'Write IssueDate / IssueTime / QR timestamp in UTC with a trailing Z',
    location: 'config',
    type: 'boolean',
    required: false,
    default: false,
  },
  text(
    'base_url',
    'Base URL override (default https://gw-fatoora.zatca.gov.sa/e-invoicing/<environment>)',
    false,
  ),
  {
    key: 'timeout_ms',
    label: 'Request timeout (ms)',
    location: 'config',
    type: 'number',
    required: false,
    default: 30000,
  },
  {
    key: 'max_attempts',
    label:
      'Automatic retries after the 24 hour reporting deadline before the document is marked failed',
    location: 'config',
    type: 'number',
    required: false,
    default: 8,
  },
  {
    key: 'mock',
    label:
      'TEST MODE: answer like ZATCA with a canned response, nothing is sent',
    location: 'config',
    type: 'boolean',
    required: false,
    default: false,
  },
  {
    key: 'mock_result',
    label: 'TEST MODE: the canned answer (accepted, warning or rejected)',
    location: 'config',
    type: 'select',
    required: false,
    options: [...SA_MOCK_RESULTS],
    default: 'accepted',
  },
];

/* keys the onboarding actions write into the config (not editable fields, but stored there) */
export const SA_STATE_KEYS = [
  'egs_uuid',
  'csr_pem',
  'compliance_checks',
  'compliance_icv',
  'compliance_pih',
  'onboarded_at',
] as const;

/* --------------------------- settings validation --------------------------- */

function issue(field: string, code: string, message: string): SettingsIssue {
  return { field, code, message };
}

export function validateSaSettings(
  settings: AdapterSettings,
  credentials: Record<string, string>,
): SettingsIssue[] {
  const cfg = parseSaConfig(settings.config, settings.environment);
  const errors: SettingsIssue[] = [];

  if (cfg.seller_vat_number && !isValidVat(cfg.seller_vat_number)) {
    errors.push(
      issue(
        'config.seller_vat_number',
        'SA_SELLER_VAT',
        'The VAT number must be 15 digits, starting and ending with 3.',
      ),
    );
  }

  const address: [string, string | null][] = [
    ['seller_crn', cfg.seller_crn],
    ['seller_street', cfg.seller_street],
    ['seller_building_number', cfg.seller_building_number],
    ['seller_district', cfg.seller_district],
    ['seller_city', cfg.seller_city],
    ['seller_postal_code', cfg.seller_postal_code],
  ];

  for (const [key, value] of address) {
    if (!value) {
      errors.push(
        issue(`config.${key}`, 'SA_SELLER_ADDRESS', `${key} is required.`),
      );
    }
  }

  if (
    cfg.seller_building_number &&
    !/^\d{4}$/.test(cfg.seller_building_number)
  ) {
    errors.push(
      issue(
        'config.seller_building_number',
        'SA_SELLER_ADDRESS',
        'The building number is 4 digits.',
      ),
    );
  }

  if (cfg.seller_postal_code && !/^\d{5}$/.test(cfg.seller_postal_code)) {
    errors.push(
      issue(
        'config.seller_postal_code',
        'SA_SELLER_ADDRESS',
        'The postal code is 5 digits.',
      ),
    );
  }

  for (const key of ['zero_rated_reason_code', 'exempt_reason_code'] as const) {
    const code = cfg[key];

    if (code && SA_EXEMPTION_REASONS[code] === undefined) {
      errors.push(
        issue(
          `config.${key}`,
          'SA_EXEMPTION_REASON',
          `${code} is not a known VATEX-SA reason code.`,
        ),
      );
    }
  }

  for (const key of [
    'private_key',
    'production_certificate',
    'production_secret',
  ]) {
    if (!credentials[key]) {
      errors.push(
        issue(
          `credentials.${key}`,
          'EIN_CREDENTIALS_MISSING',
          `${key} is missing: finish the onboarding actions (generate-csr, compliance-csid, run-compliance-checks, production-csid).`,
        ),
      );
    }
  }

  return errors;
}
