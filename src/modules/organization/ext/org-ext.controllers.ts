import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { buildCsv } from '../../system-tools/common/csv-writer';

import { AccountRequestsService } from './account-requests/account-requests.service';
import type {
  AccountRequestPage,
  AccountRequestView,
} from './account-requests/account-requests.service';
import { TENANT_SCOPE } from './common/org.util';
import { CostCentersService } from './cost-centers/cost-centers.service';
import type {
  CostCenter,
  CostCenterNode,
} from './cost-centers/cost-centers.service';
import { DimensionReportService } from './dimensions/dimension-report.service';
import type { DimensionReport } from './dimensions/dimension-report.service';
import { DimensionReportQueryDto } from './dimensions/dimension-report.service';
import { DimensionsService } from './dimensions/dimensions.service';
import type {
  Dimension,
  DimensionTag,
  DimensionValue,
  DimensionWithValues,
} from './dimensions/dimensions.service';
import {
  ApproveAccountRequestDto,
  CreateAccountRequestDto,
  CreateCostCenterDto,
  CreateDimensionDto,
  CreateDimensionValueDto,
  CreateOverrideDto,
  CreatePolicyDto,
  DecideOverrideDto,
  ExtendOverrideDto,
  ListAccountRequestsQueryDto,
  ListCostCentersQueryDto,
  ListTagsQueryDto,
  PolicyAuditQueryDto,
  PolicyBranchQueryDto,
  PolicyTimelineQueryDto,
  RejectAccountRequestDto,
  RejectOverrideDto,
  SetDimensionTagsDto,
  UpdateCostCenterDto,
  UpdateDimensionDto,
  UpdateDimensionValueDto,
  UpdateOrgSettingsDto,
  UpdatePolicyDto,
} from './dto/org-ext.dto';
import { PoliciesService } from './policies/policies.service';
import type {
  OverrideView,
  PolicyAuditPage,
  PolicyVersionView,
  PolicyView,
  ResolvedPolicy,
} from './policies/policies.service';
import type { OrgAuditRow } from './common/org-audit.service';
import { OrgSettingsService } from './settings/org-settings.service';
import type { OrgSettings } from './settings/org-settings.service';

