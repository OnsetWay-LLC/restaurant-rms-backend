import type { FieldSpec } from './adapter.types';

/*
 * Static knowledge about every country on the e-invoicing roadmap. It feeds
 * GET /einvoicing/countries and the "interface_ready" stubs (PlannedAdapter).
 *
 * Source: /einv_research/*.md (research of 2026-11-01). Every line in
 * legal_dates / notes carries a tag:
 *   [OFF]      read on an official site or an official document
 *   [SEC]      secondary source (vendor, press, law firm)
 *   [MEM]      model memory, not verified
 *   [CONFLICT] sources disagree
 * Re-verify [SEC] / [MEM] items before building an adapter on them.
 */

export type IntegrationModel =
  | 'direct_api'
  | 'accredited_intermediary'
  | 'certified_hardware_or_software'
  | 'no_open_api';

export interface CountryMetadata {
  integration_model: IntegrationModel;
  /* what the restaurant owner must obtain / do outside this system */
  required_from_restaurant: string[];
  legal_dates: string[];
  docs_urls: string[];
  notes: string[];
}

export interface CountryProfile extends CountryMetadata {
  code: string;
  name: string;
  credential_fields: FieldSpec[];
  config_fields: FieldSpec[];
  /* names what is missing; used in the 422 EIN_COUNTRY_NOT_IMPLEMENTED message */
  missing_integration: string;
}

function secret(
  key: string,
  label: string,
  help: string,
  required = false,
): FieldSpec {
  return {
    key,
    label,
    location: 'credentials',
    type: 'secret',
    required,
    help,
  };
}

function credText(
  key: string,
  label: string,
  help: string,
  required = false,
): FieldSpec {
  return {
    key,
    label,
    location: 'credentials',
    type: 'string',
    required,
    help,
  };
}

function text(
  key: string,
  label: string,
  help: string,
  required = false,
): FieldSpec {
  return { key, label, location: 'config', type: 'string', required, help };
}

function pick(
  key: string,
  label: string,
  options: string[],
  help: string,
  required = false,
): FieldSpec {
  return {
    key,
    label,
    location: 'config',
    type: 'select',
    required,
    options,
    help,
  };
}

const DE: CountryProfile = {
  code: 'DE',
  name: 'Germany (XRechnung / ZUGFeRD)',
  integration_model: 'certified_hardware_or_software',
  required_from_restaurant: [
    'A certified technical security system (TSE, BSI-certified) in or behind the cash register',
    'Register the cash register and the TSE with the tax office (Meldepflicht)',
    'For B2B e-invoices: an e-mail or Peppol address that can receive XRechnung / ZUGFeRD',
  ],
  credential_fields: [
    secret(
      'tse_api_key',
      'Cloud-TSE API key',
      'Only when a cloud TSE provider is used.',
    ),
    secret(
      'tse_api_secret',
      'Cloud-TSE API secret',
      'Only when a cloud TSE provider is used.',
    ),
  ],
  config_fields: [
    text(
      'tse_serial',
      'TSE serial number',
      'Serial number / certificate id of the TSE.',
      true,
    ),
    pick(
      'tse_type',
      'TSE type',
      ['hardware', 'cloud'],
      'Hardware (USB/SD) or cloud TSE.',
    ),
    text(
      'cash_register_id',
      'Cash register id (Kassen-ID)',
      'Id of the register as reported to the tax office.',
    ),
    text('vat_id', 'VAT id (USt-IdNr.)', 'DE + 9 digits.'),
    text(
      'leitweg_id',
      'Leitweg-ID',
      'Only for invoices to public bodies (B2G).',
    ),
    text(
      'peppol_id',
      'Peppol participant id',
      'Optional, for B2B delivery over Peppol.',
    ),
  ],
  legal_dates: [
    'Receiving e-invoices (EN 16931) mandatory for all businesses since 1 Jan 2025 [SEC]',
    'Issuing e-invoices mandatory 1 Jan 2027 (turnover over 800k EUR) and 1 Jan 2028 (all) [SEC]',
    'Till receipts with TSE (par. 146a AO) in force since 2020 [SEC]',
  ],
  docs_urls: [
    'https://www.bundesfinanzministerium.de',
    'https://xeinkauf.de/xrechnung/',
    'https://github.com/itplr-kosit/validator',
  ],
  notes: [
    'No state API: post-audit model. Official government sites were not reachable during research, so dates are [SEC].',
    'Restaurant B2C receipts need the TSE signature and the DSFinV-K export, not an e-invoice. [SEC]',
    'Open question: whether restaurant bills above 250 EUR to businesses need XRechnung. [MEM]',
  ],
  missing_integration:
    'a TSE adapter (fiscal signature of receipts, DSFinV-K export) and an XRechnung / ZUGFeRD (EN 16931) generator',
};

