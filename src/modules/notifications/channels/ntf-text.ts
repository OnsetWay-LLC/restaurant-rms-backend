/*
 * Z2_FIN - the words of an e-mail / push for a notification type. The in-app
 * center sends type + params and the frontend writes the sentence; e-mail and
 * push leave the server, so the sentence is made here (Arabic and English).
 * Types without an entry get a generic sentence built from the type name and
 * the entity label, never from free params (no personal data in a push).
 */
export interface NotificationText {
  title: string;
  body: string;
}

type Locale = 'ar' | 'en';

interface Template {
  ar: string;
  en: string;
}

type ParamBag = Record<string, unknown>;

const TITLES: Record<string, Template> = {
  'pos.cheque_due': { ar: 'شيك مستحق قريباً', en: 'Cheque due soon' },
  'pos.cheque_bounced': { ar: 'شيك مرتجع', en: 'Cheque bounced' },
  'accounting.period_closed': {
    ar: 'إغلاق فترة محاسبية',
    en: 'Accounting period closed',
  },
  'org.period.branch_closed': {
    ar: 'إغلاق فترة فرع',
    en: 'Branch period closed',
  },
  'org.period.reopened': { ar: 'إعادة فتح فترة', en: 'Period reopened' },
  'org.period.reopen_overdue': {
    ar: 'فترة معاد فتحها تجاوزت موعد الإغلاق',
    en: 'Reopened period is overdue',
  },
  'security.new_login': { ar: 'تسجيل دخول جديد', en: 'New sign-in' },
  'security.password_changed': {
    ar: 'تم تغيير كلمة المرور',
    en: 'Password changed',
  },
};

function param(params: ParamBag, key: string): string {
  const value = params[key];

  return typeof value === 'string' || typeof value === 'number'
    ? String(value)
    : '';
}

function humanize(type: string): string {
  return type.replace(/[._]/g, ' ').replace(/\s+/g, ' ').trim();
}

function body(
  type: string,
  params: ParamBag,
  label: string,
  locale: Locale,
): string {
  const ar = locale === 'ar';

  switch (type) {
    case 'pos.cheque_due': {
      const days = Number(params.days_left);
      const overdue = Number.isFinite(days) && days < 0;

      return ar
        ? `الشيك ${label} بمبلغ ${param(params, 'amount')} ${overdue ? 'متأخر' : 'يستحق'} بتاريخ ${param(params, 'due_date')}.`
        : `Cheque ${label} for ${param(params, 'amount')} is ${overdue ? 'overdue' : 'due'} on ${param(params, 'due_date')}.`;
    }
    case 'pos.cheque_bounced':
      return ar
        ? `الشيك ${label} بمبلغ ${param(params, 'amount')} ارتجع (${param(params, 'reason_code')}).`
        : `Cheque ${label} for ${param(params, 'amount')} bounced (${param(params, 'reason_code')}).`;
    case 'accounting.period_closed':
      return ar
        ? `أُغلقت الفترة ${label} (${param(params, 'start_date')} - ${param(params, 'end_date')}).`
        : `Period ${label} (${param(params, 'start_date')} - ${param(params, 'end_date')}) was closed.`;
    case 'org.period.branch_closed':
      return ar
        ? `أُغلقت فترة ${param(params, 'period_label')} للفرع ${param(params, 'branch_name')}.`
        : `Period ${param(params, 'period_label')} was closed for branch ${param(params, 'branch_name')}.`;
    case 'org.period.reopened':
      return ar
        ? `أُعيد فتح فترة ${param(params, 'period_label')} للفرع ${param(params, 'branch_name')} حتى ${param(params, 'expected_close_date')}.`
        : `Period ${param(params, 'period_label')} was reopened for branch ${param(params, 'branch_name')} until ${param(params, 'expected_close_date')}.`;
    case 'org.period.reopen_overdue':
      return ar
        ? `فترة ${param(params, 'period_label')} للفرع ${param(params, 'branch_name')} ما زالت مفتوحة بعد ${param(params, 'expected_close_date')}.`
        : `Period ${param(params, 'period_label')} of branch ${param(params, 'branch_name')} is still open after ${param(params, 'expected_close_date')}.`;
    default:
      return ar
        ? `لديك إشعار جديد${label ? `: ${label}` : ''}.`
        : `You have a new notification${label ? `: ${label}` : ''}.`;
  }
}

export function renderNotificationText(
  type: string,
  params: ParamBag,
  entityLabel: string | null,
  localeCode: string | null,
): NotificationText {
  const locale: Locale =
    localeCode && localeCode.toLowerCase().startsWith('en') ? 'en' : 'ar';
  const title = TITLES[type];
  const label = entityLabel ?? '';

  return {
    title: title
      ? title[locale]
      : locale === 'ar'
        ? 'إشعار جديد'
        : humanize(type),
    body: body(type, params, label, locale),
  };
}
