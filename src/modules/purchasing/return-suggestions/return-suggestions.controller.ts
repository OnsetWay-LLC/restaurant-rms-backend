import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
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

import {
  DecideReturnSuggestionDto,
  ListReturnSuggestionsQueryDto,
} from './dto/return-suggestion.dto';
import { ReturnSuggestionsService } from './return-suggestions.service';
import type {
  PaginatedReturnSuggestions,
  ReturnSuggestionView,
} from './return-suggestions.service';

/* FR-PUR-009 — return suggestions made from rejected quantities */
@Controller('purchasing/return-suggestions')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReturnSuggestionsController {
  constructor(private readonly suggestions: ReturnSuggestionsService) {}

  @Get()
  @RequirePermission('pur.returnsuggestion.view', { scope: 'any' })
  list(
    @Query() query: ListReturnSuggestionsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PaginatedReturnSuggestions> {
    return this.suggestions.list(query, scope);
  }

  @Get(':id')
  @RequirePermission('pur.returnsuggestion.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ReturnSuggestionView> {
    return this.suggestions.get(id, scope);
  }

  @Post(':id/actions/confirm')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.returnsuggestion.manage', { scope: 'any' })
  confirm(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideReturnSuggestionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ReturnSuggestionView> {
    return this.suggestions.decide(
      id,
      'confirmed',
      dto,
      user.claims.sub,
      scope,
    );
  }

  @Post(':id/actions/dismiss')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.returnsuggestion.manage', { scope: 'any' })
  dismiss(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideReturnSuggestionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ReturnSuggestionView> {
    return this.suggestions.decide(
      id,
      'dismissed',
      dto,
      user.claims.sub,
      scope,
    );
  }
}
