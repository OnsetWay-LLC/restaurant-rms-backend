import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { MAX_MENU_IMAGE_SIZE } from '../menu/menu-image-storage';
import type { UploadedImage } from '../menu/menu.types';

import { SpecCardQueryDto, UpdateSpecCardDto } from './dto/spec-card.dto';
import { RecipeSpecCardService } from './recipe-spec-card.service';
import type { SpecCard } from './recipe-spec-card.types';

/*
 * Multer refuses bigger bodies early; the service checks type + size.
 */
const PHOTO_UPLOAD = FileInterceptor('file', {
  limits: { fileSize: MAX_MENU_IMAGE_SIZE + 1024, files: 1 },
});

/*
 * RCP B-4b — spec card (FR-RCP-014).
 */
@Controller('recipes')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RecipeSpecCardController {
  constructor(private readonly service: RecipeSpecCardService) {}

  @Get(':id/spec-card')
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: SpecCardQueryDto,
  ): Promise<SpecCard> {
    return this.service.get(id, query.version_id);
  }

  @Put(':id/spec-card')
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: SpecCardQueryDto,
    @Body() dto: UpdateSpecCardDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<SpecCard> {
    return this.service.update(
      id,
      query.version_id,
      dto,
      user.authorization.assignments,
      user.claims.sub,
    );
  }

  @Post(':id/spec-card/photo')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  @UseInterceptors(PHOTO_UPLOAD)
  setPhoto(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: SpecCardQueryDto,
    @UploadedFile() file: UploadedImage | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<SpecCard> {
    return this.service.setPhoto(
      id,
      query.version_id,
      file,
      user.authorization.assignments,
      user.claims.sub,
    );
  }

  @Delete(':id/spec-card/photo')
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  removePhoto(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: SpecCardQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<SpecCard> {
    return this.service.removePhoto(
      id,
      query.version_id,
      user.authorization.assignments,
      user.claims.sub,
    );
  }
}
