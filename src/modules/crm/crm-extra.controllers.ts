import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { AddressesService } from './addresses/addresses.service';
import {
  CompleteDsarDto,
  CreateAddressDto,
  CreateDsarDto,
  CreateNoteDto,
  CreateOccasionDto,
  CreateSegmentDto,
  ListDsarQueryDto,
  ListWalletTxQueryDto,
  MergeCustomersDto,
  RejectDsarDto,
  RetentionQueryDto,
  SegmentMembersQueryDto,
  SegmentPreviewDto,
  UpcomingOccasionsQueryDto,
  UpdateAddressDto,
  UpdateCrmSettingsDto,
  UpdateNoteDto,
  UpdateSegmentDto,
  WalletAdjustDto,
  WalletTopupDto,
} from './dto/crm-extra.dto';
import { PrivacyService } from './dsar/privacy.service';
import { MergeService } from './merge/merge.service';
import { NotesService } from './notes/notes.service';
import { OccasionsService } from './occasions/occasions.service';
import { SegmentsService } from './segments/segments.service';
import { CrmSettingsService } from './settings/crm-settings.service';
import { CrmStatsService } from './stats/crm-stats.service';
import { WalletService } from './wallet/wallet.service';

/* the money operations need a client-generated key (8–100 chars) */
function requireKey(key: string | undefined): string {
  if (!key || key.length < 8 || key.length > 100) {
    throw new BadRequestException({
      code: 'IDEMPOTENCY_KEY_INVALID',
      message: 'The Idempotency-Key header (8 to 100 characters) is required.',
    });
  }

  return key;
}

