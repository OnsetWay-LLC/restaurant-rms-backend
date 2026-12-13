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
  StreamableFile,
  UploadedFile,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ImageUploadInterceptor,
  ImageWithOriginalInterceptor,
} from '../../common/uploads/image-upload.interceptor';
import { IsInt, Min } from 'class-validator';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  CreateCategoryDto,
  ListCategoriesQueryDto,
  ReorderDto,
  UpdateCategoryDto,
} from './dto/category.dto';
import {
  AddBarcodeDto,
  CreateItemDto,
  ListItemsQueryDto,
  LookupQueryDto,
  UpdateItemDto,
  UpdateItemImageDto,
} from './dto/item.dto';
import {
  BranchOverrideDto,
  CreateModifierGroupDto,
  LinkModifierGroupDto,
  ListModifierGroupsQueryDto,
  ListModifierOverridesQueryDto,
  ModifierOptionDto,
  UpdateModifierGroupDto,
  UpdateModifierOptionDto,
} from './dto/modifier.dto';

import { MAX_MENU_IMAGE_SIZE } from './menu-image-storage';
import { MAX_ORIGINAL_SIZE } from './menu-image-processing';
import { MenuCategoriesService } from './menu-categories.service';
import { MenuChangedInterceptor } from './menu-changed.interceptor';
import { MenuItemsService } from './menu-items.service';
import type { UploadedImageFiles } from './menu-items.service';
import { MenuModifiersService } from './menu-modifiers.service';
import type {
  ItemImage,
  MenuCategory,
  MenuCategoryNode,
  MenuItemDetail,
  MenuItemView,
  ModifierGroupView,
  UploadedImage,
} from './menu.types';

class DisplayOrderDto {
  @IsInt()
  @Min(0)
  display_order!: number;
}

/*
 * Multer refuses bigger bodies early (422 IMAGE_TOO_LARGE); the service
 * checks type + size.
 */
const IMAGE_UPLOAD = ImageUploadInterceptor(MAX_MENU_IMAGE_SIZE);
/* E11: `file` (shown, <= 5 MB) + `original` (<= 15 MB) + `edit` (JSON text) */
const IMAGE_WITH_ORIGINAL = ImageWithOriginalInterceptor(MAX_ORIGINAL_SIZE);

/*
 * MNU part A-1 — categories, items, barcodes, modifiers.
 */
@Controller('menu')
@UseGuards(JwtAuthGuard, PermissionGuard)
@UseInterceptors(MenuChangedInterceptor)
export class MenuController {
  constructor(
    private readonly categoriesService: MenuCategoriesService,
    private readonly itemsService: MenuItemsService,
    private readonly modifiersService: MenuModifiersService,
  ) {}

  /* ------------------------------ categories ---------------------- */

  @Get('categories')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  categories(
    @Query() query: ListCategoriesQueryDto,
  ): Promise<MenuCategoryNode[]> {
    return this.categoriesService.tree(
      query.branch_id,
      query.include_inactive === 'true',
    );
  }

