import { createHash, createPublicKey, verify } from 'crypto';

import type {
  HttpClient,
  HttpRequest,
  HttpResponse,
} from '../../common/http-client';
import type {
  AdapterSettings,
  NeutralInvoice,
  NeutralLine,
  SubmitContext,
} from '../adapter.types';

import {
  canonicalInvoice,
  canonicalize,
  invoiceHash,
  parseXml,
} from './sa-c14n';
import { calcSaInvoice, calcSaLine, formatMoney, formatPrice } from './sa-calc';
import { buildComplianceSamples, samplePlan } from './sa-compliance';
import { parseSaConfig, validateSaSettings } from './sa-config';
import type { SaConfig } from './sa-config';
import {
  buildCsr,
  csrRequestField,
  egsSerial,
  generateDeviceKey,
} from './sa-csr';
import { derChildren, readDer } from './sa-der';
import { buildSaInvoice, SA_SEED_PIH, validateSaInvoice } from './sa-document';
import type { SaIdentity } from './sa-document';
import { mockIdentity, MockZatcaClient, verifySignedInvoice } from './sa-mock';
import { buildQr, decodeQr, tlv, truncateUtf8 } from './sa-qr';
import { extractQr, interpretSaResponse } from './sa-response';
import { issuerRfc2253, loadCertificate, verifyInvoiceHash } from './sa-sign';
import {
  basicAuth,
  chainKeyOf,
  endpointOf,
  ZatcaAdapter,
} from './zatca.adapter';

/* ------------------------------ fixtures ------------------------------ */

const ARABIC_NAME = 'مطعم النخيل | Palm Restaurant';

const CONFIG: Record<string, unknown> = {
  seller_name: ARABIC_NAME,
  seller_vat_number: '399999999900003',
  seller_crn: '1010010000',
  seller_street: 'Prince Sultan',
  seller_building_number: '3242',
  seller_district: 'Olaya',
  seller_city: 'Riyadh',
  seller_postal_code: '12345',
};

const SETTINGS: AdapterSettings = { environment: 'sandbox', config: CONFIG };

function cfgOf(extra: Record<string, unknown> = {}): SaConfig {
  return parseSaConfig({ ...CONFIG, ...extra }, 'sandbox');
}

let cachedIdentity: {
  identity: SaIdentity;
  token: string;
  key: string;
} | null = null;

function identity(): { identity: SaIdentity; token: string; key: string } {
  if (cachedIdentity) return cachedIdentity;

  const made = mockIdentity();

  cachedIdentity = {
    identity: {
      certificate: loadCertificate(made.certificate_token),
      private_key_pem: made.private_key_pem,
    },
    token: made.certificate_token,
    key: made.private_key_pem,
  };

  return cachedIdentity;
}

function line(partial: Partial<NeutralLine> = {}): NeutralLine {
  return {
    line_no: 1,
    name: 'Burger',
    quantity: '2',
    unit_code: 'PCE',
    unit_price: '50',
    discount_amount: '0',
    tax_category: 'standard',
    tax_rate: '15',
    special_tax_amount: '0',
    source_net_amount: '100',
    source_tax_amount: '15',
    is_service_charge: false,
    ...partial,
  };
}

function invoice(partial: Partial<NeutralInvoice> = {}): NeutralInvoice {
  return {
    document_kind: 'invoice',
    source_type: 'pos_invoice',
    source_id: '11111111-1111-4111-8111-111111111111',
    branch_id: '22222222-2222-4222-8222-222222222222',
    branch_code: 'BR1',
    branch_name: 'Main',
    local_number: 'INV-0001',
    uuid: '8e6000cf-1a98-4174-b3e7-b5d5954bc10d',
    icv: 1,
    previous_hash: SA_SEED_PIH,
    issue_date: '2026-11-01',
    issue_datetime: '2026-11-01T13:41:08.000Z',
    currency_code: 'SAR',
    payment_method: 'cash',
    seller: {
      legal_name: null,
      tax_number: null,
      identification: null,
      address: null,
      phone: null,
      email: null,
    },
    buyer: null,
    lines: [line()],
    notes: null,
    reference: null,
    source_totals: { net: '100', tax: '15', total: '115' },
    ...partial,
  };
}

const BUYER = {
  legal_name: 'ACME Trading Co',
  tax_number: '399999999800003',
  identification: null,
  address: {
    line1: 'King Fahd Road',
    city: 'Riyadh',
    region_code: null,
    postal_code: '11564',
    country_code: 'SA',
    building_number: '1111',
    district: 'Malaz',
  },
  phone: null,
  email: null,
};

function codes(errors: { code: string }[]): string[] {
  return errors.map((e) => e.code);
}

/* the text between two markers of a document */
function between(xml: string, start: string, end: string): string {
  const from = xml.indexOf(start);
  const to = xml.indexOf(end, from + start.length);

  return from < 0 || to < 0 ? '' : xml.slice(from + start.length, to);
}

class FakeHttp implements HttpClient {
  readonly requests: HttpRequest[] = [];

  constructor(private readonly answers: (HttpResponse | Error)[]) {}

  request(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push(req);

    const next = this.answers.shift();

    if (!next) return Promise.reject(new Error('no answer prepared'));
    if (next instanceof Error) return Promise.reject(next);

    return Promise.resolve(next);
  }
}

function submitContext(
  xml: string,
  http: HttpClient,
  settings: AdapterSettings = SETTINGS,
): SubmitContext {
  return {
    document: {
      id: 'doc-1',
      uuid: '8e6000cf-1a98-4174-b3e7-b5d5954bc10d',
      local_number: 'INV-0001',
      kind: 'invoice',
      country_code: 'SA',
      icv: 1,
      attempt_no: 1,
      authority_reference: null,
    },
    built: {
      format: 'xml',
      content: xml,
      content_type: 'application/xml',
      totals: { net: '0', tax: '0', total: '0' },
    },
    credentials: {
      private_key: identity().key,
      production_certificate: identity().token,
      production_secret: 'secret',
    },
    settings,
    http,
  };
}

/* ------------------------------- amounts ------------------------------- */

