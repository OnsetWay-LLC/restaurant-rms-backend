import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { ActivationService } from './activation/activation.service';
import type {
  ActivationView,
  BulkActivationResult,
  GuardResult,
} from './activation/activation.service';
import {
  ActiveTaxIdentityQueryDto,
  BulkActivationDto,
  CreateActivationDto,
  CreateTaxIdentityDto,
  ExpiringTaxIdentityQueryDto,
  ListActivationsQueryDto,
  PostingGuardQueryDto,
  RestructureBranchDto,
  UpdateActivationDto,
  UpdateLinkingRulesDto,
  UpdateTaxIdentityDto,
} from './dto/org-ext.dto';
import type { StructureNode } from './restructure/hierarchy.service';
import { RestructureService } from './restructure/restructure.service';
import type {
  HierarchyHistory,
  LinkingRule,
} from './restructure/restructure.service';
import { TaxIdentitiesService } from './tax-identities/tax-identities.service';
import type { TaxIdentity } from './tax-identities/tax-identities.service';

/* FR-ORG-020 / FR-ORG-017 */
@Controller('organization/activations')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ActivationsController {
  constructor(private readonly activations: ActivationService) {}

  @Get()
  @RequirePermission('org.activation.view', { scope: 'any' })
  list(
    @Query() query: ListActivationsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ActivationView[]> {
    return this.activations.list(query, scope);
  }

  @Post()
  @RequirePermission('org.activation.configure', { scope: 'tenant' })
  create(
    @Body() dto: CreateActivationDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ActivationView> {
    return this.activations.create(dto, user.claims.sub);
  }

  @Post('bulk')
  @RequirePermission('org.activation.configure', { scope: 'tenant' })
  bulk(
    @Body() dto: BulkActivationDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<BulkActivationResult> {
    return this.activations.bulk(dto, user.claims.sub);
  }

  @Get(':id')
  @RequirePermission('org.activation.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<ActivationView> {
    return this.activations.get(id);
  }

  @Patch(':id')
  @RequirePermission('org.activation.configure', { scope: 'tenant' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateActivationDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ActivationView> {
    return this.activations.update(id, dto, user.claims.sub);
  }

  @Post(':id/actions/revoke')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.activation.configure', { scope: 'tenant' })
  revoke(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ActivationView> {
    return this.activations.revoke(id, user.claims.sub);
  }
}

/* org.posting_guard.check(branch, module, date) over HTTP, for the frontend */
@Controller('organization/posting-guard')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PostingGuardController {
  constructor(private readonly activations: ActivationService) {}

  @Get('check')
  @RequirePermission('org.activation.view', { scope: 'any' })
  check(@Query() query: PostingGuardQueryDto): Promise<GuardResult> {
    return this.activations.check(
      query.branch_id,
      query.module_code,
      query.date,
    );
  }
}

/* FR-ORG-021 - branch id routes (the longer paths never clash with GET :id) */
@Controller('organization/branches')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class BranchRestructureController {
  constructor(private readonly restructure: RestructureService) {}

  @Post(':id/actions/restructure')
  @RequirePermission('org.branch.restructure', { scope: 'tenant' })
  schedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RestructureBranchDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<HierarchyHistory> {
    return this.restructure.schedule(id, dto, user.claims.sub);
  }

  @Get(':id/hierarchy-history')
  @RequirePermission('org.branch.view', { scope: 'tenant' })
  history(@Param('id', ParseUUIDPipe) id: string): Promise<HierarchyHistory[]> {
    return this.restructure.listHistory(id);
  }

  @Post(':id/hierarchy-history/:historyId/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.branch.restructure', { scope: 'tenant' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('historyId', ParseUUIDPipe) historyId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<HierarchyHistory> {
    return this.restructure.cancel(id, historyId, user.claims.sub);
  }
}

@Controller('organization')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class HierarchyController {
  constructor(private readonly restructure: RestructureService) {}

  /* the tree as it was on a day (default today): BR-ORG-19 */
  @Get('hierarchy')
  @RequirePermission('org.branch.view', { scope: 'tenant' })
  tree(@Query('as_of') asOf?: string): Promise<StructureNode[]> {
    return this.restructure.structure(asOf);
  }

  @Get('contract-linking-rules')
  @RequirePermission('org.branch.view', { scope: 'tenant' })
  rules(): Promise<LinkingRule[]> {
    return this.restructure.listRules();
  }

  @Put('contract-linking-rules')
  @RequirePermission('org.branch.restructure', { scope: 'tenant' })
  updateRules(
    @Body() dto: UpdateLinkingRulesDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<LinkingRule[]> {
    return this.restructure.updateRules(dto, user.claims.sub);
  }
}

/* FR-ORG-022 */
@Controller('organization/branches')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TaxIdentitiesController {
  constructor(private readonly taxIdentities: TaxIdentitiesService) {}

  @Get(':id/tax-identities')
  @RequirePermission('org.tax_identity.view', { scope: 'any' })
  list(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TaxIdentity[]> {
    return this.taxIdentities.list(id, scope);
  }

  @Get(':id/tax-identities/active')
  @RequirePermission('org.tax_identity.view', { scope: 'any' })
  active(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ActiveTaxIdentityQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TaxIdentity> {
    return this.taxIdentities.getActiveScoped(id, query.date, scope);
  }

  @Post(':id/tax-identities')
  @RequirePermission('org.tax_identity.manage', { scope: 'any' })
  create(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateTaxIdentityDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TaxIdentity> {
    return this.taxIdentities.create(id, dto, user.claims.sub, scope);
  }

  @Patch(':id/tax-identities/:identityId')
  @RequirePermission('org.tax_identity.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('identityId', ParseUUIDPipe) identityId: string,
    @Body() dto: UpdateTaxIdentityDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TaxIdentity> {
    return this.taxIdentities.update(
      id,
      identityId,
      dto,
      user.claims.sub,
      scope,
    );
  }
}

@Controller('organization/tax-identities')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TaxIdentityAlertsController {
  constructor(private readonly taxIdentities: TaxIdentitiesService) {}

  @Get('expiring')
  @RequirePermission('org.tax_identity.view', { scope: 'tenant' })
  expiring(
    @Query() query: ExpiringTaxIdentityQueryDto,
  ): Promise<TaxIdentity[]> {
    return this.taxIdentities.expiring(query.days);
  }
}
