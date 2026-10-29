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
  ImportStatementDto,
  ListStatementsQueryDto,
  ReviewStatementLineDto,
} from './dto/statement.dto';
import { SupplierStatementsService } from './supplier-statements.service';

/* FR-PUR-015 — external supplier statements and their matching (BR-PUR-14) */
@Controller('purchasing/statements')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SupplierStatementsController {
  constructor(private readonly statements: SupplierStatementsService) {}

  @Get()
  @RequirePermission('pur.statement.view', { scope: 'any' })
  list(@Query() query: ListStatementsQueryDto) {
    return this.statements.list(query);
  }

  @Get(':id')
  @RequirePermission('pur.statement.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.statements.get(id);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('pur.statement.manage', { scope: 'any' })
  import(
    @Body() dto: ImportStatementDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.statements.import(dto, user.claims.sub);
  }

  @Post(':id/actions/match')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.statement.manage', { scope: 'any' })
  rematch(@Param('id', ParseUUIDPipe) id: string) {
    return this.statements.rematch(id);
  }

  @Patch(':id/lines/:lineId')
  @RequirePermission('pur.statement.manage', { scope: 'any' })
  reviewLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: ReviewStatementLineDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.statements.reviewLine(id, lineId, dto, user.claims.sub);
  }

  @Post(':id/actions/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.statement.manage', { scope: 'any' })
  close(@Param('id', ParseUUIDPipe) id: string) {
    return this.statements.close(id);
  }
}
