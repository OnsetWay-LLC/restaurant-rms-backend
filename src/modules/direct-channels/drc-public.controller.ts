import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import { DrcAccountService } from './drc-account.service';
import { DrcAuthService } from './drc-auth.service';
import { DrcCartService } from './drc-cart.service';
import { DrcCoverageService } from './drc-coverage.service';
import { DrcMenuService } from './drc-menu.service';
import { DrcOrdersService } from './drc-orders.service';
import { DrcReservationsService } from './drc-reservations.service';
import {
  DrcCustomerGuard,
  DrcSession,
  DrcSessionGuard,
} from './drc-session.guard';
import {
  AddCartLineDto,
  AddressDto,
  AvailabilityQueryDto,
  BranchCodeQueryDto,
  CancelReservationDto,
  CheckoutDto,
  CoverageQueryDto,
  CreateReservationDto,
  GuestSessionDto,
  ListQueryDto,
  OtpRequestDto,
  OtpVerifyDto,
  PublicMenuQueryDto,
  RefreshDto,
  UpdateAddressDto,
  UpdateCartDto,
  UpdateCartLineDto,
  UpdateProfileDto,
} from './dto/drc-public.dto';
import { CancelOrderDto } from './dto/drc-admin.dto';
import type { DrcSessionContext } from './drc.types';

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,40}$/;

/*
 * PUBLIC customer API (no staff JWT). Three levels:
 *  - open: menu, branches, coverage, offers, order tracking by token, auth
 *  - session (guest OR customer): cart, checkout, order, reservations
 *  - customer only: account, addresses, history, reorder, favourites, loyalty
 * The session token is "Authorization: Bearer drc_..." (see DrcAuthService).
 */
@Controller('public')
export class DrcPublicController {
  constructor(
    private readonly menu: DrcMenuService,
    private readonly auth: DrcAuthService,
    private readonly cart: DrcCartService,
    private readonly orders: DrcOrdersService,
    private readonly account: DrcAccountService,
    private readonly coverage: DrcCoverageService,
    private readonly reservations: DrcReservationsService,
  ) {}

  /* ---------------- open ---------------- */

  /* branch-menu + PUBLISHED branding (no staff names) + restaurant_name + SEO + allergens */
  @Get('menu/:branch_code')
  publicMenu(
    @Param('branch_code') code: string,
    @Query() query: PublicMenuQueryDto,
    @Ip() ip: string,
  ) {
    this.auth.throttle(`menu:${ip}`, 120);

    return this.menu.publicMenu(code, query);
  }

  @Get('direct/branches')
  branches() {
    return this.coverage.branches();
  }

  @Get('direct/branches/nearest')
  nearest(@Query() query: CoverageQueryDto) {
    return this.coverage.nearest(query.latitude, query.longitude);
  }

  @Get('direct/coverage')
  check(@Query() query: CoverageQueryDto, @Ip() ip: string) {
    this.auth.throttle(`coverage:${ip}`, 60);

    return this.coverage.check(
      query.latitude,
      query.longitude,
      query.order_amount,
      query.branch_code,
    );
  }

  @Get('direct/offers')
  offers(@Query() query: BranchCodeQueryDto) {
    return this.account.offers(query.branch_code);
  }

  @Get('direct/orders/track/:token')
  async track(@Param('token') token: string, @Ip() ip: string) {
    this.auth.throttle(`track:${ip}`, 120);

    if (!TOKEN_SHAPE.test(token)) {
      return this.orders.track('invalid-token-shape');
    }

    return this.orders.track(token);
  }

  @Get('direct/reservations/availability')
  availability(@Query() query: AvailabilityQueryDto, @Ip() ip: string) {
    this.auth.throttle(`avail:${ip}`, 60);

    return this.reservations.availability(query);
  }

  /* ---------------- auth ---------------- */