@Controller('customers/:customerId/addresses')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class AddressesController {
  constructor(private readonly addresses: AddressesService) {}

  @Get()
  @RequirePermission('crm.address.view', { scope: 'any' })
  list(@Param('customerId', ParseUUIDPipe) customerId: string) {
    return this.addresses.list(customerId);
  }

  @Post()
  @RequirePermission('crm.address.manage', { scope: 'any' })
  create(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: CreateAddressDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.addresses.create(customerId, dto, user);
  }

  @Patch(':addressId')
  @RequirePermission('crm.address.manage', { scope: 'any' })
  update(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Param('addressId', ParseUUIDPipe) addressId: string,
    @Body() dto: UpdateAddressDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.addresses.update(customerId, addressId, dto, user);
  }

  @Delete(':addressId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('crm.address.manage', { scope: 'any' })
  remove(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Param('addressId', ParseUUIDPipe) addressId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.addresses.remove(customerId, addressId, user);
  }
}

@Controller('customers/:customerId/notes')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Get()
  @RequirePermission('crm.note.view', { scope: 'any' })
  list(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.notes.list(customerId, user);
  }

  @Post()
  @RequirePermission('crm.note.manage', { scope: 'any' })
  create(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: CreateNoteDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.notes.create(customerId, dto, user);
  }

  @Patch(':noteId')
  @RequirePermission('crm.note.manage', { scope: 'any' })
  update(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Param('noteId', ParseUUIDPipe) noteId: string,
    @Body() dto: UpdateNoteDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.notes.update(customerId, noteId, dto, user);
  }

  @Delete(':noteId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('crm.note.manage', { scope: 'any' })
  remove(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Param('noteId', ParseUUIDPipe) noteId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.notes.remove(customerId, noteId, user);
  }
}

@Controller()
@UseGuards(JwtAuthGuard, PermissionGuard)
export class OccasionsController {
  constructor(private readonly occasions: OccasionsService) {}

  @Get('crm/occasions/upcoming')
  @RequirePermission('crm.occasion.view', { scope: 'any' })
  upcoming(@Query() query: UpcomingOccasionsQueryDto) {
    return this.occasions.upcoming(query);
  }

  @Get('customers/:customerId/occasions')
  @RequirePermission('crm.occasion.view', { scope: 'any' })
  list(@Param('customerId', ParseUUIDPipe) customerId: string) {
    return this.occasions.list(customerId);
  }

  @Post('customers/:customerId/occasions')
  @RequirePermission('crm.occasion.manage', { scope: 'any' })
  create(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: CreateOccasionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.occasions.create(customerId, dto, user);
  }

  @Delete('customers/:customerId/occasions/:occasionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('crm.occasion.manage', { scope: 'any' })
  remove(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Param('occasionId', ParseUUIDPipe) occasionId: string,
  ) {
    return this.occasions.remove(customerId, occasionId);
  }
}

@Controller('customers/:customerId/wallet')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class WalletController {
  constructor(private readonly wallet: WalletService) {}

  @Get()
  @RequirePermission('crm.wallet.view', { scope: 'any' })
  get(@Param('customerId', ParseUUIDPipe) customerId: string) {
    return this.wallet.get(customerId);
  }

  @Get('transactions')
  @RequirePermission('crm.wallet.view', { scope: 'any' })
  list(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Query() query: ListWalletTxQueryDto,
  ) {
    return this.wallet.list(customerId, query);
  }

  @Post('topups')
  @RequirePermission('crm.wallet.topup', { scope: 'any' })
  topup(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: WalletTopupDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.wallet.topup(customerId, dto, requireKey(key), user, scope);
  }

  @Post('adjustments')
  @RequirePermission('crm.wallet.adjust', { scope: 'any' })
  adjust(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: WalletAdjustDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.wallet.adjust(customerId, dto, requireKey(key), user, scope);
  }
}

@Controller('crm/segments')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SegmentsController {
  constructor(private readonly segments: SegmentsService) {}

  @Get()
  @RequirePermission('crm.segment.view', { scope: 'any' })
  list() {
    return this.segments.list();
  }

  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('crm.segment.view', { scope: 'any' })
  preview(@Body() dto: SegmentPreviewDto) {
    return this.segments.preview(dto.rules);
  }

  @Post()
  @RequirePermission('crm.segment.manage', { scope: 'any' })
  create(
    @Body() dto: CreateSegmentDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.segments.create(dto, user);
  }

  @Get(':id')
  @RequirePermission('crm.segment.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.segments.get(id);
  }

  @Patch(':id')
  @RequirePermission('crm.segment.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSegmentDto,
  ) {
    return this.segments.update(id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('crm.segment.manage', { scope: 'any' })
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.segments.remove(id);
  }

  @Get(':id/members')
  @RequirePermission('crm.segment.view', { scope: 'any' })
  members(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: SegmentMembersQueryDto,
  ) {
    return this.segments.members(id, query);
  }
}

@Controller('crm')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CrmHealthController {
  constructor(private readonly stats: CrmStatsService) {}

  /* re-runs the health statuses and the VIP demotion rules right now */
  @Post('health/actions/recalculate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('crm.segment.manage', { scope: 'any' })
  async recalculate() {
    const customers = await this.stats.refreshHealth();
    const vip = await this.stats.evaluateAllVip();

    return { customers_updated: customers, vip_customers_checked: vip };
  }
}

@Controller('crm/dsar')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DsarController {
  constructor(private readonly privacy: PrivacyService) {}

  @Get()
  @RequirePermission('crm.dsar.view', { scope: 'any' })
  list(@Query() query: ListDsarQueryDto) {
    return this.privacy.list(query);
  }

  @Post()
  @RequirePermission('crm.dsar.manage', { scope: 'any' })
  create(
    @Body() dto: CreateDsarDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.privacy.create(dto, user);
  }

  @Get(':id')
  @RequirePermission('crm.dsar.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.privacy.get(id);
  }

  @Post(':id/actions/start')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('crm.dsar.manage', { scope: 'any' })
  start(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.privacy.start(id, user);
  }

  @Post(':id/actions/complete')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('crm.dsar.manage', { scope: 'any' })
  complete(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CompleteDsarDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.privacy.complete(id, dto, user);
  }

  @Post(':id/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('crm.dsar.manage', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectDsarDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.privacy.reject(id, dto, user);
  }
}

@Controller('crm/retention')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RetentionController {
  constructor(private readonly privacy: PrivacyService) {}

  @Get('candidates')
  @RequirePermission('crm.privacy.manage', { scope: 'any' })
  candidates(@Query() query: RetentionQueryDto) {
    return this.privacy.retentionCandidates(query);
  }

  /* body: { customer_ids?: string[] } — omitted = every listed candidate */
  @Post('actions/anonymize')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('crm.privacy.manage', { scope: 'any' })
  anonymize(
    @Body() body: { customer_ids?: string[] },
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    const ids = Array.isArray(body?.customer_ids) ? body.customer_ids : null;

    return this.privacy.runRetention(ids, user);
  }
}

@Controller('crm/settings')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CrmSettingsController {
  constructor(private readonly settings: CrmSettingsService) {}

  @Get()
  @RequirePermission('crm.settings.view', { scope: 'any' })
  get() {
    return this.settings.get();
  }

  @Put()
  @RequirePermission('crm.settings.configure', { scope: 'any' })
  update(
    @Body() dto: UpdateCrmSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.settings.update(dto, user);
  }
}

@Controller('customers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CustomerMergeController {
  constructor(private readonly merge: MergeService) {}

  @Post(':customerId/actions/merge')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('crm.customer.merge', { scope: 'any' })
  mergeInto(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: MergeCustomersDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.merge.merge(customerId, dto, user);
  }
}
