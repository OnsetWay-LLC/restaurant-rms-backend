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
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  CreatePostingRuleDto,
  ListPostingRulesQueryDto,
  PreviewPostingRuleDto,
  UpdatePostingRuleDto,
} from './dto/posting-rules.dto';
import { PostingRulesService } from './posting-rules.service';
import type {
  EventCatalogItem,
  PostingRule,
  RulePreview,
} from './posting-rules.types';

/*
 * FR-ACC-005 - configurable posting rules. Static segments (events,
 * preview) are declared before ":id".
 */
@Controller('accounting/posting-rules')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PostingRulesController {
  constructor(private readonly service: PostingRulesService) {}

  @Get()
  @RequirePermission('acc.posting-rules.view', { scope: 'any' })
  list(
    @Query() query: ListPostingRulesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PostingRule[]> {
    return this.service.list(query, user);
  }

  @Post()
  @RequirePermission('acc.posting-rules.configure', { scope: 'any' })
  create(
    @Body() dto: CreatePostingRuleDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PostingRule> {
    return this.service.create(dto, user);
  }

  @Get('events')
  @RequirePermission('acc.posting-rules.view', { scope: 'any' })
  events(): EventCatalogItem[] {
    return this.service.catalog();
  }

  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.posting-rules.view', { scope: 'any' })
  preview(
    @Body() dto: PreviewPostingRuleDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RulePreview | { rule_id: null; message: string }> {
    return this.service.preview(dto, user);
  }

  @Get(':id')
  @RequirePermission('acc.posting-rules.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PostingRule> {
    return this.service.get(id, user);
  }

  @Patch(':id')
  @RequirePermission('acc.posting-rules.configure', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePostingRuleDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PostingRule> {
    return this.service.update(id, dto, user);
  }

  @Post(':id/actions/activate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.posting-rules.configure', { scope: 'any' })
  activate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PostingRule> {
    return this.service.activate(id, user);
  }

  @Post(':id/actions/deactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.posting-rules.configure', { scope: 'any' })
  deactivate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PostingRule> {
    return this.service.deactivate(id, user);
  }
}
