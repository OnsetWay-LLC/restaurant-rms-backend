import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  MAX_BRANDING_IMAGE_SIZE,
  MenuBrandingService,
  parseVariant,
} from './menu-branding.service';
import type { BrandingResponse } from './menu-branding.types';
import { MenuUploadInterceptor } from './menu-upload.interceptor';
import type { UploadedImage } from './menu.types';

const BRANDING_UPLOAD = MenuUploadInterceptor(MAX_BRANDING_IMAGE_SIZE);

/*
 * Menu branding — the identity of the printed / digital menu
 * (restaurant-wide). Every success returns the same full answer
 * { menu_languages, published, draft } with 200.
 */
@Controller('menu/branding')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class MenuBrandingController {
  constructor(private readonly brandingService: MenuBrandingService) {}

  @Get()
  @RequirePermission('mnu.branding.view', { scope: 'tenant' })
  get(): Promise<BrandingResponse> {
    return this.brandingService.get();
  }

  /*
   * The body is checked by the branding validator (exact error codes
   * with `field`), not by class-validator.
   */
  @Put('draft')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('mnu.branding.configure', { scope: 'tenant' })
  saveDraft(
    @Body() body: Record<string, unknown>,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<BrandingResponse> {
    return this.brandingService.saveDraft(body, user.claims.sub);
  }

  @Post('draft/logo')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('mnu.branding.configure', { scope: 'tenant' })
  @UseInterceptors(BRANDING_UPLOAD)
  uploadLogo(
    @Query('variant') variant: string | undefined,
    @UploadedFile() file: UploadedImage | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<BrandingResponse> {
    return this.brandingService.uploadLogo(
      parseVariant(variant),
      file,
      user.claims.sub,
    );
  }

  @Delete('draft/logo')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('mnu.branding.configure', { scope: 'tenant' })
  removeLogo(
    @Query('variant') variant: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<BrandingResponse> {
    return this.brandingService.removeLogo(
      parseVariant(variant),
      user.claims.sub,
    );
  }

  @Post('draft/cover')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('mnu.branding.configure', { scope: 'tenant' })
  @UseInterceptors(BRANDING_UPLOAD)
  uploadCover(
    @UploadedFile() file: UploadedImage | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<BrandingResponse> {
    return this.brandingService.uploadCover(file, user.claims.sub);
  }

  @Delete('draft/cover')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('mnu.branding.configure', { scope: 'tenant' })
  removeCover(
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<BrandingResponse> {
    return this.brandingService.removeCover(user.claims.sub);
  }

  @Post('publish')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('mnu.branding.configure', { scope: 'tenant' })
  publish(
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<BrandingResponse> {
    return this.brandingService.publish(user.claims.sub);
  }

  @Post('draft/discard')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('mnu.branding.configure', { scope: 'tenant' })
  discard(): Promise<BrandingResponse> {
    return this.brandingService.discard();
  }
}