describe('ZATCA amounts', () => {
  it('rounds the VAT of a category once, not line by line (BR-CO-17)', () => {
    const a = calcSaLine({
      quantity: '1',
      unit_price: '8.695652174',
      discount: '0',
      category: 'S',
      percent: '15',
    });
    const b = calcSaLine({
      quantity: '1',
      unit_price: '8.695652174',
      discount: '0',
      category: 'S',
      percent: '15',
    });

    expect(formatPrice(a.unit_price)).toBe('8.6957');
    expect(formatMoney(a.line_extension)).toBe('8.70');
    expect(formatMoney(a.tax)).toBe('1.31');

    const totals = calcSaInvoice([a, b]);

    expect(formatMoney(totals.tax_exclusive)).toBe('17.40');
    expect(formatMoney(totals.tax_total)).toBe('2.61');
    expect(formatMoney(totals.tax_inclusive)).toBe('20.01');
    expect(totals.groups).toHaveLength(1);
  });

  it('subtracts the line discount before the VAT', () => {
    const l = calcSaLine({
      quantity: '3',
      unit_price: '10',
      discount: '5',
      category: 'S',
      percent: '15',
    });

    expect(formatMoney(l.line_extension)).toBe('25.00');
    expect(formatMoney(l.tax)).toBe('3.75');
    expect(formatMoney(l.line_total)).toBe('28.75');
  });

  it('charges no VAT on zero rated and exempt lines and keeps them in their own group', () => {
    const s = calcSaLine({
      quantity: '1',
      unit_price: '100',
      discount: '0',
      category: 'S',
      percent: '15',
    });
    const z = calcSaLine({
      quantity: '1',
      unit_price: '40',
      discount: '0',
      category: 'Z',
      percent: '15',
    });
    const e = calcSaLine({
      quantity: '1',
      unit_price: '10',
      discount: '0',
      category: 'E',
      percent: '0',
    });
    const totals = calcSaInvoice([s, z, e]);

    expect(formatMoney(totals.tax_total)).toBe('15.00');
    expect(formatMoney(totals.tax_inclusive)).toBe('165.00');
    expect(totals.groups).toHaveLength(3);
    expect(formatMoney(z.tax)).toBe('0.00');
  });

  it('formats prices with 2 to 4 decimals', () => {
    expect(formatPrice('10')).toBe('10.00');
    expect(formatPrice('8.5')).toBe('8.50');
    expect(formatPrice('3.12345')).toBe('3.1235');
  });
});

/* --------------------------------- QR --------------------------------- */

describe('ZATCA QR (TLV)', () => {
  it('writes tags 1 to 9 in order and reads them back', () => {
    const publicKey = Buffer.alloc(88, 7);
    const certSignature = Buffer.alloc(71, 9);
    const hash = createHash('sha256').update('x').digest('base64');
    const signature = Buffer.alloc(72, 5).toString('base64');
    const qr = buildQr({
      seller_name: 'Palm',
      vat_number: '399999999900003',
      timestamp: '2026-11-01T16:41:08',
      total: '115.00',
      vat_total: '15.00',
      hash_base64: hash,
      signature_base64: signature,
      public_key_der: publicKey,
      certificate_signature_der: certSignature,
    });
    const entries = decodeQr(qr);

    expect(entries.map((e) => e.tag).join(',')).toBe('1,2,3,4,5,6,7,8,9');
    expect(entries[0].value.toString('utf8')).toBe('Palm');
    expect(entries[1].value.toString('utf8')).toBe('399999999900003');
    expect(entries[3].value.toString('utf8')).toBe('115.00');
    expect(entries[5].value.length).toBe(32);
    expect(entries[5].value.toString('base64')).toBe(hash);
    expect(entries[6].value.toString('base64')).toBe(signature);
    expect(entries[7].value.equals(publicKey)).toBe(true);
    expect(qr.length <= 700).toBe(true);
  });

  it('leaves tag 9 out for a standard invoice and cuts a long name at a character boundary', () => {
    const long = 'م'.repeat(200);
    const cut = truncateUtf8(long, 255);

    expect(cut.length <= 255).toBe(true);
    expect(cut.length % 2).toBe(0);
    expect(cut.toString('utf8')).toBe('م'.repeat(127));

    const qr = buildQr({
      seller_name: long,
      vat_number: '399999999900003',
      timestamp: '2026-11-01T16:41:08',
      total: '1.00',
      vat_total: '0.13',
      hash_base64: createHash('sha256').update('y').digest('base64'),
      signature_base64: Buffer.alloc(70, 1).toString('base64'),
      public_key_der: Buffer.alloc(88, 2),
      certificate_signature_der: null,
    });

    expect(
      decodeQr(qr)
        .map((e) => e.tag)
        .join(','),
    ).toBe('1,2,3,4,5,6,7,8');
  });

  it('refuses a value longer than one length byte', () => {
    expect(() => tlv(1, Buffer.alloc(256))).toThrow();
  });
});

/* --------------------------- canonical XML / hash --------------------------- */