const ES: CountryProfile = {
  code: 'ES',
  name: 'Spain (VERI*FACTU / SII)',
  integration_model: 'direct_api',
  required_from_restaurant: [
    'A qualified electronic certificate (own, representative or company seal) valid for AEAT',
    'The software producer declaration (declaracion responsable) is the producer duty, not the restaurant',
  ],
  credential_fields: [
    secret(
      'certificate_pem',
      'AEAT client certificate (PEM)',
      'Certificate used for mutual TLS to AEAT.',
      true,
    ),
    secret(
      'certificate_key_pem',
      'Certificate private key (PEM)',
      'Private key of the certificate.',
      true,
    ),
    secret(
      'certificate_passphrase',
      'Key passphrase',
      'Only when the key is encrypted.',
    ),
  ],
  config_fields: [
    text('nif', 'NIF of the issuer', 'Tax id of the invoice issuer.', true),
    pick(
      'regime',
      'Reporting regime',
      ['verifactu', 'sii', 'ticketbai'],
      'VERI*FACTU (AEAT), SII or TicketBAI (Basque Country).',
      true,
    ),
    text(
      'system_name',
      'Software system name',
      'Name of the invoicing system as declared to AEAT.',
    ),
    text(
      'installation_number',
      'Installation number',
      'Number of this installation (NumeroInstalacion).',
    ),
    text(
      'series_prefix',
      'Invoice series prefix',
      'Prefix of the invoice series.',
    ),
  ],
  legal_dates: [
    'VERI*FACTU legally 1 Jan 2027 (corporate income tax payers) and 1 Jul 2027 (others) [SEC]',
    'Ministry note of 5 Oct 2026 announces postponement to Oct 2028, NOT yet in the BOE in the sources read [CONFLICT]',
    'B2B e-invoice 6 Oct 2027 (turnover over 8M EUR) and 6 Oct 2028 (others) [SEC]',
  ],
  docs_urls: [
    'https://sede.agenciatributaria.gob.es/static_files/AEAT_Desarrolladores/EEDD/IVA/VERI-FACTU/Veri-Factu_Descripcion_SWeb.pdf',
    'https://sede.agenciatributaria.gob.es/Sede/iva/sistemas-informaticos-facturacion-verifactu.html',
    'https://www2.agenciatributaria.gob.es/wlpl/TIKE-CONT/ValidarQR',
  ],
  notes: [
    'The AEAT web-service description PDF was read [OFF]; endpoints: prewww1.aeat.es (test) and www1.agenciatributaria.gob.es (production), SOAP, client certificate.',
    'SHA-256 record chain and a QR (ValidarQR) are required; production URLs and QR details must be re-checked against the AEAT specs.',
    'Delegating certificate use in a SaaS (one certificate per customer) is an open design question.',
  ],
  missing_integration:
    'the AEAT VERI*FACTU adapter (SOAP SuministroLR with client certificate, record hash chain, QR)',
};

