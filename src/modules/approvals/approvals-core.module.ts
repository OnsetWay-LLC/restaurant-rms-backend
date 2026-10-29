import { Module } from '@nestjs/common';

import { DatabaseModule } from '../../database/database.module';

import { ApprovalsRepository } from './approvals.repository';
import { ApprovalsService } from './approvals.service';

/*
 * APR — the policy / signature engine, used by vouchers, transfers and
 * stock counts (no controllers here, so those modules can import it).
 */
@Module({
  imports: [DatabaseModule],

  providers: [ApprovalsService, ApprovalsRepository],

  exports: [ApprovalsService],
})
export class ApprovalsCoreModule {}