describe('ZATCA canonicalization and hash', () => {
  it('matches the libxml2 C14N 1.1 output (namespaces, attribute order, escapes, empty elements)', () => {
    const input =
      '<?xml version="1.0" encoding="UTF-8"?>\r\n' +
      '<a:r xmlns:b="urn:b" xmlns:a="urn:a" xmlns="urn:d" z="1" b:y="2" a:x="3 &amp; &lt;4&gt;&#10;&quot;" >\r\n' +
      '  <child xmlns="urn:d" xmlns:b="urn:b"><![CDATA[x<y & z]]></child><e/>' +
      '<b:f xmlns:a="urn:a2" a:k="v">t &#xD; &gt; &lt; &amp; &#xE9;</b:f><!-- c -->' +
      '<g xmlns=""><h/></g></a:r>';
    const expected =
      '<a:r xmlns="urn:d" xmlns:a="urn:a" xmlns:b="urn:b" z="1" a:x="3 &amp; &lt;4>&#xA;&quot;" b:y="2">\n' +
      '  <child>x&lt;y &amp; z</child><e></e>' +
      '<b:f xmlns:a="urn:a2" a:k="v">t &#xD; &gt; &lt; &amp; é</b:f>' +
      '<g xmlns=""><h></h></g></a:r>';

    expect(canonicalize(parseXml(input))).toBe(expected);
  });

  it('computes the base64 SHA-256 of the canonical text', () => {
    const xml = '<Invoice xmlns="urn:x"><a>1</a></Invoice>';
    const expected = createHash('sha256')
      .update('<Invoice xmlns="urn:x"><a>1</a></Invoice>', 'utf8')
      .digest('base64');

    expect(invoiceHash(xml)).toBe(expected);
  });

  it('ignores ext:UBLExtensions, cac:Signature and the QR reference but nothing else', () => {
    const head =
      '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"' +
      ' xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"' +
      ' xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"' +
      ' xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2">';
    const body =
      '<cbc:ID>1</cbc:ID><cac:AdditionalDocumentReference><cbc:ID>ICV</cbc:ID><cbc:UUID>5</cbc:UUID></cac:AdditionalDocumentReference>';
    const bare = `${head}${body}</Invoice>`;
    const extra =
      `${head}<ext:UBLExtensions><ext:UBLExtension>x</ext:UBLExtension></ext:UBLExtensions>${body}` +
      '<cac:AdditionalDocumentReference><cbc:ID>QR</cbc:ID><cac:Attachment>abc</cac:Attachment></cac:AdditionalDocumentReference>' +
      '<cac:Signature><cbc:ID>sig</cbc:ID></cac:Signature></Invoice>';
    const changed = bare.replace(
      '<cbc:UUID>5</cbc:UUID>',
      '<cbc:UUID>6</cbc:UUID>',
    );

    expect(invoiceHash(extra)).toBe(invoiceHash(bare));
    expect(invoiceHash(changed) === invoiceHash(bare)).toBe(false);
    expect(canonicalInvoice(extra)).toBe(canonicalInvoice(bare));
  });

  it('rejects a DOCTYPE and mismatched tags', () => {
    expect(() => parseXml('<!DOCTYPE a><a/>')).toThrow();
    expect(() => parseXml('<a><b></a>')).toThrow();
  });

  it('starts the chain with base64( hex( SHA-256("0") ) )', () => {
    const hex = createHash('sha256').update('0').digest('hex');

    expect(SA_SEED_PIH).toBe(Buffer.from(hex, 'utf8').toString('base64'));
  });
});

/* ---------------------------------- CSR ---------------------------------- */

describe('ZATCA CSR', () => {
  it('builds the openssl-style request: subject, template name, SAN dirName, valid proof of possession', () => {
    const key = generateDeviceKey('secp256k1');
    const serial = egsSerial(
      'OnsetWay-RMS',
      'RMS-Backend',
      '6f1d2b3c-1111-4222-8333-444455556666',
    );
    const csr = buildCsr(key.private_key_pem, {
      common_name: 'RMS-EGS-399999999900003',
      organization_name: 'Palm Restaurant',
      organization_unit: 'Main Branch',
      country: 'SA',
      egs_serial: serial,
      vat_number: '399999999900003',
      invoice_type_mask: '1100',
      registered_address: '3242 Prince Sultan, Olaya, Riyadh 12345',
      industry: 'Restaurants',
      template_name: 'ZATCA-Code-Signing',
    });
    const request = readDer(csr.der).node;
    const [info, algorithm, signature] = derChildren(request);
    const [version, name, spki, attributes] = derChildren(info);
    const text = csr.der.toString('latin1');

    expect(version.content[0]).toBe(0);
    expect(derChildren(name)).toHaveLength(4);
    expect(attributes.tag).toBe(0xa0);
    expect(algorithm.raw.toString('hex')).toBe('300a06082a8648ce3d040302');
    expect(text).toContain('ZATCA-Code-Signing');
    expect(text).toContain(
      '1-OnsetWay-RMS|2-RMS-Backend|3-6f1d2b3c-1111-4222-8333-444455556666',
    );
    expect(text).toContain('399999999900003');
    expect(csr.pem).toContain('-----BEGIN CERTIFICATE REQUEST-----');
    expect(csrRequestField(csr.pem)).toBe(
      Buffer.from(csr.pem, 'utf8').toString('base64'),
    );

    /* the BIT STRING holds a DER ECDSA signature over the request info */
    const publicKey = createPublicKey({
      key: spki.raw,
      format: 'der',
      type: 'spki',
    });
    const ok = verify(
      'sha256',
      info.raw,
      { key: publicKey, dsaEncoding: 'der' },
      signature.content.subarray(1),
    );

    expect(ok).toBe(true);
  });

  it('can use the P-256 curve when the owner asks for it', () => {
    const key = generateDeviceKey('prime256v1');

    expect(key.private_key_pem).toContain('BEGIN EC PRIVATE KEY');
    expect(key.public_key_der.length).toBe(91);
  });
});

/* ------------------------------ certificate ------------------------------ */

describe('ZATCA certificate handling', () => {
  it('reads the CSID (double encoded token), the issuer in RFC 2253 order and a decimal serial', () => {
    const cert = identity().identity.certificate;

    expect(cert.issuer_name).toBe(
      'CN=MOCK-ZATCA-CA, DC=extgazt, DC=gov, DC=local',
    );
    expect(/^\d+$/.test(cert.serial_decimal)).toBe(true);
    expect(cert.body.startsWith('MII')).toBe(true);
    expect(cert.signature_der[0]).toBe(0x30);
    expect(issuerRfc2253('DC=local\nDC=gov\nCN=CA')).toBe(
      'CN=CA, DC=gov, DC=local',
    );
  });
});

/* ------------------------------ the document ------------------------------ */