const PT: CountryProfile = {
  code: 'PT',
  name: 'Portugal (SAF-T / ATCUD)',
  integration_model: 'certified_hardware_or_software',
  required_from_restaurant: [
    'Invoicing software certified by AT (Autoridade Tributaria), or a certified provider',
    'Document series registered at AT, which returns the validation code used in the ATCUD',
    'AT web-service sub-user (WFA/WSE) with invoicing permission, when documents are sent in real time',
  ],
  credential_fields: [
    credText(
      'at_subuser',
      'AT sub-user',
      'Format NIF/number, created in the AT portal.',
      true,
    ),
    secret(
      'at_password',
      'AT sub-user password',
      'Password of the AT sub-user.',
      true,
    ),
    secret(
      'at_certificate_pem',
      'AT public key certificate (PEM)',
      'Certificate used for WS-Security encryption of the AT call.',
    ),
  ],
  config_fields: [
    text('nif', 'NIF of the issuer', 'Portuguese tax id.', true),
    text(
      'atcud_series',
      'ATCUD series code',
      'Series validation code returned by AT for the document series.',
      true,
    ),
    text('series_id', 'Series identifier', 'Series name, e.g. FS2026A.'),
    text(
      'certificate_number',
      'Software certificate number',
      'AT certification number of the software.',
    ),
    pick(
      'transmission',
      'Transmission',
      ['saft_monthly', 'realtime_ws'],
      'Monthly SAF-T file or real-time web service.',
    ),
  ],
  legal_dates: [
    'ATCUD + QR on all fiscal documents since 1 Jan 2023 [SEC]',
    'Portaria 195/2020 defines the QR content [OFF]',
    'B2G CIUS-PT e-invoice for all suppliers in 2026 [SEC]',
    'Qualified e-signature claim for 2027 not verified [MEM]',
  ],
  docs_urls: [
    'https://info.portaldasfinancas.gov.pt/pt/informacao_fiscal/legislacao/diplomas_legislativos/Documents/Portaria_195_2020.pdf',
    'https://atcud.pt/',
    'https://info.portaldasfinancas.gov.pt',
  ],
  notes: [
    'AT certification of the software is mandatory and takes time (about 30 days after a finished product [SEC]); a certified provider may be cheaper than certifying ourselves.',
    'AT web-service endpoints, authentication and the RSA hash chain are from memory [MEM].',
  ],
  missing_integration:
    'an AT-certified SAF-T / ATCUD module (RSA document hash chain, QR, series registration, AT web-service client)',
};

