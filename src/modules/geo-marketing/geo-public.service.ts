import { Injectable, NotFoundException } from '@nestjs/common';

import { GeoConsentService } from './geo-consent.service';
import type { MyState, SubscribeContext } from './geo-consent.service';
import { GeoDeliveryService } from './geo-delivery.service';
import { GeoOffersService } from './geo-offers.service';
import { GeoSettingsService } from './geo-settings.service';
import { GeoWalletService } from './geo-wallet.service';
import type { WalletLinks } from './geo-wallet.service';
import type { SubscribeDto } from './dto/geo.dto';
import { API_PREFIX } from './geo.constants';
import type { ActiveFence, PublicOffer, SubscriberRow } from './geo.types';

export interface BranchPage {
  enabled: boolean;
  branch: {
    code: string;
    name: string;
    latitude: number;
    longitude: number;
    radius_m: number;
    phone: string | null;
    address: string | null;
    website: string | null;
  };
  offer: PublicOffer | null;
  consent_texts: {
    purpose: string;
    version: number;
    text_ar: string;
    text_en: string;
  }[];
  phone_verification_required: boolean;
  vcard_url: string;
  subscription: MyState | null;
  /* additive: what the page can offer right now, so it can hide dead buttons */
  capabilities: {
    wallet: { apple: 'real' | 'mock' | null; google: 'real' | 'mock' | null };
    /* false = no real SMS / WhatsApp provider is active, so a verification code is NOT delivered to the phone */
    otp_deliverable: boolean;
  };
}

export interface SubscribeResponse {
  subscriber_id: string;
  device_token: string | null;
  phone_verified: boolean;
  customer_linked: boolean;
  consents: MyState['consents'];
  downloads: WalletLinks;
}

/* what the public pages (QR page, branch page, PWA) need, in one place */
@Injectable()
export class GeoPublicService {
  constructor(
    private readonly settings: GeoSettingsService,
    private readonly offers: GeoOffersService,
    private readonly consent: GeoConsentService,
    private readonly wallet: GeoWalletService,
    private readonly delivery: GeoDeliveryService,
  ) {}

  async fenceByCode(code: string): Promise<ActiveFence> {
    const fence = await this.settings.activeFenceByCode(code);

    if (!fence) {
      throw new NotFoundException({
        code: 'GEO_BRANCH_NOT_FOUND',
        message: 'Offers are not available at this branch.',
      });
    }

    return fence;
  }

  async fenceById(branchId: string): Promise<ActiveFence> {
    const fence = await this.settings.activeFenceById(branchId);

    if (!fence) {
      throw new NotFoundException({
        code: 'GEO_BRANCH_NOT_FOUND',
        message: 'Offers are not available at this branch.',
      });
    }

    return fence;
  }

  async texts() {
    const rows = await this.settings.currentTexts();

    return rows.map((t) => ({
      purpose: t.purpose,
      version: t.version,
      text_ar: t.text_ar,
      text_en: t.text_en,
    }));
  }

  async branchPage(
    fence: ActiveFence,
    sub: SubscriberRow | null,
    locale: 'ar' | 'en',
  ): Promise<BranchPage> {
    const settings = await this.settings.get();
    const tz = await this.settings.timezone();
    const list = await this.offers.eligible(
      fence.branch_id,
      new Date(),
      tz,
      null,
      fence.radius_m,
    );

    return {
      enabled: settings.enabled,
      branch: {
        code: fence.code,
        name: fence.name,
        latitude: fence.latitude,
        longitude: fence.longitude,
        radius_m: fence.radius_m,
        phone: fence.phone,
        address: fence.address,
        website: fence.website,
      },
      offer: list[0] ? this.offers.toPublic(list[0], locale) : null,
      consent_texts: await this.texts(),
      phone_verification_required: settings.require_phone_verification,
      vcard_url: `${API_PREFIX}/public/geo/branches/${encodeURIComponent(fence.code)}/contact.vcf`,
      subscription: sub ? await this.consent.myState(sub) : null,
      capabilities: await this.capabilities(settings.wallet_mock_enabled),
    };
  }

  private async capabilities(
    allowMock: boolean,
  ): Promise<BranchPage['capabilities']> {
    const apple = await this.wallet.appleProvider(allowMock);
    const google = await this.wallet.googleProvider(allowMock);
    const providers = await this.delivery.status();

    return {
      wallet: {
        apple: apple ? apple.mode : null,
        google: google ? google.mode : null,
      },
      otp_deliverable: providers.some((p) => p.ready),
    };
  }

  async subscribe(
    dto: SubscribeDto,
    ctx: SubscribeContext,
    fence: ActiveFence,
  ): Promise<SubscribeResponse> {
    const result = await this.consent.subscribe(dto, ctx);
    const sub = await this.consent.bySubscriberId(result.subscriber_id);

    return {
      subscriber_id: result.subscriber_id,
      device_token: result.device_token,
      phone_verified: result.phone_verified,
      customer_linked: result.customer_linked,
      consents: result.consents,
      downloads: await this.wallet.links(sub, fence, null),
    };
  }
}