describe('ZATCA simplified invoice', () => {
  const cfg = cfgOf();

  it('has the mandatory ZATCA elements and codes', () => {
    const built = buildSaInvoice(invoice(), cfg, identity().identity, {
      previous_hash: SA_SEED_PIH,
    });
    const xml = built.xml;

    expect(built.mode).toBe('simplified');
    expect(xml).toContain('<cbc:ProfileID>reporting:1.0</cbc:ProfileID>');
    expect(xml).toContain(
      '<cbc:InvoiceTypeCode name="0200000">388</cbc:InvoiceTypeCode>',
    );
    expect(xml).toContain(
      '<cbc:UUID>8e6000cf-1a98-4174-b3e7-b5d5954bc10d</cbc:UUID>',
    );
    expect(xml).toContain('<cbc:ID>ICV</cbc:ID><cbc:UUID>1</cbc:UUID>');
    expect(xml).toContain(
      `<cbc:ID>PIH</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">${SA_SEED_PIH}</cbc:EmbeddedDocumentBinaryObject>`,
    );
    expect(xml).toContain('<cbc:ID>QR</cbc:ID>');
    expect(xml).toContain('<cbc:ID schemeID="CRN">1010010000</cbc:ID>');
    expect(xml).toContain('<cbc:CompanyID>399999999900003</cbc:CompanyID>');
    expect(xml).toContain(
      '<cbc:DocumentCurrencyCode>SAR</cbc:DocumentCurrencyCode><cbc:TaxCurrencyCode>SAR</cbc:TaxCurrencyCode>',
    );
    expect(xml).toContain('<cbc:PaymentMeansCode>10</cbc:PaymentMeansCode>');
    expect(xml).toContain(
      '<cac:Signature><cbc:ID>urn:oasis:names:specification:ubl:signature:Invoice</cbc:ID>',
    );
    expect(xml).toContain(
      '<cbc:ActualDeliveryDate>2026-11-01</cbc:ActualDeliveryDate>',
    );
    expect(xml).toContain(
      '<cbc:InvoicedQuantity unitCode="PCE">2.000000</cbc:InvoicedQuantity>',
    );
    expect(xml).toContain(
      '<cbc:PriceAmount currencyID="SAR">50.00</cbc:PriceAmount>',
    );
    expect(xml).toContain(
      '<cbc:ID schemeID="UN/ECE 5305" schemeAgencyID="6">S</cbc:ID><cbc:Percent>15.00</cbc:Percent>',
    );
    expect(xml).toContain(
      '<cbc:PayableAmount currencyID="SAR">115.00</cbc:PayableAmount>',
    );
    expect(xml.includes('@@')).toBe(false);
    expect(built.summary).toEqual({
      net: '100.00',
      tax: '15.00',
      total: '115.00',
    });
  });

  it('writes the issue time in Saudi time and sets the 24 hour reporting deadline', () => {
    const built = buildSaInvoice(invoice(), cfg, identity().identity, {
      previous_hash: SA_SEED_PIH,
    });

    expect(built.xml).toContain(
      '<cbc:IssueDate>2026-11-01</cbc:IssueDate><cbc:IssueTime>16:41:08</cbc:IssueTime>',
    );
    expect(built.deadline_at).toBe('2026-11-02T13:41:08.000Z');
    expect(decodeQr(built.qr)[2].value.toString('utf8')).toBe(
      '2026-11-01T16:41:08',
    );

    const utc = buildSaInvoice(
      invoice(),
      cfgOf({ use_utc_timestamps: true }),
      identity().identity,
      {
        previous_hash: SA_SEED_PIH,
      },
    );

    expect(utc.xml).toContain('<cbc:IssueTime>13:41:08Z</cbc:IssueTime>');
  });

  it('hashes the canonical document without the signature parts, and signs that hash', () => {
    const built = buildSaInvoice(invoice(), cfg, identity().identity, {
      previous_hash: SA_SEED_PIH,
    });

    expect(invoiceHash(built.xml)).toBe(built.hash);

    const signature = between(
      built.xml,
      '<ds:SignatureValue>',
      '</ds:SignatureValue>',
    );
    const digest = between(
      built.xml,
      '<ds:Reference Id="invoiceSignedData"',
      '</ds:Reference>',
    );

    expect(digest).toContain(`<ds:DigestValue>${built.hash}</ds:DigestValue>`);
    expect(
      verifyInvoiceHash(
        built.hash,
        signature,
        identity().identity.certificate.public_key,
      ),
    ).toBe(true);
    expect(
      verifyInvoiceHash(
        built.hash,
        signature,
        createPublicKey(identity().identity.private_key_pem),
      ),
    ).toBe(true);
    expect(verifySignedInvoice(built.xml, built.hash)).toEqual([]);

    /* changing any amount breaks the hash */
    const tampered = built.xml.replace(
      '<cbc:PayableAmount currencyID="SAR">115.00',
      '<cbc:PayableAmount currencyID="SAR">116.00',
    );

    expect(invoiceHash(tampered) === built.hash).toBe(false);
    expect(
      verifySignedInvoice(tampered, built.hash).map((p) => p.code),
    ).toContain('invalid-hash');
  });

  it('puts the same hash, signature, key and CA signature in the QR (tags 6-9)', () => {
    const built = buildSaInvoice(invoice(), cfg, identity().identity, {
      previous_hash: SA_SEED_PIH,
    });
    const entries = decodeQr(built.qr);
    const signature = between(
      built.xml,
      '<ds:SignatureValue>',
      '</ds:SignatureValue>',
    );
    const embedded = between(
      built.xml,
      '<cbc:ID>QR</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">',
      '</cbc:EmbeddedDocumentBinaryObject>',
    );
    const cert = identity().identity.certificate;

    expect(embedded).toBe(built.qr);
    expect(entries.map((e) => e.tag).join(',')).toBe('1,2,3,4,5,6,7,8,9');
    expect(entries[0].value.toString('utf8')).toBe(ARABIC_NAME);
    expect(entries[3].value.toString('utf8')).toBe('115.00');
    expect(entries[4].value.toString('utf8')).toBe('15.00');
    expect(entries[5].value.toString('base64')).toBe(built.hash);
    expect(entries[6].value.toString('base64')).toBe(signature);
    expect(entries[7].value.equals(cert.public_key_der)).toBe(true);
    expect(entries[8].value.equals(cert.signature_der)).toBe(true);
    expect(extractQr(built.xml)).toBe(built.qr);
  });

  it('writes the XAdES SignedProperties with the certificate digest, issuer and decimal serial', () => {
    const signingTime = new Date('2026-11-01T13:41:30Z');
    const built = buildSaInvoice(invoice(), cfg, identity().identity, {
      previous_hash: SA_SEED_PIH,
      signing_time: signingTime,
    });
    const cert = identity().identity.certificate;
    const certDigest = Buffer.from(
      createHash('sha256').update(cert.body, 'utf8').digest('hex'),
      'utf8',
    ).toString('base64');

    expect(built.xml).toContain(
      '<xades:SigningTime>2026-11-01T13:41:30Z</xades:SigningTime>',
    );
    expect(built.xml).toContain(`>${certDigest}</ds:DigestValue>`);
    expect(built.xml).toContain(`>${cert.issuer_name}</ds:X509IssuerName>`);
    expect(built.xml).toContain(
      `>${cert.serial_decimal}</ds:X509SerialNumber>`,
    );
    expect(built.xml).toContain(
      '<xades:SignedProperties Id="xadesSignedProperties">',
    );
    expect(built.xml).toContain('URI="#xadesSignedProperties"');
    expect(built.xml).toContain(
      "not(//ancestor-or-self::cac:AdditionalDocumentReference[cbc:ID='QR'])",
    );
  });

  it('shows a discount as a line allowance and groups the VAT per category', () => {
    const built = buildSaInvoice(
      invoice({
        lines: [
          line({
            line_no: 1,
            quantity: '3',
            unit_price: '10',
            discount_amount: '5',
          }),
          line({
            line_no: 2,
            name: 'Water',
            tax_category: 'zero_rated',
            tax_rate: '0',
            quantity: '1',
            unit_price: '4',
          }),
        ],
      }),
      cfgOf({ zero_rated_reason_code: 'VATEX-SA-32' }),
      identity().identity,
      { previous_hash: SA_SEED_PIH },
    );

    expect(built.xml).toContain(
      '<cac:AllowanceCharge><cbc:ChargeIndicator>false</cbc:ChargeIndicator><cbc:AllowanceChargeReason>discount</cbc:AllowanceChargeReason><cbc:Amount currencyID="SAR">5.00</cbc:Amount></cac:AllowanceCharge>',
    );
    expect(built.xml).toContain(
      '<cbc:TaxExemptionReasonCode>VATEX-SA-32</cbc:TaxExemptionReasonCode>',
    );
    expect(built.xml).toContain(
      '<cbc:TaxableAmount currencyID="SAR">25.00</cbc:TaxableAmount>',
    );
    expect(built.xml).toContain(
      '<cbc:TaxableAmount currencyID="SAR">4.00</cbc:TaxableAmount>',
    );
    expect(built.summary).toEqual({
      net: '29.00',
      tax: '3.75',
      total: '32.75',
    });
  });

  it('chains the documents: the PIH of a document is the hash of the previous one', () => {
    const first = buildSaInvoice(
      invoice({ icv: 1 }),
      cfg,
      identity().identity,
      { previous_hash: SA_SEED_PIH },
    );
    const second = buildSaInvoice(
      invoice({
        icv: 2,
        uuid: '11111111-1a98-4174-b3e7-b5d5954bc10d',
        local_number: 'INV-0002',
      }),
      cfg,
      identity().identity,
      { previous_hash: first.hash },
    );

    expect(second.xml).toContain(
      `mimeCode="text/plain">${first.hash}</cbc:EmbeddedDocumentBinaryObject>`,
    );
    expect(second.xml).toContain('<cbc:ID>ICV</cbc:ID><cbc:UUID>2</cbc:UUID>');
    expect(second.hash === first.hash).toBe(false);
  });
});

