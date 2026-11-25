import { Injectable } from '@nestjs/common';

import { canEncryptSecrets } from '../marketing/common/mkt-util';

import { GeoMessagingService } from './geo-messaging.service';
import { GeoOffersService } from './geo-offers.service';
import { GeoSettingsService } from './geo-settings.service';
import { GeoWalletReadinessService } from './geo-wallet-readiness.service';
import type {
  CheckItem,
  CheckStatus,
  WalletReadiness,
} from './geo-wallet-readiness.service';
import { GEO_PURPOSES } from './geo.constants';

export interface ReadinessGroup {
  key: string;
  title_en: string;
  title_ar: string;
  items: CheckItem[];
}

export interface ReadinessReport {
  generated_at: string;
  /* the whole feature can go live: subscription flow + at least one wallet */
  ready: boolean;
  level: 'ready' | 'ready_with_warnings' | 'not_ready';
  flags: {
    ready_for_subscription: boolean;
    ready_for_wallet_passes: boolean;
    ready_for_paid_messages: boolean;
  };
  counts: { pass: number; warn: number; fail: number };
  groups: ReadinessGroup[];
  /* the blocking failures, in order, as a to-do list */
  next_steps: { key: string; message_en: string; message_ar: string }[];
  explanation: { en: string; ar: string };
  wallet: { apple: WalletReadiness; google: WalletReadiness };
}

const EXPLANATION = {
  en: 'A phone number never tells the server where the phone is. "Offer when the customer is near the restaurant" works in two real ways. (1) Wallet pass: the customer scans the QR code, agrees, and adds an Apple/Google Wallet pass. The pass carries the branch coordinates and the PHONE itself shows it on the lock screen when it is near (the distance is decided by iOS / Google Wallet; the restaurant is never told the location). When the offer changes, the pass updates (Apple: when the phone asks the update service; Google: PATCH). (2) App / PWA ping: an installed web app or app that has the location permission calls POST /public/geo/ping; only then the server answers with the offer and can send a WhatsApp / SMS within the caps. Sending an SMS "because the phone is near" without the phone reporting its position is not possible. E-mail consent is only recorded: there is no e-mail sender.',
  ar: 'رقم الهاتف لا يكشف للخادم مكان الجهاز. وهناك طريقتان حقيقيتان فقط لعرض "عند اقتراب العميل من المطعم": (1) بطاقة المحفظة: يمسح العميل رمز QR ويوافق ويضيف بطاقة إلى Apple/Google Wallet. تحمل البطاقة إحداثيات الفرع و"الهاتف نفسه" يعرضها على شاشة القفل عند الاقتراب (المسافة يحددها iOS أو Google Wallet ولا يعرف المطعم الموقع أبداً). وعند تعديل العرض تتحدث البطاقة (Apple: عندما يسأل الهاتف خدمة التحديث، Google: عبر PATCH). (2) نبضة التطبيق/PWA: تطبيق مثبّت أو صفحة ويب لديها إذن الموقع تستدعي POST /public/geo/ping؛ عندها فقط يرد الخادم بالعرض ويمكنه إرسال واتساب/SMS ضمن الحدود. لا يمكن إرسال رسالة "لأن الهاتف قريب" دون أن يبلغ الجهاز عن موقعه. موافقة البريد الإلكتروني تُسجَّل فقط ولا يوجد مرسل بريد.',
};

function item(
  key: string,
  status: CheckStatus,
  blocking: boolean,
  en: string,
  ar: string,
  detail: string | null = null,
): CheckItem {
  return { key, status, blocking, message_en: en, message_ar: ar, detail };
}

/*
 * GET /marketing/geo/readiness: one answer to "can I switch geo marketing on".
 * Read only. It re-uses the wallet checks (including a local openssl signing
 * test) but never calls Google or a messaging provider.
 */
@Injectable()
export class GeoReadinessService {
  constructor(
    private readonly settings: GeoSettingsService,
    private readonly offers: GeoOffersService,
    private readonly messaging: GeoMessagingService,
    private readonly walletReadiness: GeoWalletReadinessService,
  ) {}

