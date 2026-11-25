import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { DocumentNumberingController } from './document-numbering.controller';
import { DocumentNumberingService } from './document-numbering.service';

/* R2_REPORT_COVERAGE: numbering settings + the number generator other modules import */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [DocumentNumberingController],
  providers: [DocumentNumberingService],
  exports: [DocumentNumberingService],
})
export class DocumentNumberingModule {}
