import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { EmployeeStatementQueryDto } from './dto/employee-statement-query.dto';
import { EmployeeStatementService } from './employee-statement.service';
import type { EmployeeStatement } from './employee-statement.types';

/*
 * Checklist item #8 — employee account statement.
 */
@Controller()
@UseGuards(JwtAuthGuard, PermissionGuard)
export class EmployeeStatementController {
  constructor(private readonly statements: EmployeeStatementService) {}

  @Get('hr/employees/:id/account-statement')
  @RequirePermission('hr.payroll.view', { scope: 'any' })
  getStatement(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: EmployeeStatementQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<EmployeeStatement> {
    return this.statements.getStatement(id, query, scope);
  }

  /* self service: the employee's own statement */
  @Get('hr/me/account-statement')
  getMyStatement(
    @Query() query: EmployeeStatementQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<EmployeeStatement> {
    return this.statements.getMyStatement(user.claims.sub, query);
  }
}
