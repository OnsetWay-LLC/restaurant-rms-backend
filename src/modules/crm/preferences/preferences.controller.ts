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
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import {
  CreatePreferenceDto,
  UpdatePreferenceDto,
} from '../dto/preference.dto';

import { PreferencesService } from './preferences.service';

/* FR-CRM-005 — preferences and allergies of a customer. */
@Controller('customers/:customerId/preferences')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PreferencesController {
  constructor(private readonly preferences: PreferencesService) {}

  @Get()
  @RequirePermission('crm.preference.view', { scope: 'any' })
  list(@Param('customerId', ParseUUIDPipe) customerId: string) {
    return this.preferences.list(customerId);
  }

  @Post()
  @RequirePermission('crm.preference.manage', { scope: 'any' })
  create(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: CreatePreferenceDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.preferences.create(customerId, dto, user);
  }

  /* X1_REMAINING: edit one preference (value / severity / notes) */
  @Patch(':preferenceId')
  @RequirePermission('crm.preference.manage', { scope: 'any' })
  update(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Param('preferenceId', ParseUUIDPipe) preferenceId: string,
    @Body() dto: UpdatePreferenceDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.preferences.update(customerId, preferenceId, dto, user);
  }

  @Delete(':preferenceId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('crm.preference.manage', { scope: 'any' })
  remove(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Param('preferenceId', ParseUUIDPipe) preferenceId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<void> {
    return this.preferences.remove(customerId, preferenceId, user);
  }
}
