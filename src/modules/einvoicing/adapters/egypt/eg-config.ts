import type { Environment } from '../../einvoicing.constants';
import type {
  AdapterSettings,
  FieldSpec,
  SettingsIssue,
} from '../adapter.types';

import { DEFAULT_TAX_RULES, EG_VAT_SUBTYPES } from './eg-calc';
import type { EgTaxRules } from './eg-calc';

/*
 * Settings of the Egyptian (ETA) adapter: config keys, credential keys and
 * their validation. Pure functions.
 */

export const EG_DOCUMENT_MODES = ['auto', 'receipt', 'invoice'] as const;
export type EgDocumentMode = (typeof EG_DOCUMENT_MODES)[number];

export const EG_SIGNER_MODES = ['pem', 'external', 'none'] as const;
export type EgSignerMode = (typeof EG_SIGNER_MODES)[number];

export const EG_ITEM_TYPES = ['EGS', 'GS1'] as const;
export type EgItemType = (typeof EG_ITEM_TYPES)[number];

/* order delivery modes [OFF: codes/delivery-mode]: FC from the company place, TO transport by others, TC transported by the company */
export const EG_DELIVERY_MODES = ['FC', 'TO', 'TC'] as const;

/* chain seed: the first receipt of a POS has an empty previousUUID */
export const EG_CHAIN_SEED = 'EGYPT-RECEIPT-CHAIN-START';

/* [SEC] production / pre-production hosts of the ETA services; the SDK pages print only paths */
export const EG_HOSTS: Record<
  Environment,
  { id: string; api: string; portal: string }
> = {
  production: {
    id: 'https://id.eta.gov.eg',
    api: 'https://api.invoicing.eta.gov.eg',
    portal: 'https://invoicing.eta.gov.eg',
  },
  sandbox: {
    id: 'https://id.preprod.eta.gov.eg',
    api: 'https://api.preprod.invoicing.eta.gov.eg',
    portal: 'https://preprod.invoicing.eta.gov.eg',
  },
};

export interface EgConfig {
  document_mode: EgDocumentMode;
  id_url: string | null;
  api_url: string | null;
  receipt_api_url: string | null;
  portal_url: string | null;

  seller_rin: string | null;
  seller_name: string | null;
  activity_code: string;
  branch_id: string;
  issuer_governate: string;
  issuer_region_city: string;
  issuer_street: string;
  issuer_building_number: string;
  issuer_postal_code: string | null;

  default_item_type: EgItemType;
  default_item_code: string;
  tax: EgTaxRules;

  pos_serial: string;
  pos_os_version: string;
  pos_model_framework: string;
  order_delivery_mode: string;
  sign_receipts: boolean;
  person_buyer_threshold: string;
  on_behalf_of_rin: string | null;

  signer_mode: EgSignerMode;
  signer_url: string | null;
  signer_timeout_ms: number;