  async report(): Promise<ReadinessReport> {
    const settings = await this.settings.get();
    const fences = await this.settings.activeFences();
    const active = (await this.offers.list(true)).items;
    const texts = await this.settings.currentTexts();
    const tz = await this.settings.timezone();
    const overview = await this.messaging.overview();
    const apple = await this.walletReadiness.apple();
    const google = await this.walletReadiness.google(false);

    /* ------------------------------- feature ------------------------------- */
    const feature: CheckItem[] = [];

    feature.push(
      item(
        'geo_enabled',
        settings.enabled ? 'pass' : 'fail',
        true,
        settings.enabled
          ? 'Geo marketing is switched on.'
          : 'Geo marketing is switched off (PATCH /marketing/geo/settings { "enabled": true }).',
        settings.enabled
          ? 'التسويق الجغرافي مفعّل.'
          : 'التسويق الجغرافي متوقف (PATCH /marketing/geo/settings { "enabled": true }).',
      ),
      item(
        'fences',
        fences.length > 0 ? 'pass' : 'fail',
        true,
        fences.length > 0
          ? `${fences.length} branch fence(s) are active.`
          : 'No branch fence is active: switch a branch on with PUT /marketing/geo/fences/:branchId (it needs coordinates).',
        fences.length > 0
          ? `${fences.length} حدود فرع مفعّلة.`
          : 'لا توجد حدود فرع مفعّلة: فعّل فرعاً عبر PUT /marketing/geo/fences/:branchId (يحتاج إحداثيات).',
        fences.map((f) => f.code).join(', ') || null,
      ),
      item(
        'offers_active',
        active.length > 0 ? 'pass' : 'fail',
        true,
        active.length > 0
          ? `${active.length} offer(s) are active.`
          : 'No offer is active: create one and POST /marketing/geo/offers/:id/activate.',
        active.length > 0
          ? `${active.length} عرض مفعّل.`
          : 'لا يوجد عرض مفعّل: أنشئ عرضاً ثم فعّله.',
      ),
    );

    if (active.length > 0 && fences.length > 0) {
      let eligibleNow = 0;

      for (const f of fences) {
        eligibleNow += (
          await this.offers.eligible(
            f.branch_id,
            new Date(),
            tz,
            null,
            f.radius_m,
          )
        ).length;
      }

      feature.push(
        item(
          'offers_valid_now',
          eligibleNow > 0 ? 'pass' : 'warn',
          false,
          eligibleNow > 0
            ? 'At least one active offer is valid right now.'
            : 'Active offers exist but none is valid right now (dates, weekday or time window).',
          eligibleNow > 0
            ? 'يوجد عرض مفعّل وساري الآن.'
            : 'توجد عروض مفعّلة لكن لا يسري أي منها الآن (التواريخ أو اليوم أو النافذة الزمنية).',
        ),
      );
    }

    const walletOffers = active.filter((o) =>
      o.channels.includes('wallet'),
    ).length;

    feature.push(
      item(
        'offers_wallet',
        walletOffers > 0 ? 'pass' : 'warn',
        false,
        walletOffers > 0
          ? `${walletOffers} active offer(s) may be put on a pass.`
          : 'No active offer has the "wallet" channel: passes will carry the welcome text only.',
        walletOffers > 0
          ? `${walletOffers} عرض مفعّل يمكن وضعه على بطاقة.`
          : 'لا يوجد عرض مفعّل بقناة "wallet": ستحمل البطاقات نص الترحيب فقط.',
      ),
      item(
        'consent_texts',
        texts.length >= GEO_PURPOSES.length ? 'pass' : 'fail',
        true,
        texts.length >= GEO_PURPOSES.length
          ? 'Consent wording exists for every purpose.'
          : 'Some consent purposes have no current wording.',
        texts.length >= GEO_PURPOSES.length
          ? 'نصوص الموافقة موجودة لكل الأغراض.'
          : 'بعض أغراض الموافقة بلا نص حالي.',
      ),
    );

    /* ----------------------------- environment ----------------------------- */
    const env: CheckItem[] = [];
    const base = settings.public_base_url;

    env.push(
      item(
        'mkt_secret_key',
        canEncryptSecrets() ? 'pass' : 'fail',
        true,
        canEncryptSecrets()
          ? 'MKT_SECRET_KEY is set (16+ characters).'
          : 'MKT_SECRET_KEY is not set: credentials cannot be stored and download / opt-out links die on restart.',
        canEncryptSecrets()
          ? 'المتغير MKT_SECRET_KEY مضبوط.'
          : 'المتغير MKT_SECRET_KEY غير مضبوط: لا يمكن حفظ المفاتيح وتتعطل الروابط عند إعادة التشغيل.',
      ),
      item(
        'public_base_url',
        !base ? 'fail' : base.startsWith('https://') ? 'pass' : 'warn',
        !base,
        !base
          ? 'public_base_url is not set (PATCH /marketing/geo/settings).'
          : base.startsWith('https://')
            ? 'public_base_url is set (https).'
            : 'public_base_url is not https: Apple pass updates and Google logos need https.',
        !base
          ? 'public_base_url غير مضبوط (PATCH /marketing/geo/settings).'
          : base.startsWith('https://')
            ? 'public_base_url مضبوط (https).'
            : 'public_base_url ليس https: تحديث بطاقات Apple وشعار Google يحتاجان https.',
        base,
      ),
      item(
        'jobs',
        process.env.MKT_JOBS_DISABLED === '1' ? 'warn' : 'pass',
        false,
        process.env.MKT_JOBS_DISABLED === '1'
          ? 'MKT_JOBS_DISABLED=1: clean-up and Google retry jobs do not run.'
          : 'Background jobs are enabled.',
        process.env.MKT_JOBS_DISABLED === '1'
          ? 'MKT_JOBS_DISABLED=1: لا تعمل مهام التنظيف وإعادة محاولة Google.'
          : 'المهام الخلفية مفعّلة.',
      ),
    );

    if (process.env.GEO_OTP_FIXED_CODE) {
      const production = process.env.NODE_ENV === 'production';

      env.push(
        item(
          'otp_fixed_code',
          production ? 'info' : 'warn',
          false,
          production
            ? 'GEO_OTP_FIXED_CODE is set but ignored in production.'
            : 'GEO_OTP_FIXED_CODE is set: every verification code is fixed (testing only).',
          production
            ? 'GEO_OTP_FIXED_CODE مضبوط لكنه يُتجاهل في الإنتاج.'
            : 'GEO_OTP_FIXED_CODE مضبوط: رمز التحقق ثابت (للاختبار فقط).',
        ),
      );
    }

    /* ------------------------------ messaging ------------------------------ */
    const msg: CheckItem[] = [];
    let anyReal = false;

    for (const ch of overview.channels) {
      anyReal = anyReal || ch.delivers_real_messages;

      msg.push(
        item(
          `${ch.channel}_provider`,
          ch.delivers_real_messages ? 'pass' : 'warn',
          false,
          ch.delivers_real_messages
            ? `${ch.channel.toUpperCase()}: the active provider (${ch.active_provider_code ?? ''}) sends real messages.`
            : ch.active_is_log
              ? `${ch.channel.toUpperCase()}: only the recording "log" provider is active, nothing is delivered to phones.`
              : `${ch.channel.toUpperCase()}: no real provider is active (PUT /marketing/geo/messaging/:code with activate).`,
          ch.delivers_real_messages
            ? `${ch.channel}: المزوّد الفعّال (${ch.active_provider_code ?? ''}) يرسل رسائل حقيقية.`
            : ch.active_is_log
              ? `${ch.channel}: المزوّد المفعّل هو "log" للتسجيل فقط، لا تصل رسائل إلى الهواتف.`
              : `${ch.channel}: لا يوجد مزوّد حقيقي مفعّل (PUT /marketing/geo/messaging/:code مع activate).`,
        ),
      );
    }

    msg.push(
      item(
        'otp',
        settings.require_phone_verification
          ? anyReal
            ? 'pass'
            : 'fail'
          : 'warn',
        settings.require_phone_verification && !anyReal,
        settings.require_phone_verification
          ? anyReal
            ? 'Phone verification codes can be delivered.'
            : 'Phone verification is required but no real SMS / WhatsApp provider is active: customers cannot get a code.'
          : 'Phone verification is turned off: phones are stored unverified and get no paid messages.',
        settings.require_phone_verification
          ? anyReal
            ? 'يمكن إيصال رموز التحقق من الهاتف.'
            : 'التحقق من الهاتف مطلوب لكن لا يوجد مزوّد SMS/واتساب حقيقي مفعّل: لن يصل الرمز للعميل.'
          : 'التحقق من الهاتف متوقف: تُحفظ الأرقام دون تحقق ولا تُرسل لها رسائل مدفوعة.',
      ),
      item(
        'email_consent',
        'info',
        false,
        'E-mail consent is only recorded (not verified, no e-mail sender exists).',
        'موافقة البريد الإلكتروني تُسجَّل فقط (بدون تحقق ولا مرسل بريد).',
      ),
    );

    /* ------------------------------- wallet ------------------------------- */
    const wallet: CheckItem[] = [];
    const failing = (r: WalletReadiness): number =>
      r.items.filter((i) => i.status === 'fail' && i.blocking).length;

    wallet.push(
      item(
        'apple',
        apple.ready ? 'pass' : 'warn',
        false,
        apple.ready
          ? 'Apple Wallet is ready.'
          : `Apple Wallet is not ready (${failing(apple)} blocking item(s)): GET /marketing/geo/wallet/readiness.`,
        apple.ready
          ? 'محفظة Apple جاهزة.'
          : `محفظة Apple غير جاهزة (${failing(apple)} بند معطّل): GET /marketing/geo/wallet/readiness.`,
      ),
      item(
        'google',
        google.ready ? 'pass' : 'warn',
        false,
        google.ready
          ? 'Google Wallet is ready.'
          : `Google Wallet is not ready (${failing(google)} blocking item(s)): GET /marketing/geo/wallet/readiness.`,
        google.ready
          ? 'محفظة Google جاهزة.'
          : `محفظة Google غير جاهزة (${failing(google)} بند معطّل): GET /marketing/geo/wallet/readiness.`,
      ),
    );

    const anyWallet = apple.ready || google.ready;

    wallet.push(
      item(
        'wallet_any',
        anyWallet ? 'pass' : settings.wallet_mock_enabled ? 'warn' : 'fail',
        !anyWallet && !settings.wallet_mock_enabled,
        anyWallet
          ? 'At least one real wallet can issue passes.'
          : settings.wallet_mock_enabled
            ? 'Only the MOCK wallet is on: the pass files are unsigned and phones reject them (testing only).'
            : 'No wallet is ready: customers cannot download a pass.',
        anyWallet
          ? 'محفظة واحدة حقيقية على الأقل تستطيع إصدار البطاقات.'
          : settings.wallet_mock_enabled
            ? 'المحفظة التجريبية فقط مفعّلة: ملفات البطاقات غير موقّعة وترفضها الهواتف (للاختبار فقط).'
            : 'لا توجد محفظة جاهزة: لا يستطيع العميل تنزيل بطاقة.',
      ),
    );

    /* -------------------------------- flow -------------------------------- */
    const flow: CheckItem[] = [];
    const subscriptionBlockers = [...feature, ...env, ...msg].filter(
      (i) => i.status === 'fail' && i.blocking,
    );

    flow.push(
      item(
        'qr_landing',
        subscriptionBlockers.length === 0 ? 'pass' : 'fail',
        true,
        subscriptionBlockers.length === 0
          ? 'QR landing flow is complete: GET /public/qr/s/:session/geo -> (phone/request, phone/verify) -> geo/subscribe -> downloads.'
          : `QR landing flow is blocked by: ${subscriptionBlockers.map((b) => b.key).join(', ')}.`,
        subscriptionBlockers.length === 0
          ? 'مسار صفحة QR مكتمل: عرض الصفحة ثم رمز التحقق ثم الاشتراك ثم روابط التنزيل.'
          : `مسار صفحة QR معطّل بسبب: ${subscriptionBlockers.map((b) => b.key).join('، ')}.`,
      ),
      item(
        'device_side_location',
        'info',
        false,
        'Lock-screen relevance of a pass is decided by the phone. The server only learns a location from POST /public/geo/ping.',
        'ظهور البطاقة على شاشة القفل يقرره الهاتف نفسه. الخادم لا يعرف الموقع إلا من POST /public/geo/ping.',
      ),
    );

    const groups: ReadinessGroup[] = [
      {
        key: 'feature',
        title_en: 'Feature, branches and offers',
        title_ar: 'الميزة والفروع والعروض',
        items: feature,
      },
      {
        key: 'environment',
        title_en: 'Server settings',
        title_ar: 'إعدادات الخادم',
        items: env,
      },
      {
        key: 'messaging',
        title_en: 'SMS and WhatsApp',
        title_ar: 'الرسائل النصية وواتساب',
        items: msg,
      },
      {
        key: 'wallet',
        title_en: 'Apple and Google Wallet',
        title_ar: 'محفظة Apple وGoogle',
        items: wallet,
      },
      {
        key: 'flow',
        title_en: 'QR scan flow',
        title_ar: 'مسار مسح QR',
        items: flow,
      },
    ];
    const all = groups.flatMap((g) => g.items);
    const counts = {
      pass: all.filter((i) => i.status === 'pass').length,
      warn: all.filter((i) => i.status === 'warn').length,
      fail: all.filter((i) => i.status === 'fail').length,
    };
    const blockers = all.filter((i) => i.status === 'fail' && i.blocking);
    const readyForSubscription = subscriptionBlockers.length === 0;
    const readyForWallet = anyWallet;
    const ready =
      readyForSubscription && readyForWallet && blockers.length === 0;

    return {
      generated_at: new Date().toISOString(),
      ready,
      level: ready
        ? counts.warn > 0
          ? 'ready_with_warnings'
          : 'ready'
        : 'not_ready',
      flags: {
        ready_for_subscription: readyForSubscription,
        ready_for_wallet_passes: readyForWallet,
        ready_for_paid_messages: anyReal,
      },
      counts,
      groups,
      next_steps: blockers.map((b) => ({
        key: b.key,
        message_en: b.message_en,
        message_ar: b.message_ar,
      })),
      explanation: EXPLANATION,
      wallet: { apple, google },
    };
  }
}
