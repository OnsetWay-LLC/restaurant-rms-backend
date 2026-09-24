import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';

import { CreateUomCategoryDto } from './dto/create-uom-category.dto';
import { ListUomCategoriesQueryDto } from './dto/list-uom-categories-query.dto';
import { UpdateUomCategoryDto } from './dto/update-uom-category.dto';

import { UomCategoriesService } from './uom-categories.service';

import type {
  UomCategory,
  UomCategoryListResult,
} from './uom-categories.types';

@Controller('units-of-measure/categories')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class UomCategoriesController {
  constructor(private readonly uomCategoriesService: UomCategoriesService) {}

  @Get()
  @RequirePermission('uom.category.view', {
    scope: 'tenant',
  })
  getCategories(
    @Query() query: ListUomCategoriesQueryDto,
  ): Promise<UomCategoryListResult> {
    return this.uomCategoriesService.getCategories(query);
  }

  @Post()
  @RequirePermission('uom.category.create', {
    scope: 'tenant',
  })
  createCategory(@Body() dto: CreateUomCategoryDto): Promise<UomCategory> {
    return this.uomCategoriesService.createCategory(dto);
  }

  @Patch(':id')
  @RequirePermission('uom.category.configure', {
    scope: 'tenant',
  })
  updateCategory(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateUomCategoryDto,
  ): Promise<UomCategory> {
    return this.uomCategoriesService.updateCategory(id, dto);
  }
}
