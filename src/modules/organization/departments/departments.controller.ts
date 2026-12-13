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
  Query,
  UseGuards,
} from '@nestjs/common';

import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CreateDepartmentDto } from './dto/create-department.dto';
import { ListDepartmentsQueryDto } from './dto/list-departments-query.dto';
import { UpdateDepartmentDto } from './dto/update-department.dto';

import { DepartmentsService } from './departments.service';

import type { DeleteOutcome } from '../../../common/database/hard-delete';

@Controller('org/departments')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DepartmentsController {
  constructor(private readonly departmentsService: DepartmentsService) {}

  @Get()
  @RequirePermission('org.department.view', { scope: 'any' })
  getDepartments(
    @Query()
    query: ListDepartmentsQueryDto,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.departmentsService.getDepartments(query, scope);
  }

  @Get(':id')
  @RequirePermission('org.department.view', { scope: 'any' })
  getDepartment(
    @Param('id', ParseUUIDPipe)
    id: string,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.departmentsService.getDepartment(id, scope);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('org.department.manage', { scope: 'tenant' })
  createDepartment(
    @Body()
    dto: CreateDepartmentDto,
  ) {
    return this.departmentsService.createDepartment(dto);
  }

  @Patch(':id')
  @RequirePermission('org.department.manage', { scope: 'tenant' })
  updateDepartment(
    @Param('id', ParseUUIDPipe)
    id: string,

    @Body()
    dto: UpdateDepartmentDto,
  ) {
    return this.departmentsService.updateDepartment(id, dto);
  }

  @Post(':id/restore')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.department.manage', { scope: 'tenant' })
  restoreDepartment(
    @Param('id', ParseUUIDPipe)
    id: string,
  ) {
    return this.departmentsService.restoreDepartment(id);
  }

  /*
   * Pending_Changes A — { deleted: true } or { archived: true }.
   */
  @Delete(':id')
  @RequirePermission('org.department.manage', { scope: 'tenant' })
  deleteDepartment(
    @Param('id', ParseUUIDPipe)
    id: string,
  ): Promise<DeleteOutcome> {
    return this.departmentsService.deleteDepartment(id);
  }
}
