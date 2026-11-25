import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AuthModule } from '../../auth/auth.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { DatabaseModule } from '../../database/database.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { ReportBridgeService } from './bridge/report-bridge.service';
import { ReportCoverageController } from './bridge/report-coverage.controller';
import { ReportEngineService } from './catalog/report-engine.service';
import { RoleMatrixService } from './catalog/role-matrix.service';
import { CertifiedReportsService } from './certified-reports.service';
import { CustomReportsService } from './output/custom-reports.service';
import { DocumentSourceService } from './output/document-source.service';
import { ReportOutputController } from './output/report-output.controller';
import { ReportOutputService } from './output/report-output.service';
import { BrandingService } from './print/branding.service';
import { REPORT_PDF_ENGINE } from './print/pdf-engine';
import { createAutoPdfEngine } from './print/pdf-engines';
import { ReportPrintService } from './print/report-print.service';
import { ReportsEngineController } from './reports-engine.controller';
import { ReportsRegistryController } from './reports-registry.controller';
import { ReportsVerifyController } from './reports-verify.controller';

/*
 * Certified-report registry: template (header / footer / phrase), issued
 * reports with a verification code (QR payload) and a public verify route.
 * AuditLogService comes from the global SystemToolsModule.
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [
    ReportsRegistryController,
    ReportsVerifyController,
    ReportsEngineController,
    ReportOutputController,
    ReportCoverageController,
  ],
  providers: [
    CertifiedReportsService,
    JwtAuthGuard,
    PermissionGuard,
    BrandingService,
    ReportPrintService,
    ReportEngineService,
    RoleMatrixService,
    CustomReportsService,
    DocumentSourceService,
    ReportBridgeService,
    ReportOutputService,
    {
      provide: REPORT_PDF_ENGINE,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        createAutoPdfEngine(
          config.get<string>('REPORT_PDF_ENGINE'),
          config.get<string>('CHROMIUM_PATH'),
        ),
    },
  ],
  exports: [
    CertifiedReportsService,
    ReportPrintService,
    BrandingService,
    ReportOutputService,
    CustomReportsService,
  ],
})
export class ReportsRegistryModule {}
