import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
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

import { ConsolidationService } from './consolidation/consolidation.service';
import type {
  ConsolidatedStatement,
  ConsolidationDetail,
  ConsolidationPage,
  EliminationEntry,
} from './consolidation/consolidation.service';
import {
  CreateIntercompanyDto,
  ExportConsolidationQueryDto,
  ListConsolidationQueryDto,
  ListIntercompanyQueryDto,
  ListReconciliationsQueryDto,
  ResolveReconciliationDto,
  ReverseIntercompanyDto,
  RunConsolidationDto,
  RunReconciliationDto,
} from './dto/org-ext.dto';
import { IntercompanyService } from './intercompany/intercompany.service';
import type {
  IntercompanyPage,
  IntercompanyView,
  ReconciliationPage,
  ReconciliationRunResult,
  ReconciliationView,
} from './intercompany/intercompany.service';

/* FR-ORG-012 */
@Controller('organization/intercompany-transactions')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class IntercompanyController {
  constructor(private readonly intercompany: IntercompanyService) {}

  @Post()
  @RequirePermission('org.intercompany.create', { scope: 'any' })
  create(
    @Body() dto: CreateIntercompanyDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<IntercompanyView> {
    return this.intercompany.create(dto, key, user, scope);
  }

  @Get()
  @RequirePermission('org.intercompany.view', { scope: 'any' })
  list(
    @Query() query: ListIntercompanyQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<IntercompanyPage> {
    return this.intercompany.list(query, scope);
  }

  @Get(':id')
  @RequirePermission('org.intercompany.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<IntercompanyView> {
    return this.intercompany.get(id, scope);
  }

  @Post(':id/actions/retry')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.intercompany.create', { scope: 'any' })
  retry(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<IntercompanyView> {
    return this.intercompany.retry(id, user, scope);
  }

  @Post(':id/actions/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.intercompany.reconcile', { scope: 'any' })
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseIntercompanyDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<IntercompanyView> {
    return this.intercompany.reverse(id, dto, user, scope);
  }
}

/* FR-ORG-013 */
@Controller('organization/intercompany-reconciliations')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class IntercompanyReconciliationsController {
  constructor(private readonly intercompany: IntercompanyService) {}

  @Post('actions/run')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.intercompany.reconcile', { scope: 'any' })
  run(
    @Body() dto: RunReconciliationDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ReconciliationRunResult> {
    return this.intercompany.runReconciliation(
      dto,
      key,
      user.claims.sub,
      scope,
    );
  }

  @Get()
  @RequirePermission('org.intercompany.view', { scope: 'any' })
  list(
    @Query() query: ListReconciliationsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ReconciliationPage> {
    return this.intercompany.listReconciliations(query, scope);
  }

  @Get(':id')
  @RequirePermission('org.intercompany.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ReconciliationView> {
    return this.intercompany.getReconciliation(id, scope);
  }

  @Post(':id/actions/resolve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.intercompany.reconcile', { scope: 'any' })
  resolve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResolveReconciliationDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ReconciliationView> {
    return this.intercompany.resolveReconciliation(
      id,
      dto,
      user.claims.sub,
      scope,
    );
  }
}

/* FR-ORG-014 / FR-ORG-015 - restaurant-wide permissions only */
@Controller('organization')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ConsolidationController {
  constructor(private readonly consolidation: ConsolidationService) {}

  @Post('consolidation-runs')
  @RequirePermission('org.consolidation.generate', { scope: 'tenant' })
  run(
    @Body() dto: RunConsolidationDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ConsolidationDetail> {
    return this.consolidation.run(dto, user.claims.sub);
  }

  @Get('consolidation-runs')
  @RequirePermission('org.consolidation.view', { scope: 'tenant' })
  list(@Query() query: ListConsolidationQueryDto): Promise<ConsolidationPage> {
    return this.consolidation.list(query);
  }

  @Get('consolidation-runs/:id')
  @RequirePermission('org.consolidation.view', { scope: 'tenant' })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<ConsolidationDetail> {
    return this.consolidation.get(id);
  }

  @Get('consolidation-runs/:id/statements')
  @RequirePermission('org.consolidation.view', { scope: 'tenant' })
  statements(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ConsolidatedStatement[]> {
    return this.consolidation.statements(id);
  }

  @Get('consolidation-runs/:id/export')
  @RequirePermission('org.consolidation.export', { scope: 'tenant' })
  async export(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ExportConsolidationQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile | ConsolidatedStatement[]> {
    if (query.format === 'json') {
      return this.consolidation.statements(id);
    }

    const file = await this.consolidation.exportCsv(id, user.claims.sub);

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${file.filename}"`,
    );

    return new StreamableFile(file.content);
  }

  @Get('elimination-entries')
  @RequirePermission('org.consolidation.view', { scope: 'tenant' })
  eliminations(
    @Query('consolidation_run_id', new ParseUUIDPipe({ optional: true }))
    runId?: string,
  ): Promise<EliminationEntry[]> {
    return this.consolidation.eliminations(runId);
  }
}
