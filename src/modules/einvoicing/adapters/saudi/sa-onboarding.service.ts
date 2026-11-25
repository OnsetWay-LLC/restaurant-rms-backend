import { randomUUID } from 'crypto';

import {
  BadGatewayException,
  ConflictException,
  Inject,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';

import { DatabaseService } from '../../../../database/database.service';
import { canEncryptSecrets } from '../../common/ein-crypto';
import { asRecord, asString } from '../../common/ein-types';
import type { SettingsRow } from '../../common/ein-types';
import { EIN_HTTP_CLIENT } from '../../common/http-client';
import type { HttpClient, HttpResponse } from '../../common/http-client';
import { APP, ERR } from '../../einvoicing.constants';
import { EinSettingsService } from '../../settings/ein-settings.service';
import type { AdapterMessage, SettingsIssue } from '../adapter.types';

import { buildComplianceSamples } from './sa-compliance';
import {
  baseUrlOf,
  isValidVat,
  parseSaConfig,
  templateNameOf,
} from './sa-config';
import type { SaConfig } from './sa-config';
import {
  buildCsr,
  csrRequestField,
  egsSerial,
  generateDeviceKey,
} from './sa-csr';
import { SA_SEED_PIH } from './sa-document';
import { MockZatcaClient } from './sa-mock';
import { answerMessages, interpretSaResponse } from './sa-response';
import { loadCertificate } from './sa-sign';
import { basicAuth, requestHeaders } from './zatca.adapter';

/*
 * ZATCA onboarding of the solution unit (EGS): the four actions behind
 * POST /einvoicing/settings/SA/actions/...
 *
 *   generate-csr          key pair + PKCS#10 request; the key is stored encrypted
 *   compliance-csid       OTP from the Fatoora portal -> compliance CSID
 *   run-compliance-checks the mandatory sample documents, signed and submitted
 *   production-csid       exchanges the compliance CSID for the production CSID
 *
 * State lives in the settings: secrets in the encrypted credentials, progress
 * (egs uuid, csr, check results) in the plain config. config.mock = true plays
 * the whole flow against the in-process mock gateway.
 */

const COUNTRY = 'SA';

interface ProfileRow {
  name: string | null;
  legal_name: string | null;
  tax_number: string | null;
}

interface Loaded {
  row: SettingsRow | null;
  cfg: SaConfig;
  config: Record<string, unknown>;
  credentials: Record<string, string>;
  http: HttpClient;
  seller_name: string | null;
  seller_vat: string | null;
}

export interface CheckResult {
  label: string;
  http_status: number | null;
  outcome: string;
  messages: { code: string; message: string; severity: string }[];
}

export interface ComplianceChecksView {
  passed: boolean;
  at: string;
  invoice_type_mask: string;
  results: CheckResult[];
}

export interface GenerateCsrResult {
  csr_pem: string;
  csr_base64: string;
  egs_serial: string;
  common_name: string;
  curve: string;
  template_name: string;
  private_key_stored: boolean;
  next_step: string;
}

export interface CsidResult {
  request_id: string;
  disposition_message: string | null;
  certificate_subject: string | null;
  certificate_valid_to: string | null;
  next_step: string;
}

function issue(field: string, code: string, message: string): SettingsIssue {
  return { field, code, message };
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return null;
  }
}