const IT: CountryProfile = {
  code: 'IT',
  name: 'Italy (SDI FatturaPA)',
  integration_model: 'accredited_intermediary',
  required_from_restaurant: [
    'Either an SDI accreditation of its own (long lead time) or a contract with an accredited intermediary',
    'A certified fiscal printer / Registratore Telematico (RT) for the daily corrispettivi (restaurant receipts)',
    'The SDI recipient code (codice destinatario) or a PEC address for receiving invoices',
  ],
  credential_fields: [
    secret(
      'sdi_client_certificate_pem',
      'SDI channel certificate (PEM)',
      'Certificate for the SdICoop / SdIFtp channel.',
    ),
    secret(
      'sdi_client_key_pem',
      'SDI channel private key (PEM)',
      'Private key of the channel certificate.',
    ),
    secret(
      'provider_api_key',
      'Intermediary API key',
      'When an accredited intermediary sends the invoices.',
    ),
    secret(
      'rt_password',
      'RT device password',
      'Credential of the Registratore Telematico, if it is integrated.',
    ),
  ],
  config_fields: [
    text('partita_iva', 'Partita IVA', 'Italian VAT number (11 digits).', true),
    text('codice_fiscale', 'Codice fiscale', 'Tax code of the issuer.'),
    text(
      'sdi_channel_code',
      'SDI channel code (codice destinatario)',
      'Seven character code of the channel registered at SDI.',
      true,
    ),
    pick(
      'channel',
      'Channel',
      ['sdicoop', 'sdiftp', 'pec', 'intermediary'],
      'How invoices reach SDI.',
    ),
    text('regime_fiscale', 'Regime fiscale', 'RF01 for the ordinary regime.'),
    text(
      'rt_serial',
      'RT serial number',
      'Serial number of the Registratore Telematico.',
    ),
    text(
      'provider_name',
      'Intermediary name',
      'Accredited intermediary, when used.',
    ),
    text(
      'provider_base_url',
      'Intermediary API base URL',
      'Root URL of the intermediary API.',
    ),
  ],
  legal_dates: [
    'B2B and B2C e-invoicing through SDI mandatory since 1 Jan 2019 [SEC]',
    'FatturaPA FPR12, technical specs 1.9 / 1.9.1 [SEC] (Allegato A v1.9 read on a mirror)',
    'Corrispettivi: daily telematic transmission by RT [SEC]',
  ],
  docs_urls: [
    'https://www.agenziaentrate.gov.it/portale/aree-tematiche/fatturazione-elettronica',
    'https://www.fatturapa.gov.it',
    'https://informazionefiscale.it/IMG/pdf/allegato_a_-_specifiche_tecniche_vers_1.9.pdf',
  ],
  notes: [
    'Restaurant B2C normally issues a documento commerciale through the RT, and a FatturaPA invoice only on request.',
    'Official Agenzia Entrate HTML pages were not reachable during research; specs 1.9.1 content was not read.',
  ],
  missing_integration:
    'an SDI connection (SdICoop / SdIFtp / accredited intermediary), the FatturaPA FPR12 generator and the RT corrispettivi link',
};

const FR: CountryProfile = {
  code: 'FR',
  name: 'France (Factur-X / PPF)',
  integration_model: 'accredited_intermediary',
  required_from_restaurant: [
    'A contract with an accredited platform (plateforme agreee, PA / PDP); the public portal (PPF) is only the directory',
    'Till compliance: NF525 certificate or editor attestation for the cash register software',
    'The SIREN / SIRET of every establishment',
  ],
  credential_fields: [
    secret(
      'pa_client_id',
      'PA OAuth client id',
      'Issued by the accredited platform.',
      true,
    ),
    secret(
      'pa_client_secret',
      'PA OAuth client secret',
      'Issued by the accredited platform.',
      true,
    ),
    secret(
      'pa_api_key',
      'PA API key',
      'When the platform uses an API key instead of OAuth.',
    ),
  ],
  config_fields: [
    text('pa_name', 'PA / PDP name', 'Name of the accredited platform.', true),
    text(
      'pa_id',
      'PA / PDP registration id',
      'Registration number of the platform in the PPF directory.',
      true,
    ),
    text(
      'pa_base_url',
      'PA API base URL',
      'Root URL of the platform API (AFNOR XP Z12-013).',
      true,
    ),
    text('siren', 'SIREN', '9 digits.', true),
    text('siret', 'SIRET', '14 digits of this establishment.'),
    text('vat_number', 'VAT number', 'FR + 11 characters.'),
    pick(
      'format',
      'Invoice format',
      ['factur-x', 'ubl', 'cii'],
      'Format sent to the platform.',
    ),
  ],
  legal_dates: [
    'Receiving e-invoices: all companies from 1 Sep 2026 [SEC]',
    'Issuing: large and mid-size companies from 1 Sep 2026; SMEs and micro from 1 Sep 2027 [SEC]',
    'E-reporting of B2C sales (data flows 10.3 / 10.4) follows the same calendar [SEC]',
    'External specifications v3.2 on the DGFiP page [OFF]',
  ],
  docs_urls: [
    'https://www.impots.gouv.fr/specifications-externes-b2b',
    'https://impots.gouv.fr/offre-de-services-du-portail-public-de-facturation',
    'https://bofip.impots.gouv.fr/export/pdf/376826',
  ],
  notes: [
    'Decentralised model: the taxpayer never sends to the state, a PA does. [OFF]',
    'The restaurant e-reporting data model and the AFNOR version differ between sources. [CONFLICT]',
  ],
  missing_integration:
    'an accredited platform (PA) adapter using the AFNOR XP Z12-013 API, plus the Factur-X / EN 16931 generator and B2C e-reporting',
};

