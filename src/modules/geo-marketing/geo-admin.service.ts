import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CustomersService } from '../crm/customers/customers.service';
import { MessageProviderRegistry } from '../marketing/providers/provider-registry.service';

import type { TestSendDto } from './dto/geo.dto';
import { GeoConsentService } from './geo-consent.service';
import { GeoDeliveryService } from './geo-delivery.service';
import { GeoMessagingService } from './geo-messaging.service';
import { GeoSettingsService } from './geo-settings.service';
import { GEO_PURPOSES } from './geo.constants';
import { ADAPTER_CATALOG } from './providers/message-adapters';

/* the staff-side helpers that are not settings, offers or reports */
@Injectable()
export class GeoAdminService {
  constructor(
    private readonly delivery: GeoDeliveryService,
    private readonly registry: MessageProviderRegistry,
    private readonly customers: CustomersService,
    private readonly consent: GeoConsentService,
    private readonly settings: GeoSettingsService,
    private readonly messaging: GeoMessagingService,
  ) {}

  /* which adapters exist, what to paste where, and what is active now */
  async providers() {
    return {
      adapters: ADAPTER_CATALOG,
      registered_codes: this.registry.codes(),
      active: await this.delivery.status(),
      note: 'Create the provider row with POST /marketing/providers (credentials as a JSON string), then POST /marketing/providers/:id/activate.',
    };
  }

  /* one message to a number the admin types (no consent needed: it is a test of the staff member's own phone) */
  async testSend(dto: TestSendDto, user: AuthenticatedUserContext) {
    const phone = await this.customers.parsePhone(dto.to);
    const name = await this.settings.restaurantName();
    const text =
      dto.text ??
      `Test message from ${name}. If you received this, the ${dto.channel} provider works.`;
    const outcome = await this.delivery.sendText(
      dto.channel,
      phone,
      text,
      null,
    );

    await this.messaging.logTest(
      dto.channel,
      outcome.provider_code,
      phone,
      outcome,
      user.claims.sub,
    );

    if (outcome.auth_error) {
      throw new UnprocessableEntityException({
        code: 'GEO_PROVIDER_AUTH',
        message: 'The provider rejected the credentials.',
        outcome,
      });
    }

    return { requested_by: user.claims.sub, outcome };
  }

  async withdrawSubscriber(id: string, reason: string) {
    const sub = await this.consent.bySubscriberId(id);

    await this.consent.withdrawPurposes(
      sub,
      GEO_PURPOSES.filter((p) => p !== 'data_processing'),
      'staff',
      null,
      null,
      reason,
    );

    return this.consent.adminGet(id);
  }

  async eraseSubscriber(id: string) {
    await this.consent.erase(id, 'staff');

    return { erased: true };
  }
}
