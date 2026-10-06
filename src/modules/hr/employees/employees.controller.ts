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
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CreateEmployeeDto } from './dto/create-employee.dto';
import { LinkEmployeeUserDto } from './dto/link-employee-user.dto';
import { ListEmployeesQueryDto } from './dto/list-employees-query.dto';
import { UpdateAttendanceMethodDto } from './dto/update-attendance-method.dto';
import { UpdateEmployeeDto } from './dto/update-employee.dto';

import { EmployeesService } from './employees.service';

/*
 * FR-HRM-001 / FR-HRM-005 — employee file.
 * Branch data scope (FR-SEC-004): a user sees and manages only the
 * employees of their branches.
 */
@Controller('hr/employees')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class EmployeesController {
  constructor(private readonly employeesService: EmployeesService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('hr.employee.create', { scope: 'any' })
  createEmployee(
    @Body()
    dto: CreateEmployeeDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.employeesService.createEmployee(
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  @Get()
  @RequirePermission('hr.employee.view', { scope: 'any' })
  getEmployees(
    @Query()
    query: ListEmployeesQueryDto,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.employeesService.getEmployees(query, scope);
  }

  @Get(':id')
  @RequirePermission('hr.employee.view', { scope: 'any' })
  getEmployee(
    @Param('id', ParseUUIDPipe)
    id: string,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.employeesService.getEmployeeDetail(id, scope);
  }

  @Patch(':id')
  @RequirePermission('hr.employee.update', { scope: 'any' })
  updateEmployee(
    @Param('id', ParseUUIDPipe)
    id: string,

    @Body()
    dto: UpdateEmployeeDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.employeesService.updateEmployee(
      id,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  @Patch(':id/user')
  @RequirePermission('hr.employee.update', { scope: 'any' })
  linkUser(
    @Param('id', ParseUUIDPipe)
    id: string,

    @Body()
    dto: LinkEmployeeUserDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.employeesService.linkUser(
      id,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  @Patch(':id/attendance-method')
  @RequirePermission('hr.employee.update', { scope: 'any' })
  updateAttendanceMethod(
    @Param('id', ParseUUIDPipe)
    id: string,

    @Body()
    dto: UpdateAttendanceMethodDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.employeesService.updateAttendanceMethod(
      id,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }
}