  @Post('direct/auth/guest')
  guest(@Body() dto: GuestSessionDto, @Ip() ip: string) {
    return this.auth.guest(dto, ip);
  }

  @Post('direct/auth/otp/request')
  @HttpCode(HttpStatus.OK)
  requestOtp(@Body() dto: OtpRequestDto, @Ip() ip: string) {
    return this.auth.requestOtp(dto, ip);
  }

  @Post('direct/auth/otp/verify')
  @HttpCode(HttpStatus.OK)
  verifyOtp(@Body() dto: OtpVerifyDto, @Ip() ip: string) {
    return this.auth.verifyOtp(dto, ip);
  }

  @Post('direct/auth/refresh')
  @HttpCode(HttpStatus.OK)
  refresh(@Body() dto: RefreshDto, @Ip() ip: string) {
    return this.auth.refresh(dto.refresh_token, ip);
  }

  @Post('direct/auth/logout')
  @HttpCode(HttpStatus.OK)
  @UseGuards(DrcSessionGuard)
  logout(@DrcSession() session: DrcSessionContext) {
    return this.auth.logout(session.id);
  }

  /* ---------------- cart / checkout (guest or customer) ---------------- */

  @Get('direct/cart')
  @UseGuards(DrcSessionGuard)
  getCart(@DrcSession() session: DrcSessionContext) {
    return this.cart.view(session);
  }

  @Put('direct/cart')
  @UseGuards(DrcSessionGuard)
  updateCart(
    @DrcSession() session: DrcSessionContext,
    @Body() dto: UpdateCartDto,
  ) {
    return this.cart.update(session, dto);
  }

  @Delete('direct/cart')
  @UseGuards(DrcSessionGuard)
  clearCart(@DrcSession() session: DrcSessionContext) {
    return this.cart.clear(session);
  }

  @Post('direct/cart/lines')
  @UseGuards(DrcSessionGuard)
  addLine(
    @DrcSession() session: DrcSessionContext,
    @Body() dto: AddCartLineDto,
  ) {
    this.auth.throttle(`cart:${session.id}`, 60);

    return this.cart.addLine(session, dto);
  }

  @Patch('direct/cart/lines/:lineId')
  @UseGuards(DrcSessionGuard)
  updateLine(
    @DrcSession() session: DrcSessionContext,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: UpdateCartLineDto,
  ) {
    return this.cart.updateLine(session, lineId, dto);
  }

  @Delete('direct/cart/lines/:lineId')
  @UseGuards(DrcSessionGuard)
  removeLine(
    @DrcSession() session: DrcSessionContext,
    @Param('lineId', ParseUUIDPipe) lineId: string,
  ) {
    return this.cart.removeLine(session, lineId);
  }

  /* the server-side price quote (same as GET cart) */
  @Post('direct/cart/quote')
  @HttpCode(HttpStatus.OK)
  @UseGuards(DrcSessionGuard)
  quote(@DrcSession() session: DrcSessionContext) {
    return this.cart.view(session);
  }

  @Post('direct/checkout')
  @UseGuards(DrcSessionGuard)
  checkout(
    @DrcSession() session: DrcSessionContext,
    @Body() dto: CheckoutDto,
    @Ip() ip: string,
  ) {
    return this.orders.checkout(session, dto, ip);
  }

  @Get('direct/orders/:id')
  @UseGuards(DrcSessionGuard)
  order(
    @DrcSession() session: DrcSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.orders.detailFor(id, session);
  }

