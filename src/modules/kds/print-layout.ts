import { UnprocessableEntityException } from '@nestjs/common';

/* D3: the saved sheet design of a printer. Pure: no database. */

export const DOCUMENT_OF_PURPOSE: Record<string, string> = {
  kiosk_receipts: 'kiosk_receipt',
  customer_receipts: 'customer_receipt',
  kitchen_tickets: 'kitchen_ticket',
  reports: 'report',
  labels: 'label',
};

/* elements the server forces to true (the sheet is useless / illegal without them) */
export const LOCKED_ELEMENTS: Record<string, string[]> = {
  kiosk_receipt: ['order_number', 'total', 'invoice_number'],
  customer_receipt: ['order_number', 'total', 'invoice_number'],
  kitchen_ticket: ['order_number', 'items'],
  report: [],
  label: ['item_name'],
};

const PAPERS = ['80mm', '58mm', 'a4', 'a5'];
const ORDER_NUMBER_SIZES = ['normal', 'large', 'xlarge'];
const LANGUAGES = ['guest', 'ar', 'en'];
const MAX_TEXT = 120;
const KEY = /^[a-z][a-z0-9_]{0,39}$/;

export interface PrintLayout {
  version: 1;
  document: string;
  paper: string;
  auto_cut: boolean;
  copies: number;
  order_number_size: string;
  language: string;
  elements: Record<string, boolean>;
  texts: Record<string, Record<string, string>>;
}

function invalid(field: string, message: string): UnprocessableEntityException {
  return new UnprocessableEntityException({
    code: 'PRINT_LAYOUT_INVALID',
    message,
    details: { field },
  });
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/*
 * Checks the layout of a printer of `purpose` and returns the repaired one:
 * locked elements forced to true, the e-invoice QR locked while the branch
 * country has e-invoicing, strange element keys dropped.
 */
export function sanitizeLayout(
  input: unknown,
  purpose: string,
  einvoiceOn: boolean,
): PrintLayout {
  if (!isObject(input)) throw invalid('layout', 'layout must be an object.');

  const document = DOCUMENT_OF_PURPOSE[purpose];

  if (!document)
    throw invalid('layout', `A '${purpose}' printer has no layout.`);

  if (input.version !== undefined && input.version !== 1)
    throw invalid('version', 'version must be 1.');

  if (input.document !== undefined && input.document !== document)
    throw invalid('document', `document must be '${document}'.`);

  const paper = input.paper === undefined ? '80mm' : input.paper;

  if (typeof paper !== 'string' || !PAPERS.includes(paper))
    throw invalid('paper', `paper must be one of ${PAPERS.join(', ')}.`);

  const copies = input.copies === undefined ? 1 : input.copies;

  if (
    typeof copies !== 'number' ||
    !Number.isInteger(copies) ||
    copies < 1 ||
    copies > 5
  )
    throw invalid('copies', 'copies must be an integer from 1 to 5.');

  const autoCut = input.auto_cut === undefined ? true : input.auto_cut;

  if (typeof autoCut !== 'boolean')
    throw invalid('auto_cut', 'auto_cut must be true or false.');

  const size =
    input.order_number_size === undefined ? 'large' : input.order_number_size;

  if (typeof size !== 'string' || !ORDER_NUMBER_SIZES.includes(size))
    throw invalid(
      'order_number_size',
      `order_number_size must be one of ${ORDER_NUMBER_SIZES.join(', ')}.`,
    );

  const language = input.language === undefined ? 'guest' : input.language;

  if (typeof language !== 'string' || !LANGUAGES.includes(language))
    throw invalid(
      'language',
      `language must be one of ${LANGUAGES.join(', ')}.`,
    );

  const elements: Record<string, boolean> = {};
  const rawElements = input.elements ?? {};

  if (!isObject(rawElements))
    throw invalid('elements', 'elements must be an object.');

  for (const [key, value] of Object.entries(rawElements)) {
    if (!KEY.test(key)) continue;

    if (typeof value !== 'boolean')
      throw invalid(
        `elements.${key}`,
        `elements.${key} must be true or false.`,
      );

    elements[key] = value;
  }

  for (const key of LOCKED_ELEMENTS[document] ?? []) elements[key] = true;

  if (einvoiceOn && document !== 'kitchen_ticket' && 'einvoice_qr' in elements)
    elements.einvoice_qr = true;

  const texts: Record<string, Record<string, string>> = {};
  const rawTexts = input.texts ?? {};

  if (!isObject(rawTexts)) throw invalid('texts', 'texts must be an object.');

  for (const [key, value] of Object.entries(rawTexts)) {
    if (!KEY.test(key)) continue;

    if (!isObject(value))
      throw invalid(
        `texts.${key}`,
        `texts.${key} must be an object of languages.`,
      );

    const perLang: Record<string, string> = {};

    for (const [lang, text] of Object.entries(value)) {
      if (!/^[a-z]{2}$/.test(lang)) continue;

      if (typeof text !== 'string' || text.length > MAX_TEXT)
        throw invalid(
          `texts.${key}.${lang}`,
          `Each text is at most ${MAX_TEXT} characters.`,
        );

      perLang[lang] = text;
    }

    texts[key] = perLang;
  }

  return {
    version: 1,
    document,
    paper,
    auto_cut: autoCut,
    copies,
    order_number_size: size,
    language,
    elements,
    texts,
  };
}