const TR: CountryProfile = {
  code: 'TR',
  name: 'Turkey (e-Fatura / e-Arsiv)',
  integration_model: 'accredited_intermediary',
  required_from_restaurant: [
    'A Mali Muhur (qualified seal) from Kamu SM, or the integrator signs on its side',
    'A contract with a private integrator (ozel entegrator) approved by GIB',
    'For fiscal receipts: a type-approved new-generation cash register (YN OKC) with the manufacturer integration',
  ],
  credential_fields: [
    credText(
      'integrator_username',
      'Integrator username',
      'Account at the private integrator.',
      true,
    ),
    secret(
      'integrator_password',
      'Integrator password',
      'Password of the integrator account.',
      true,
    ),
    secret(
      'integrator_api_key',
      'Integrator API key',
      'When the integrator uses a key.',
    ),
  ],
  config_fields: [
    text(
      'integrator_name',
      'Integrator name',
      'Name of the private integrator.',
      true,
    ),
    text(
      'integrator_base_url',
      'Integrator API base URL',
      'Root URL of the integrator API (proprietary, differs per integrator).',
      true,
    ),
    text('vkn', 'Tax number (VKN)', '10 digits; TCKN has 11.', true),
    text(
      'invoice_prefix',
      'Invoice series prefix',
      'Three letters of the e-Fatura / e-Arsiv series.',
    ),
    pick(
      'document_type',
      'Document type',
      ['e-arsiv', 'e-fatura', 'auto'],
      'e-Fatura for registered users, e-Arsiv otherwise.',
    ),
    text(
      'okc_serial',
      'OKC device serial',
      'Serial number of the YN OKC cash register.',
    ),
  ],
  legal_dates: [
    'e-Arsiv for all invoices from 1 Jan 2027 [SEC]',
    'UBL-TR code-list package updated, live from 14 Sep 2026 [SEC]',
    'e-Fatura for taxpayers above the turnover threshold (3m TRY) or in listed sectors [SEC]',
  ],
  docs_urls: [
    'https://ebelge.gib.gov.tr',
    'https://efatura.gov.tr',
    'https://www.vatupdate.com/2026/07/29/e-fatura-e-arsiv-and-ubl-tr-code-list-packages-updated-live-from-14-september-2026/',
  ],
  notes: [
    'Weakest evidence of all countries: gib.gov.tr was not reachable, so everything here is [SEC].',
    'UBL-TR 1.2.1 in an SBDH ZIP, XAdES-BES signature; there is no standard integrator API.',
    'The OKC fiscal receipt needs approved hardware and a manufacturer-specific GMP-3 integration, a separate project.',
  ],
  missing_integration:
    'a private-integrator adapter (e-Fatura / e-Arsiv, UBL-TR 1.2.1) and the YN OKC fiscal-device link',
};

