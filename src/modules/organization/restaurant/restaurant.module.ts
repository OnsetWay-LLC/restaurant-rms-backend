import { forwardRef, Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { RestaurantController } from './restaurant.controller';
import { RestaurantRepository } from './restaurant.repository';
import { RestaurantService } from './restaurant.service';

@Module({
  imports: [DatabaseModule, forwardRef(() => AuthModule)],

  controllers: [RestaurantController],

  providers: [RestaurantService, RestaurantRepository],

  exports: [RestaurantService],
})
export class RestaurantModule {}
