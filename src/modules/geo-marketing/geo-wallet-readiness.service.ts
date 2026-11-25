import { createPublicKey, createVerify } from 'crypto';

import { Injectable } from '@nestjs/common';

import { passKeyIsStable } from './geo-pass-util';
import { GeoSettingsService } from './geo-settings.service';
import { GeoWalletAssetsService } from './geo-wallet-assets.service';
import { str } from './geo-util';
import { GeoWalletService } from './geo-wallet.service';
import { GoogleWalletApi } from './providers/google-wallet-api';
import {
  certPassTypeId,
  parseCertificate,
  parsePrivateKey,
} from './providers/pem-tools';
import {
  NO_PASS_IMAGES,
  OpensslApplePassProvider,
  SignedGooglePassProvider,
  opensslVersion,
} from './providers/wallet-providers';
import type { PassInput } from './providers/wallet-providers';

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skip' | 'info';

export interface CheckItem {
  key: string;
  status: CheckStatus;
  /* a failing blocking item means "do not go live" */
  blocking: boolean;
  message_en: string;
  message_ar: string;
  /* technical detail (never a secret) */
  detail: string | null;
}

export interface WalletReadiness {
  kind: 'apple' | 'google';
  enabled: boolean;
  ready: boolean;
  live_checked: boolean;
  checked_at: string;
  items: CheckItem[];
}

const SAMPLE_INPUT: PassInput = {
  serial: 'READINESSCHECK',
  class_key: 'readiness',
  org_name: 'Readiness',
  description: 'Readiness check',
  title: 'Readiness',
  body: 'Readiness check',
  code: 'READINESS',
  terms: 'Readiness check',
  branch_name: 'Readiness',
  latitude: 31.95,
  longitude: 35.91,
  radius_m: 200,
  valid_to: new Date(Date.now() + 86_400_000),
  brand_color: '#000000',
  text_color: '#FFFFFF',
  link_url: null,
  images: NO_PASS_IMAGES,
  logo_url: null,
  hero_url: null,
  voided: false,
  web_service_url: null,
  auth_token: null,
};

function cleanError(error: unknown): string {
  const text = error instanceof Error ? error.message : 'error';

  /* temp folder names and long openssl dumps are noise */
  return text.replace(/\/[^\s]*geo-pass-[A-Za-z0-9]+/g, '<tmp>').slice(0, 200);
}

/*
 * Per-item pass / fail checks for the Apple and Google wallet settings, so the
 * owner can verify the settings screens BEFORE a customer scans a QR code.
 * Nothing here changes data. The Apple sign test runs `openssl` on a sample
 * manifest; the Google live test (opt-in) exchanges the service account for a
 * token and lists classes of the issuer.
 */
@Injectable()
export class GeoWalletReadinessService {
  constructor(
    private readonly wallet: GeoWalletService,
    private readonly settings: GeoSettingsService,
    private readonly assets: GeoWalletAssetsService,
  ) {}

  private finish(
    kind: 'apple' | 'google',
    enabled: boolean,
    items: CheckItem[],
    live: boolean,
  ): WalletReadiness {
    return {
      kind,
      enabled,
      ready: enabled && !items.some((i) => i.status === 'fail' && i.blocking),
      live_checked: live,
      checked_at: new Date().toISOString(),
      items,
    };
  }

  /* ---------------------------------- Apple ---------------------------------- */