@Injectable()
export class SaOnboardingService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: EinSettingsService,
    @Inject(EIN_HTTP_CLIENT) private readonly realHttp: HttpClient,
  ) {}

  private async load(): Promise<Loaded> {
    const row = await this.settings.row(COUNTRY);
    const config = row?.config ?? {};
    const cfg = parseSaConfig(config, row?.environment ?? 'sandbox');
    const profile = await this.databaseService
      .getConnection()('restaurant_profile')
      .withSchema(APP)
      .select<ProfileRow[]>('name', 'legal_name', 'tax_number')
      .first();

    return {
      row,
      cfg,
      config,
      credentials: this.settings.credentialsOf(row),
      http: cfg.mock ? new MockZatcaClient(cfg.mock_result) : this.realHttp,
      seller_name:
        cfg.seller_name ?? profile?.legal_name ?? profile?.name ?? null,
      seller_vat: cfg.seller_vat_number ?? profile?.tax_number ?? null,
    };
  }

  private fail(
    code: string,
    message: string,
    errors?: unknown,
  ): UnprocessableEntityException {
    return new UnprocessableEntityException({ code, message, errors });
  }

  /* an answer of the authority that is not a success */
  private authorityFailure(action: string, response: HttpResponse): Error {
    const messages: AdapterMessage[] = answerMessages(response.body);
    const detail = messages.map((m) => `${m.code}: ${m.message}`).join(' | ');

    if (response.status === 401 || response.status === 403) {
      return this.fail(
        'SA_ONBOARDING_REFUSED',
        `ZATCA refused the ${action} request (HTTP ${String(response.status)}). ${detail}`.trim(),
        messages,
      );
    }

    if (
      response.status >= 500 ||
      response.status === 429 ||
      response.status === 408
    ) {
      return new BadGatewayException({
        code: 'SA_AUTHORITY_UNAVAILABLE',
        message: `ZATCA answered HTTP ${String(response.status)} to the ${action} request. Try again later.`,
      });
    }

    return this.fail(
      'SA_ONBOARDING_REJECTED',
      `ZATCA rejected the ${action} request (HTTP ${String(response.status)}). ${detail}`.trim(),
      messages,
    );
  }

  private async send(
    loaded: Loaded,
    path: string,
    headers: Record<string, string>,
    body: string,
  ): Promise<HttpResponse> {
    try {
      return await loaded.http.request({
        method: 'POST',
        url: `${baseUrlOf(loaded.cfg)}${path}`,
        headers,
        body,
        timeout_ms: loaded.cfg.timeout_ms,
      });
    } catch (error) {
      throw new BadGatewayException({
        code: 'SA_AUTHORITY_UNAVAILABLE',
        message: `ZATCA could not be reached: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  /* ----------------------------- generate-csr ----------------------------- */

  async generateCsr(
    force: boolean,
    userId: string,
  ): Promise<GenerateCsrResult> {
    const loaded = await this.load();
    const { cfg } = loaded;

    if (!canEncryptSecrets()) {
      throw this.fail(
        ERR.SECRET_KEY_MISSING,
        'EIN_SECRET_KEY (16+ characters) must be set before the device key can be stored.',
      );
    }

    if (loaded.credentials.private_key && !force) {
      throw new ConflictException({
        code: 'SA_KEY_EXISTS',
        message:
          'This unit already has a device key. A new key invalidates the CSIDs issued for the old one: send force=true only to onboard again from the start.',
      });
    }

    const errors: SettingsIssue[] = [];

    if (!loaded.seller_name) {
      errors.push(
        issue(
          'config.seller_name',
          'SA_SELLER_NAME',
          'The seller registered name is missing.',
        ),
      );
    }

    if (!isValidVat(loaded.seller_vat)) {
      errors.push(
        issue(
          'config.seller_vat_number',
          'SA_SELLER_VAT',
          'The VAT number must be 15 digits starting and ending with 3.',
        ),
      );
    }

    for (const [key, value] of [
      ['seller_street', cfg.seller_street],
      ['seller_building_number', cfg.seller_building_number],
      ['seller_district', cfg.seller_district],
      ['seller_city', cfg.seller_city],
      ['seller_postal_code', cfg.seller_postal_code],
    ] as [string, string | null][]) {
      if (!value)
        errors.push(
          issue(
            `config.${key}`,
            'SA_SELLER_ADDRESS',
            `${key} is required (it goes into the CSR).`,
          ),
        );
    }

    if (errors.length > 0 || !loaded.seller_name || !loaded.seller_vat) {
      throw this.fail(
        'SA_ONBOARDING_INCOMPLETE',
        'Fill in the seller VAT number, name and address (PUT /einvoicing/settings/SA) before generating the CSR.',
        errors,
      );
    }

    const uuid = cfg.egs_uuid ?? randomUUID();
    const clean = (value: string): string => value.replace(/\|/g, '-');
    const serial = egsSerial(
      clean(cfg.egs_solution_name ?? 'OnsetWay-RMS'),
      clean(cfg.egs_model ?? 'RMS-Backend'),
      uuid,
    );
    const commonName = `RMS-EGS-${loaded.seller_vat}`;
    const template = templateNameOf(cfg);
    const key = generateDeviceKey(cfg.key_curve);
    const csr = buildCsr(key.private_key_pem, {
      common_name: commonName,
      organization_name: loaded.seller_name,
      organization_unit: cfg.branch_name ?? 'Main Branch',
      country: 'SA',
      egs_serial: serial,
      vat_number: loaded.seller_vat,
      invoice_type_mask: cfg.invoice_type_mask,
      registered_address: `${cfg.seller_building_number ?? ''} ${cfg.seller_street ?? ''}, ${cfg.seller_district ?? ''}, ${cfg.seller_city ?? ''} ${cfg.seller_postal_code ?? ''}`,
      industry: cfg.industry ?? 'Restaurants',
      template_name: template,
    });

    await this.settings.patchValues(
      COUNTRY,
      {
        /* a new key makes every certificate issued for the old one useless */
        credentials: {
          private_key: key.private_key_pem,
          csid_certificate: null,
          csid_secret: null,
          csid_request_id: null,
          production_certificate: null,
          production_secret: null,
          production_request_id: null,
        },
        config: {
          egs_uuid: uuid,
          csr_pem: csr.pem,
          compliance_checks: null,
          compliance_icv: null,
          compliance_pih: null,
          onboarded_at: null,
        },
      },
      userId,
      'sa_generate_csr',
    );

    return {
      csr_pem: csr.pem,
      csr_base64: csrRequestField(csr.pem),
      egs_serial: serial,
      common_name: commonName,
      curve: cfg.key_curve,
      template_name: template,
      private_key_stored: true,
      next_step:
        'Log in to the Fatoora portal, onboard a new solution unit, copy the 6 digit OTP (valid 1 hour) and call compliance-csid.',
    };
  }

  /* ----------------------------- compliance-csid ----------------------------- */

  async complianceCsid(otp: string, userId: string): Promise<CsidResult> {
    const loaded = await this.load();
    const csr = loaded.config.csr_pem;

    if (
      !loaded.credentials.private_key ||
      typeof csr !== 'string' ||
      csr.length === 0
    ) {
      throw this.fail('SA_CSR_MISSING', 'Run generate-csr first.');
    }

    const response = await this.send(
      loaded,
      '/compliance',
      requestHeaders(loaded.cfg, null, { OTP: otp }),
      JSON.stringify({ csr: csrRequestField(csr) }),
    );
    const json = asRecord(parseJson(response.body));
    const token = asString(json?.binarySecurityToken);
    const secret = asString(json?.secret);
    const rawRequestId = json?.requestID;
    const requestId =
      typeof rawRequestId === 'string' || typeof rawRequestId === 'number'
        ? String(rawRequestId)
        : null;

    if (
      response.status < 200 ||
      response.status >= 300 ||
      !token ||
      !secret ||
      !requestId
    ) {
      throw this.authorityFailure('compliance CSID', response);
    }

    const certificate = this.describe(token);

    await this.settings.patchValues(
      COUNTRY,
      {
        credentials: {
          csid_certificate: token,
          csid_secret: secret,
          csid_request_id: requestId,
          production_certificate: null,
          production_secret: null,
          production_request_id: null,
        },
        config: {
          compliance_checks: null,
          compliance_icv: null,
          compliance_pih: null,
          onboarded_at: null,
        },
      },
      userId,
      'sa_compliance_csid',
    );

    return {
      request_id: requestId,
      disposition_message: asString(json?.dispositionMessage),
      certificate_subject: certificate?.subject ?? null,
      certificate_valid_to: certificate?.valid_to ?? null,
      next_step: 'Call run-compliance-checks.',
    };
  }

  private describe(
    token: string,
  ): { subject: string; valid_to: string } | null {
    try {
      const certificate = loadCertificate(token);

      return {
        subject: certificate.subject,
        valid_to: certificate.valid_to.toISOString(),
      };
    } catch {
      return null;
    }
  }

  /* ------------------------- run-compliance-checks ------------------------- */

  async runComplianceChecks(userId: string): Promise<ComplianceChecksView> {
    const loaded = await this.load();
    const { credentials, cfg } = loaded;

    if (
      !credentials.private_key ||
      !credentials.csid_certificate ||
      !credentials.csid_secret
    ) {
      throw this.fail(
        'SA_CSID_MISSING',
        'Run generate-csr and compliance-csid first.',
      );
    }

    const identity = {
      certificate: loadCertificate(credentials.csid_certificate),
      private_key_pem: credentials.private_key,
    };
    const startIcv = Number(loaded.config.compliance_icv);
    const startPih = loaded.config.compliance_pih;
    const sampleCfg: SaConfig = {
      ...cfg,
      seller_name: loaded.seller_name,
      seller_vat_number: loaded.seller_vat,
    };
    const built = buildComplianceSamples(sampleCfg, identity, {
      icv: Number.isFinite(startIcv) ? startIcv : 0,
      pih:
        typeof startPih === 'string' && startPih.length > 0
          ? startPih
          : SA_SEED_PIH,
    });
    const authorization = basicAuth(
      credentials.csid_certificate,
      credentials.csid_secret,
    );
    const results: CheckResult[] = [];

    for (const sample of built.samples) {
      const response = await this.send(
        loaded,
        '/compliance/invoices',
        requestHeaders(cfg, authorization),
        JSON.stringify({
          invoiceHash: sample.hash,
          uuid: sample.uuid,
          invoice: Buffer.from(sample.xml, 'utf8').toString('base64'),
        }),
      );
      const interpreted = interpretSaResponse(
        {
          endpoint: 'compliance_invoice',
          invoice_hash: sample.hash,
          own_qr: null,
        },
        response.status,
        response.body,
      );

      results.push({
        label: sample.label,
        http_status: response.status,
        outcome: interpreted.outcome,
        messages: interpreted.messages
          .filter((m) => m.severity !== 'info')
          .map((m) => ({
            code: m.code,
            message: m.message,
            severity: m.severity,
          })),
      });
    }

    const view: ComplianceChecksView = {
      passed:
        results.length > 0 && results.every((r) => r.outcome === 'accepted'),
      at: new Date().toISOString(),
      invoice_type_mask: cfg.invoice_type_mask,
      results,
    };

    await this.settings.patchValues(
      COUNTRY,
      {
        config: {
          compliance_checks: view,
          compliance_icv: built.icv,
          compliance_pih: built.pih,
        },
      },
      userId,
      'sa_compliance_checks',
    );

    return view;
  }

  /* ----------------------------- production-csid ----------------------------- */

  async productionCsid(userId: string): Promise<CsidResult> {
    const loaded = await this.load();
    const { credentials } = loaded;
    const checks = asRecord(loaded.config.compliance_checks);

    if (
      !credentials.csid_certificate ||
      !credentials.csid_secret ||
      !credentials.csid_request_id
    ) {
      throw this.fail(
        'SA_CSID_MISSING',
        'Run generate-csr and compliance-csid first.',
      );
    }

    if (checks?.passed !== true) {
      throw this.fail(
        'SA_COMPLIANCE_NOT_PASSED',
        'The compliance checks have not all passed: run run-compliance-checks first and fix the errors it lists.',
        checks?.results,
      );
    }

    const response = await this.send(
      loaded,
      '/production/csids',
      requestHeaders(
        loaded.cfg,
        basicAuth(credentials.csid_certificate, credentials.csid_secret),
      ),
      JSON.stringify({ compliance_request_id: credentials.csid_request_id }),
    );
    const json = asRecord(parseJson(response.body));
    const token = asString(json?.binarySecurityToken);
    const secret = asString(json?.secret);
    const rawRequestId = json?.requestID;
    const requestId =
      typeof rawRequestId === 'string' || typeof rawRequestId === 'number'
        ? String(rawRequestId)
        : null;

    if (
      response.status < 200 ||
      response.status >= 300 ||
      !token ||
      !secret ||
      !requestId
    ) {
      throw this.authorityFailure('production CSID', response);
    }

    const certificate = this.describe(token);

    await this.settings.patchValues(
      COUNTRY,
      {
        credentials: {
          production_certificate: token,
          production_secret: secret,
          production_request_id: requestId,
        },
        config: { onboarded_at: new Date().toISOString() },
      },
      userId,
      'sa_production_csid',
    );

    return {
      request_id: requestId,
      disposition_message: asString(json?.dispositionMessage),
      certificate_subject: certificate?.subject ?? null,
      certificate_valid_to: certificate?.valid_to ?? null,
      next_step:
        'Onboarding is complete. Enable e-invoicing with PUT /einvoicing/settings/SA { "enabled": true }.',
    };
  }
}
