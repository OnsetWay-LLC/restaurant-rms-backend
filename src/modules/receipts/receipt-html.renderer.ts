import { qrSvg, QrTooLongError } from './qr-code';
import type {
  ReceiptLine,
  ReceiptModel,
  ReceiptRenderOptions,
  ReceiptRow,
} from './receipt.types';

/*
 * X5 - THE shared renderer of every customer-facing financial document:
 * a 72 mm thermal receipt by default, A4 as an option (same layout, wider
 * column, bigger type). Layout of the owner's reference (RTL, Arabic):
 *
 *   company (centred), tax number, title, document number
 *   label / value rows
 *   item | qty x price | total   (+ "special tax: 2 x 11.000 = 22.000" under an item)
 *   quantity, net, special tax, taxable amount, sales tax %, total due
 *   payments, change, QR + "e-invoice", thanks
 *
 * Pure function of the ReceiptModel: no calculation, no database. Digits are
 * monospaced and always left-to-right inside an RTL page.
 */

const ESC: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ESC[c] ?? c);
}

const num = (value: string): string =>
  `<bdi dir="ltr" class="num">${esc(value)}</bdi>`;

function money(value: string, currency: string): string {
  return `${num(value)} <span class="cur">${esc(currency)}</span>`;
}

function lineHtml(line: ReceiptLine, model: ReceiptModel): string {
  const priceCell =
    line.unit_price === null
      ? num(line.quantity)
      : `${num(line.quantity)} <span class="x">&times;</span> ${num(line.unit_price)}`;
  const totalCell = line.line_total === null ? '' : num(line.line_total);
  const details = line.details
    .map((d) => `<div class="sub">${esc(d)}</div>`)
    .join('');
  const discount =
    line.discount !== null
      ? `<div class="sub">${esc(model.labels.discount_line)}: ${num(`-${line.discount}`)}</div>`
      : '';
  const special = line.special
    ? `<div class="sub special">${esc(model.labels.special_line)}: ${
        line.special.per_unit !== null
          ? `${num(line.special.quantity)} <span class="x">&times;</span> ${num(line.special.per_unit)} = ${num(line.special.amount)}`
          : num(line.special.amount)
      }</div>`
    : '';

  return (
    `<tr class="item"><td class="c-item">${esc(line.name)}${details}${discount}${special}</td>` +
    `<td class="c-qty">${priceCell}</td><td class="c-total">${totalCell}</td></tr>`
  );
}

function rowHtml(row: ReceiptRow, currency: string): string {
  const value =
    row.kind === 'quantity' || row.kind === 'plain'
      ? num(row.value)
      : money(row.value, currency);

  return `<div class="row ${row.kind === 'strong' ? 'strong' : ''}" data-key="${esc(row.key)}"><span class="lab">${esc(row.label)}</span><span class="val">${value}</span></div>`;
}

/* a generous estimate of the roll length in mm (the PDF page height; HTML prints as a roll) */
export function estimateHeightMm(model: ReceiptModel): number {
  let mm = 30;

  mm += model.info.length * 5.2;
  mm += 12;

  for (const line of model.lines) {
    mm +=
      6.4 +
      line.details.length * 4.4 +
      (line.special ? 4.6 : 0) +
      (line.discount !== null ? 4.4 : 0);
  }

  mm += model.totals.length * 5.8 + 6;
  mm += model.payments.length * 5.8 + (model.payments.length > 0 ? 4 : 0);
  mm += model.qr ? 44 : 0;
  mm += 12 + model.footer.length * 5;
  mm += model.ribbon ? 8 : 0;
  mm += model.copy_no > 0 ? 7 : 0;

  return Math.ceil(Math.max(90, mm + 10));
}

const CSS = `
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:#fff;color:#000}
body{font-family:"Noto Sans Arabic","Noto Naskh Arabic","Segoe UI",Tahoma,Arial,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.rcpt{margin:0 auto;line-height:1.35}
.num{font-family:"DejaVu Sans Mono","Roboto Mono","Courier New",monospace;font-variant-numeric:tabular-nums;white-space:nowrap}
.center{text-align:center}
.company{font-weight:700;text-align:center}
.small{text-align:center;color:#222}
.title{font-weight:700;text-align:center}
.docno{text-align:center}
.ribbon{text-align:center;font-weight:700;border:0.4mm solid #000;margin:1.5mm auto;padding:0.5mm 3mm;width:fit-content}
.copy{text-align:center;font-weight:700;letter-spacing:0.2mm}
hr{border:0;border-top:0.3mm solid #000;margin:2mm 0}
hr.dash{border-top-style:dashed}
.row{display:flex;justify-content:space-between;align-items:baseline;gap:2mm;padding:0.5mm 0}
.row .lab{flex:1 1 auto}
.row .val{flex:0 0 auto;text-align:end}
.row.strong{font-weight:700;border-top:0.3mm solid #000;margin-top:0.6mm;padding-top:1mm}
table.lines{width:100%;border-collapse:collapse;table-layout:fixed}
table.lines th{font-weight:700;padding:0 0 0.8mm;border-bottom:0.3mm solid #000;text-align:start}
table.lines th.c-qty{text-align:center}
table.lines th.c-total{text-align:end}
table.lines td{vertical-align:top;padding:1mm 0 0.6mm}
.c-item{width:42%;word-wrap:break-word;overflow-wrap:anywhere;padding-inline-end:1mm}
.c-qty{width:32%;text-align:center}
.c-total{width:26%;text-align:end}
.sub{color:#222;margin-top:0.3mm}
.cur{font-size:0.9em}
.qr{text-align:center;margin-top:2mm}
.qr svg{display:block;margin:0 auto}
.qrcap{text-align:center;margin-top:1mm}
.thanks{text-align:center;margin-top:2mm}
.foot{text-align:center;margin-top:1mm;color:#222}
`;