describe('ZATCA standard invoice and notes', () => {
  const cfg = cfgOf();

  it('is a standard invoice (clearance) when the buyer has a VAT number: type 01, buyer block, QR tags 1-8', () => {
    const built = buildSaInvoice(
      invoice({ buyer: BUYER }),
      cfg,
      identity().identity,
      {
        previous_hash: SA_SEED_PIH,
      },
    );

    expect(built.mode).toBe('standard');
    expect(built.deadline_at).toBeNull();
    expect(built.xml).toContain(
      '<cbc:InvoiceTypeCode name="0100000">388</cbc:InvoiceTypeCode>',
    );
    expect(built.xml).toContain(
      '<cbc:CompanyID>399999999800003</cbc:CompanyID>',
    );
    expect(built.xml).toContain(
      '<cbc:RegistrationName>ACME Trading Co</cbc:RegistrationName>',
    );
    expect(built.xml).toContain(
      '<cbc:StreetName>King Fahd Road</cbc:StreetName><cbc:BuildingNumber>1111</cbc:BuildingNumber><cbc:CitySubdivisionName>Malaz</cbc:CitySubdivisionName>',
    );
    expect(
      decodeQr(built.qr)
        .map((e) => e.tag)
        .join(','),
    ).toBe('1,2,3,4,5,6,7,8');
    expect(endpointOf(built.xml)).toBe('clearance');
  });

  it('stays simplified for a named customer without VAT number, or when invoice_mode is simplified_only', () => {
    const named = invoice({ buyer: { ...BUYER, tax_number: null } });
    const forced = buildSaInvoice(
      invoice({ buyer: BUYER }),
      cfgOf({ invoice_mode: 'simplified_only' }),
      identity().identity,
      {
        previous_hash: SA_SEED_PIH,
      },
    );
    const built = buildSaInvoice(named, cfg, identity().identity, {
      previous_hash: SA_SEED_PIH,
    });

    expect(built.mode).toBe('simplified');
    expect(built.xml).toContain(
      '<cbc:RegistrationName>ACME Trading Co</cbc:RegistrationName>',
    );
    expect(forced.mode).toBe('simplified');
    expect(endpointOf(forced.xml)).toBe('reporting');
  });

  it('writes a credit note (381) with the billing reference and the reason', () => {
    const built = buildSaInvoice(
      invoice({
        document_kind: 'credit_note',
        local_number: 'CN-0001',
        reference: {
          local_number: 'INV-0001',
          uuid: '8e6000cf-1a98-4174-b3e7-b5d5954bc10d',
          issue_date: null,
          total_amount: '115.00',
          reason: 'Customer returned the meal',
        },
      }),
      cfg,
      identity().identity,
      { previous_hash: SA_SEED_PIH },
    );

    expect(built.xml).toContain(
      '<cbc:InvoiceTypeCode name="0200000">381</cbc:InvoiceTypeCode>',
    );
    expect(built.xml).toContain(
      '<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>INV-0001</cbc:ID>',
    );
    expect(built.xml).toContain(
      '<cbc:InstructionNote>Customer returned the meal</cbc:InstructionNote>',
    );
    expect(verifySignedInvoice(built.xml, built.hash)).toEqual([]);
  });

  it('writes a debit note (383) when asked (compliance check)', () => {
    const built = buildSaInvoice(
      invoice({
        reference: {
          local_number: 'INV-0001',
          uuid: 'x',
          issue_date: null,
          total_amount: '1',
          reason: 'Price correction',
        },
      }),
      cfg,
      identity().identity,
      { previous_hash: SA_SEED_PIH, type_code: '383' },
    );

    expect(built.xml).toContain('>383</cbc:InvoiceTypeCode>');
  });
});