  async apple(): Promise<WalletReadiness> {
    const row = await this.wallet.configRow('apple');
    const secrets = this.wallet.secretsOf(row);
    const items: CheckItem[] = [];
    const add = (
      key: string,
      status: CheckStatus,
      blocking: boolean,
      en: string,
      ar: string,
      detail: string | null = null,
    ): void => {
      items.push({
        key,
        status,
        blocking,
        message_en: en,
        message_ar: ar,
        detail,
      });
    };

    add(
      'enabled',
      row.is_enabled ? 'pass' : 'fail',
      true,
      row.is_enabled
        ? 'Apple Wallet is switched on.'
        : 'Apple Wallet is switched off (is_enabled = false).',
      row.is_enabled
        ? 'محفظة Apple مفعّلة.'
        : 'محفظة Apple متوقفة (is_enabled = false).',
    );

    const passTypeId = str(row.settings.pass_type_id);
    const teamId = str(row.settings.team_id);

    add(
      'pass_type_id',
      passTypeId && /^pass\.[A-Za-z0-9.-]{2,90}$/.test(passTypeId)
        ? 'pass'
        : 'fail',
      true,
      passTypeId
        ? 'Pass Type ID format is valid.'
        : 'Pass Type ID is missing or malformed (pass.com.example.offers).',
      passTypeId
        ? 'صيغة معرّف نوع البطاقة صحيحة.'
        : 'معرّف نوع البطاقة Pass Type ID مفقود أو غير صحيح (مثل pass.com.example.offers).',
      passTypeId,
    );
    add(
      'team_id',
      teamId && /^[A-Z0-9]{10}$/.test(teamId) ? 'pass' : 'fail',
      true,
      teamId
        ? 'Team ID format is valid.'
        : 'Team ID is missing or malformed (10 capital letters/digits).',
      teamId
        ? 'صيغة معرّف الفريق صحيحة.'
        : 'معرّف الفريق Team ID مفقود أو غير صحيح (10 خانات).',
      teamId,
    );

    /* certificate */
    const certPem = str(secrets.certificate_pem);
    const cert = certPem ? parseCertificate(certPem) : null;

    if (!certPem) {
      add(
        'certificate',
        'fail',
        true,
        'The pass certificate is not uploaded.',
        'شهادة البطاقة غير مرفوعة.',
      );
    } else if (!cert) {
      add(
        'certificate',
        'fail',
        true,
        'The pass certificate cannot be read (needs PEM).',
        'تعذّرت قراءة شهادة البطاقة (يجب أن تكون PEM).',
      );
    } else {
      add(
        'certificate',
        'pass',
        true,
        'The pass certificate is readable.',
        'شهادة البطاقة قابلة للقراءة.',
        `fingerprint ${cert.fingerprint}`,
      );

      if (cert.days_left < 0) {
        add(
          'certificate_validity',
          'fail',
          true,
          `The certificate expired on ${cert.not_after.toISOString().slice(0, 10)}.`,
          `انتهت صلاحية الشهادة بتاريخ ${cert.not_after.toISOString().slice(0, 10)}.`,
        );
      } else if (cert.not_before.getTime() > Date.now()) {
        add(
          'certificate_validity',
          'fail',
          true,
          'The certificate is not valid yet (check the server clock).',
          'الشهادة غير سارية بعد (تحقق من ساعة الخادم).',
        );
      } else if (cert.days_left < 30) {
        add(
          'certificate_validity',
          'warn',
          false,
          `The certificate expires in ${cert.days_left} days: renew it.`,
          `تنتهي الشهادة بعد ${cert.days_left} يوماً: جدّدها.`,
          `expires ${cert.not_after.toISOString().slice(0, 10)}`,
        );
      } else {
        add(
          'certificate_validity',
          'pass',
          true,
          `The certificate is valid for ${cert.days_left} more days.`,
          `الشهادة سارية لمدة ${cert.days_left} يوماً.`,
          `expires ${cert.not_after.toISOString().slice(0, 10)}`,
        );
      }

      const certType = certPassTypeId(cert);

      if (!certType) {
        add(
          'pass_type_match',
          'warn',
          false,
          'The certificate does not name a Pass Type ID; cannot compare.',
          'الشهادة لا تحدد Pass Type ID؛ تعذّرت المقارنة.',
        );
      } else if (passTypeId && certType === passTypeId) {
        add(
          'pass_type_match',
          'pass',
          true,
          'The Pass Type ID matches the certificate.',
          'معرّف نوع البطاقة يطابق الشهادة.',
          certType,
        );
      } else {
        add(
          'pass_type_match',
          'fail',
          true,
          `The certificate is for ${certType}, but the setting is ${passTypeId ?? 'empty'}.`,
          `الشهادة صادرة لـ ${certType} بينما الإعداد ${passTypeId ?? 'فارغ'}.`,
        );
      }

      const certTeam = cert.subject.OU;

      if (certTeam && teamId) {
        add(
          'team_match',
          certTeam === teamId ? 'pass' : 'fail',
          true,
          certTeam === teamId
            ? 'The Team ID matches the certificate.'
            : `The certificate belongs to team ${certTeam}, not ${teamId}.`,
          certTeam === teamId
            ? 'معرّف الفريق يطابق الشهادة.'
            : `الشهادة تخص الفريق ${certTeam} وليس ${teamId}.`,
        );
      }
    }

    /* private key */
    const keyPem = str(secrets.private_key_pem);
    const parsedKey = keyPem
      ? parsePrivateKey(keyPem, str(secrets.key_passphrase))
      : null;

    if (!keyPem) {
      add(
        'private_key',
        'fail',
        true,
        'The private key is not uploaded.',
        'المفتاح الخاص غير مرفوع.',
      );
    } else if (!parsedKey || !parsedKey.ok) {
      const needsPass =
        parsedKey && !parsedKey.ok && parsedKey.reason === 'passphrase';

      add(
        'private_key',
        'fail',
        true,
        needsPass
          ? 'The private key is encrypted: the passphrase is missing or wrong.'
          : 'The private key cannot be read (needs PEM).',
        needsPass
          ? 'المفتاح الخاص مشفّر: كلمة المرور مفقودة أو خاطئة.'
          : 'تعذّرت قراءة المفتاح الخاص (يجب أن يكون PEM).',
      );
    } else {
      add(
        'private_key',
        'pass',
        true,
        'The private key is readable.',
        'المفتاح الخاص قابل للقراءة.',
        parsedKey.type,
      );

      if (cert) {
        const matches = cert.cert.checkPrivateKey(parsedKey.key);

        add(
          'key_matches_certificate',
          matches ? 'pass' : 'fail',
          true,
          matches
            ? 'The private key belongs to the certificate.'
            : 'The private key does NOT belong to the certificate.',
          matches
            ? 'المفتاح الخاص يطابق الشهادة.'
            : 'المفتاح الخاص لا يطابق الشهادة.',
        );
      }
    }

    /* WWDR */
    const wwdrPem = str(secrets.wwdr_pem);
    const wwdr = wwdrPem ? parseCertificate(wwdrPem) : null;

    if (!wwdrPem) {
      add(
        'wwdr',
        'fail',
        true,
        'The Apple WWDR intermediate certificate is not uploaded.',
        'شهادة Apple WWDR الوسيطة غير مرفوعة.',
      );
    } else if (!wwdr) {
      add(
        'wwdr',
        'fail',
        true,
        'The WWDR certificate cannot be read (needs PEM).',
        'تعذّرت قراءة شهادة WWDR (يجب أن تكون PEM).',
      );
    } else {
      add(
        'wwdr',
        'pass',
        true,
        'The WWDR certificate is readable.',
        'شهادة WWDR قابلة للقراءة.',
        wwdr.subject.CN ?? null,
      );

      if (wwdr.days_left < 0) {
        add(
          'wwdr_validity',
          'fail',
          true,
          `The WWDR certificate expired on ${wwdr.not_after.toISOString().slice(0, 10)}. Download the current one (G4) from Apple.`,
          `انتهت صلاحية شهادة WWDR بتاريخ ${wwdr.not_after.toISOString().slice(0, 10)}. حمّل الشهادة الحالية (G4) من Apple.`,
        );
      } else {
        add(
          'wwdr_validity',
          wwdr.days_left < 60 ? 'warn' : 'pass',
          false,
          `The WWDR certificate is valid for ${wwdr.days_left} more days.`,
          `شهادة WWDR سارية لمدة ${wwdr.days_left} يوماً.`,
        );
      }

      if (cert) {
        let issuedBy = false;

        try {
          issuedBy = cert.cert.checkIssued(wwdr.cert);
        } catch {
          issuedBy = false;
        }

        add(
          'wwdr_issuer',
          issuedBy ? 'pass' : 'warn',
          false,
          issuedBy
            ? 'The WWDR certificate is the issuer of the pass certificate.'
            : 'The WWDR certificate does not look like the issuer of the pass certificate (wrong generation?). iPhones may reject the pass.',
          issuedBy
            ? 'شهادة WWDR هي الجهة المصدرة لشهادة البطاقة.'
            : 'شهادة WWDR لا تبدو الجهة المصدرة لشهادة البطاقة (جيل خاطئ؟). قد يرفض الآيفون البطاقة.',
        );
      }
    }

    /* openssl + a real signature */
    const version = await opensslVersion();

    add(
      'openssl',
      version ? 'pass' : 'fail',
      true,
      version
        ? 'The openssl binary is available.'
        : 'The openssl binary was not found on the server PATH (needed to sign passes).',
      version
        ? 'برنامج openssl متوفر على الخادم.'
        : 'برنامج openssl غير موجود على الخادم (مطلوب لتوقيع البطاقات).',
      version,
    );

    const cfg = this.wallet.appleConfigOf(row);

    if (version && cfg && cert && parsedKey && parsedKey.ok) {
      const provider = new OpensslApplePassProvider(cfg);
      const manifest = Buffer.from(
        '{"pass.json":"0000000000000000000000000000000000000000"}',
        'utf8',
      );

      try {
        const signature = await provider.signManifest(manifest);
        const verified = await provider.verifyManifest(manifest, signature);

        add(
          'sign_test',
          'pass',
          true,
          'A sample manifest was signed.',
          'تم توقيع ملف تجريبي بنجاح.',
          `${signature.length} bytes`,
        );
        add(
          'signature_verify',
          verified ? 'pass' : 'warn',
          false,
          verified
            ? 'The signature verifies against the certificate.'
            : 'The signature could not be verified locally.',
          verified
            ? 'التوقيع صحيح بالنسبة للشهادة.'
            : 'تعذّر التحقق من التوقيع محلياً.',
        );
      } catch (error: unknown) {
        add(
          'sign_test',
          'fail',
          true,
          'Signing a sample manifest failed.',
          'فشل توقيع الملف التجريبي.',
          cleanError(error),
        );
      }
    } else {
      add(
        'sign_test',
        'skip',
        false,
        'Signing was not tested (fix the items above first).',
        'لم يُختبر التوقيع (أصلح البنود أعلاه أولاً).',
      );
    }

    /* environment and artwork */
    const settings = await this.settings.get();
    const base = settings.public_base_url;

    add(
      'web_service_url',
      base && base.startsWith('https://') ? 'pass' : 'warn',
      false,
      base && base.startsWith('https://')
        ? 'Passes can update themselves (https public_base_url is set).'
        : 'Without an https public_base_url the passes are issued WITHOUT the update web service: they will not refresh.',
      base && base.startsWith('https://')
        ? 'يمكن للبطاقات تحديث نفسها (public_base_url بصيغة https).'
        : 'بدون public_base_url بصيغة https تصدر البطاقات بدون خدمة التحديث: لن تتحدث.',
      base,
    );
    add(
      'pass_token_key',
      passKeyIsStable() ? 'pass' : 'warn',
      false,
      passKeyIsStable()
        ? 'MKT_SECRET_KEY is set: update tokens survive a restart.'
        : 'MKT_SECRET_KEY is not set: pass update tokens stop working after a server restart.',
      passKeyIsStable()
        ? 'MKT_SECRET_KEY مضبوط: رموز التحديث تبقى بعد إعادة التشغيل.'
        : 'MKT_SECRET_KEY غير مضبوط: تتوقف رموز تحديث البطاقات بعد إعادة تشغيل الخادم.',
    );

    const art = (await this.assets.list()).items;
    const missing = art
      .filter((a) => a.required && !a.uploaded)
      .map((a) => a.kind);

    add(
      'artwork',
      missing.length === 0 ? 'pass' : 'warn',
      false,
      missing.length === 0
        ? 'Logo and icon are uploaded.'
        : `Not uploaded: ${missing.join(', ')}. A plain colour block is used instead.`,
      missing.length === 0
        ? 'الشعار والأيقونة مرفوعان.'
        : `غير مرفوع: ${missing.join('، ')}. سيُستخدم لون سادة بدلاً منها.`,
    );

    return this.finish('apple', row.is_enabled, items, false);
  }

