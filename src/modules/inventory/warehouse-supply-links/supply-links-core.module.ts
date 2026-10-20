import { Module } from '@nestjs/common';

import { DatabaseModule } from '../../../database/database.module';

import { SupplyLinksPolicyService } from './supply-links-policy.service';

/*
 * Supply link rules shared by warehouses, transfers, stock movements
 * and vouchers. Depends on the database only (no module cycles).
 */
@Module({
  imports: [DatabaseModule],
  providers: [SupplyLinksPolicyService],
  exports: [SupplyLinksPolicyService],
})
export class SupplyLinksCoreModule {}