describe('ZATCA validation', () => {
  const cfg = cfgOf();

  it('lists what is missing before anything is signed', () => {
    const bad = invoice({
      currency_code: 'JOD',
      icv: null,
      lines: [
        line({ tax_rate: '16' }),
        line({ line_no: 2, tax_category: 'exempt', tax_rate: '0' }),
      ],
    });
    const errors = validateSaInvoice(
      bad,
      cfgOf({ seller_crn: '', seller_vat_number: '123' }),
      'simplified',
      '388',
      null,
    );
    const list = codes(errors);

    expect(list).toContain('SA_SELLER_VAT');
    expect(list).toContain('SA_SELLER_ADDRESS');
    expect(list).toContain('SA_CURRENCY');
    expect(list).toContain('SA_ICV');
    expect(list).toContain('SA_PIH');
    expect(list).toContain('SA_TAX_RATE');
    expect(list).toContain('SA_EXEMPTION_REASON');
  });

  it('needs a complete buyer for a standard invoice and a reference for a note', () => {
    const noBuyerAddress = invoice({ buyer: { ...BUYER, address: null } });
    const errors = validateSaInvoice(
      noBuyerAddress,
      cfg,
      'standard',
      '388',
      SA_SEED_PIH,
    );
    const note = validateSaInvoice(
      invoice(),
      cfg,
      'simplified',
      '381',
      SA_SEED_PIH,
    );

    expect(codes(errors)).toContain('SA_BUYER_ADDRESS');
    expect(codes(note)).toContain('SA_CREDIT_REFERENCE');
    expect(() =>
      buildSaInvoice(noBuyerAddress, cfg, identity().identity, {
        previous_hash: SA_SEED_PIH,
        mode: 'standard',
      }),
    ).toThrow();
  });

  it('accepts a good sale', () => {
    expect(
      validateSaInvoice(invoice(), cfg, 'simplified', '388', SA_SEED_PIH),
    ).toHaveLength(0);
  });

  it('checks the settings before e-invoicing is enabled', () => {
    const empty = validateSaSettings(
      { environment: 'sandbox', config: {} },
      {},
    );
    const ready = validateSaSettings(SETTINGS, {
      private_key: 'k',
      production_certificate: 'c',
      production_secret: 's',
    });

    expect(codes(empty)).toContain('EIN_CREDENTIALS_MISSING');
    expect(codes(empty)).toContain('SA_SELLER_ADDRESS');
    expect(ready).toHaveLength(0);
    expect(chainKeyOf({ environment: 'sandbox', config: { mock: true } })).toBe(
      'mock',
    );
    expect(chainKeyOf({ environment: 'production', config: {} })).toBe('core');
    expect(chainKeyOf({ environment: 'sandbox', config: {} })).toBe(
      'developer-portal',
    );
    expect(
      chainKeyOf({
        environment: 'sandbox',
        config: { zatca_stage: 'simulation' },
      }),
    ).toBe('simulation');
  });
});

/* -------------------------------- answers -------------------------------- */

describe('ZATCA answers', () => {
  const ctx = {
    endpoint: 'reporting' as const,
    invoice_hash: 'HASH',
    own_qr: 'QR-OWN',
  };
  const pass = {
    validationResults: {
      infoMessages: [
        {
          type: 'INFO',
          code: 'XSD_ZATCA_VALID',
          category: 'XSD',
          message: 'ok',
          status: 'PASS',
        },
      ],
      warningMessages: [],
      errorMessages: [],
      status: 'PASS',
    },
    reportingStatus: 'REPORTED',
  };

  it('200 PASS is accepted with our own QR', () => {
    const result = interpretSaResponse(ctx, 200, JSON.stringify(pass));

    expect(result.outcome).toBe('accepted');
    expect(result.qr_payload).toBe('QR-OWN');
    expect(result.authority_reference).toBe('HASH');
  });

  it('202 with warnings is accepted and keeps the warnings', () => {
    const body = {
      ...pass,
      validationResults: {
        ...pass.validationResults,
        status: 'WARNING',
        warningMessages: [
          {
            type: 'WARNING',
            code: 'BR-KSA-F-06',
            category: 'KSA',
            message: 'check',
            status: 'WARNING',
          },
        ],
      },
    };
    const result = interpretSaResponse(ctx, 202, JSON.stringify(body));

    expect(result.outcome).toBe('accepted');
    expect(
      result.messages.some(
        (m) => m.severity === 'warning' && m.code === 'BR-KSA-F-06',
      ),
    ).toBe(true);
  });

  it('400 with errors is rejected with the error list; 422 too', () => {
    const body = {
      validationResults: {
        infoMessages: [],
        warningMessages: [],
        status: 'ERROR',
        errorMessages: [
          {
            type: 'ERROR',
            code: 'BR-CO-15',
            category: 'EN16931',
            message: 'bad total',
            status: 'ERROR',
          },
        ],
      },
      reportingStatus: 'NOT_REPORTED',
    };

    for (const status of [400, 422]) {
      const result = interpretSaResponse(ctx, status, JSON.stringify(body));

      expect(result.outcome).toBe('rejected');
      expect(result.messages[0].code).toBe('BR-CO-15');
    }
  });

  it('401, 429 and 5xx are transient (the document waits), a 200 NOT_REPORTED is a rejection', () => {
    expect(interpretSaResponse(ctx, 401, '{}').outcome).toBe('transient_error');
    expect(interpretSaResponse(ctx, 401, '{}').messages[0].code).toBe(
      'EIN_AUTH_FAILED',
    );
    expect(interpretSaResponse(ctx, 429, '').outcome).toBe('transient_error');
    expect(interpretSaResponse(ctx, 503, '<html>').outcome).toBe(
      'transient_error',
    );
    expect(
      interpretSaResponse(
        ctx,
        200,
        JSON.stringify({ ...pass, reportingStatus: 'NOT_REPORTED' }),
      ).outcome,
    ).toBe('rejected');
  });

  it('409 is "already received": reported for reporting, a rejection to inspect for clearance', () => {
    const reporting = interpretSaResponse(ctx, 409, '{"message":"duplicate"}');
    const clearance = interpretSaResponse(
      { ...ctx, endpoint: 'clearance' },
      409,
      '{"message":"duplicate"}',
    );

    expect(reporting.outcome).toBe('accepted');
    expect(reporting.messages[0].code).toBe('SA_DUPLICATE');
    expect(clearance.outcome).toBe('rejected');
  });

  it('clearance: the QR comes from the cleared invoice that ZATCA returns', () => {
    const cleared =
      '<Invoice><cac:AdditionalDocumentReference><cbc:ID>QR</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">ZATCA-QR</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference></Invoice>';
    const body = {
      ...pass,
      reportingStatus: undefined,
      clearanceStatus: 'CLEARED',
      clearedInvoice: Buffer.from(cleared, 'utf8').toString('base64'),
    };
    const result = interpretSaResponse(
      { ...ctx, endpoint: 'clearance' },
      200,
      JSON.stringify(body),
    );

    expect(result.outcome).toBe('accepted');
    expect(result.qr_payload).toBe('ZATCA-QR');
  });

  it('reads a plain API error (invalid CSR)', () => {
    const result = interpretSaResponse(
      ctx,
      400,
      JSON.stringify({
        errors: [
          {
            code: 'Invalid-CSR',
            category: 'CSR',
            message: 'The provided CSR is invalid',
          },
        ],
      }),
    );

    expect(result.outcome).toBe('rejected');
    expect(result.messages[0].code).toBe('Invalid-CSR');
  });
});

