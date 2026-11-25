import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { GeoController } from './geo.controller';
import { GeoService } from './geo.service';

/*
 * N8_MISC / GEO - country packs (JO, SA, EG, AE, KW, BH, QA, OM) and the
 * global payment provider registry. Add GeoModule to AppModule (one line).
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [GeoController],
  providers: [GeoService],
  exports: [GeoService],
})
export class GeoModule {}
