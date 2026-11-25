import type { ReceiptDocType, ReceiptLang } from './receipt.types';

export interface ReceiptLabels {
  tax_number: string;
  columns: { item: string; qty_price: string; total: string };
  titles: Record<ReceiptDocType, string>;
  invoice_date: string;
  document_date: string;
  cashier: string;
  printed_at: string;
  printed_by: string;
  customer: string;
  supplier: string;
  branch: string;
  warehouse: string;
  table: string;
  order_no: string;
  order_type: string;
  due_date: string;
  reference: string;
  original_invoice: string;
  reason: string;
  method: string;
  supplier_invoice_no: string;
  items_qty: string;
  discount: string;
  net: string;
  service_charge: string;
  special_tax: string;
  taxable: string;
  sales_tax: string;
  rounding: string;
  grand_total: string;
  refund_total: string;
  paid: string;
  paid_by: string;
  amount_received: string;
  tendered: string;
  change: string;
  tips: string;
  balance: string;
  special_line: string;
  discount_line: string;
  qr_caption: string;
  qr_pending: string;
  copy: string;
  thanks: string;
  quantity_only: string;
  rejected: string;
  methods: Record<string, string>;
  order_types: Record<string, string>;
  ribbons: Record<string, string>;
}

const AR: ReceiptLabels = {
  tax_number: 'الرقم الضريبي',
  columns: { item: 'المادة', qty_price: 'الكمية × السعر', total: 'الإجمالي' },
  titles: {
    pos_invoice: 'إيصال',
    pos_refund: 'إيصال مرتجع',
    sal_invoice: 'فاتورة',
    sal_credit_note: 'إشعار دائن',
    sal_receipt: 'سند قبض',
    pur_request: 'طلب شراء',
    pur_order: 'أمر شراء',
    pur_receipt: 'إيصال استلام بضاعة',
    pur_invoice: 'فاتورة مورد',
    pur_return: 'مرتجع مشتريات',
  },
  invoice_date: 'تاريخ الفاتورة',
  document_date: 'التاريخ',
  cashier: 'الكاشير',
  printed_at: 'طبعت في',
  printed_by: 'طبعها',
  customer: 'العميل',
  supplier: 'المورد',
  branch: 'الفرع',
  warehouse: 'المستودع',
  table: 'الطاولة',
  order_no: 'رقم الطلب',
  order_type: 'نوع الطلب',
  due_date: 'تاريخ الاستحقاق',
  reference: 'المرجع',
  original_invoice: 'الفاتورة الأصلية',
  reason: 'السبب',
  method: 'طريقة الدفع',
  supplier_invoice_no: 'رقم فاتورة المورد',
  items_qty: 'إجمالي الكمية',
  discount: 'إجمالي الخصم',
  net: 'الصافي',
  service_charge: 'رسوم الخدمة',
  special_tax: 'الضريبة الخاصة',
  taxable: 'الخاضع لضريبة المبيعات',
  sales_tax: 'ضريبة المبيعات',
  rounding: 'فرق التقريب',
  grand_total: 'المطلوب',
  refund_total: 'المرتجع',
  paid: 'المدفوع',
  paid_by: 'المدفوع',
  amount_received: 'المبلغ المستلم',
  tendered: 'المستلم',
  change: 'الباقي',
  tips: 'إكرامية',
  balance: 'المتبقي',
  special_line: 'ضريبة خاصة',
  discount_line: 'خصم',
  qr_caption: 'فاتورة إلكترونية',
  qr_pending: 'فاتورة إلكترونية (بانتظار الاعتماد)',
  copy: 'نسخة',
  thanks: 'شكراً لزيارتكم',
  quantity_only: 'الكمية',
  rejected: 'مرفوض',
  methods: {
    cash: 'نقداً',
    card: 'بطاقة',
    wallet: 'محفظة',
    bank_transfer: 'تحويل بنكي',
    on_account: 'على الحساب',
    cheque: 'شيك',
    credit: 'رصيد العميل',
    loyalty_points: 'نقاط الولاء',
    gift_card: 'بطاقة هدية',
    house_account: 'حساب العميل',
  },
  order_types: {
    dine_in: 'صالة',
    takeaway: 'سفري',
    delivery: 'توصيل',
    drive_thru: 'سيارات',
    kiosk: 'كشك',
    qr_order: 'طلب QR',
  },
  ribbons: {
    draft: 'مسودة',
    cancelled: 'ملغاة',
    reversed: 'معكوسة',
    refunded: 'مرتجعة',
  },
};

const EN: ReceiptLabels = {
  tax_number: 'Tax number',
  columns: { item: 'Item', qty_price: 'Qty x Price', total: 'Total' },
  titles: {
    pos_invoice: 'Receipt',
    pos_refund: 'Refund receipt',
    sal_invoice: 'Invoice',
    sal_credit_note: 'Credit note',
    sal_receipt: 'Receipt voucher',
    pur_request: 'Purchase request',
    pur_order: 'Purchase order',
    pur_receipt: 'Goods receipt',
    pur_invoice: 'Supplier invoice',
    pur_return: 'Purchase return',
  },
  invoice_date: 'Invoice date',
  document_date: 'Date',
  cashier: 'Cashier',
  printed_at: 'Printed at',
  printed_by: 'Printed by',
  customer: 'Customer',
  supplier: 'Supplier',
  branch: 'Branch',
  warehouse: 'Warehouse',
  table: 'Table',
  order_no: 'Order no.',
  order_type: 'Order type',
  due_date: 'Due date',
  reference: 'Reference',
  original_invoice: 'Original invoice',
  reason: 'Reason',
  method: 'Payment method',
  supplier_invoice_no: 'Supplier invoice no.',
  items_qty: 'Total quantity',
  discount: 'Total discount',
  net: 'Net',
  service_charge: 'Service charge',
  special_tax: 'Special tax',
  taxable: 'Subject to sales tax',
  sales_tax: 'Sales tax',
  rounding: 'Rounding',
  grand_total: 'Total due',
  refund_total: 'Refund total',
  paid: 'Paid',
  paid_by: 'Paid',
  amount_received: 'Amount received',
  tendered: 'Tendered',
  change: 'Change',
  tips: 'Tip',
  balance: 'Balance',
  special_line: 'Special tax',
  discount_line: 'Discount',
  qr_caption: 'E-invoice',
  qr_pending: 'E-invoice (pending approval)',
  copy: 'Copy',
  thanks: 'Thank you for your visit',
  quantity_only: 'Qty',
  rejected: 'Rejected',
  methods: {
    cash: 'cash',
    card: 'card',
    wallet: 'wallet',
    bank_transfer: 'bank transfer',
    on_account: 'on account',
    cheque: 'cheque',
    credit: 'customer credit',
    loyalty_points: 'loyalty points',
    gift_card: 'gift card',
    house_account: 'house account',
  },
  order_types: {
    dine_in: 'Dine in',
    takeaway: 'Takeaway',
    delivery: 'Delivery',
    drive_thru: 'Drive thru',
    kiosk: 'Kiosk',
    qr_order: 'QR order',
  },
  ribbons: {
    draft: 'DRAFT',
    cancelled: 'CANCELLED',
    reversed: 'REVERSED',
    refunded: 'REFUNDED',
  },
};

export function receiptLabels(lang: ReceiptLang): ReceiptLabels {
  return lang === 'ar' ? AR : EN;
}