/* ------------------------------ adapter + http ------------------------------ */

describe('ZATCA adapter', () => {
  const adapter = new ZatcaAdapter();
  const credentials = {
    private_key: identity().key,
    production_certificate: identity().token,
    production_secret: 'secret',
  };

  function built(
    input: NeutralInvoice,
    settings: AdapterSettings = SETTINGS,
  ): string {
    return adapter.buildDocument(input, settings, credentials).content;
  }

  it('builds from the neutral invoice and hands the core the hash chain data', () => {
    const doc = adapter.buildDocument(invoice(), SETTINGS, credentials);

    expect(doc.format).toBe('xml');
    expect(doc.document_hash).toBe(invoiceHash(doc.content));
    expect(doc.qr_payload).toBe(extractQr(doc.content));
    expect(doc.deadline_at).toBe('2026-11-02T13:41:08.000Z');
    expect(adapter.hashChain?.seed_hash).toBe(SA_SEED_PIH);
    expect(adapter.newIdentityOnResubmit).toBe(true);
  });

  it('refuses to build without the onboarding credentials', () => {
    expect(() => adapter.buildDocument(invoice(), SETTINGS, {})).toThrow();
  });

  it('reports a simplified invoice: URL, headers and body of the reporting call', async () => {
    const xml = built(invoice());
    const http = new FakeHttp([
      {
        status: 200,
        body: JSON.stringify({
          validationResults: {
            status: 'PASS',
            errorMessages: [],
            warningMessages: [],
          },
          reportingStatus: 'REPORTED',
        }),
      },
    ]);
    const result = await adapter.submit(submitContext(xml, http));
    const request = http.requests[0];
    const sent = JSON.parse(request.body ?? '{}') as {
      invoiceHash: string;
      uuid: string;
      invoice: string;
    };

    expect(result.outcome).toBe('accepted');
    expect(request.url).toBe(
      'https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal/invoices/reporting/single',
    );
    expect(request.method).toBe('POST');
    expect(request.headers['Accept-Version']).toBe('V2');
    expect(request.headers['Accept-Language']).toBe('en');
    expect(request.headers.Authorization).toBe(
      basicAuth(identity().token, 'secret'),
    );
    expect(request.headers['Clearance-Status']).toBe(undefined);
    expect(sent.invoiceHash).toBe(invoiceHash(xml));
    expect(sent.uuid).toBe('8e6000cf-1a98-4174-b3e7-b5d5954bc10d');
    expect(Buffer.from(sent.invoice, 'base64').toString('utf8')).toBe(xml);
  });

  it('clears a standard invoice (Clearance-Status 1) and falls back to reporting on a 303', async () => {
    const xml = built(invoice({ buyer: BUYER }));
    const ok = {
      status: 200,
      body: JSON.stringify({
        validationResults: {
          status: 'PASS',
          errorMessages: [],
          warningMessages: [],
        },
        reportingStatus: 'REPORTED',
      }),
    };
    const http = new FakeHttp([{ status: 303, body: '' }, ok]);
    const result = await adapter.submit(
      submitContext(xml, http, { environment: 'production', config: CONFIG }),
    );

    expect(result.outcome).toBe('accepted');
    expect(http.requests).toHaveLength(2);
    expect(http.requests[0].url).toBe(
      'https://gw-fatoora.zatca.gov.sa/e-invoicing/core/invoices/clearance/single',
    );
    expect(http.requests[0].headers['Clearance-Status']).toBe('1');
    expect(http.requests[1].url).toBe(
      'https://gw-fatoora.zatca.gov.sa/e-invoicing/core/invoices/reporting/single',
    );
  });

  it('never throws on a network error: the document just waits', async () => {
    const http = new FakeHttp([new Error('socket hang up')]);
    const result = await adapter.submit(submitContext(built(invoice()), http));

    expect(result.outcome).toBe('transient_error');
    expect(result.messages[0].code).toBe('EIN_NETWORK_ERROR');
  });

  it('mock mode answers accepted, warning or rejected without touching the network', async () => {
    const http = new FakeHttp([]);
    const xml = built(invoice());
    const accepted = await adapter.submit(
      submitContext(xml, http, {
        environment: 'sandbox',
        config: { ...CONFIG, mock: true },
      }),
    );
    const warning = await adapter.submit(
      submitContext(xml, http, {
        environment: 'sandbox',
        config: { ...CONFIG, mock: true, mock_result: 'warning' },
      }),
    );
    const rejected = await adapter.submit(
      submitContext(xml, http, {
        environment: 'sandbox',
        config: { ...CONFIG, mock: true, mock_result: 'rejected' },
      }),
    );
    const standard = await adapter.submit(
      submitContext(built(invoice({ buyer: BUYER })), http, {
        environment: 'sandbox',
        config: { ...CONFIG, mock: true },
      }),
    );

    expect(http.requests).toHaveLength(0);
    expect(accepted.outcome).toBe('accepted');
    expect(accepted.qr_payload).toBe(extractQr(xml));
    expect(warning.outcome).toBe('accepted');
    expect(warning.http_status).toBe(202);
    expect(warning.messages.some((m) => m.severity === 'warning')).toBe(true);
    expect(rejected.outcome).toBe('rejected');
    expect(standard.outcome).toBe('accepted');
  });

  it('the mock gateway checks the hash and the signature like ZATCA does', async () => {
    const xml = built(invoice());
    const tampered = xml.replace(
      '<cbc:PayableAmount currencyID="SAR">115.00',
      '<cbc:PayableAmount currencyID="SAR">999.00',
    );
    const mock = new MockZatcaClient('accepted');
    const answer = await mock.request({
      method: 'POST',
      url: 'https://x/e-invoicing/developer-portal/invoices/reporting/single',
      headers: {},
      body: JSON.stringify({
        invoiceHash: invoiceHash(xml),
        uuid: 'u',
        invoice: Buffer.from(tampered, 'utf8').toString('base64'),
      }),
      timeout_ms: 1000,
    });

    expect(answer.status).toBe(400);
    expect(answer.body).toContain('invalid-hash');
  });

  it('tests the local key / certificate pair instead of pinging ZATCA', async () => {
    const result = await adapter.testConnection({
      document: submitContext('', new FakeHttp([])).document,
      credentials,
      settings: SETTINGS,
      http: new FakeHttp([]),
    });
    const wrong = await adapter.testConnection({
      document: submitContext('', new FakeHttp([])).document,
      credentials: {
        ...credentials,
        private_key: generateDeviceKey('secp256k1').private_key_pem,
      },
      settings: SETTINGS,
      http: new FakeHttp([]),
    });

    expect(result.ok).toBe(true);
    expect(result.details.key_matches_certificate).toBe(true);
    expect(wrong.ok).toBe(false);
  });
});