const AE: CountryProfile = {
  code: 'AE',
  name: 'United Arab Emirates (Peppol)',
  integration_model: 'accredited_intermediary',
  required_from_restaurant: [
    'Appoint an accredited service provider (ASP) in EmaraTax (the taxpayer starts the appointment, not the ASP)',
    'The 15-digit TRN; the Peppol participant id is 0235 + the first 10 digits (TIN)',
  ],
  credential_fields: [
    secret(
      'asp_api_key',
      'ASP API key',
      'Issued by the accredited Peppol service provider.',
      true,
    ),
    secret(
      'asp_api_secret',
      'ASP API secret',
      'Only when the ASP uses key + secret or OAuth.',
    ),
  ],
  config_fields: [
    text(
      'asp_name',
      'ASP name',
      'Name of the accredited service provider.',
      true,
    ),
    text(
      'asp_base_url',
      'ASP API base URL',
      'Root URL of the ASP API (ASP-specific, no public spec).',
      true,
    ),
    text('trn', 'Tax registration number (TRN)', '15 digits.', true),
    text(
      'peppol_participant_id',
      'Peppol participant id',
      'Scheme 0235 + 10 digit TIN, e.g. 0235:1234567890.',
    ),
    text(
      'legal_registration_id',
      'Trade licence / legal registration number',
      'Required in PINT-AE.',
    ),
  ],
  legal_dates: [
    'Pilot from 1 Jul 2026 [OFF]',
    'Mandatory 1 Jan 2027 for revenue of AED 50m or more [OFF]',
    'Mandatory 1 Jul 2027 for revenue under AED 50m [OFF]',
    'Mandatory 1 Oct 2027 for government entities [OFF]',
    'ASP accreditation rule: MD 64/2025 [OFF] versus MD 168/2026 [CONFLICT]',
  ],
  docs_urls: [
    'https://mof.gov.ae/wp-content/uploads/2026/02/UAE-Electronic-Invoicing-Guidelines_V-1.0-23Feb2026.pdf',
    'https://mof.gov.ae/wp-content/uploads/2025/03/UAE-eInvoicing-Programme-Feb2025.pdf',
  ],
  notes: [
    'There is no direct taxpayer-to-FTA API: invoices go to an ASP, which sends over Peppol and reports the tax data to the FTA. [OFF]',
    'B2C and consumer receipts are out of scope; only invoiced B2B / B2G sales matter for a restaurant. [OFF]',
    'Format PINT-AE (UBL 2.1), no QR, no signature specified. The PINT-AE data dictionary and ASP APIs were not read.',
  ],
  missing_integration:
    'a Peppol access-point adapter (PINT-AE UBL 2.1 generator and the API of the chosen accredited ASP)',
};

const CN: CountryProfile = {
  code: 'CN',
  name: 'China (Golden Tax / fapiao)',
  integration_model: 'no_open_api',
  required_from_restaurant: [
    'A tax-bureau account with real-name authentication',
    'A contract with a Leqi-connected invoice service provider (or Leqi qualification of its own, which has high thresholds)',
    'Tax classification codes for the menu items',
  ],
  credential_fields: [
    secret(
      'provider_app_key',
      'Provider app key',
      'Issued by the invoice service provider.',
      true,
    ),
    secret(
      'provider_app_secret',
      'Provider app secret',
      'Issued by the invoice service provider.',
      true,
    ),
  ],
  config_fields: [
    text(
      'provider_name',
      'Leqi provider name',
      'Name of the Leqi-connected invoice provider.',
      true,
    ),
    text(
      'provider_base_url',
      'Provider API base URL',
      'Root URL of the provider API (private, differs per provider).',
      true,
    ),
    text(
      'taxpayer_id',
      'Unified social credit code (taxpayer id)',
      '18 characters.',
      true,
    ),
    text(
      'default_tax_class_code',
      'Default tax classification code',
      'Code used for items without their own code.',
    ),
    pick(
      'invoice_type',
      'Invoice type',
      ['digital_ordinary', 'digital_special'],
      'Digital ordinary (pu piao) or special VAT (zhuan piao).',
    ),
  ],
  legal_dates: [
    'Fully digitalised e-invoice nationwide from 1 Dec 2024 (STA Announcement 2024 No. 11) [OFF]',
    'Remaining paper stock to be verified or cancelled by 31 Dec 2026 [SEC]',
    'Shanghai Leqi shared-use trial guideline of 28 Jan 2026 [OFF]',
  ],
  docs_urls: [
    'https://fgk.chinatax.gov.cn/zcfgk/c100012/c5236067/content.html',
    'https://shanghai.chinatax.gov.cn/xxgk/tzgg/202601/t479230.html',
  ],
  notes: [
    'The invoice is a record issued by the tax platform (20-digit number); the restaurant cannot generate or sign it itself.',
    'Leqi API, crypto and message formats are not public; they are given to approved participants only.',
    'A restaurant must issue an invoice on request, usually by a scan-to-issue QR on the receipt. [SEC]',
    'Only worthwhile with a Chinese restaurant customer.',
  ],
  missing_integration:
    'a Leqi-connected invoice provider adapter (issue, red-flush and query APIs of the chosen provider)',
};

