import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../../database/database.module';
import { InstanceLimitsRepository } from './instance-limits.repository';

@Module({
  imports: [DatabaseModule],
  providers: [InstanceLimitsRepository],
  exports: [InstanceLimitsRepository],
})
export class EntitlementsModule {}
