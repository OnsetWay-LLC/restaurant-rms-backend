export interface DashboardRange {
  /* null + null = today in each branch's own time zone */
  from: string | null;
  to: string | null;
}

export interface DashboardFilter {
  branch_id: string | null;
  range: DashboardRange;
  /* echoes the effective period for the UI */
  period: 'today' | 'day' | 'range';
}

export interface SalesTotals {
  currency_code: string;
  invoices: number;
  subtotal: string;
  discount_total: string;
  service_charge: string;
  sales_tax: string;
  tip_total: string;
  gross_sales: string;
  refunds_total: string;
  refunds_count: number;
  net_sales: string;
  avg_ticket: string;
}

export interface SalesByDay {
  currency_code: string;
  business_date: string;
  invoices: number;
  gross_sales: string;
}

export interface SalesKpi {
  /* one entry per currency (branches may use different currencies) */
  totals: SalesTotals[];
  by_day: SalesByDay[];
}

export interface OrdersKpi {
  total: number;
  by_status: Record<string, number>;
  by_type: Record<string, number>;
  /* open right now, whatever the period */
  open_now: number;
}

export interface TopItem {
  item_id: string;
  name: string;
  currency_code: string;
  quantity: string;
  revenue: string;
}

export interface PaymentMixRow {
  currency_code: string;
  method: string;
  payments: number;
  amount: string;
  share_percent: string;
}

export interface CashVarianceKpi {
  totals: {
    currency_code: string;
    sessions: number;
    flagged: number;
    net_variance: string;
    shortage: string;
    overage: string;
  }[];
  flagged_sessions: {
    cash_session_id: string;
    branch_id: string;
    business_date: string;
    currency_code: string;
    variance_amount: string;
    variance_status: string;
  }[];
}

export interface LowStockKpi {
  total: number;
  items: {
    item_id: string;
    sku: string;
    name: string;
    branch_id: string | null;
    branch_name: string | null;
    current_qty: string;
    reorder_level: string;
    triggered_at: Date;
  }[];
}

export interface PendingApprovalsKpi {
  total: number;
  items: { type: string; count: number }[];
}

export interface BranchComparisonRow {
  branch_id: string;
  code: string;
  name: string;
  currency_code: string;
  invoices: number;
  gross_sales: string;
  avg_ticket: string;
  refunds_total: string;
  net_sales: string;
}

export interface DashboardBranch {
  id: string;
  code: string;
  name: string;
  currency_code: string;
  timezone_code: string;
}

export interface BranchSwitchData {
  branches: DashboardBranch[];
  /* the branch of the caller's session, if any */
  current_branch_id: string | null;
  all_branches_allowed: boolean;
}

export interface DashboardSummary {
  filter: DashboardFilter;
  generated_at: string;
  sales: SalesKpi;
  orders: OrdersKpi;
  top_items: TopItem[];
  payments_mix: PaymentMixRow[];
  /* operations sections need dashboard.operations.view; null when missing */
  cash_variance: CashVarianceKpi | null;
  low_stock: LowStockKpi | null;
  pending_approvals: PendingApprovalsKpi | null;
}
