import { createHash } from 'crypto';

import { backoffSeconds } from '../../common/ein-retry';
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
  calcEgLine,
  calcEgTotals,
  EG_RECEIPT_TAX_DP,
  taxItemFor,
  DEFAULT_TAX_RULES,
} from './eg-calc';
import {
  buildCadesBes,
  readCertificate,
  rsaSha256Signer,
  verifyCadesBes,
} from './eg-cms';
import { egUrls, parseEgConfig, validateEgSettings } from './eg-config';
import {
  buildEgyptDocument,
  etaDateTime,
  isReceiptReference,
  receiptQrUrl,
  receiptUuidOfReference,
  resolveEgKind,
  unitTypeOf,
} from './eg-document';
import { mockEgIdentity, mockSigner } from './eg-mock';
import {
  interpretCancel,
  interpretInvoiceDetails,
  interpretReceiptSubmission,
  interpretSubmission,
  interpretTokenResponse,
} from './eg-response';
import {
  isReceiptUuid,
  parseEgObject,
  receiptUuid,
  serializeEta,
  sha256Hex,
} from './eg-serialize';
import type { EgObject } from './eg-serialize';
import { ExternalSignerHttp, PemKeySigner } from './eg-signer';
import { chainKeyOf, EtaAdapter } from './eta.adapter';

const CONFIG: Record<string, unknown> = {
  seller_rin: '100015840',
  activity_code: '5610',
  issuer_governate: 'Cairo',
  issuer_region_city: 'Nasr City',
  issuer_street: '10 Main Street',
  issuer_building_number: '10',
  default_item_code: 'EG-100015840-1',
  pos_serial: 'POS-0001',
  signer_mode: 'pem',
};

function settings(extra: Record<string, unknown> = {}): AdapterSettings {
  return { environment: 'sandbox', config: { ...CONFIG, ...extra } };
}

function line(partial: Partial<NeutralLine> = {}): NeutralLine {
  return {
    line_no: 1,
    name: 'Grilled chicken',
    quantity: '3',
    unit_code: 'PCE',
    unit_price: '100',
    discount_amount: '30',
    tax_category: 'standard',
    tax_rate: '14',
    special_tax_amount: '0',
    source_net_amount: '270',
    source_tax_amount: '37.8',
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
    uuid: '0043e15e-740b-4e1b-889d-8504afdb1d1d',
    icv: 1,
    issue_date: '2026-11-01',
    issue_datetime: '2026-11-01T10:00:00.000Z',
    currency_code: 'EGP',
    payment_method: 'cash',
    seller: {
      legal_name: 'Nile Grill SAE',
      tax_number: '100015840',
      identification: null,
      address: null,
      phone: null,
      email: null,
    },
    buyer: null,
    lines: [line()],
    notes: null,
    reference: null,
    source_totals: { net: '270', tax: '37.8', total: '307.8' },
    ...partial,
  };
}

const COMPANY_BUYER = {
  legal_name: 'Delta Trading LLC',
  tax_number: '200030040',
  identification: null,
  address: {
    line1: '5 Tahrir Square',
    city: 'Downtown',
    region_code: 'Cairo',
    postal_code: null,
    country_code: 'EG',
    building_number: '5',
  },
  phone: null,
  email: null,
};

const ORIGINAL_INVOICE_UUID = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const ORIGINAL_RECEIPT_UUID = createHash('sha256')
  .update('original receipt')
  .digest('hex');

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asObject(value: unknown): EgObject {
  const parsed = typeof value === 'string' ? parseEgObject(value) : null;

  if (!parsed) throw new Error('not a JSON object');

  return parsed;
}

function child(value: EgObject, key: string): EgObject {
  const found = value[key];

  if (found === null || typeof found !== 'object' || Array.isArray(found)) {
    throw new Error(`${key} is not an object`);
  }

  return found;
}

