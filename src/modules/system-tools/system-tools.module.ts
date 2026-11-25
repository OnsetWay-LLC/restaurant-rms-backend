import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';

import { AuthModule } from '../../auth/auth.module';
import { PasswordService } from '../../auth/services/password.service';
import { DatabaseModule } from '../../database/database.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { AuditController } from './audit/audit.controller';
import { AuditInterceptor } from './audit/audit.interceptor';
import { AuditJobsService } from './audit/audit-jobs.service';
import { AuditLogService } from './audit/audit-log.service';
import { SysAuditService } from './audit/sys-audit.service';
import { BackupController } from './backup/backup.controller';
import { BackupJobsService } from './backup/backup-jobs.service';
import { BackupScheduleService } from './backup/backup-schedule.service';
import { BackupService } from './backup/backup.service';
import { RestoreApprovalService } from './backup/restore-approval.service';
import { BranchExportController } from './branch-export/branch-export.controller';
import { BranchExportService } from './branch-export/branch-export.service';
import {
  BackupScheduleController,
  DataIoController,
} from './data-io/data-io.controller';
import { DataIoCoverageController } from './data-io/data-io-coverage.controller';
import { DataIoService } from './data-io/data-io.service';
import { EntityEngineService } from './data-io/entity-engine.service';
import { ExportJobsService } from './data-io/export-jobs.service';
import { ExportController } from './export/export.controller';
import { ExportService } from './export/export.service';
import { ImportController } from './import/import.controller';
import { ImportService } from './import/import.service';

/*
 * System tools: Excel/CSV exports, imports, owner-only backup/restore and
 * the audit trail of those actions. The exporters and importers reach the
 * services of other modules through ModuleRef (strict: false), so no other
 * module had to export anything. SysAuditService is exported globally so
 * other modules can add audit rows with a single call.
 */
@Global()
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [
    ExportController,
    ImportController,
    BackupController,
    AuditController,
    DataIoController,
    DataIoCoverageController,
    BackupScheduleController,
    BranchExportController,
  ],
  providers: [
    SysAuditService,
    AuditLogService,
    AuditJobsService,
    RestoreApprovalService,
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
    ExportService,
    ImportService,
    BackupService,
    BackupJobsService,
    PasswordService,
    EntityEngineService,
    DataIoService,
    ExportJobsService,
    BackupScheduleService,
    BranchExportService,
  ],
  // Exports for the global audit: any module can write an audit row with one injected call.
  exports: [SysAuditService, AuditLogService],
})
export class SystemToolsModule {}
