import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../../auth/guards/permission.guard';

import { SaComplianceCsidDto, SaGenerateCsrDto } from './sa-actions.dto';
import { SaOnboardingService } from './sa-onboarding.service';

/*
 * ZATCA onboarding actions of the unit. They are a path of their own
 * (settings/SA/actions/...) next to the generic settings endpoints and need the
 * same permission as changing the settings.
 */
@Controller('einvoicing/settings/SA/actions')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class EinSaActionsController {
  constructor(private readonly onboarding: SaOnboardingService) {}

  @Post('generate-csr')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ein.settings.configure', { scope: 'any' })
  generateCsr(
    @Body() dto: SaGenerateCsrDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.onboarding.generateCsr(dto.force === true, user.claims.sub);
  }

  @Post('compliance-csid')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ein.settings.configure', { scope: 'any' })
  complianceCsid(
    @Body() dto: SaComplianceCsidDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.onboarding.complianceCsid(dto.otp, user.claims.sub);
  }

  @Post('run-compliance-checks')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ein.settings.configure', { scope: 'any' })
  runComplianceChecks(@CurrentUser() user: AuthenticatedUserContext) {
    return this.onboarding.runComplianceChecks(user.claims.sub);
  }

  @Post('production-csid')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ein.settings.configure', { scope: 'any' })
  productionCsid(@CurrentUser() user: AuthenticatedUserContext) {
    return this.onboarding.productionCsid(user.claims.sub);
  }
}