function children(value: EgObject, key: string): EgObject[] {
  const found = value[key];

  if (!Array.isArray(found)) throw new Error(`${key} is not an array`);

  return found.map((item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${key} holds a non object`);
    }

    return item;
  });
}

/* ------------------------------ serializer ------------------------------ */

describe('ETA serialization (document-serialization-approach)', () => {
  it('upper-cases names, quotes everything and repeats array names', () => {
    const doc: EgObject = {
      issuer: { type: 'B', id: '123' },
      amount: 0,
      taxableItems: [
        { taxType: 'T1', rate: 14 },
        { taxType: 'T2', rate: 1.5 },
      ],
      signatures: [{ signatureType: 'I', value: 'zzz' }],
    };

    expect(serializeEta(doc)).toBe(
      '"ISSUER""TYPE""B""ID""123"' +
        '"AMOUNT""0"' +
        '"TAXABLEITEMS""TAXABLEITEMS""TAXTYPE""T1""RATE""14""TAXABLEITEMS""TAXTYPE""T2""RATE""1.5"',
    );
  });

  it('serializes an array of simple values like the specification (name, then name + value per element)', () => {
    expect(serializeEta({ references: ['A1', 'B2'] })).toBe(
      '"REFERENCES""REFERENCES""A1""REFERENCES""B2"',
    );
  });

  it('keeps an empty string value as "" (receipt uuid) and an empty array as the bare name', () => {
    expect(serializeEta({ header: { uuid: '' }, list: [] })).toBe(
      '"HEADER""UUID""""LIST"',
    );
  });

  it('does not depend on the key order of the signatures property or on its presence', () => {
    const base: EgObject = { a: 'x' };

    expect(serializeEta({ ...base, signatures: [{ value: 'q' }] })).toBe(
      serializeEta(base),
    );
  });

  it('hashes with SHA-256 over UTF-8 (Arabic text)', () => {
    const text = serializeEta({ description: 'دجاج مشوي' });

    expect(sha256Hex(text)).toBe(
      createHash('sha256').update(text, 'utf8').digest('hex'),
    );
    expect(sha256Hex(text)).toHaveLength(64);
  });
});

/* ------------------------------- calculation ------------------------------- */

describe('ETA amounts and tax mapping', () => {
  it('computes salesTotal, netTotal, VAT and total of a line', () => {
    const calc = calcEgLine(line(), DEFAULT_TAX_RULES, 5);

    expect(calc.sales_total.toFixed(2)).toBe('300.00');
    expect(calc.net_total.toFixed(2)).toBe('270.00');
    expect(calc.tax.amount.toFixed(2)).toBe('37.80');
    expect(calc.total.toFixed(2)).toBe('307.80');
    expect(calc.tax.sub_type).toBe('V009');
  });

  it('maps the tax categories to T1 subtypes', () => {
    const net = calcEgLine(line(), DEFAULT_TAX_RULES, 5).net_total;

    expect(
      taxItemFor('standard', '14', net, DEFAULT_TAX_RULES, 5).sub_type,
    ).toBe('V009');
    expect(
      taxItemFor('standard', '5', net, DEFAULT_TAX_RULES, 5).sub_type,
    ).toBe('V010');
    expect(
      taxItemFor('zero_rated', '0', net, DEFAULT_TAX_RULES, 5).sub_type,
    ).toBe('V001');
    expect(taxItemFor('exempt', '0', net, DEFAULT_TAX_RULES, 5).sub_type).toBe(
      'V003',
    );
    expect(
      taxItemFor('exempt', '0', net, DEFAULT_TAX_RULES, 5).amount.toFixed(2),
    ).toBe('0.00');
    expect(
      taxItemFor('standard', '14', net, DEFAULT_TAX_RULES, 5).tax_type,
    ).toBe('T1');
  });

  it('sums the totals and groups the tax totals by tax type', () => {
    const lines = [
      calcEgLine(line(), DEFAULT_TAX_RULES, 5),
      calcEgLine(
        line({
          line_no: 2,
          quantity: '1',
          unit_price: '50.5',
          discount_amount: '0',
        }),
        DEFAULT_TAX_RULES,
        5,
      ),
    ];
    const totals = calcEgTotals(lines);

    expect(totals.sales_total.toFixed(2)).toBe('350.50');
    expect(totals.discount_total.toFixed(2)).toBe('30.00');
    expect(totals.net_total.toFixed(2)).toBe('320.50');
    expect(totals.tax_totals).toHaveLength(1);
    expect(totals.tax_total.toFixed(2)).toBe('44.87');
    expect(totals.total.toFixed(2)).toBe('365.37');
  });

  it('rounds the tax of a receipt line to 2 decimals', () => {
    const calc = calcEgLine(
      line({ quantity: '1', unit_price: '10.33', discount_amount: '0' }),
      DEFAULT_TAX_RULES,
      EG_RECEIPT_TAX_DP,
    );

    expect(calc.tax.amount.toFixed(5)).toBe('1.45000');
  });

  it('maps unit codes and dates', () => {
    expect(unitTypeOf('PCE')).toBe('EA');
    expect(unitTypeOf('kgm')).toBe('KGM');
    expect(unitTypeOf('XYZ')).toBe('EA');
    expect(etaDateTime('2026-11-01T10:00:00.123+02:00')).toBe(
      '2026-11-01T08:00:00Z',
    );
  });
});

/* ------------------------------ e-invoice JSON ------------------------------ */

describe('ETA e-invoice builder', () => {
  const cfg = { document_mode: 'invoice' };

  it('builds invoice v1.0 with issuer, receiver, lines, taxes and totals', () => {
    const built = buildEgyptDocument(invoice(), settings(cfg));
    const doc = asObject(built.content);

    expect(doc.documentType).toBe('I');
    expect(doc.documentTypeVersion).toBe('1.0');
    expect(doc.internalID).toBe('INV-0001');
    expect(doc.dateTimeIssued).toBe('2026-11-01T10:00:00Z');
    expect(doc.taxpayerActivityCode).toBe('5610');
    expect(child(doc, 'issuer').id).toBe('100015840');
    expect(child(doc, 'issuer').type).toBe('B');
    expect(child(child(doc, 'issuer'), 'address').branchID).toBe('0');
    expect(child(doc, 'receiver').type).toBe('P');
    expect(doc.totalSalesAmount).toBe(300);
    expect(doc.totalDiscountAmount).toBe(30);
    expect(doc.netAmount).toBe(270);
    expect(doc.totalAmount).toBe(307.8);
    expect(doc.extraDiscountAmount).toBe(0);
    expect(children(doc, 'taxTotals')[0].amount).toBe(37.8);

    const first = children(doc, 'invoiceLines')[0];

    expect(first.itemType).toBe('EGS');
    expect(first.itemCode).toBe('EG-100015840-1');
    expect(first.unitType).toBe('EA');
    expect(first.salesTotal).toBe(300);
    expect(first.netTotal).toBe(270);
    expect(first.total).toBe(307.8);
    expect(child(first, 'unitValue').amountEGP).toBe(100);
    expect(child(first, 'discount').amount).toBe(30);
    expect(children(first, 'taxableItems')[0].subType).toBe('V009');
    expect(built.totals.total).toBe('307.80000');
    expect(built.format).toBe('json');
    expect(built.content.includes('signatures')).toBe(false);
  });

  it('passes the receipt chain value through unchanged', () => {
    const first = buildEgyptDocument(invoice(), settings(cfg));
    const next = buildEgyptDocument(
      invoice({ previous_hash: 'abc' }),
      settings(cfg),
    );

    expect(first.document_hash).toBe('EGYPT-RECEIPT-CHAIN-START');
    expect(next.document_hash).toBe('abc');
  });

  it('writes a business receiver with an address', () => {
    const built = buildEgyptDocument(
      invoice({ buyer: COMPANY_BUYER }),
      settings(cfg),
    );
    const receiver = child(asObject(built.content), 'receiver');

    expect(receiver.type).toBe('B');
    expect(receiver.id).toBe('200030040');
    expect(receiver.name).toBe('Delta Trading LLC');
    expect(child(receiver, 'address').street).toBe('5 Tahrir Square');
    expect(child(receiver, 'address').governate).toBe('Cairo');
  });

  it('builds a credit note (C) that references the original uuid', () => {
    const credit = invoice({
      document_kind: 'credit_note',
      source_type: 'pos_refund',
      reference: {
        local_number: 'INV-0001',
        uuid: 'x',
        issue_date: '2026-11-01',
        total_amount: '307.8',
        reason: 'Customer returned the meal',
        authority_reference: ORIGINAL_INVOICE_UUID,
      },
    });
    const doc = asObject(buildEgyptDocument(credit, settings(cfg)).content);

    expect(doc.documentType).toBe('C');
    expect(doc.references).toEqual([ORIGINAL_INVOICE_UUID]);
  });

  it('builds a debit note (D) when asked', () => {
    const debit = invoice({
      reference: {
        local_number: 'INV-0001',
        uuid: 'x',
        issue_date: '2026-11-01',
        total_amount: '307.8',
        reason: 'Price correction',
        authority_reference: ORIGINAL_INVOICE_UUID,
      },
    });
    const doc = asObject(
      buildEgyptDocument(debit, settings(cfg), { doc_type: 'D' }).content,
    );

    expect(doc.documentType).toBe('D');
    expect(doc.references).toEqual([ORIGINAL_INVOICE_UUID]);
  });

  it('refuses a credit note whose original has no ETA uuid', () => {
    const credit = invoice({
      document_kind: 'credit_note',
      reference: {
        local_number: 'INV-0001',
        uuid: 'x',
        issue_date: null,
        total_amount: '307.8',
        reason: 'Return',
        authority_reference: null,
      },
    });

    expect(() => buildEgyptDocument(credit, settings(cfg))).toThrow();
  });
});

/* ------------------------------- e-receipt JSON ------------------------------- */

describe('ETA e-receipt builder', () => {
  const cfg = { document_mode: 'receipt' };

  it('builds the restaurant receipt v1.2 with a valid uuid', () => {
    const built = buildEgyptDocument(invoice(), settings(cfg));
    const receipt = asObject(built.content);
    const header = child(receipt, 'header');

    expect(child(receipt, 'documentType').receiptType).toBe('SC');
    expect(child(receipt, 'documentType').typeVersion).toBe('1.2');
    expect(header.receiptNumber).toBe('INV-0001');
    expect(header.previousUUID).toBe('');
    expect(header.currency).toBe('EGP');
    expect(header.orderdeliveryMode).toBe('FC');
    expect(isReceiptUuid(text(header.uuid))).toBe(true);
    expect(header.uuid).toBe(receiptUuid(receipt));
    expect(built.document_hash).toBe(header.uuid);
    expect(child(receipt, 'seller').deviceSerialNumber).toBe('POS-0001');
    expect(child(receipt, 'seller').rin).toBe('100015840');
    expect(child(child(receipt, 'seller'), 'branchAddress').branchID).toBe(
      undefined,
    );
    expect(receipt.paymentMethod).toBe('C');
    expect(receipt.totalAmount).toBe(307.8);
    expect(receipt.totalSales).toBe(300);
    expect(receipt.totalCommercialDiscount).toBe(30);
    expect(receipt.netAmount).toBe(270);

    const item = children(receipt, 'itemData')[0];

    expect(item.unitPrice).toBe(100);
    expect(item.totalSale).toBe(300);
    expect(item.netSale).toBe(270);
    expect(item.total).toBe(307.8);
    expect(children(item, 'commercialDiscountData')[0].amount).toBe(30);
  });

  it('chains the receipts: previousUUID is the uuid of the previous receipt and the uuid depends on it', () => {
    const first = buildEgyptDocument(invoice(), settings(cfg));
    const second = buildEgyptDocument(
      invoice({ local_number: 'INV-0002', previous_hash: first.document_hash }),
      settings(cfg),
    );
    const sameWithoutChain = buildEgyptDocument(
      invoice({ local_number: 'INV-0002' }),
      settings(cfg),
    );
    const again = buildEgyptDocument(invoice(), settings(cfg));

    expect(child(asObject(second.content), 'header').previousUUID).toBe(
      first.document_hash,
    );
    expect(second.document_hash === sameWithoutChain.document_hash).toBe(false);
    expect(again.document_hash).toBe(first.document_hash);
  });

  it('computes the receipt uuid as the SHA-256 of the serialization with an empty uuid', () => {
    const receipt = asObject(
      buildEgyptDocument(invoice(), settings(cfg)).content,
    );
    const header = child(receipt, 'header');
    const expected = sha256Hex(
      serializeEta({ ...receipt, header: { ...header, uuid: '' } }),
    );

    expect(header.uuid).toBe(expected);
  });

  it('prints the QR link of the receipt and asks for a 24 hour deadline', () => {
    const built = buildEgyptDocument(invoice(), settings(cfg));
    const uuid = String(built.document_hash);

    expect(built.qr_is_final).toBe(true);
    expect(built.qr_payload).toBe(
      `https://preprod.invoicing.eta.gov.eg/receipts/search/${uuid}/share/2026-11-01T10:00Z#Total:307.800,IssuerRIN:100015840`,
    );
    expect(built.deadline_at).toBe('2026-11-02T10:00:00.000Z');
    expect(
      receiptQrUrl(
        'https://x',
        'u',
        '2022-02-19T02:00:00Z',
        '1000',
        '674859545',
      ),
    ).toBe(
      'https://x/receipts/search/u/share/2022-02-19T02:00Z#Total:1000.000,IssuerRIN:674859545',
    );
  });

  it('builds a return receipt (RC) with referenceUUID', () => {
    const credit = invoice({
      document_kind: 'credit_note',
      source_type: 'pos_refund',
      reference: {
        local_number: 'INV-0001',
        uuid: 'x',
        issue_date: null,
        total_amount: '307.8',
        reason: 'Return',
        authority_reference: `${ORIGINAL_RECEIPT_UUID}:SUBMISSIONUUID`,
      },
    });
    const receipt = asObject(buildEgyptDocument(credit, settings(cfg)).content);

    expect(child(receipt, 'documentType').receiptType).toBe('RC');
    expect(child(receipt, 'header').referenceUUID).toBe(ORIGINAL_RECEIPT_UUID);
    expect(receiptUuidOfReference(`${ORIGINAL_RECEIPT_UUID}:S`)).toBe(
      ORIGINAL_RECEIPT_UUID,
    );
    expect(isReceiptReference(`${ORIGINAL_RECEIPT_UUID}:S`)).toBe(true);
    expect(isReceiptReference(ORIGINAL_INVOICE_UUID)).toBe(false);
  });

  it('asks for the buyer id and name at the configured total', () => {
    const big = invoice({
      lines: [
        line({ unit_price: '100000', quantity: '2', discount_amount: '0' }),
      ],
      source_totals: { net: '200000', tax: '28000', total: '228000' },
    });

    expect(() => buildEgyptDocument(big, settings(cfg))).toThrow();
  });
});

