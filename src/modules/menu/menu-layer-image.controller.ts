import {
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';

import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { MenuChangedInterceptor } from './menu-changed.interceptor';
import {
  MAX_LAYER_IMAGE_SIZE,
  MenuLayerImageService,
} from './menu-layer-image.service';
import { MenuUploadInterceptor } from './menu-upload.interceptor';
import type { ModifierGroupView, UploadedImage } from './menu.types';

const LAYER_UPLOAD = MenuUploadInterceptor(MAX_LAYER_IMAGE_SIZE);

/*
 * POST / DELETE /menu/modifier-options/:id/layer-image — same
 * permission as editing an option (mnu.modifier.update).
 */
@Controller('menu/modifier-options')
@UseGuards(JwtAuthGuard, PermissionGuard)
@UseInterceptors(MenuChangedInterceptor)
export class MenuLayerImageController {
  constructor(private readonly layerImages: MenuLayerImageService) {}

  @Post(':id/layer-image')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('mnu.modifier.update', { scope: 'tenant' })
  @UseInterceptors(LAYER_UPLOAD)
  set(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: UploadedImage | undefined,
  ): Promise<ModifierGroupView> {
    return this.layerImages.set(id, file);
  }

  @Delete(':id/layer-image')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('mnu.modifier.update', { scope: 'tenant' })
  remove(@Param('id', ParseUUIDPipe) id: string): Promise<ModifierGroupView> {
    return this.layerImages.remove(id);
  }
}
