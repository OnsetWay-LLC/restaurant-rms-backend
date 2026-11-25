import { qrMatrix } from './qr-code';
import { receiptLabels } from './receipt-labels';
import { fmt, specialLine } from './receipt-money';
import { renderReceiptHtml } from './receipt-html.renderer';
import { salesTotalRows, taxRowsFromBreakdown } from './receipt-common';
import type { ReceiptModel } from './receipt.types';

const L = receiptLabels('ar');

function ownerModel(): ReceiptModel {
  const rows = salesTotalRows(
    {
      net: '60.0000',
      discount: 0,
      service_charge: 0,
      special_tax: '44.00',
      taxable: '104.00',
      tax_rows: taxRowsFromBreakdown(
        [{ tax_type: 'sales_tax', rate: '16.0000', amount: '16.6400' }],
        '16.64',
      ),
      grand_total: '120.64',
      grand_label: L.grand_total,
      items_qty: '4',
    },
    3,
    L,
  );

  return {
    doc_type: 'pos_invoice',
    doc_id: 'x',
    doc_no: 'SI-2026-000004',
    lang: 'ar',
    title: L.titles.pos_invoice,
    header: {
      company_name: 'onsetway',
      tax_number: '1112',
      address: null,
      phone: null,
      branch_name: null,
      logo_data_uri: null,
    },
    info: [{ label: L.cashier, value: 'onsetway' }],
    columns: L.columns,
    lines: [
      {
        name: 'test',
        details: [],
        quantity: '2',
        unit_price: '15.000',
        discount: null,
        line_total: '30.000',
        special: specialLine(2, '22', 3),
      },
      {
        name: 'معسل',
        details: [],
        quantity: '2',
        unit_price: '15.000',
        discount: null,
        line_total: '30.000',
        special: specialLine(2, '22', 3),
      },
    ],
    totals: rows,
    payments: [
      {
        key: 'paid_cash',
        label: `${L.paid_by} ${L.methods.cash}`,
        value: fmt('120.64', 3),
        kind: 'money',
      },
    ],
    currency_label: 'د.أ',
    decimals: 3,
    qr: {
      payload: 'PENDING-EINV|SI-2026-000004|120.640',
      is_placeholder: true,
    },
    qr_caption: L.qr_caption,
    labels: {
      special_line: L.special_line,
      discount_line: L.discount_line,
      tax_number: L.tax_number,
    },
    copy_no: 0,
    copy_label: L.copy,
    footer: [L.thanks],
    ribbon: null,
    legacy_snapshot: false,
  };
}

describe('X5 receipt model of the owner reference', () => {
  it('prints exactly the reference figures', () => {
    const rows = ownerModel().totals;
    const value = (key: string) => rows.find((r) => r.key === key)?.value;

    expect(value('items_qty')).toBe('4');
    expect(value('net')).toBe('60.000');
    expect(value('special_tax')).toBe('44.000');
    expect(value('taxable')).toBe('104.000');
    expect(value('sales_tax')).toBe('16.640');
    expect(value('grand_total')).toBe('120.640');
    expect(rows.find((r) => r.key === 'rounding')).toBeUndefined();
  });

  it('the label of the tax row carries the rate', () => {
    expect(ownerModel().totals.find((r) => r.key === 'sales_tax')?.label).toBe(
      'ضريبة المبيعات 16%',
    );
  });

  it('a special line prints quantity x per unit = amount only when it is exact', () => {
    expect(specialLine(2, '22', 3)).toEqual({
      quantity: '2',
      per_unit: '11.000',
      amount: '22.000',
    });
    expect(specialLine(3, '10', 3)?.per_unit).toBeNull();
    expect(specialLine(2, '0', 3)).toBeNull();
  });

  it('rounding is what is left, so the printed rows add up to the printed total', () => {
    const rows = salesTotalRows(
      {
        net: '10.0004',
        discount: 0,
        service_charge: 0,
        special_tax: 0,
        taxable: null,
        tax_rows: [{ rate: '16', amount: '1.6001' }],
        grand_total: '11.599',
        grand_label: L.grand_total,
        items_qty: '1',
      },
      3,
      L,
    );

    expect(rows.find((r) => r.key === 'rounding')?.value).toBe('-0.001');
  });

  it('renders the 72 mm layout', () => {
    const html = renderReceiptHtml(ownerModel(), {
      paper: '72mm',
      autoprint: false,
      fontCss: null,
    });

    expect(html).toContain('dir="rtl"');
    expect(html).toContain('@page{size:72mm');
    expect(html).toContain('الرقم الضريبي');
    expect(html).toContain('ضريبة خاصة');
    expect(html).toContain('22.000');
    expect(html).toContain('120.640');
    expect(html).toContain('<svg');
    expect(html).toContain('فاتورة إلكترونية');
    expect(html).toContain('شكراً لزيارتكم');
  });

  it('A4 uses the same layout on a wider page', () => {
    const html = renderReceiptHtml(ownerModel(), {
      paper: 'a4',
      autoprint: false,
      fontCss: null,
    });

    expect(html).toContain('@page{size:A4');
    expect(html).toContain('120.640');
  });

  it('escapes document text', () => {
    const model = ownerModel();

    model.lines[0].name = '<script>x</script>';

    expect(
      renderReceiptHtml(model, {
        paper: '72mm',
        autoprint: false,
        fontCss: null,
      }),
    ).not.toContain('<script>x');
  });

  it('draws a QR code', () => {
    expect(qrMatrix('hello').length).toBe(21);
  });
});