describe('ETA document choice and validation', () => {
  it('auto mode: invoice for a buyer with a registration number or a SAL sale, receipt otherwise', () => {
    const auto = parseEgConfig(CONFIG);

    expect(resolveEgKind(invoice(), auto)).toBe('receipt');
    expect(resolveEgKind(invoice({ buyer: COMPANY_BUYER }), auto)).toBe(
      'invoice',
    );
    expect(resolveEgKind(invoice({ source_type: 'sal_invoice' }), auto)).toBe(
      'invoice',
    );
  });

  it('auto mode: a credit note follows the kind of the document it credits', () => {
    const auto = parseEgConfig(CONFIG);
    const ref = (authority: string) => ({
      local_number: 'A',
      uuid: 'x',
      issue_date: null,
      total_amount: '1',
      reason: 'r',
      authority_reference: authority,
    });

    expect(
      resolveEgKind(
        invoice({
          document_kind: 'credit_note',
          reference: ref(ORIGINAL_RECEIPT_UUID),
        }),
        auto,
      ),
    ).toBe('receipt');
    expect(
      resolveEgKind(
        invoice({
          document_kind: 'credit_note',
          reference: ref(ORIGINAL_INVOICE_UUID),
        }),
        auto,
      ),
    ).toBe('invoice');
  });

  it('rejects foreign currency, missing issuer data and a missing POS serial', () => {
    expect(() =>
      buildEgyptDocument(
        invoice({ currency_code: 'USD' }),
        settings({ document_mode: 'invoice' }),
      ),
    ).toThrow();
    expect(() =>
      buildEgyptDocument(
        invoice(),
        settings({ document_mode: 'invoice', issuer_street: '' }),
      ),
    ).toThrow();
    expect(() =>
      buildEgyptDocument(
        invoice(),
        settings({ document_mode: 'receipt', pos_serial: '' }),
      ),
    ).toThrow();
    expect(() =>
      buildEgyptDocument(
        invoice({ lines: [] }),
        settings({ document_mode: 'invoice' }),
      ),
    ).toThrow();
  });

  it('validates the settings', () => {
    const missing = validateEgSettings(
      { environment: 'sandbox', config: {} },
      {},
    );

    expect(missing.some((e) => e.field === 'config.activity_code')).toBe(true);
    expect(missing.some((e) => e.field === 'credentials.client_id')).toBe(true);

    const ok = validateEgSettings(settings({ document_mode: 'invoice' }), {
      client_id: 'a',
      client_secret: 'b',
      signer_private_key_pem: 'k',
      signer_certificate_pem: 'c',
    });

    expect(ok).toHaveLength(0);

    const mockOnly = validateEgSettings(settings({ mock: true }), {});

    expect(mockOnly).toHaveLength(0);

    const noSigner = validateEgSettings(
      settings({ document_mode: 'invoice', signer_mode: 'none' }),
      { client_id: 'a', client_secret: 'b' },
    );

    expect(noSigner.some((e) => e.code === 'EG_SIGNER_MISSING')).toBe(true);
  });

  it('keeps the chain key short and separate per environment and POS', () => {
    const sbx = chainKeyOf(settings());
    const prod = chainKeyOf({ environment: 'production', config: CONFIG });
    const other = chainKeyOf(settings({ pos_serial: 'POS-0002' }));

    expect(sbx.length <= 30).toBe(true);
    expect(sbx === prod).toBe(false);
    expect(sbx === other).toBe(false);
    expect(chainKeyOf(settings({ mock: true }))).toBe('eg:mock');
  });

  it('builds the urls by environment and honours overrides', () => {
    expect(egUrls(parseEgConfig({}), 'production').api).toBe(
      'https://api.invoicing.eta.gov.eg',
    );
    expect(egUrls(parseEgConfig({}), 'sandbox').id).toBe(
      'https://id.preprod.eta.gov.eg',
    );
    expect(
      egUrls(parseEgConfig({ api_url: 'https://x.test/' }), 'sandbox')
        .receipts_api,
    ).toBe('https://x.test');
  });
});