export const COUNTRY_PROFILES: CountryProfile[] = [
  DE,
  ES,
  PT,
  IT,
  FR,
  TR,
  AE,
  CN,
];

export const INTERFACE_READY_CODES: string[] = COUNTRY_PROFILES.map(
  (p) => p.code,
);

export function profileOf(code: string): CountryProfile | undefined {
  const upper = code.toUpperCase();

  return COUNTRY_PROFILES.find((p) => p.code === upper);
}

/* metadata of the countries that have a real adapter (their fields come from the adapter itself) */
const IMPLEMENTED_METADATA: Record<string, CountryMetadata> = {
  JO: {
    integration_model: 'direct_api',
    required_from_restaurant: [
      'JoFotara portal account with client id and secret key (generated in the portal)',
      'Income and sales tax department activity number',
    ],
    legal_dates: [
      'JoFotara national e-invoicing system, phased by taxpayer category [MEM]',
    ],
    docs_urls: ['https://backend.jofotara.gov.jo'],
    notes: [
      'Implemented. Clearance model, UBL 2.1 XML, QR returned by the authority.',
    ],
  },
  SA: {
    integration_model: 'direct_api',
    required_from_restaurant: [
      'Fatoora portal OTP per device (EGS unit), then compliance tests and a production CSID',
      'VAT registration number and commercial registration',
    ],
    legal_dates: [
      'Phase 1 (generation) since 4 Dec 2021 [OFF]',
      'Phase 2 (integration) in waves; wave 24 30 Jun 2026, wave 25 1 Feb 2027 [SEC]',
    ],
    docs_urls: ['https://zatca.gov.sa/en/E-Invoicing/Pages/default.aspx'],
    notes: [
      'Implemented. Clearance (B2B) and reporting (B2C), XAdES-B-B signature, ICV/PIH chain, TLV QR.',
    ],
  },
  EG: {
    integration_model: 'direct_api',
    required_from_restaurant: [
      'ETA taxpayer profile with the ERP / POS system registered (client id and secret)',
      'An eSeal certificate on a USB token or HSM, reached through the signer service (PEM key or external signer URL)',
      'For e-receipts: POS registration at ETA (POS serial and pre-shared key)',
    ],
    legal_dates: [
      'E-invoice mandatory for VAT-registered taxpayers in ETA phases (rolling ETA resolutions, e.g. 281/2025, 361/2025) [OFF]',
      'Whether restaurants are on the e-receipt list is unverified [CONFLICT]',
    ],
    docs_urls: [
      'https://sdk.invoicing.eta.gov.eg',
      'https://sdk.invoicing.eta.gov.eg/document-serialization-approach/',
    ],
    notes: [
      'Implemented. Documents v1.0 and receipts v1.2, CAdES-BES via the SignerProvider, see NOTES.md.',
    ],
  },
};

export function metadataOf(code: string): CountryMetadata | undefined {
  const upper = code.toUpperCase();
  const profile = profileOf(upper);

  if (profile) {
    return {
      integration_model: profile.integration_model,
      required_from_restaurant: profile.required_from_restaurant,
      legal_dates: profile.legal_dates,
      docs_urls: profile.docs_urls,
      notes: profile.notes,
    };
  }

  return IMPLEMENTED_METADATA[upper];
}
