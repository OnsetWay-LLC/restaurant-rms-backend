import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { DocumentsController } from './documents.controller';
import { DocumentsRepository } from './documents.repository';
import { DocumentsService } from './documents.service';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],

  controllers: [DocumentsController],

  providers: [DocumentsService, DocumentsRepository],
})
export class HrDocumentsModule {}