/* ------------------------------- signature ------------------------------- */

describe('CAdES-BES signature', () => {
  it('signs with a PEM key and verifies (digest, attributes, RSA signature)', async () => {
    const identity = mockEgIdentity();
    const signer = new PemKeySigner(
      identity.private_key_pem,
      identity.certificate_pem,
    );
    const text = serializeEta({ issuer: { id: '1' }, internalID: 'A-1' });
    const result = await signer.signCanonical(text);

    expect(verifyCadesBes(result.signature_base64, text)).toHaveLength(0);
    expect(
      verifyCadesBes(result.signature_base64, `${text}x`).some(
        (p) => p.code === 'EG_CMS_DIGEST',
      ),
    ).toBe(true);
  });

  it('writes the profile of the ITIDA format (version 3, one signer, detached, no unsigned attributes)', () => {
    const identity = mockEgIdentity();
    const cert = readCertificate(identity.certificate_pem);
    const signer = new PemKeySigner(
      identity.private_key_pem,
      identity.certificate_pem,
    );
    const cms = buildCadesBes({
      data: 'abc',
      certificate: cert,
      sign: rsaSha256Signer(createKey(identity.private_key_pem)),
      signing_time: new Date('2026-11-01T10:00:00Z'),
    });

    expect(cms[0]).toBe(0x30);
    expect(verifyCadesBes(cms.toString('base64'), 'abc')).toHaveLength(0);
    expect(cert.subject.includes('MOCK-ETA-ESEAL')).toBe(true);
    expect(signer.kind).toBe('pem');
  });

  it('rejects a key that does not belong to the certificate', () => {
    const other = mockEgIdentity();
    const bogusKey = createKeyPem();

    expect(() => new PemKeySigner(bogusKey, other.certificate_pem)).toThrow();
  });

  it('posts the canonical text to an external signer', async () => {
    const seen: HttpRequest[] = [];
    const real = mockSigner();
    const http: HttpClient = {
      async request(req: HttpRequest): Promise<HttpResponse> {
        seen.push(req);

        const body = asObject(req.body);
        const signed = await real.signCanonical(text(body.serialized));

        return {
          status: 200,
          body: JSON.stringify({ signature_base64: signed.signature_base64 }),
        };
      },
    };
    const signer = new ExternalSignerHttp(
      http,
      'https://signer.local/sign',
      'k3y',
      5000,
    );
    const result = await signer.signCanonical('hello');

    expect(seen).toHaveLength(1);
    expect(seen[0].headers.Authorization).toBe('Bearer k3y');
    expect(asObject(seen[0].body).serialized).toBe('hello');
    expect(verifyCadesBes(result.signature_base64, 'hello')).toHaveLength(0);
  });

  it('turns a signer error into an exception', async () => {
    const http: HttpClient = {
      request(): Promise<HttpResponse> {
        return Promise.resolve({ status: 503, body: '' });
      },
    };
    const signer = new ExternalSignerHttp(
      http,
      'https://signer.local/sign',
      null,
      5000,
    );
    let failed = false;

    try {
      await signer.signCanonical('x');
    } catch {
      failed = true;
    }

    expect(failed).toBe(true);
  });
});

