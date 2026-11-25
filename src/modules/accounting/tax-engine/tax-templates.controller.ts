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
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  AssignTemplateDto,
  AvailableTemplatesQueryDto,
  CloneTemplateDto,
  CreateTemplateDto,
  ListRegimesQueryDto,
  ListTemplatesQueryDto,
  PreviewTemplateDto,
  RegimeDto,
  RegimeRateDto,
  TemplateBodyDto,
  UpdateRegimeDto,
} from './dto/tax-template.dto';
import { TaxTemplatesService } from './tax-templates.service';
import type {
  AvailableTemplate,
  PreviewView,
  RegimeView,
  TemplateSummary,
  TemplateView,
} from './tax-templates.service';
import type { AssignmentRow } from './tax-engine.repository';
import type { TemplateIssue } from './tax-template-validator';

/*
 * Admin of the tax return forms: regimes (country + tax type + reference
 * rates), return templates (boxes, formulas, due-date rule) and which
 * template a country / branch files. Reading: acc.tax-template.view;
 * changing: acc.tax-template.manage (restaurant-wide).
 */
@Controller('accounting')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TaxTemplatesController {
  constructor(private readonly service: TaxTemplatesService) {}

  /* ------------------------------ catalog ------------------------- */

  @Get('tax-template-catalog')
  @RequirePermission('acc.tax-template.view', { scope: 'any' })
  catalog(): ReturnType<TaxTemplatesService['catalog']> {
    return this.service.catalog();
  }

  /* ------------------------------ regimes ------------------------- */

  @Get('tax-regimes')
  @RequirePermission('acc.tax-template.view', { scope: 'any' })
  listRegimes(@Query() query: ListRegimesQueryDto): Promise<RegimeView[]> {
    return this.service.listRegimes(query);
  }

  @Get('tax-regimes/:id')
  @RequirePermission('acc.tax-template.view', { scope: 'any' })
  getRegime(@Param('id', ParseUUIDPipe) id: string): Promise<RegimeView> {
    return this.service.getRegime(id);
  }

  @Post('tax-regimes')
  @RequirePermission('acc.tax-template.manage', { scope: 'any' })
  createRegime(
    @Body() dto: RegimeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RegimeView> {
    return this.service.createRegime(dto, user);
  }

  @Patch('tax-regimes/:id')
  @RequirePermission('acc.tax-template.manage', { scope: 'any' })
  updateRegime(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRegimeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RegimeView> {
    return this.service.updateRegime(id, dto, user);
  }

  @Post('tax-regimes/:id/rates')
  @RequirePermission('acc.tax-template.manage', { scope: 'any' })
  addRate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RegimeRateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RegimeView> {
    return this.service.addRate(id, dto, user);
  }

  @Delete('tax-regimes/:id/rates/:rateId')
  @RequirePermission('acc.tax-template.manage', { scope: 'any' })
  cancelRate(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('rateId', ParseUUIDPipe) rateId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RegimeView> {
    return this.service.cancelRate(id, rateId, user);
  }

  /* ------------------------------ assignments --------------------- */

  @Get('tax-template-assignments')
  @RequirePermission('acc.tax-template.view', { scope: 'any' })
  listAssignments(): Promise<AssignmentRow[]> {
    return this.service.listAssignments();
  }

  @Post('tax-template-assignments')
  @RequirePermission('acc.tax-template.manage', { scope: 'any' })
  assign(
    @Body() dto: AssignTemplateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<AssignmentRow> {
    return this.service.assign(dto, user);
  }

  @Delete('tax-template-assignments/:id')
  @RequirePermission('acc.tax-template.manage', { scope: 'any' })
  unassign(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ cancelled: true }> {
    return this.service.unassign(id, user);
  }

  /* ------------------------------ templates ----------------------- */

  /* the forms a branch can file (read with the return permission: the screen that opens a return needs it) */
  @Get('tax-templates/available')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  available(
    @Query() query: AvailableTemplatesQueryDto,
  ): Promise<AvailableTemplate[]> {
    return this.service.available(query);
  }

  @Get('tax-templates')
  @RequirePermission('acc.tax-template.view', { scope: 'any' })
  list(@Query() query: ListTemplatesQueryDto): Promise<TemplateSummary[]> {
    return this.service.list(query);
  }

  @Post('tax-templates/actions/validate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.tax-template.view', { scope: 'any' })
  validateBody(
    @Body() dto: TemplateBodyDto,
  ): Promise<{ valid: boolean; issues: TemplateIssue[] }> {
    return this.service.validateBody(dto);
  }

  @Get('tax-templates/:id')
  @RequirePermission('acc.tax-template.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<TemplateView> {
    return this.service.get(id);
  }

  @Post('tax-templates')
  @RequirePermission('acc.tax-template.manage', { scope: 'any' })
  create(
    @Body() dto: CreateTemplateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TemplateView> {
    return this.service.create(dto, user);
  }

  @Put('tax-templates/:id')
  @RequirePermission('acc.tax-template.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TemplateBodyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TemplateView> {
    return this.service.update(id, dto, user);
  }

  @Delete('tax-templates/:id')
  @RequirePermission('acc.tax-template.manage', { scope: 'any' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ deleted: true }> {
    return this.service.remove(id, user);
  }

  @Post('tax-templates/:id/actions/clone')
  @RequirePermission('acc.tax-template.manage', { scope: 'any' })
  clone(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CloneTemplateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TemplateView> {
    return this.service.clone(id, dto, user);
  }

  @Post('tax-templates/:id/actions/validate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.tax-template.view', { scope: 'any' })
  validate(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ valid: boolean; issues: TemplateIssue[] }> {
    return this.service.validate(id);
  }

  @Post('tax-templates/:id/actions/preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.tax-template.view', { scope: 'any' })
  preview(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PreviewTemplateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PreviewView> {
    return this.service.preview(id, dto, user);
  }

  @Post('tax-templates/:id/actions/activate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.tax-template.manage', { scope: 'any' })
  activate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TemplateView> {
    return this.service.activate(id, user);
  }

  @Post('tax-templates/:id/actions/archive')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.tax-template.manage', { scope: 'any' })
  archive(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TemplateView> {
    return this.service.archive(id, user);
  }
}