function css(paper: ReceiptRenderOptions['paper'], heightMm: number): string {
  if (paper === '72mm') {
    return (
      `@page{size:72mm ${String(heightMm)}mm;margin:0}` +
      `html,body{width:72mm}` +
      `.rcpt{width:72mm;padding:3mm 3.5mm 5mm;font-size:9.5pt}` +
      `.company{font-size:13pt}.title{font-size:11.5pt}.row.strong{font-size:12pt}` +
      `table.lines{font-size:9pt}.sub{font-size:8.2pt}`
    );
  }

  return (
    `@page{size:A4;margin:14mm}` +
    `.rcpt{width:128mm;padding:0;font-size:11.5pt}` +
    `.company{font-size:17pt}.title{font-size:14pt}.row.strong{font-size:14pt}` +
    `table.lines{font-size:11pt}.sub{font-size:9.6pt}`
  );
}

export function renderReceiptHtml(
  model: ReceiptModel,
  options: ReceiptRenderOptions,
): string {
  const rtl = model.lang === 'ar';
  const h = model.header;
  const cur = model.currency_label;
  const heightMm = estimateHeightMm(model);
  let qr = '';

  if (model.qr) {
    try {
      qr =
        `<div class="qr">${qrSvg(model.qr.payload, options.paper === '72mm' ? 34 : 42)}</div>` +
        `<div class="qrcap">${esc(model.qr_caption)}</div>`;
    } catch (error) {
      if (!(error instanceof QrTooLongError)) throw error;
      /* a payload no QR can hold: the caption alone, never a broken page */
      qr = `<div class="qrcap">${esc(model.qr_caption)}</div>`;
    }
  }

  const info = model.info
    .map(
      (r) =>
        `<div class="row"><span class="lab">${esc(r.label)}</span><span class="val">${
          r.ltr ? num(r.value) : esc(r.value)
        }</span></div>`,
    )
    .join('');
  const lines = model.lines.map((line) => lineHtml(line, model)).join('');
  const totals = model.totals.map((r) => rowHtml(r, cur)).join('');
  const payments = model.payments.map((r) => rowHtml(r, cur)).join('');
  const header =
    (h.logo_data_uri
      ? `<div class="center"><img src="${esc(h.logo_data_uri)}" alt="" style="max-height:14mm;max-width:50mm"></div>`
      : '') +
    `<div class="company">${esc(h.company_name)}</div>` +
    (h.branch_name ? `<div class="small">${esc(h.branch_name)}</div>` : '') +
    (h.tax_number
      ? `<div class="small">${esc(model.labels.tax_number)}: ${num(h.tax_number)}</div>`
      : '') +
    (h.address ? `<div class="small">${esc(h.address)}</div>` : '') +
    (h.phone ? `<div class="small">${num(h.phone)}</div>` : '');
  const autoprint = options.autoprint
    ? '<script>window.addEventListener("load",function(){window.print();});</script>'
    : '';
  const hasLines = model.lines.length > 0;

  return (
    `<!doctype html><html lang="${model.lang}" dir="${rtl ? 'rtl' : 'ltr'}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${esc(model.title)} ${esc(model.doc_no)}</title>` +
    `<style>${options.fontCss ?? ''}${CSS}${css(options.paper, heightMm)}</style></head><body>` +
    `<main class="rcpt rcpt-${options.paper}" data-doc-type="${esc(model.doc_type)}">` +
    header +
    `<div class="title">${esc(model.title)}</div>` +
    `<div class="docno">${num(model.doc_no)}</div>` +
    (model.copy_no > 0
      ? `<div class="copy">${esc(model.copy_label)} ${num(String(model.copy_no))}</div>`
      : '') +
    (model.ribbon ? `<div class="ribbon">${esc(model.ribbon)}</div>` : '') +
    `<hr>${info}<hr>` +
    (hasLines
      ? `<table class="lines"><thead><tr><th class="c-item">${esc(model.columns.item)}</th>` +
        `<th class="c-qty">${esc(model.columns.qty_price)}</th><th class="c-total">${esc(model.columns.total)}</th></tr></thead>` +
        `<tbody>${lines}</tbody></table><hr>`
      : '') +
    `<section class="totals">${totals}</section>` +
    (payments
      ? `<hr class="dash"><section class="payments">${payments}</section>`
      : '') +
    qr +
    (model.footer.length > 0
      ? model.footer
          .map(
            (f, i) =>
              `<div class="${i === 0 ? 'thanks' : 'foot'}">${esc(f)}</div>`,
          )
          .join('')
      : '') +
    `</main>${autoprint}</body></html>`
  );
}
