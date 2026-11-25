import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { OrderEventsService } from '../pos/orders/order-events.service';

import {
  EinvoiceAdapterRegistry,
  EIN_ADAPTERS,
} from './adapters/adapter-registry.service';
import { COUNTRY_PROFILES } from './adapters/country-profiles';
import { EtaAdapter } from './adapters/egypt/eta.adapter';
import { JofotaraAdapter } from './adapters/jordan/jofotara.adapter';
import { PlannedAdapter } from './adapters/planned-adapter';
import { EinSaActionsController } from './adapters/saudi/sa-actions.controller';
import { SaOnboardingService } from './adapters/saudi/sa-onboarding.service';
import { ZatcaAdapter } from './adapters/saudi/zatca.adapter';
import { EIN_HTTP_CLIENT, FetchHttpClient } from './common/http-client';
import { EinDocumentsService } from './documents/ein-documents.service';
import { EinMapperService } from './documents/ein-mapper.service';
import { EinArchiveJobsService } from './archive/ein-archive-jobs.service';
import { EinArchiveService } from './archive/ein-archive.service';
import { EinvoiceSalGateway } from './einvoice-sal.gateway';
import { EinvoiceService } from './einvoice.service';
import {
  EinCreditNoteController,
  EinQrController,
} from './einvoicing-qr.controller';
import {
  EinDocumentsController,
  EinReportsController,
  EinSettingsController,
} from './einvoicing.controllers';
import {
  EinArchiveController,
  EinPolicyController,
  EinRejectionController,
} from './einvoicing-wave.controllers';
import { EinJobsService } from './jobs/ein-jobs.service';
import { EinPolicyService } from './policy/ein-policy.service';
import { EinRejectionService } from './rejection/ein-rejection.service';
import { EinSettingsService } from './settings/ein-settings.service';

/*
 * EIN - e-invoicing: one neutral core + one adapter per country.
 *
 * To add a country: write the adapter class (see NOTES.md), add it to the
 * providers and to the list returned by the EIN_ADAPTERS factory below, and
 * remove the country from COUNTRY_PROFILES (adapters/country-profiles.ts) so
 * its interface_ready stub is no longer created.
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [
    EinSettingsController,
    EinDocumentsController,
    EinReportsController,
    EinQrController,
    EinCreditNoteController,
    EinSaActionsController,
    EinPolicyController,
    EinRejectionController,
    EinArchiveController,
  ],
  providers: [
    { provide: EIN_HTTP_CLIENT, useClass: FetchHttpClient },
    JofotaraAdapter,
    ZatcaAdapter,
    EtaAdapter,
    SaOnboardingService,
    {
      provide: EIN_ADAPTERS,
      useFactory: (
        jordan: JofotaraAdapter,
        saudi: ZatcaAdapter,
        egypt: EtaAdapter,
      ) => [
        jordan,
        saudi,
        egypt,
        ...COUNTRY_PROFILES.map((profile) => new PlannedAdapter(profile)),
      ],
      inject: [JofotaraAdapter, ZatcaAdapter, EtaAdapter],
    },
    EinvoiceAdapterRegistry,
    EinSettingsService,
    EinMapperService,
    EinvoiceService,
    /* stateless; the POS order trail (hash chain) gets the 'einvoice_qr_final' line */
    OrderEventsService,
    EinDocumentsService,
    EinJobsService,
    EinvoiceSalGateway,
    EinPolicyService,
    EinRejectionService,
    EinArchiveService,
    EinArchiveJobsService,
  ],
  exports: [EinvoiceService, EinvoiceSalGateway, EinvoiceAdapterRegistry],
})
export class EinvoicingModule {}