function createKey(pem: string) {
  return new PemKeySigner(pem, mockEgIdentity().certificate_pem)['key'];
}

function createKeyPem(): string {
  /* eslint-disable-next-line @typescript-eslint/no-require-imports */
  const { generateKeyPairSync } = require('crypto') as typeof import('crypto');

  return generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
}

/* -------------------------------- responses -------------------------------- */

describe('ETA responses', () => {
  it('reads the token answer', () => {
    const ok = interpretTokenResponse(
      200,
      JSON.stringify({ access_token: 'abc', expires_in: 3600 }),
    );
    const bad = interpretTokenResponse(
      400,
      JSON.stringify({ error: 'invalid_client' }),
    );
    const down = interpretTokenResponse(503, '');

    expect(ok.ok).toBe(true);
    expect(bad.ok).toBe(false);
    expect(bad.ok === false && bad.auth).toBe(true);
    expect(down.ok === false && down.auth).toBe(false);
  });

  const info = {
    kind: 'invoice' as const,
    own_id: 'INV-0001',
    receipt_uuid: null,
  };

  it('accepted by the submission API means pending (202), with the ETA uuid as reference', () => {
    const result = interpretSubmission(
      info,
      202,
      JSON.stringify({
        submissionUUID: 'S'.repeat(26),
        acceptedDocuments: [
          {
            uuid: ORIGINAL_INVOICE_UUID,
            longId: 'L'.repeat(42),
            internalId: 'INV-0001',
          },
        ],
        rejectedDocuments: [],
      }),
    );

    expect(result.outcome).toBe('pending');
    expect(result.authority_reference).toBe(ORIGINAL_INVOICE_UUID);
  });

  it('rejectedDocuments become a rejection with the error details', () => {
    const result = interpretSubmission(
      info,
      202,
      JSON.stringify({
        submissionUUID: 'S',
        acceptedDocuments: [],
        rejectedDocuments: [
          {
            internalId: 'INV-0001',
            error: {
              code: 'ValidationError',
              message: 'Document is invalid',
              target: 'INV-0001',
              details: [
                {
                  code: 'IP0123',
                  message: 'Unit type is not valid',
                  target: 'invoiceLines[0].unitType',
                },
              ],
            },
          },
        ],
      }),
    );

    expect(result.outcome).toBe('rejected');
    expect(result.messages).toHaveLength(2);
    expect(result.messages[1].code).toBe('IP0123');
    expect(result.messages[1].category).toBe('invoiceLines[0].unitType');
  });

  it('stores the receipt reference as "<uuid>:<submission>"', () => {
    const result = interpretSubmission(
      { kind: 'receipt', own_id: 'R1', receipt_uuid: ORIGINAL_RECEIPT_UUID },
      202,
      JSON.stringify({
        submissionUUID: 'SUB',
        acceptedDocuments: [
          { uuid: ORIGINAL_RECEIPT_UUID, longId: 'x', receiptNumber: 'R1' },
        ],
        rejectedDocuments: [],
      }),
    );

    expect(result.authority_reference).toBe(`${ORIGINAL_RECEIPT_UUID}:SUB`);
  });

  it('classifies the HTTP errors', () => {
    const body = (code: string) =>
      JSON.stringify({ error: { code, message: code } });

    expect(interpretSubmission(info, 401, '').outcome).toBe('transient_error');
    expect(
      interpretSubmission(info, 403, body('IncorrectSubmitter')).outcome,
    ).toBe('transient_error');
    expect(
      interpretSubmission(info, 422, body('DuplicateSubmission')).messages[0]
        .code,
    ).toBe('EG_DUPLICATE_SUBMISSION');
    expect(interpretSubmission(info, 429, '').outcome).toBe('transient_error');
    expect(interpretSubmission(info, 503, '').outcome).toBe('transient_error');
    expect(interpretSubmission(info, 400, body('BadStructure')).outcome).toBe(
      'rejected',
    );
    expect(
      interpretSubmission(info, 400, body('BadStructure')).messages[0].code,
    ).toBe('BadStructure');
    expect(backoffSeconds(2)).toBe(60);
  });

  it('reads the document details: valid -> accepted with the QR link, invalid -> rejected, submitted -> pending', () => {
    const portal = 'https://invoicing.eta.gov.eg';
    const valid = interpretInvoiceDetails(
      200,
      JSON.stringify({ status: 'Valid', longId: 'LONG' }),
      'UUID1',
      portal,
    );
    const invalid = interpretInvoiceDetails(
      200,
      JSON.stringify({
        status: 'Invalid',
        validationResults: {
          status: 'Invalid',
          validationSteps: [
            { name: 'Signature', status: 'Valid' },
            {
              name: 'Code',
              status: 'Invalid',
              error: {
                code: 'CV310',
                message: 'Item code not found',
                target: 'itemCode',
              },
            },
          ],
        },
      }),
      'UUID1',
      portal,
    );
    const submitted = interpretInvoiceDetails(
      200,
      JSON.stringify({ status: 'Submitted' }),
      'UUID1',
      portal,
    );
    const down = interpretInvoiceDetails(503, '', 'UUID1', portal);

    expect(valid.outcome).toBe('accepted');
    expect(valid.qr_payload).toBe(
      'https://invoicing.eta.gov.eg/documents/UUID1/share/LONG',
    );
    expect(valid.authority_reference).toBe('UUID1');
    expect(invalid.outcome).toBe('rejected');
    expect(invalid.messages[0].code).toBe('CV310');
    expect(submitted.outcome).toBe('pending');
    expect(down.outcome).toBe('pending');
  });

  it('reads the receipt submission details', () => {
    const body = (status: string) =>
      JSON.stringify({
        status: 'Valid',
        receipts: [
          {
            uuid: ORIGINAL_RECEIPT_UUID,
            status,
            errors: [{ stepName: 'x', error: { message: 'bad', target: 'f' } }],
          },
        ],
      });
    const ref = `${ORIGINAL_RECEIPT_UUID}:SUB`;

    expect(
      interpretReceiptSubmission(200, body('Valid'), ORIGINAL_RECEIPT_UUID, ref)
        .outcome,
    ).toBe('accepted');
    expect(
      interpretReceiptSubmission(200, body('Valid'), ORIGINAL_RECEIPT_UUID, ref)
        .authority_reference,
    ).toBe(ref);
    expect(
      interpretReceiptSubmission(
        200,
        body('Invalid'),
        ORIGINAL_RECEIPT_UUID,
        ref,
      ).outcome,
    ).toBe('rejected');
    expect(
      interpretReceiptSubmission(
        200,
        JSON.stringify({ status: 'InProgress', receipts: [] }),
        ORIGINAL_RECEIPT_UUID,
        ref,
      ).outcome,
    ).toBe('pending');
  });

  it('reads the cancel answer', () => {
    expect(interpretCancel(200, '{}').cancelled).toBe(true);

    const refused = interpretCancel(
      400,
      JSON.stringify({
        error: { code: 'OperationPeriodOver', message: 'too late' },
      }),
    );

    expect(refused.cancelled).toBe(false);
    expect(refused.messages[0].code).toBe('OperationPeriodOver');
  });
});