/* FR-ORG-005 */
@Controller('organization/account-requests')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class AccountRequestsController {
  constructor(private readonly requests: AccountRequestsService) {}

  @Post()
  @RequirePermission('org.account_request.create', { scope: 'any' })
  create(
    @Body() dto: CreateAccountRequestDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AccountRequestView> {
    return this.requests.create(dto, user.claims.sub, scope);
  }

  @Get()
  @RequirePermission('org.account_request.view', { scope: 'any' })
  list(
    @Query() query: ListAccountRequestsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AccountRequestPage> {
    return this.requests.list(query, scope);
  }

  @Get(':id')
  @RequirePermission('org.account_request.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AccountRequestView> {
    return this.requests.get(id, scope);
  }

  /* BR-ORG-06 - the head office (restaurant-wide permission) decides */
  @Post(':id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.account_request.approve', { scope: 'tenant' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApproveAccountRequestDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<AccountRequestView> {
    return this.requests.approve(id, dto, user, TENANT_SCOPE);
  }

  @Post(':id/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.account_request.approve', { scope: 'tenant' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectAccountRequestDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<AccountRequestView> {
    return this.requests.reject(id, dto, user.claims.sub, TENANT_SCOPE);
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.account_request.create', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AccountRequestView> {
    return this.requests.cancel(id, user.claims.sub, scope);
  }
}

/* FR-ORG-007 / 008 / 009 - static routes first, then the :id / :key ones */
@Controller('organization/policies')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PoliciesController {
  constructor(private readonly policies: PoliciesService) {}

  @Get()
  @RequirePermission('org.policy.view', { scope: 'any' })
  list(): Promise<PolicyView[]> {
    return this.policies.list();
  }

  @Post()
  @RequirePermission('org.policy.configure', { scope: 'tenant' })
  create(
    @Body() dto: CreatePolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PolicyView> {
    return this.policies.create(dto, user.claims.sub);
  }

  @Get('audit')
  @RequirePermission('org.policy.view', { scope: 'any' })
  audit(
    @Query() query: PolicyAuditQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PolicyAuditPage> {
    return this.policies.auditLog(query, scope);
  }

  @Get('audit/export')
  @RequirePermission('org.policy.view', { scope: 'any' })
  async auditExport(
    @Query() query: PolicyAuditQueryDto,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const page = await this.policies.auditLog(
      { ...query, limit: 200, offset: 0 },
      scope,
    );
    const content = buildCsv(
      [
        'created_at',
        'event_type',
        'policy_key',
        'branch_id',
        'actor_user_id',
        'reason',
        'before',
        'after',
      ],
      page.data.map((row: OrgAuditRow) => [
        row.created_at,
        row.event_type,
        row.policy_key,
        row.branch_id,
        row.actor_user_id,
        row.reason,
        row.before_value === null ? '' : JSON.stringify(row.before_value),
        row.after_value === null ? '' : JSON.stringify(row.after_value),
      ]),
    );

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="policy-audit.csv"`,
    );

    return new StreamableFile(content);
  }

  @Get(':id/versions')
  @RequirePermission('org.policy.view', { scope: 'any' })
  versions(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<PolicyVersionView[]> {
    return this.policies.versions(id);
  }

  @Get(':id/overrides')
  @RequirePermission('org.policy.view', { scope: 'any' })
  overrides(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OverrideView[]> {
    return this.policies.listOverrides(id, scope);
  }

  @Post(':id/overrides')
  @RequirePermission('org.policy.override.request', { scope: 'any' })
  requestOverride(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateOverrideDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OverrideView> {
    return this.policies.requestOverride(id, dto, user.claims.sub, scope);
  }

  @Post(':id/overrides/:overrideId/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.policy.override.approve', { scope: 'tenant' })
  approveOverride(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('overrideId', ParseUUIDPipe) overrideId: string,
    @Body() dto: DecideOverrideDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<OverrideView> {
    return this.policies.approveOverride(id, overrideId, dto, user.claims.sub);
  }

  @Post(':id/overrides/:overrideId/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.policy.override.approve', { scope: 'tenant' })
  rejectOverride(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('overrideId', ParseUUIDPipe) overrideId: string,
    @Body() dto: RejectOverrideDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<OverrideView> {
    return this.policies.rejectOverride(id, overrideId, dto, user.claims.sub);
  }

  @Post(':id/overrides/:overrideId/actions/end')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.policy.override.approve', { scope: 'tenant' })
  endOverride(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('overrideId', ParseUUIDPipe) overrideId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<OverrideView> {
    return this.policies.endOverride(id, overrideId, user.claims.sub);
  }

  @Post(':id/overrides/:overrideId/actions/extend')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.policy.override.approve', { scope: 'tenant' })
  extendOverride(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('overrideId', ParseUUIDPipe) overrideId: string,
    @Body() dto: ExtendOverrideDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<OverrideView> {
    return this.policies.extendOverride(id, overrideId, dto, user.claims.sub);
  }

  @Get(':key/resolve')
  @RequirePermission('org.policy.view', { scope: 'any' })
  resolve(
    @Param('key') key: string,
    @Query() query: PolicyBranchQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ResolvedPolicy> {
    return this.policies.resolveScoped(key, query.branch_id, undefined, scope);
  }

  @Get(':key/history')
  @RequirePermission('org.policy.view', { scope: 'any' })
  history(
    @Param('key') key: string,
    @Query() query: PolicyBranchQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ResolvedPolicy> {
    return this.policies.resolveScoped(key, query.branch_id, query.at, scope);
  }

  @Get(':key/timeline')
  @RequirePermission('org.policy.view', { scope: 'any' })
  timeline(
    @Param('key') key: string,
    @Query() query: PolicyTimelineQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OrgAuditRow[]> {
    return this.policies.timeline(key, query.branch_id, scope);
  }

  @Get(':id')
  @RequirePermission('org.policy.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<PolicyView> {
    return this.policies.getById(id);
  }

  @Patch(':id')
  @RequirePermission('org.policy.configure', { scope: 'tenant' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PolicyView> {
    return this.policies.update(id, dto, user.claims.sub);
  }
}

/* FR-ORG-010 */
@Controller('organization/cost-centers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CostCentersController {
  constructor(private readonly costCenters: CostCentersService) {}

  @Get()
  @RequirePermission('org.cost_center.view', { scope: 'any' })
  list(
    @Query() query: ListCostCentersQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<CostCenter[] | CostCenterNode[]> {
    return this.costCenters.list(query, scope);
  }

  @Post()
  @RequirePermission('org.cost_center.manage', { scope: 'any' })
  create(
    @Body() dto: CreateCostCenterDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<CostCenter> {
    return this.costCenters.create(dto, user.claims.sub, scope);
  }

  @Get(':id')
  @RequirePermission('org.cost_center.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<CostCenter> {
    return this.costCenters.get(id, scope);
  }

  @Patch(':id')
  @RequirePermission('org.cost_center.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCostCenterDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<CostCenter> {
    return this.costCenters.update(id, dto, user.claims.sub, scope);
  }

  @Delete(':id')
  @RequirePermission('org.cost_center.manage', { scope: 'any' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{ deleted: true }> {
    return this.costCenters.remove(id, user.claims.sub, scope);
  }
}

/* FR-ORG-011 */
@Controller('organization/dimensions')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DimensionsController {
  constructor(
    private readonly dimensions: DimensionsService,
    private readonly dimensionReport: DimensionReportService,
  ) {}

  /* B39: registered before ':id' so 'report' is not read as an id */
  @Get('report')
  @RequirePermission('org.segment.manage', { scope: 'tenant' })
  report(@Query() query: DimensionReportQueryDto): Promise<DimensionReport> {
    return this.dimensionReport.report(query);
  }

  @Get('report/export')
  @RequirePermission('org.segment.manage', { scope: 'tenant' })
  async exportReport(
    @Query() query: DimensionReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const data = await this.dimensionReport.report(query);
    const rows: (string | number | null)[][] = data.values.map((v) => [
      v.code,
      v.name_ar,
      v.parent_value_id,
      v.direct_revenue,
      v.direct_expense,
      v.direct_net,
      v.total_revenue,
      v.total_expense,
      v.total_net,
    ]);

    rows.push([
      'UNTAGGED',
      '',
      null,
      data.untagged.revenue,
      data.untagged.expense,
      data.untagged.net,
      null,
      null,
      null,
    ]);
    rows.push([
      'TOTAL',
      '',
      null,
      data.totals.revenue,
      data.totals.expense,
      data.totals.net,
      null,
      null,
      null,
    ]);

    const content = buildCsv(
      [
        'code',
        'name',
        'parent_value_id',
        'direct_revenue',
        'direct_expense',
        'direct_net',
        'total_revenue',
        'total_expense',
        'total_net',
      ],
      rows,
    );

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="dimension-report_${data.from}_${data.to}.csv"`,
    );

    return new StreamableFile(content);
  }

  @Get()
  @RequirePermission('org.segment.view', { scope: 'any' })
  list(@Query('status') status?: string): Promise<DimensionWithValues[]> {
    return this.dimensions.listDimensions(status);
  }

  @Post()
  @RequirePermission('org.segment.manage', { scope: 'tenant' })
  create(
    @Body() dto: CreateDimensionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<Dimension> {
    return this.dimensions.createDimension(dto, user.claims.sub);
  }

  @Get(':id')
  @RequirePermission('org.segment.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<DimensionWithValues> {
    return this.dimensions.getDimension(id);
  }

  @Patch(':id')
  @RequirePermission('org.segment.manage', { scope: 'tenant' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateDimensionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<Dimension> {
    return this.dimensions.updateDimension(id, dto, user.claims.sub);
  }

  @Delete(':id')
  @RequirePermission('org.segment.manage', { scope: 'tenant' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ deleted: true }> {
    return this.dimensions.deleteDimension(id, user.claims.sub);
  }

  @Post(':id/values')
  @RequirePermission('org.segment.manage', { scope: 'tenant' })
  createValue(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateDimensionValueDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DimensionValue> {
    return this.dimensions.createValue(id, dto, user.claims.sub);
  }

  @Patch(':id/values/:valueId')
  @RequirePermission('org.segment.manage', { scope: 'tenant' })
  updateValue(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('valueId', ParseUUIDPipe) valueId: string,
    @Body() dto: UpdateDimensionValueDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DimensionValue> {
    return this.dimensions.updateValue(id, valueId, dto, user.claims.sub);
  }

  @Delete(':id/values/:valueId')
  @RequirePermission('org.segment.manage', { scope: 'tenant' })
  removeValue(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('valueId', ParseUUIDPipe) valueId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ deleted: true }> {
    return this.dimensions.deleteValue(id, valueId, user.claims.sub);
  }
}

@Controller('organization/dimension-tags')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DimensionTagsController {
  constructor(private readonly dimensions: DimensionsService) {}

  @Get()
  @RequirePermission('org.segment.view', { scope: 'any' })
  list(@Query() query: ListTagsQueryDto): Promise<DimensionTag[]> {
    return this.dimensions.listTags(query);
  }

  @Put()
  @RequirePermission('org.segment.manage', { scope: 'any' })
  replace(
    @Body() dto: SetDimensionTagsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DimensionTag[]> {
    return this.dimensions.replaceTags(dto, user.claims.sub);
  }
}

@Controller('organization/settings')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class OrgSettingsController {
  constructor(private readonly settings: OrgSettingsService) {}

  @Get()
  @RequirePermission('org.settings.view', { scope: 'tenant' })
  get(): Promise<OrgSettings> {
    return this.settings.get();
  }

  @Patch()
  @RequirePermission('org.settings.configure', { scope: 'tenant' })
  update(
    @Body() dto: UpdateOrgSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<OrgSettings> {
    return this.settings.update(dto, user.claims.sub);
  }
}
