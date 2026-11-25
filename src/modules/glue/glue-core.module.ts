import { Global, Module } from '@nestjs/common';

import { DatabaseModule } from '../../database/database.module';
import { DocumentNumberingModule } from '../document-numbering/document-numbering.module';

import { ActivationGuardService } from './activation-guard.service';
import { GlueSettingsService } from './glue-settings.service';
import { NumberingGlueService } from './numbering-glue.service';
import { PosGuardsService } from './pos-guards.service';

/*
 * Z1_GLUE core: the three small services every wired module injects
 * (settings, central numbering door, activation guard). Global, so the
 * modules do not have to import it. Depends only on the database and the
 * numbering module, so it can never form an import cycle.
 */
@Global()
@Module({
  imports: [DatabaseModule, DocumentNumberingModule],
  providers: [
    GlueSettingsService,
    NumberingGlueService,
    ActivationGuardService,
    PosGuardsService,
  ],
  exports: [
    GlueSettingsService,
    NumberingGlueService,
    ActivationGuardService,
    PosGuardsService,
  ],
})
export class GlueCoreModule {}