  @Post('direct/orders/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @UseGuards(DrcSessionGuard)
  cancelOrder(
    @DrcSession() session: DrcSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelOrderDto,
  ) {
    return this.orders.cancelByCustomer(id, session, dto.reason);
  }

  @Post('direct/reservations')
  @UseGuards(DrcSessionGuard)
  createReservation(
    @DrcSession() session: DrcSessionContext,
    @Body() dto: CreateReservationDto,
  ) {
    this.auth.throttle(`rsv:${session.id}`, 10);

    return this.reservations.create(session, dto);
  }

  @Post('direct/reservations/:code/cancel')
  @HttpCode(HttpStatus.OK)
  @UseGuards(DrcSessionGuard)
  cancelReservation(
    @DrcSession() session: DrcSessionContext,
    @Param('code') code: string,
    @Body() dto: CancelReservationDto,
  ) {
    return this.reservations.cancel(session, code, dto);
  }

  /* ---------------- customer only ---------------- */

  @Get('direct/me')
  @UseGuards(DrcCustomerGuard)
  me(@DrcSession() session: DrcSessionContext) {
    return this.account.me(session);
  }

  @Patch('direct/me')
  @UseGuards(DrcCustomerGuard)
  updateMe(
    @DrcSession() session: DrcSessionContext,
    @Body() dto: UpdateProfileDto,
  ) {
    return this.account.updateMe(session, dto);
  }

  @Get('direct/me/addresses')
  @UseGuards(DrcCustomerGuard)
  addresses(@DrcSession() session: DrcSessionContext) {
    return this.account.addresses(session);
  }

  @Post('direct/me/addresses')
  @UseGuards(DrcCustomerGuard)
  addAddress(
    @DrcSession() session: DrcSessionContext,
    @Body() dto: AddressDto,
  ) {
    return this.account.addAddress(session, dto);
  }

  @Patch('direct/me/addresses/:id')
  @UseGuards(DrcCustomerGuard)
  updateAddress(
    @DrcSession() session: DrcSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAddressDto,
  ) {
    return this.account.updateAddress(session, id, dto);
  }

  @Post('direct/me/addresses/:id/default')
  @HttpCode(HttpStatus.OK)
  @UseGuards(DrcCustomerGuard)
  defaultAddress(
    @DrcSession() session: DrcSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.account.setDefaultAddress(session, id);
  }

  @Delete('direct/me/addresses/:id')
  @UseGuards(DrcCustomerGuard)
  deleteAddress(
    @DrcSession() session: DrcSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.account.deleteAddress(session, id);
  }

  @Get('direct/me/orders')
  @UseGuards(DrcCustomerGuard)
  history(
    @DrcSession() session: DrcSessionContext,
    @Query() query: ListQueryDto,
  ) {
    return this.orders.history(session, query.page, query.limit);
  }

  @Post('direct/me/orders/:id/reorder')
  @HttpCode(HttpStatus.OK)
  @UseGuards(DrcCustomerGuard)
  reorder(
    @DrcSession() session: DrcSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.account.reorder(session, id);
  }

  @Get('direct/me/favorites')
  @UseGuards(DrcCustomerGuard)
  favorites(
    @DrcSession() session: DrcSessionContext,
    @Query() query: BranchCodeQueryDto,
  ) {
    return this.account.favorites(session, query.branch_code);
  }

  @Put('direct/me/favorites/:itemId')
  @UseGuards(DrcCustomerGuard)
  addFavorite(
    @DrcSession() session: DrcSessionContext,
    @Param('itemId', ParseUUIDPipe) itemId: string,
  ) {
    return this.account.addFavorite(session, itemId);
  }

  @Delete('direct/me/favorites/:itemId')
  @UseGuards(DrcCustomerGuard)
  removeFavorite(
    @DrcSession() session: DrcSessionContext,
    @Param('itemId', ParseUUIDPipe) itemId: string,
  ) {
    return this.account.removeFavorite(session, itemId);
  }

  @Get('direct/me/loyalty')
  @UseGuards(DrcCustomerGuard)
  loyalty(@DrcSession() session: DrcSessionContext) {
    return this.account.loyaltySummary(session);
  }

  @Get('direct/me/reservations')
  @UseGuards(DrcCustomerGuard)
  myReservations(@DrcSession() session: DrcSessionContext) {
    return this.reservations.mine(session);
  }
}
