import { Injectable } from '@nestjs/common';

import type { QrSettingsRow } from '../qr.types';

import {
  ConnectorCardProvider,
  DisabledCardProvider,
  MockCardProvider,
} from './kiosk-card-providers';
import type { KioskCardProvider } from './kiosk-card.types';

/* picks the card terminal provider of a branch (qr_settings.kiosk_card_provider) */
@Injectable()
export class KioskCardService {
  constructor(
    private readonly disabled: DisabledCardProvider,
    private readonly mock: MockCardProvider,
    private readonly connector: ConnectorCardProvider,
  ) {}

  provider(settings: QrSettingsRow): KioskCardProvider {
    if (settings.kiosk_card_provider === 'mock') return this.mock;
    if (settings.kiosk_card_provider === 'connector') return this.connector;

    return this.disabled;
  }

  isAvailable(settings: QrSettingsRow): Promise<boolean> {
    return this.provider(settings).isAvailable(settings);
  }
}
