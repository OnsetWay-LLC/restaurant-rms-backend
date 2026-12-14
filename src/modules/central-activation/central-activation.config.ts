import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type ActivationMode = 'local' | 'central';

/*
 * Central Activation settings, all from the environment:
 *
 *   ACTIVATION_MODE          local (default) | central
 *   ACTIVATION_PRODUCT_CODE  default RESTAURANT
 *   ACTIVATION_CENTRAL_URL   e.g. https://activation.example.com/api/internal/v1
 *   ACTIVATION_IN_KEY_ID / ACTIVATION_IN_SECRET    Central -> RMS (we verify)
 *   ACTIVATION_OUT_KEY_ID / ACTIVATION_OUT_SECRET  RMS -> Central (we sign)
 *   ACTIVATION_PORTAL_URL / ACTIVATION_ADMIN_URL  shown by GET /mode
 *   ACTIVATION_TENANT_CODE_START  first tenant code number (default 500001)
 *   ACTIVATION_DEFAULT_COUNTRY / ACTIVATION_DEFAULT_TIMEZONE  head office defaults
 *                            (JO / Asia/Amman)
 *   ACTIVATION_PUBLIC_KEYS   optional JSON {"<kid>": "<base64url x>"}: pinned
 *                            Ed25519 public keys, used before asking Central
 *
 * local = the integration is off and the system behaves exactly as before.
 */
@Injectable()
export class CentralActivationConfig {
  constructor(private readonly config: ConfigService) {}

  get mode(): ActivationMode {
    const raw = this.read('ACTIVATION_MODE').toLowerCase();

    return raw === 'central' ? 'central' : 'local';
  }

  get enabled(): boolean {
    return this.mode === 'central';
  }

  get defaultCountry(): string {
    const v = this.read('ACTIVATION_DEFAULT_COUNTRY').toUpperCase();

    return v.length === 2 ? v : 'JO';
  }

  get defaultTimezone(): string {
    return this.read('ACTIVATION_DEFAULT_TIMEZONE') || 'Asia/Amman';
  }

  get productCode(): string {
    return (this.read('ACTIVATION_PRODUCT_CODE') || 'RESTAURANT').toUpperCase();
  }

  get centralUrl(): string {
    return this.read('ACTIVATION_CENTRAL_URL').replace(/\/+$/, '');
  }

  get inKeyId(): string {
    return this.read('ACTIVATION_IN_KEY_ID');
  }

  get inSecret(): string {
    return this.read('ACTIVATION_IN_SECRET');
  }

  get outKeyId(): string {
    return this.read('ACTIVATION_OUT_KEY_ID');
  }

  get outSecret(): string {
    return this.read('ACTIVATION_OUT_SECRET');
  }

  get publicKeysRaw(): string {
    return this.read('ACTIVATION_PUBLIC_KEYS');
  }

  get portalUrl(): string | null {
    return this.read('ACTIVATION_PORTAL_URL') || null;
  }

  get adminUrl(): string | null {
    return this.read('ACTIVATION_ADMIN_URL') || null;
  }

  /* Next tenant code: RST-<6 digits>. One tenant per install. */
  get tenantCode(): string {
    const start = Number(this.read('ACTIVATION_TENANT_CODE_START')) || 500001;

    return `RST-${String(start).padStart(6, '0')}`;
  }

  /* Outbound calls to Central are possible only with url + OUT keys. */
  get outboundReady(): boolean {
    return Boolean(
      this.centralUrl && this.outKeyId && this.outSecret && this.enabled,
    );
  }

  private read(name: string): string {
    return (this.config.get<string>(name) ?? '').trim();
  }
}