  timeout_ms: number;
  mock: boolean;
  mock_reject: boolean;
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

function pickBool(
  config: Record<string, unknown>,
  key: string,
  fallback: boolean,
): boolean {
  const value = config[key];

  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;

  return fallback;
}

function pickNumber(
  config: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
): number {
  const value = Number(config[key]);

  return Number.isFinite(value) && value >= min ? value : fallback;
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

export function parseEgConfig(config: Record<string, unknown>): EgConfig {
  return {
    document_mode: pickOne(config, 'document_mode', EG_DOCUMENT_MODES, 'auto'),
    id_url: pickString(config, 'id_url'),
    api_url: pickString(config, 'api_url'),
    receipt_api_url: pickString(config, 'receipt_api_url'),
    portal_url: pickString(config, 'portal_url'),

    seller_rin: pickString(config, 'seller_rin'),
    seller_name: pickString(config, 'seller_name'),
    activity_code: pickString(config, 'activity_code') ?? '',
    branch_id: pickString(config, 'branch_id') ?? '0',
    issuer_governate: pickString(config, 'issuer_governate') ?? '',
    issuer_region_city: pickString(config, 'issuer_region_city') ?? '',
    issuer_street: pickString(config, 'issuer_street') ?? '',
    issuer_building_number: pickString(config, 'issuer_building_number') ?? '',
    issuer_postal_code: pickString(config, 'issuer_postal_code'),

    default_item_type: pickOne(
      config,
      'default_item_type',
      EG_ITEM_TYPES,
      'EGS',
    ),
    default_item_code: pickString(config, 'default_item_code') ?? '',
    tax: {
      standard_rate:
        pickString(config, 'standard_vat_rate') ??
        DEFAULT_TAX_RULES.standard_rate,
      standard_subtype: DEFAULT_TAX_RULES.standard_subtype,
      other_rate_subtype: DEFAULT_TAX_RULES.other_rate_subtype,
      zero_rated_subtype:
        pickString(config, 'zero_rated_subtype') ??
        DEFAULT_TAX_RULES.zero_rated_subtype,
      exempt_subtype:
        pickString(config, 'exempt_subtype') ??
        DEFAULT_TAX_RULES.exempt_subtype,
    },

    pos_serial: pickString(config, 'pos_serial') ?? '',
    pos_os_version: pickString(config, 'pos_os_version') ?? 'RMS-1',
    pos_model_framework: pickString(config, 'pos_model_framework') ?? 'RMS',
    order_delivery_mode: pickString(config, 'order_delivery_mode') ?? 'FC',
    sign_receipts: pickBool(config, 'sign_receipts', true),
    person_buyer_threshold:
      pickString(config, 'person_buyer_threshold') ?? '150000',
    on_behalf_of_rin: pickString(config, 'on_behalf_of_rin'),

    signer_mode: pickOne(config, 'signer_mode', EG_SIGNER_MODES, 'pem'),
    signer_url: pickString(config, 'signer_url'),
    signer_timeout_ms: pickNumber(config, 'signer_timeout_ms', 30000, 1000),

    timeout_ms: pickNumber(config, 'timeout_ms', 20000, 1000),
    mock: pickBool(config, 'mock', false),
    mock_reject: pickBool(config, 'mock_reject', false),
  };
}

export interface EgUrls {
  id: string;
  api: string;
  receipts_api: string;
  portal: string;
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export function egUrls(cfg: EgConfig, environment: Environment): EgUrls {
  const hosts = EG_HOSTS[environment];
  const api = trimSlash(cfg.api_url ?? hosts.api);

  return {
    id: trimSlash(cfg.id_url ?? hosts.id),
    api,
    receipts_api: trimSlash(cfg.receipt_api_url ?? api),
    portal: trimSlash(cfg.portal_url ?? hosts.portal),
  };
}

/* ------------------------------ field specs ------------------------------ */

export const EG_CREDENTIAL_FIELDS: FieldSpec[] = [
  {
    key: 'client_id',
    label: 'ETA client id (ERP / system registered in the taxpayer profile)',
    location: 'credentials',
    type: 'string',
    required: true,
    help: 'Taxpayer profile on profile.eta.gov.eg -> register an ERP system -> client id and secret. With an intermediary this is the intermediary client id.',
  },
  {
    key: 'client_secret',
    label: 'ETA client secret',
    location: 'credentials',
    type: 'secret',
    required: true,
  },
  {
    key: 'pos_client_id',
    label: 'e-Receipt POS client id (optional, default = client id)',
    location: 'credentials',
    type: 'string',
    required: false,
  },
  {
    key: 'pos_client_secret',
    label: 'e-Receipt POS client secret (optional, default = client secret)',
    location: 'credentials',
    type: 'secret',
    required: false,
  },
  {
    key: 'pos_preshared_key',
    label: 'e-Receipt POS pre-shared key',
    location: 'credentials',
    type: 'secret',
    required: false,
    help: 'Issued when the POS device (serial number) is registered in the ETA portal. Needed for B2C receipts.',
  },
  {
    key: 'signer_private_key_pem',
    label: 'eSeal private key (PEM, RSA) - only for signer_mode = pem',
    location: 'credentials',
    type: 'secret',
    required: false,
    help: 'Only when the owner can export the key (software certificate). A USB token / HSM key cannot be exported: use signer_mode = external.',
  },
  {
    key: 'signer_certificate_pem',
    label: 'eSeal certificate (PEM) - only for signer_mode = pem',
    location: 'credentials',
    type: 'secret',
    required: false,
  },
  {
    key: 'signer_key_passphrase',
    label: 'Passphrase of the encrypted private key (optional)',
    location: 'credentials',
    type: 'secret',
    required: false,
  },
  {
    key: 'signer_api_key',
    label: 'Bearer token for the external signer service (optional)',
    location: 'credentials',
    type: 'secret',
    required: false,
  },
];

export const EG_CONFIG_FIELDS: FieldSpec[] = [
  {
    key: 'document_mode',
    label: 'What the restaurant issues',
    location: 'config',
    type: 'select',
    required: true,
    options: [...EG_DOCUMENT_MODES],
    default: 'auto',
    help: 'receipt = B2C e-receipts only (POS device chain); invoice = B2B e-invoices only; auto = e-invoice when the buyer has a registration number (or the sale comes from SAL), otherwise e-receipt.',
  },
  {
    key: 'seller_rin',
    label:
      'Issuer registration number (overrides the restaurant profile tax number)',
    location: 'config',
    type: 'string',
    required: false,
  },
  {
    key: 'seller_name',
    label: 'Issuer registered name (overrides the restaurant profile)',
    location: 'config',
    type: 'string',
    required: false,
  },
  {
    key: 'activity_code',
    label: 'Taxpayer activity code (taxpayerActivityCode)',
    location: 'config',
    type: 'string',
    required: true,
    help: 'From the ETA activity types code table (the restaurant activity registered for the taxpayer).',
  },
  {
    key: 'branch_id',
    label: 'Branch code registered with ETA',
    location: 'config',
    type: 'string',
    required: true,
    default: '0',
  },
  {
    key: 'issuer_governate',
    label: 'Issuer governate',
    location: 'config',
    type: 'string',
    required: true,
  },
  {
    key: 'issuer_region_city',
    label: 'Issuer region / city',
    location: 'config',
    type: 'string',
    required: true,
  },
  {
    key: 'issuer_street',
    label: 'Issuer street',
    location: 'config',
    type: 'string',
    required: true,
  },
  {
    key: 'issuer_building_number',
    label: 'Issuer building number',
    location: 'config',
    type: 'string',
    required: true,
  },
  {
    key: 'issuer_postal_code',
    label: 'Issuer postal code',
    location: 'config',
    type: 'string',
    required: false,
  },
  {
    key: 'default_item_type',
    label: 'Item code type used for every line',
    location: 'config',
    type: 'select',
    required: true,
    options: [...EG_ITEM_TYPES],
    default: 'EGS',
  },
  {
    key: 'default_item_code',
    label:
      'Item code used for every line (EGS code registered by the taxpayer, or a GS1 code)',
    location: 'config',
    type: 'string',
    required: true,
    help: 'ETA wants a registered code per item. Until the menu is mapped to codes, one generic restaurant code is sent on every line.',
  },
  {
    key: 'standard_vat_rate',
    label: 'Standard VAT rate (%)',
    location: 'config',
    type: 'string',
    required: false,
    default: '14',
  },
  {
    key: 'zero_rated_subtype',
    label: 'VAT subtype of zero-rated lines',
    location: 'config',
    type: 'select',
    required: false,
    options: [...EG_VAT_SUBTYPES],
    default: 'V001',
  },
  {
    key: 'exempt_subtype',
    label: 'VAT subtype of exempt lines',
    location: 'config',
    type: 'select',
    required: false,
    options: [...EG_VAT_SUBTYPES],
    default: 'V003',
  },
  {
    key: 'pos_serial',
    label: 'POS serial number registered with ETA (e-receipts)',
    location: 'config',
    type: 'string',
    required: false,
    help: 'One chain of receipts per POS serial. A central system for several outlets must register each outlet as a POS.',
  },
  {
    key: 'pos_os_version',
    label: 'POS software version header (max 50)',
    location: 'config',
    type: 'string',
    required: false,
    default: 'RMS-1',
  },
  {
    key: 'pos_model_framework',
    label: 'POS model / framework header (max 10)',
    location: 'config',
    type: 'string',
    required: false,
    default: 'RMS',
  },
  {
    key: 'order_delivery_mode',
    label: 'Order delivery mode of the restaurant receipt',
    location: 'config',
    type: 'select',
    required: false,
    options: [...EG_DELIVERY_MODES],
    default: 'FC',
  },
  {
    key: 'sign_receipts',
    label:
      'Sign the receipt batch (ETA does not validate receipt signatures yet)',
    location: 'config',
    type: 'boolean',
    required: false,
    default: true,
  },
  {
    key: 'person_buyer_threshold',
    label: 'Buyer national id + name required from this total (EGP)',
    location: 'config',
    type: 'string',
    required: false,
    default: '150000',
  },
  {
    key: 'on_behalf_of_rin',
    label:
      'Intermediary mode: registration number of the taxpayer (onbehalfof header)',
    location: 'config',
    type: 'string',
    required: false,
    help: 'Only when the client id belongs to an intermediary that the taxpayer authorised in the ETA portal.',
  },
  {
    key: 'signer_mode',
    label: 'How documents are signed (CAdES-BES with the eSeal)',
    location: 'config',
    type: 'select',
    required: true,
    options: [...EG_SIGNER_MODES],
    default: 'pem',
    help: 'pem = PEM key + certificate stored here; external = POST the canonical text to a signing agent attached to the USB token / HSM (signer_url); none = receipts only, unsigned.',
  },
  {
    key: 'signer_url',
    label: 'External signer URL (signer_mode = external)',
    location: 'config',
    type: 'string',
    required: false,
  },
  {
    key: 'signer_timeout_ms',
    label: 'External signer timeout (ms)',
    location: 'config',
    type: 'number',
    required: false,
    default: 30000,
  },
  {
    key: 'id_url',
    label: 'Identity service URL (default by environment)',
    location: 'config',
    type: 'string',
    required: false,
  },
  {
    key: 'api_url',
    label: 'API URL (default by environment)',
    location: 'config',
    type: 'string',
    required: false,
  },
  {
    key: 'receipt_api_url',
    label: 'e-Receipt API URL (default = API URL)',
    location: 'config',
    type: 'string',
    required: false,
  },
  {
    key: 'portal_url',
    label: 'Portal URL used in the QR links (default by environment)',
    location: 'config',
    type: 'string',
    required: false,
  },
  {
    key: 'timeout_ms',
    label: 'Request timeout (ms)',
    location: 'config',
    type: 'number',
    required: false,
    default: 20000,
  },
  {
    key: 'max_attempts',
    label: 'Automatic retries before the document is marked failed',
    location: 'config',
    type: 'number',
    required: false,
    default: 8,
  },
  {
    key: 'service_charge_label',
    label: 'Description of the service charge line',
    location: 'config',
    type: 'string',
    required: false,
  },
  {
    key: 'mock',
    label: 'TEST MODE: an in-memory ETA answers, nothing is sent',
    location: 'config',
    type: 'boolean',
    required: false,
    default: false,
  },
  {
    key: 'mock_reject',
    label: 'TEST MODE: the canned answer is a rejection',
    location: 'config',
    type: 'boolean',
    required: false,
    default: false,
  },
];

/* ------------------------------ validation ------------------------------ */

function issue(field: string, code: string, message: string): SettingsIssue {
  return { field, code, message };
}

export function validateEgSettings(
  settings: AdapterSettings,
  credentials: Record<string, string>,
): SettingsIssue[] {
  const cfg = parseEgConfig(settings.config);
  const errors: SettingsIssue[] = [];
  const raw = settings.config;

  const mode = raw.document_mode;

  if (mode !== undefined && !EG_DOCUMENT_MODES.some((m) => m === mode)) {
    errors.push(
      issue(
        'config.document_mode',
        'EG_DOCUMENT_MODE',
        'document_mode must be auto, receipt or invoice.',
      ),
    );
  }

  const signer = raw.signer_mode;

  if (signer !== undefined && !EG_SIGNER_MODES.some((m) => m === signer)) {
    errors.push(
      issue(
        'config.signer_mode',
        'EG_SIGNER_MODE',
        'signer_mode must be pem, external or none.',
      ),
    );
  }

  const required: [string, string][] = [
    ['activity_code', cfg.activity_code],
    ['issuer_governate', cfg.issuer_governate],
    ['issuer_region_city', cfg.issuer_region_city],
    ['issuer_street', cfg.issuer_street],
    ['issuer_building_number', cfg.issuer_building_number],
    ['default_item_code', cfg.default_item_code],
  ];

  for (const [key, value] of required) {
    if (!value)
      errors.push(
        issue(`config.${key}`, 'EG_CONFIG_MISSING', `${key} is required.`),
      );
  }

  for (const key of ['zero_rated_subtype', 'exempt_subtype']) {
    const value = raw[key];

    if (typeof value === 'string' && !EG_VAT_SUBTYPES.includes(value)) {
      errors.push(
        issue(
          `config.${key}`,
          'EG_VAT_SUBTYPE',
          `${key} must be one of ${EG_VAT_SUBTYPES.join(', ')}.`,
        ),
      );
    }
  }

  if (cfg.mock) return errors;

  const wantsReceipts = cfg.document_mode !== 'invoice';

  for (const key of ['client_id', 'client_secret']) {
    if (!credentials[key]) {
      errors.push(
        issue(
          `credentials.${key}`,
          'EIN_CREDENTIALS_MISSING',
          `${key} is required.`,
        ),
      );
    }
  }

  if (wantsReceipts) {
    if (!cfg.pos_serial) {
      errors.push(
        issue(
          'config.pos_serial',
          'EG_POS_SERIAL',
          'The POS serial number registered with ETA is required for e-receipts.',
        ),
      );
    }

    if (!credentials.pos_preshared_key) {
      errors.push(
        issue(
          'credentials.pos_preshared_key',
          'EIN_CREDENTIALS_MISSING',
          'The POS pre-shared key is required for e-receipts.',
        ),
      );
    }
  }

  const unsignedOk = cfg.document_mode === 'receipt' && !cfg.sign_receipts;

  if (cfg.signer_mode === 'pem' && !unsignedOk) {
    for (const key of ['signer_private_key_pem', 'signer_certificate_pem']) {
      if (!credentials[key]) {
        errors.push(
          issue(
            `credentials.${key}`,
            'EG_SIGNER_MISSING',
            `${key} is required when signer_mode = pem.`,
          ),
        );
      }
    }
  }

  if (cfg.signer_mode === 'external' && !cfg.signer_url) {
    errors.push(
      issue(
        'config.signer_url',
        'EG_SIGNER_MISSING',
        'signer_url is required when signer_mode = external.',
      ),
    );
  }

  if (cfg.signer_mode === 'none' && !unsignedOk) {
    errors.push(
      issue(
        'config.signer_mode',
        'EG_SIGNER_MISSING',
        'signer_mode = none is only possible for document_mode = receipt with sign_receipts = false (e-invoices must be signed).',
      ),
    );
  }

  return errors;
}
