import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { DataScope } from '../../auth/authorization/data-scope';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { DrcAuthService } from './drc-auth.service';
import { DrcCombosService } from './drc-combos.service';
import { DrcOrdersService } from './drc-orders.service';
import { DrcPaymentPostingService } from './drc-payment-posting.service';
import { DrcPushService } from './drc-push.service';
import {
  DrcCustomerGuard,
  DrcSession,
  DrcSessionGuard,
} from './drc-session.guard';
import { DrcSocialService } from './drc-social.service';
import {
  AddCartComboDto,
  CodCollectedDto,
  RegisterDeviceDto,
  RemoveDeviceDto,
  SendPushDto,
  SettlementsQueryDto,
  SocialLinkDto,
  SocialLoginDto,
  UpdateCartComboDto,
} from './dto/drc-n8.dto';
import type { DrcSessionContext } from './drc.types';
import type { SocialProviderCode } from './providers/drc-n8-providers';

enum SocialParam {
  google = 'google',
  apple = 'apple',
  facebook = 'facebook',
}

/* N8_MISC: public customer API additions (combos, push devices, social login) */
@Controller('public')
export class DrcN8PublicController {
  constructor(
    private readonly auth: DrcAuthService,
    private readonly combos: DrcCombosService,
    private readonly push: DrcPushService,
    private readonly social: DrcSocialService,
  ) {}

  /* ---------------- social login (open) ---------------- */

  @Post('direct/auth/social')
  @HttpCode(HttpStatus.OK)
  socialLogin(@Body() dto: SocialLoginDto, @Ip() ip: string) {
    return this.social.login(dto, ip);
  }

  /* ---------------- combos in the cart (guest or customer) ---------------- */

  @Post('direct/cart/combos')
  @UseGuards(DrcSessionGuard)
  addCombo(
    @DrcSession() session: DrcSessionContext,
    @Body() dto: AddCartComboDto,
  ) {
    this.auth.throttle(`cart:${session.id}`, 60);

    return this.combos.add(session, dto);
  }

  @Patch('direct/cart/combos/:comboLineId')
  @UseGuards(DrcSessionGuard)
  updateCombo(
    @DrcSession() session: DrcSessionContext,
    @Param('comboLineId', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCartComboDto,
  ) {
    return this.combos.update(session, id, dto);
  }

  @Delete('direct/cart/combos/:comboLineId')
  @UseGuards(DrcSessionGuard)
  removeCombo(
    @DrcSession() session: DrcSessionContext,
    @Param('comboLineId', ParseUUIDPipe) id: string,
  ) {
    return this.combos.remove(session, id);
  }

  /* ---------------- customer only: push devices, social links ---------------- */

  @Put('direct/me/devices')
  @UseGuards(DrcCustomerGuard)
  registerDevice(
    @DrcSession() session: DrcSessionContext,
    @Body() dto: RegisterDeviceDto,
  ) {
    return this.push.registerDevice(session.customer_id as string, dto);
  }

  @Post('direct/me/devices/actions/remove')
  @HttpCode(HttpStatus.OK)
  @UseGuards(DrcCustomerGuard)
  removeDevice(
    @DrcSession() session: DrcSessionContext,
    @Body() dto: RemoveDeviceDto,
  ) {
    return this.push.removeDevice(session.customer_id as string, dto.token);
  }

  @Get('direct/me/social')
  @UseGuards(DrcCustomerGuard)
  socialIdentities(@DrcSession() session: DrcSessionContext) {
    return this.social.identities(session.customer_id as string);
  }

  @Post('direct/me/social/link')
  @HttpCode(HttpStatus.OK)
  @UseGuards(DrcCustomerGuard)
  linkSocial(
    @DrcSession() session: DrcSessionContext,
    @Body() dto: SocialLinkDto,
  ) {
    return this.social.linkIdentity(session.customer_id as string, dto);
  }

  @Delete('direct/me/social/:provider')
  @UseGuards(DrcCustomerGuard)
  unlinkSocial(
    @DrcSession() session: DrcSessionContext,
    @Param('provider', new ParseEnumPipe(SocialParam))
    provider: SocialProviderCode,
  ) {
    return this.social.unlink(session.customer_id as string, provider);
  }
}

/* N8_MISC: staff side - posting online / COD money into the POS, push log */
@Controller('direct')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DrcN8AdminController {
  constructor(
    private readonly orders: DrcOrdersService,
    private readonly posting: DrcPaymentPostingService,
    private readonly push: DrcPushService,
  ) {}

  /* the driver / branch confirms the cash of a COD order: posts it to the POS (cash session + invoice + journal) */
  @Post('orders/:id/actions/cod-collected')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drc.order.manage', { scope: 'any' })
  async codCollected(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CodCollectedDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    await this.orders.getForStaff(id, scope);

    return this.posting.codCollected(id, dto.terminal_id);
  }

  /* retry the POS payment of an online-paid order */
  @Post('orders/:id/actions/post-payment')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drc.order.manage', { scope: 'any' })
  async postPayment(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    await this.orders.getForStaff(id, scope);

    return this.posting.settle(id);
  }

  @Get('payment-settlements')
  @RequirePermission('drc.order.view', { scope: 'any' })
  settlements(@Query() query: SettlementsQueryDto) {
    return this.posting.list(query.status);
  }

  @Get('push/log')
  @RequirePermission('drc.order.view', { scope: 'any' })
  pushLog(@Query('customer_id') customerId?: string) {
    return this.push.log(customerId);
  }

  /* a service message to one customer (transactional only) */
  @Post('push/send')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drc.order.manage', { scope: 'any' })
  send(@Body() dto: SendPushDto) {
    return this.push.sendToCustomer(
      dto.customer_id,
      'staff.message',
      dto.title,
      dto.body,
    );
  }
}