  /* ---------------------------------- Google ---------------------------------- */

  async google(live: boolean): Promise<WalletReadiness> {
    const row = await this.wallet.configRow('google');
    const secrets = this.wallet.secretsOf(row);
    const items: CheckItem[] = [];
    const add = (
      key: string,
      status: CheckStatus,
      blocking: boolean,
      en: string,
      ar: string,
      detail: string | null = null,
    ): void => {
      items.push({
        key,
        status,
        blocking,
        message_en: en,
        message_ar: ar,
        detail,
      });
    };

    add(
      'enabled',
      row.is_enabled ? 'pass' : 'fail',
      true,
      row.is_enabled
        ? 'Google Wallet is switched on.'
        : 'Google Wallet is switched off (is_enabled = false).',
      row.is_enabled
        ? 'محفظة Google مفعّلة.'
        : 'محفظة Google متوقفة (is_enabled = false).',
    );

    const issuer = str(row.settings.issuer_id);
    const email = str(row.settings.service_account_email);

    add(
      'issuer_id',
      issuer && /^[0-9]{10,25}$/.test(issuer) ? 'pass' : 'fail',
      true,
      issuer && /^[0-9]{10,25}$/.test(issuer)
        ? 'Issuer ID format is valid (digits).'
        : 'Issuer ID is missing or not numeric.',
      issuer && /^[0-9]{10,25}$/.test(issuer)
        ? 'صيغة Issuer ID صحيحة (أرقام).'
        : 'Issuer ID مفقود أو ليس رقمياً.',
      issuer,
    );
    add(
      'service_account_email',
      email &&
        /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.gserviceaccount\.com$/.test(email)
        ? 'pass'
        : 'fail',
      true,
      email
        ? 'Service account e-mail format is valid.'
        : 'Service account e-mail is missing or malformed.',
      email
        ? 'صيغة بريد حساب الخدمة صحيحة.'
        : 'بريد حساب الخدمة مفقود أو غير صحيح.',
      email,
    );

    const keyPem = str(secrets.private_key_pem);
    const parsedKey = keyPem ? parsePrivateKey(keyPem, null) : null;

    if (!keyPem) {
      add(
        'private_key',
        'fail',
        true,
        'The service account private key is not uploaded.',
        'مفتاح حساب الخدمة غير مرفوع.',
      );
    } else if (!parsedKey || !parsedKey.ok) {
      add(
        'private_key',
        'fail',
        true,
        'The private key cannot be read (needs PEM, copy private_key from the JSON file).',
        'تعذّرت قراءة المفتاح (يجب أن يكون PEM، انسخ private_key من ملف JSON).',
      );
    } else if (parsedKey.type !== 'rsa') {
      add(
        'private_key',
        'fail',
        true,
        'The key is not an RSA key.',
        'المفتاح ليس من نوع RSA.',
        parsedKey.type,
      );
    } else {
      add(
        'private_key',
        'pass',
        true,
        'The private key is a readable RSA key.',
        'المفتاح الخاص RSA وقابل للقراءة.',
      );

      const cfg = this.wallet.googleConfigOf(row);

      if (cfg) {
        try {
          const provider = new SignedGooglePassProvider(cfg, []);
          const { url } = await provider.saveUrl(SAMPLE_INPUT);
          const token = url.slice(url.lastIndexOf('/') + 1).split('.');
          const verifier = createVerify('RSA-SHA256');

          verifier.update(`${token[0]}.${token[1]}`);

          const ok =
            token.length === 3 &&
            verifier.verify(
              createPublicKey(parsedKey.key),
              Buffer.from(token[2], 'base64url'),
            );

          add(
            'jwt_sign_test',
            ok ? 'pass' : 'fail',
            true,
            ok
              ? 'A sample "Save to Google Wallet" JWT was signed and verified.'
              : 'The signed JWT does not verify with the key.',
            ok
              ? 'تم توقيع رمز JWT تجريبي والتحقق منه.'
              : 'رمز JWT الموقّع لا يمر التحقق بالمفتاح.',
          );
        } catch (error: unknown) {
          add(
            'jwt_sign_test',
            'fail',
            true,
            'Signing the sample JWT failed.',
            'فشل توقيع JWT التجريبي.',
            cleanError(error),
          );
        }
      } else {
        add(
          'jwt_sign_test',
          'skip',
          false,
          'The JWT was not tested (configuration incomplete).',
          'لم يُختبر JWT (الإعداد غير مكتمل).',
        );
      }
    }

    const origins = Array.isArray(row.settings.origins)
      ? (row.settings.origins as unknown[]).length
      : 0;

    add(
      'origins',
      origins > 0 ? 'pass' : 'info',
      false,
      origins > 0
        ? 'Allowed web origins are set.'
        : 'No web origins: fine for save links; add your site origin to use a Save button on a web page.',
      origins > 0
        ? 'مصادر الويب المسموحة مضبوطة.'
        : 'لا توجد مصادر ويب: يكفي لروابط الحفظ؛ أضف عنوان موقعك لاستخدام زر الحفظ داخل صفحة.',
    );

    const urls = await this.assets.urls();

    add(
      'artwork_urls',
      urls.logo_url ? 'pass' : 'warn',
      false,
      urls.logo_url
        ? 'The logo is reachable by Google (https public URL).'
        : 'No public https logo: upload the logo and set an https public_base_url, otherwise the pass has no logo.',
      urls.logo_url
        ? 'الشعار متاح لـ Google (رابط https عام).'
        : 'لا يوجد شعار عبر https: ارفع الشعار واضبط public_base_url بصيغة https وإلا ستظهر البطاقة بدون شعار.',
      urls.logo_url,
    );
    add(
      'review',
      'info',
      false,
      'Until Google approves the issuer account, passes are only shown to test users added in the Google Pay and Wallet console.',
      'إلى أن توافق Google على حساب الجهة المصدرة تظهر البطاقات لمستخدمي الاختبار فقط (من لوحة Google Pay & Wallet).',
    );

    /* optional live calls */
    const cfg = this.wallet.googleConfigOf(row);

    if (live && cfg && parsedKey && parsedKey.ok) {
      const api = new GoogleWalletApi(cfg);
      const token = await api.accessToken();

      if (!token.ok) {
        add(
          'live_token',
          'fail',
          true,
          `Google refused the service account (${token.error_code}).`,
          `رفضت Google حساب الخدمة (${token.error_code}).`,
          token.message,
        );
      } else {
        add(
          'live_token',
          'pass',
          true,
          'Google issued an access token for the service account.',
          'أصدرت Google رمز وصول لحساب الخدمة.',
        );

        const classes = await api.listClasses(cfg.issuer_id);

        if (classes.ok) {
          add(
            'live_issuer_access',
            'pass',
            true,
            'The service account can read the issuer.',
            'حساب الخدمة يستطيع الوصول إلى الجهة المصدرة.',
          );
        } else if (classes.status === 401 || classes.status === 403) {
          add(
            'live_issuer_access',
            'fail',
            true,
            'The service account has no access to this issuer: add it as a user in the Google Pay and Wallet console and enable the Wallet API.',
            'حساب الخدمة لا يملك صلاحية على هذه الجهة: أضفه كمستخدم في لوحة Google Pay & Wallet وفعّل Wallet API.',
            classes.error_code,
          );
        } else {
          add(
            'live_issuer_access',
            'fail',
            true,
            `Google answered ${classes.status} (${classes.error_code ?? 'error'}): check the Issuer ID.`,
            `ردّت Google برمز ${classes.status}: تحقق من Issuer ID.`,
            classes.message,
          );
        }
      }
    } else {
      add(
        'live_token',
        'skip',
        false,
        live
          ? 'Live test skipped (fix the items above first).'
          : 'Live test not run. Call with ?live=true to contact Google.',
        live
          ? 'تم تخطي الاختبار الحي (أصلح البنود أعلاه أولاً).'
          : 'لم يُنفّذ الاختبار الحي. أضف ?live=true للاتصال بـ Google.',
      );
    }

    return this.finish('google', row.is_enabled, items, live);
  }
}