  @Post('categories')
  @RequirePermission('mnu.category.create', { scope: 'tenant' })
  createCategory(
    @Body() dto: CreateCategoryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MenuCategory> {
    return this.categoriesService.create(dto, user.claims.sub);
  }

  @Patch('categories/reorder')
  @RequirePermission('mnu.category.update', { scope: 'tenant' })
  reorderCategories(
    @Body() dto: ReorderDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ updated: number }> {
    return this.categoriesService.reorder(dto, user.claims.sub);
  }

  @Get('categories/:id')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  category(@Param('id', ParseUUIDPipe) id: string): Promise<MenuCategory> {
    return this.categoriesService.get(id);
  }

  @Patch('categories/:id')
  @RequirePermission('mnu.category.update', { scope: 'tenant' })
  updateCategory(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCategoryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MenuCategory> {
    return this.categoriesService.update(id, dto, user.claims.sub);
  }

  /*
   * 2.1 — JPG / PNG / WEBP up to 5 MB in the "file" field.
   */
  @Post('categories/:id/image')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('mnu.category.update', { scope: 'tenant' })
  @UseInterceptors(IMAGE_UPLOAD)
  setCategoryImage(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: UploadedImage | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MenuCategory> {
    return this.categoriesService.setImage(id, file, user.claims.sub);
  }

  @Delete('categories/:id/image')
  @RequirePermission('mnu.category.update', { scope: 'tenant' })
  removeCategoryImage(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MenuCategory> {
    return this.categoriesService.removeImage(id, user.claims.sub);
  }

  @Delete('categories/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('mnu.category.update', { scope: 'tenant' })
  removeCategory(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    return this.categoriesService.remove(id);
  }

  /* ------------------------------ items --------------------------- */

  @Get('items')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  items(@Query() query: ListItemsQueryDto): Promise<{
    items: MenuItemView[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.itemsService.list(query);
  }

  @Get('items/lookup')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  lookup(@Query() query: LookupQueryDto): Promise<MenuItemDetail> {
    return this.itemsService.lookup(query.barcode);
  }

  @Post('items')
  @RequirePermission('mnu.item.create', { scope: 'tenant' })
  createItem(
    @Body() dto: CreateItemDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MenuItemDetail> {
    return this.itemsService.create(dto, user.claims.sub);
  }

  @Patch('items/reorder')
  @RequirePermission('mnu.item.update', { scope: 'tenant' })
  reorderItems(
    @Body() dto: ReorderDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ updated: number }> {
    return this.itemsService.reorder(dto, user.claims.sub);
  }

  @Get('items/:id')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  item(@Param('id', ParseUUIDPipe) id: string): Promise<MenuItemDetail> {
    return this.itemsService.detail(id);
  }

  @Patch('items/:id')
  @RequirePermission('mnu.item.update', { scope: 'tenant' })
  updateItem(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateItemDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MenuItemDetail> {
    return this.itemsService.update(id, dto, user.claims.sub);
  }

  @Post('items/:id/image')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('mnu.item.update', { scope: 'tenant' })
  @UseInterceptors(IMAGE_UPLOAD)
  setImage(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: UploadedImage | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MenuItemDetail> {
    return this.itemsService.setImage(id, file, user.claims.sub);
  }

  @Delete('items/:id/image')
  @RequirePermission('mnu.item.update', { scope: 'tenant' })
  removeImage(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MenuItemDetail> {
    return this.itemsService.removeImage(id, user.claims.sub);
  }

  /* ------------------------------ 2.2 gallery --------------------- */

  @Get('items/:id/images')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  images(@Param('id', ParseUUIDPipe) id: string): Promise<ItemImage[]> {
    return this.itemsService.images(id);
  }

  @Post('items/:id/images')
  @RequirePermission('mnu.item.update', { scope: 'tenant' })
  @UseInterceptors(IMAGE_WITH_ORIGINAL)
  addImage(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFiles() files: UploadedImageFiles | undefined,
    @Body() body: { edit?: unknown } | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ItemImage[]> {
    return this.itemsService.addImage(id, files, body?.edit, user.claims.sub);
  }

  /* E11.4: replace an image in its place */
  @Put('items/:id/images/:imageId')
  @RequirePermission('mnu.item.update', { scope: 'tenant' })
  @UseInterceptors(IMAGE_WITH_ORIGINAL)
  replaceImage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('imageId', ParseUUIDPipe) imageId: string,
    @UploadedFiles() files: UploadedImageFiles | undefined,
    @Body() body: { edit?: unknown } | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ItemImage[]> {
    return this.itemsService.replaceImage(
      id,
      imageId,
      files,
      body?.edit,
      user.claims.sub,
    );
  }

  /* E11.1: the original (private); mnu.item.update only */
  @Get('items/:id/images/:imageId/original')
  @RequirePermission('mnu.item.update', { scope: 'tenant' })
  async originalImage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('imageId', ParseUUIDPipe) imageId: string,
  ): Promise<StreamableFile> {
    const original = await this.itemsService.originalOf(id, imageId);

    return new StreamableFile(original.buffer, {
      type: original.mime,
      disposition: 'inline',
    });
  }

  @Patch('items/:id/images/:imageId')
  @RequirePermission('mnu.item.update', { scope: 'tenant' })
  updateImage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('imageId', ParseUUIDPipe) imageId: string,
    @Body() dto: UpdateItemImageDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ItemImage[]> {
    return this.itemsService.updateImage(id, imageId, dto, user.claims.sub);
  }

  @Delete('items/:id/images/:imageId')
  @RequirePermission('mnu.item.update', { scope: 'tenant' })
  deleteImage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('imageId', ParseUUIDPipe) imageId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MenuItemDetail> {
    return this.itemsService.deleteImage(id, imageId, user.claims.sub);
  }

  @Post('items/:id/barcodes')
  @RequirePermission('mnu.item.update', { scope: 'tenant' })
  addBarcode(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddBarcodeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MenuItemDetail> {
    return this.itemsService.addBarcode(id, dto, user.claims.sub);
  }

  @Delete('items/:id/barcodes/:barcodeId')
  @RequirePermission('mnu.item.update', { scope: 'tenant' })
  removeBarcode(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('barcodeId', ParseUUIDPipe) barcodeId: string,
  ): Promise<MenuItemDetail> {
    return this.itemsService.removeBarcode(id, barcodeId);
  }

  @Post('items/:id/modifier-groups')
  @RequirePermission('mnu.item_modifier.configure', { scope: 'tenant' })
  async link(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: LinkModifierGroupDto,
  ): Promise<MenuItemDetail> {
    await this.modifiersService.link(id, dto);

    return this.itemsService.detail(id);
  }

  @Patch('items/:id/modifier-groups/:groupId')
  @RequirePermission('mnu.item_modifier.configure', { scope: 'tenant' })
  async relink(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @Body() dto: DisplayOrderDto,
  ): Promise<MenuItemDetail> {
    await this.modifiersService.relink(id, groupId, dto.display_order);

    return this.itemsService.detail(id);
  }

  @Delete('items/:id/modifier-groups/:groupId')
  @RequirePermission('mnu.item_modifier.configure', { scope: 'tenant' })
  async unlink(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
  ): Promise<MenuItemDetail> {
    await this.modifiersService.unlink(id, groupId);

    return this.itemsService.detail(id);
  }

  /* ------------------------------ modifiers ----------------------- */

  @Get('modifier-groups')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  groups(
    @Query() query: ListModifierGroupsQueryDto,
  ): Promise<ModifierGroupView[]> {
    return this.modifiersService.list(query.include_inactive === 'true');
  }

  @Post('modifier-groups')
  @RequirePermission('mnu.modifier.create', { scope: 'tenant' })
  createGroup(
    @Body() dto: CreateModifierGroupDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ModifierGroupView> {
    return this.modifiersService.create(dto, user.claims.sub);
  }

  @Get('modifier-groups/:id')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  group(@Param('id', ParseUUIDPipe) id: string): Promise<ModifierGroupView> {
    return this.modifiersService.get(id);
  }

  /*
   * 2.12 — the items that use the group.
   */
  @Get('modifier-groups/:id/items')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  groupItems(@Param('id', ParseUUIDPipe) id: string): Promise<{
    group_id: string;
    items: {
      item_id: string;
      item_name: string;
      names: object;
      status: string;
    }[];
  }> {
    return this.modifiersService.groupItems(id);
  }

  /*
   * 2.10 — options switched off per branch (?branch_id=,
   * ?include_expired=true).
   */
  @Get('modifier-overrides')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  modifierOverrides(
    @Query() query: ListModifierOverridesQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<unknown[]> {
    return this.modifiersService.listOverrides(
      query.branch_id,
      query.include_expired === 'true',
      scope,
    );
  }

  @Patch('modifier-groups/:id')
  @RequirePermission('mnu.modifier.update', { scope: 'tenant' })
  updateGroup(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateModifierGroupDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ModifierGroupView> {
    return this.modifiersService.update(id, dto, user.claims.sub);
  }

  @Post('modifier-groups/:id/options')
  @RequirePermission('mnu.modifier.update', { scope: 'tenant' })
  addOption(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ModifierOptionDto,
  ): Promise<ModifierGroupView> {
    return this.modifiersService.addOption(id, dto);
  }

  @Patch('modifier-options/:id')
  @RequirePermission('mnu.modifier.update', { scope: 'tenant' })
  updateOption(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateModifierOptionDto,
  ): Promise<ModifierGroupView> {
    return this.modifiersService.updateOption(id, dto);
  }

  @Post('modifier-options/:id/branch-overrides')
  @RequirePermission('mnu.item_modifier.override_branch', { scope: 'any' })
  disableInBranch(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: BranchOverrideDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ModifierGroupView> {
    return this.modifiersService.disableInBranch(
      id,
      dto,
      user.claims.sub,
      scope,
    );
  }

  @Delete('modifier-options/:id/branch-overrides/:branchId')
  @RequirePermission('mnu.item_modifier.override_branch', { scope: 'any' })
  enableInBranch(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ModifierGroupView> {
    return this.modifiersService.enableInBranch(id, branchId, scope);
  }
}