/* --------------------------- the adapter (mock mode) --------------------------- */

class NoNetwork implements HttpClient {
  calls = 0;

  request(): Promise<HttpResponse> {
    this.calls += 1;

    return Promise.reject(new Error('no network in test mode'));
  }
}

function context(
  adapter: EtaAdapter,
  input: NeutralInvoice,
  set: AdapterSettings,
  http: HttpClient,
): SubmitContext {
  const built = adapter.buildDocument(input, set);

  return {
    document: {
      id: 'doc-1',
      uuid: input.uuid,
      local_number: input.local_number,
      kind: input.document_kind,
      country_code: 'EG',
      icv: 1,
      attempt_no: 1,
      authority_reference: null,
    },
    built,
    credentials: {},
    settings: set,
    http,
  };
}

describe('ETA adapter in test mode', () => {
  it('sends a signed e-invoice to the mock ETA, then polls it to accepted with a QR link', async () => {
    const adapter = new EtaAdapter();
    const http = new NoNetwork();
    const set = settings({ mock: true, document_mode: 'invoice' });
    const ctx = context(adapter, invoice(), set, http);
    const sent = await adapter.submit(ctx);

    expect(sent.outcome).toBe('pending');
    expect(String(sent.authority_reference)).toHaveLength(26);
    expect(http.calls).toBe(0);

    const status = await adapter.getStatus({
      ...ctx,
      document: {
        ...ctx.document,
        authority_reference: sent.authority_reference,
      },
    });

    expect(status.outcome).toBe('accepted');
    expect(String(status.qr_payload)).toMatch(
      /^https:\/\/preprod\.invoicing\.eta\.gov\.eg\/documents\/[A-Z0-9]{26}\/share\/[A-Z0-9]{42}$/,
    );
  });

  it('sends a receipt batch with a verified uuid and signature', async () => {
    const adapter = new EtaAdapter();
    const set = settings({ mock: true, document_mode: 'receipt' });
    const ctx = context(adapter, invoice(), set, new NoNetwork());
    const sent = await adapter.submit(ctx);
    const uuid = String(ctx.built.document_hash);

    expect(sent.outcome).toBe('pending');
    expect(String(sent.authority_reference).startsWith(`${uuid}:`)).toBe(true);

    const status = await adapter.getStatus({
      ...ctx,
      document: {
        ...ctx.document,
        authority_reference: sent.authority_reference,
      },
    });

    expect(status.outcome).toBe('accepted');
    expect(status.authority_reference).toBe(sent.authority_reference);
  });

  it('answers a canned rejection with mock_reject', async () => {
    const adapter = new EtaAdapter();
    const set = settings({
      mock: true,
      mock_reject: true,
      document_mode: 'invoice',
    });
    const sent = await adapter.submit(
      context(adapter, invoice(), set, new NoNetwork()),
    );

    expect(sent.outcome).toBe('rejected');
    expect(sent.messages[0].code).toBe('MOCK_REJECTED');
  });

  it('a document changed after signing no longer verifies', async () => {
    const adapter = new EtaAdapter();
    const set = settings({ mock: true, document_mode: 'invoice' });
    const ctx = context(adapter, invoice(), set, new NoNetwork());
    const doc = asObject(ctx.built.content);
    const signature = await mockSigner().signCanonical(serializeEta(doc));

    expect(
      verifyCadesBes(signature.signature_base64, serializeEta(doc)),
    ).toHaveLength(0);
    expect(
      verifyCadesBes(
        signature.signature_base64,
        serializeEta({ ...doc, totalAmount: 1 }),
      ).length > 0,
    ).toBe(true);
  });

  it('caches the access token between two sends', async () => {
    const adapter = new EtaAdapter();
    const set = settings({
      document_mode: 'invoice',
      signer_mode: 'external',
      signer_url: 'https://signer.local/sign',
    });
    const real = mockSigner();
    const requests: string[] = [];
    const http: HttpClient = {
      async request(req: HttpRequest): Promise<HttpResponse> {
        requests.push(`${req.method} ${req.url}`);

        if (req.url.endsWith('/connect/token')) {
          return {
            status: 200,
            body: JSON.stringify({ access_token: 't', expires_in: 3600 }),
          };
        }

        if (req.url === 'https://signer.local/sign') {
          const signed = await real.signCanonical(
            text(asObject(req.body).serialized),
          );

          return {
            status: 200,
            body: JSON.stringify({ signature_base64: signed.signature_base64 }),
          };
        }

        return {
          status: 202,
          body: JSON.stringify({
            submissionUUID: 'S',
            acceptedDocuments: [
              {
                uuid: ORIGINAL_INVOICE_UUID,
                longId: 'L',
                internalId: 'INV-0001',
              },
            ],
            rejectedDocuments: [],
          }),
        };
      },
    };
    const ctx: SubmitContext = {
      ...context(adapter, invoice(), set, http),
      credentials: { client_id: 'id', client_secret: 'secret' },
    };

    await adapter.submit(ctx);
    await adapter.submit(ctx);

    expect(requests.filter((r) => r.endsWith('/connect/token'))).toHaveLength(
      1,
    );
    expect(
      requests.filter((r) => r.includes('/documentsubmissions')),
    ).toHaveLength(2);
    expect(
      requests.some((r) => r.startsWith('POST https://id.preprod.eta.gov.eg')),
    ).toBe(true);
  });

  it('cancels an e-invoice with PUT documents/state and refuses to cancel a receipt', async () => {
    const adapter = new EtaAdapter();
    const set = settings({ document_mode: 'invoice' });
    const seen: HttpRequest[] = [];
    const http: HttpClient = {
      request(req: HttpRequest): Promise<HttpResponse> {
        seen.push(req);

        if (req.url.endsWith('/connect/token')) {
          return Promise.resolve({
            status: 200,
            body: JSON.stringify({ access_token: 't', expires_in: 3600 }),
          });
        }

        return Promise.resolve({ status: 200, body: '{}' });
      },
    };
    const base = context(adapter, invoice(), set, http);
    const cancelled = await adapter.cancel({
      document: {
        ...base.document,
        authority_reference: ORIGINAL_INVOICE_UUID,
      },
      credentials: { client_id: 'id', client_secret: 's' },
      settings: set,
      http,
      reason: 'Wrong buyer details',
    });
    const put = seen[seen.length - 1];

    expect(cancelled.cancelled).toBe(true);
    expect(put.method).toBe('PUT');
    expect(put.url).toBe(
      `https://api.preprod.invoicing.eta.gov.eg/api/v1.0/documents/state/${ORIGINAL_INVOICE_UUID}/state`,
    );
    expect(asObject(put.body)).toEqual({
      status: 'cancelled',
      reason: 'Wrong buyer details',
    });

    const receipt = await adapter.cancel({
      document: {
        ...base.document,
        authority_reference: `${ORIGINAL_RECEIPT_UUID}:S`,
      },
      credentials: {},
      settings: set,
      http,
    });

    expect(receipt.cancelled).toBe(false);
  });
});
