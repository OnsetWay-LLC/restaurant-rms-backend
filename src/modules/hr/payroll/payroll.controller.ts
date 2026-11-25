import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CreatePayrollRunDto } from './dto/create-payroll-run.dto';
import { CreateSsRateDto } from './dto/create-ss-rate.dto';
import { EndOfServiceQueryDto } from './dto/end-of-service-query.dto';
import { LinesQueryDto } from './dto/lines-query.dto';
import { ListPayrollQueryDto } from './dto/list-payroll-query.dto';
import { PayslipsQueryDto } from './dto/payslips-query.dto';
import { PayrollReasonDto } from './dto/reason.dto';
import { UpdatePayrollSettingsDto } from './dto/update-payroll-settings.dto';

import { EndOfServiceService } from './end-of-service.service';
import { PayrollConfigService } from './payroll-config.service';
import { PayrollService } from './payroll.service';
import type {
  EndOfServiceResult,
  PayrollLineView,
  PayrollRun,
  PayrollSettings,
  PayrollSkippedEmployee,
  SocialSecurityRate,
} from './payroll.types';

/*
 * Phase 5 — payroll (FR-HRM-011 / 015 – 018 / 020).
 */
@Controller()
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PayrollController {
  constructor(
    private readonly configService: PayrollConfigService,
    private readonly payrollService: PayrollService,
    private readonly endOfServiceService: EndOfServiceService,
  ) {}

  /* ------------------------------ end of service ------------------ */

  /*
   * FR-HRM-014 — gratuity calculation (no settlement document).
   */
  @Get('hr/employees/:id/end-of-service')
  @RequirePermission('hr.payroll.view', { scope: 'any' })
  endOfService(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: EndOfServiceQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<EndOfServiceResult> {
    return this.endOfServiceService.calculate(id, query.as_of, scope);
  }

  /* ------------------------------ config -------------------------- */

  @Get('hr/payroll-settings')
  @RequirePermission('hr.payroll.view', { scope: 'any' })
  getSettings(): Promise<PayrollSettings> {
    return this.configService.getSettings();
  }

  @Put('hr/payroll-settings')
  @RequirePermission('hr.payroll_settings.configure', { scope: 'tenant' })
  updateSettings(
    @Body() dto: UpdatePayrollSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PayrollSettings> {
    return this.configService.updateSettings(dto, user.claims.sub);
  }

  @Get('hr/social-security-rates')
  @RequirePermission('hr.payroll.view', { scope: 'any' })
  getRates(): Promise<{
    current: SocialSecurityRate | null;
    history: SocialSecurityRate[];
  }> {
    return this.configService.getRates();
  }

  @Post('hr/social-security-rates')
  @RequirePermission('hr.statutory_config.configure', { scope: 'tenant' })
  addRate(
    @Body() dto: CreateSsRateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<SocialSecurityRate> {
    return this.configService.addRate(dto, user.claims.sub);
  }

  /* ------------------------------ runs ---------------------------- */

  @Post('hr/payroll-runs')
  @RequirePermission('hr.payroll.create', { scope: 'any' })
  create(
    @Body() dto: CreatePayrollRunDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PayrollRun> {
    return this.payrollService.create(dto, user.claims.sub, scope);
  }

  @Get('hr/payroll-runs')
  @RequirePermission('hr.payroll.view', { scope: 'any' })
  list(@Query() query: ListPayrollQueryDto): Promise<PayrollRun[]> {
    return this.payrollService.listRuns(query.year, query.status);
  }

  @Get('hr/payroll-runs/:id')
  @RequirePermission('hr.payroll.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<PayrollRun> {
    return this.payrollService.getRun(id);
  }

  @Get('hr/payroll-runs/:id/lines')
  @RequirePermission('hr.payroll.view', { scope: 'any' })
  lines(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: LinesQueryDto,
  ): Promise<{
    items: PayrollLineView[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.payrollService.getLines(id, query);
  }

  @Post('hr/payroll-runs/:id/actions/calculate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.payroll.calculate', { scope: 'any' })
  calculate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{
    run: PayrollRun;
    lines_calculated: number;
    warnings: { employee_id: string; employee_code: string; code: string }[];
    skipped: PayrollSkippedEmployee[];
  }> {
    return this.payrollService.calculate(id, user.claims.sub);
  }

  @Post('hr/payroll-runs/:id/actions/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.payroll.calculate', { scope: 'any' })
  submit(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PayrollRun> {
    return this.payrollService.submit(id, user.claims.sub);
  }

  @Post('hr/payroll-runs/:id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.payroll.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PayrollRun> {
    return this.payrollService.approve(id, user.claims.sub);
  }

  @Post('hr/payroll-runs/:id/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.payroll.approve', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PayrollReasonDto,
  ): Promise<PayrollRun> {
    return this.payrollService.reject(id, dto.reason);
  }

  @Post('hr/payroll-runs/:id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.payroll.create', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PayrollRun> {
    return this.payrollService.cancel(id, user.claims.sub);
  }

  /*
   * CSV download (UTF-8 with BOM so Excel shows Arabic names).
   * Employees without IBAN are returned in the X-Payroll-Exceptions header count.
   */
  @Get('hr/payroll-runs/:id/bank-file')
  @RequirePermission('hr.bank_transfer.create', { scope: 'any' })
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async bankFile(
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const file = await this.payrollService.bankFile(id);

    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${file.filename}"`,
    );
    res.setHeader('X-Payroll-Included', String(file.included));
    res.setHeader('X-Payroll-Total', file.total_amount);
    res.setHeader('X-Payroll-Exceptions', String(file.exceptions.length));
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Disposition, X-Payroll-Included, X-Payroll-Total, X-Payroll-Exceptions',
    );

    return file.csv;
  }

  @Get('hr/payroll-runs/:id/bank-file/summary')
  @RequirePermission('hr.bank_transfer.create', { scope: 'any' })
  async bankFileSummary(@Param('id', ParseUUIDPipe) id: string): Promise<{
    filename: string;
    included: number;
    total_amount: string;
    exceptions: {
      employee_id: string;
      employee_code: string;
      full_name: string;
      net_pay: string;
    }[];
  }> {
    const { filename, included, total_amount, exceptions } =
      await this.payrollService.bankFile(id);

    return { filename, included, total_amount, exceptions };
  }

  /* ------------------------------ self service -------------------- */

  @Get('hr/me/payslips')
  myPayslips(
    @Query() query: PayslipsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PayrollLineView[]> {
    return this.payrollService.myPayslips(
      user.claims.sub,
      query.year ?? new Date().getFullYear(),
    );
  }
}