/* ------------------------------- onboarding ------------------------------- */

describe('ZATCA onboarding against the mock gateway', () => {
  it('issues a compliance CSID for the CSR, accepts all six compliance samples, issues the production CSID', async () => {
    const cfg = cfgOf({ mock: true });
    const key = generateDeviceKey('secp256k1');
    const csr = buildCsr(key.private_key_pem, {
      common_name: 'RMS-EGS-399999999900003',
      organization_name: 'Palm Restaurant',
      organization_unit: 'Main Branch',
      country: 'SA',
      egs_serial: egsSerial('A', 'B', 'c'),
      vat_number: '399999999900003',
      invoice_type_mask: '1100',
      registered_address: 'x',
      industry: 'Restaurants',
      template_name: 'TSTZATCA-Code-Signing',
    });
    const mock = new MockZatcaClient('accepted');
    const headers = { 'Accept-Version': 'V2', OTP: '123456' };
    const csid = await mock.request({
      method: 'POST',
      url: 'https://x/e-invoicing/developer-portal/compliance',
      headers,
      body: JSON.stringify({ csr: csrRequestField(csr.pem) }),
      timeout_ms: 1000,
    });
    const csidBody = JSON.parse(csid.body) as {
      binarySecurityToken: string;
      secret: string;
      requestID: string;
    };
    const certificate = loadCertificate(csidBody.binarySecurityToken);

    expect(csid.status).toBe(200);
    expect(certificate.subject).toContain('RMS-EGS-399999999900003');
    expect(certificate.public_key_der.equals(key.public_key_der)).toBe(true);

    const samples = buildComplianceSamples(
      cfg,
      { certificate, private_key_pem: key.private_key_pem },
      { icv: 0, pih: SA_SEED_PIH },
    );

    expect(samplePlan('1100')).toHaveLength(6);
    expect(samplePlan('1000')).toHaveLength(3);
    expect(samples.samples).toHaveLength(6);
    expect(samples.icv).toBe(6);

    let previous = SA_SEED_PIH;

    for (const sample of samples.samples) {
      expect(sample.xml).toContain(
        `mimeCode="text/plain">${previous}</cbc:EmbeddedDocumentBinaryObject>`,
      );
      previous = sample.hash;

      const answer = await mock.request({
        method: 'POST',
        url: 'https://x/e-invoicing/developer-portal/compliance/invoices',
        headers: {},
        body: JSON.stringify({
          invoiceHash: sample.hash,
          uuid: sample.uuid,
          invoice: Buffer.from(sample.xml, 'utf8').toString('base64'),
        }),
        timeout_ms: 1000,
      });

      expect(answer.status).toBe(200);
    }

    expect(samples.samples.map((s) => s.type_code).join(',')).toBe(
      '388,381,383,388,381,383',
    );
    expect(samples.pih).toBe(previous);

    const production = await mock.request({
      method: 'POST',
      url: 'https://x/e-invoicing/developer-portal/production/csids',
      headers: {
        Authorization: basicAuth(csidBody.binarySecurityToken, csidBody.secret),
      },
      body: JSON.stringify({ compliance_request_id: csidBody.requestID }),
      timeout_ms: 1000,
    });
    const productionBody = JSON.parse(production.body) as {
      binarySecurityToken: string;
    };
    const productionCertificate = loadCertificate(
      productionBody.binarySecurityToken,
    );

    expect(production.status).toBe(200);
    expect(
      productionCertificate.public_key_der.equals(key.public_key_der),
    ).toBe(true);
    expect(
      productionCertificate.serial_decimal === certificate.serial_decimal,
    ).toBe(false);
  });

  it('answers a bad CSR with the Invalid-CSR error', async () => {
    const answer = await new MockZatcaClient('rejected').request({
      method: 'POST',
      url: 'https://x/e-invoicing/developer-portal/compliance',
      headers: {},
      body: JSON.stringify({ csr: 'AAAA' }),
      timeout_ms: 1000,
    });

    expect(answer.status).toBe(400);
    expect(answer.body).toContain('Invalid-CSR');
  });
});
