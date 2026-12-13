import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Ip,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Sse,
  UnauthorizedException,
} from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import {
  distinctUntilChanged,
  from,
  map,
  switchMap,
  take,
  takeWhile,
  timer,
} from 'rxjs';
import type { Observable } from 'rxjs';

import {
  AddDraftItemDto,
  BoardQueryDto,
  CreateServiceRequestDto,
  DeviceQueryDto,
  DraftContactDto,
  SubmitDraftDto,
  TrackerNotifyDto,
  TrackerPushDto,
  UpdateDraftItemDto,
} from './dto/qr-public.dto';
import { QrBillFiguresService } from './qr-bill-figures.service';
import { QrDraftsService } from './qr-drafts.service';
import { QrIdentityService } from './qr-identity.service';
import { QrMenuService } from './qr-menu.service';
import { QrRateLimiter } from './qr-rate-limiter.service';
import { QrRequestsService } from './qr-requests.service';
import { QrSessionService } from './qr-session.service';
import { QrTrackerService } from './qr-tracker.service';
import { SESSION_EXPIRED } from './qr.constants';
import type { LooseSessionContext } from './qr.types';

const MINUTE = 60_000;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,40}$/;

/*
 * PUBLIC endpoints (no JWT) - what a guest phone, the receipt QR page and the
 * hall screen call. Guests are identified only by the table SESSION token
 * (in the path, so no custom CORS header is needed) and by a device id they
 * invent. Every call is rate-limited per IP and per session / token.
 */
@Controller('public/qr')
export class QrPublicController {
  constructor(
    private readonly sessions: QrSessionService,
    private readonly requests: QrRequestsService,
    private readonly drafts: QrDraftsService,
    private readonly menu: QrMenuService,
    private readonly tracker: QrTrackerService,
    private readonly limiter: QrRateLimiter,
    private readonly identity: QrIdentityService,
    private readonly billFigures: QrBillFiguresService,
  ) {}

  /* ip budget + a per-token budget, then the session itself */
  private async session(
    ip: string,
    sessionToken: string,
    write: boolean,
  ): Promise<LooseSessionContext> {
    this.limiter.check(`ip:${ip}`, 240, MINUTE);

    if (!TOKEN_SHAPE.test(sessionToken)) {
      throw new UnauthorizedException(SESSION_EXPIRED);
    }

    this.limiter.check(
      `s:${sessionToken}:${write ? 'w' : 'r'}`,
      write ? 40 : 120,
      MINUTE,
    );

    return this.sessions.requireForDraft(sessionToken);
  }

  /* Q1: same limits, but the table may have no open order (requests, menu, state) */
  private async looseSession(
    ip: string,
    sessionToken: string,
    write: boolean,
  ): Promise<LooseSessionContext> {
    this.limiter.check(`ip:${ip}`, 240, MINUTE);

    if (!TOKEN_SHAPE.test(sessionToken)) {
      throw new UnauthorizedException(SESSION_EXPIRED);
    }

    this.limiter.check(
      `s:${sessionToken}:${write ? 'w' : 'r'}`,
      write ? 40 : 120,
      MINUTE,
    );

    return this.sessions.requireLoose(sessionToken);
  }

  private publicLimit(ip: string, kind: string, limit: number): void {
    this.limiter.check(`ip:${ip}:${kind}`, limit, MINUTE);
  }

  /* ---------- F1 entry ---------- */

  @Get('t/:tableQrToken/session')
  scan(@Param('tableQrToken') token: string, @Ip() ip: string) {
    this.publicLimit(ip, 'scan', 20);
    this.limiter.check(`t:${token}`, 30, MINUTE);

    if (!TOKEN_SHAPE.test(token)) {
      throw new NotFoundException({
        code: 'QR_TABLE_NOT_FOUND',
        message: 'This QR code is not in use.',
      });
    }

    return this.sessions.scan(token);
  }

  /* ---------- guest session ---------- */

  @Get('s/:sessionToken')
  async state(@Param('sessionToken') token: string, @Ip() ip: string) {
    return this.drafts.state(await this.looseSession(ip, token, false));
  }

  /* T6: the table bill the guest sees on the phone (never cached) */
  @Get('s/:sessionToken/bill')
  @Header('Cache-Control', 'no-store')
  async bill(@Param('sessionToken') token: string, @Ip() ip: string) {
    const ctx = await this.looseSession(ip, token, false);

    return this.billFigures.bill(ctx.order?.id ?? null);
  }

  @Get('s/:sessionToken/menu')
  async menuOf(@Param('sessionToken') token: string, @Ip() ip: string) {
    const ctx = await this.looseSession(ip, token, false);
    const identity = await this.identity.get();

    return {
      ...(await this.menu.menu(ctx.table.branch_id)),
      restaurant_name: identity.restaurant_name,
      branding: identity.branding,
    };
  }

  @Post('s/:sessionToken/requests')
  async createRequest(
    @Param('sessionToken') token: string,
    @Body() dto: CreateServiceRequestDto,
    @Ip() ip: string,
  ) {
    const ctx = await this.looseSession(ip, token, true);

    this.limiter.check(`req:${ctx.session.id}`, 6, MINUTE);

    return this.requests.create(ctx, dto);
  }

  @Get('s/:sessionToken/requests')
  async listRequests(@Param('sessionToken') token: string, @Ip() ip: string) {
    return this.requests.listForSession(
      await this.looseSession(ip, token, false),
    );
  }

  @Delete('s/:sessionToken/requests/:requestId')
  async cancelRequest(
    @Param('sessionToken') token: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Ip() ip: string,
  ) {
    return this.requests.cancel(
      await this.looseSession(ip, token, true),
      requestId,
    );
  }

  @Post('s/:sessionToken/draft/items')
  async addItem(
    @Param('sessionToken') token: string,
    @Body() dto: AddDraftItemDto,
    @Ip() ip: string,
  ) {
    return this.drafts.addItem(await this.session(ip, token, true), dto);
  }

  @Patch('s/:sessionToken/draft/items/:itemId')
  async updateItem(
    @Param('sessionToken') token: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: UpdateDraftItemDto,
    @Ip() ip: string,
  ) {
    return this.drafts.updateItem(
      await this.session(ip, token, true),
      itemId,
      dto,
    );
  }

  @Delete('s/:sessionToken/draft/items/:itemId')
  async removeItem(
    @Param('sessionToken') token: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Query() query: DeviceQueryDto,
    @Ip() ip: string,
  ) {
    return this.drafts.removeItem(
      await this.session(ip, token, true),
      itemId,
      query.device_id,
    );
  }

  @Put('s/:sessionToken/draft/contact')
  async contact(
    @Param('sessionToken') token: string,
    @Body() dto: DraftContactDto,
    @Ip() ip: string,
  ) {
    const ctx = await this.session(ip, token, true);

    this.limiter.check(`contact:${ctx.session.id}`, 5, MINUTE);

    return this.drafts.setContact(ctx, dto);
  }

  @Post('s/:sessionToken/draft/submit')
  @HttpCode(HttpStatus.OK)
  async submit(
    @Param('sessionToken') token: string,
    @Body() dto: SubmitDraftDto,
    @Ip() ip: string,
  ) {
    const ctx = await this.session(ip, token, true);

    this.limiter.check(`submit:${ctx.session.id}`, 5, MINUTE);

    return this.drafts.submit(ctx, dto);
  }

  /* ---------- F6 / F7 tracker ---------- */

  @Get('o/:trackerToken')
  trackerStatus(@Param('trackerToken') token: string, @Ip() ip: string) {
    this.publicLimit(ip, 'tracker', 90);

    return this.tracker.publicStatus(token);
  }

  /* status page as Server-Sent Events: one event per change, closes when the order is finished */
  @Sse('o/:trackerToken/stream')
  trackerStream(
    @Param('trackerToken') token: string,
    @Ip() ip: string,
  ): Observable<MessageEvent> {
    this.publicLimit(ip, 'stream', 10);

    return timer(0, 3000).pipe(
      take(2400),
      switchMap(() => from(this.tracker.publicStatus(token))),
      takeWhile(
        (status) =>
          status.status !== 'completed' && status.status !== 'cancelled',
        true,
      ),
      map((status) => JSON.stringify(status)),
      distinctUntilChanged(),
      map((data: string) => ({
        type: 'tracker',
        data: JSON.parse(data) as object,
      })),
    );
  }

  @Post('o/:trackerToken/notify')
  @HttpCode(HttpStatus.OK)
  setNotify(
    @Param('trackerToken') token: string,
    @Body() dto: TrackerNotifyDto,
    @Ip() ip: string,
  ) {
    this.publicLimit(ip, 'tracker-write', 10);

    return this.tracker.setNotify(token, dto);
  }

  @Post('o/:trackerToken/push')
  @HttpCode(HttpStatus.OK)
  subscribePush(
    @Param('trackerToken') token: string,
    @Body() dto: TrackerPushDto,
    @Ip() ip: string,
  ) {
    this.publicLimit(ip, 'tracker-write', 10);

    return this.tracker.subscribePush(token, dto);
  }

  @Get('push/config')
  pushConfig(@Ip() ip: string) {
    this.publicLimit(ip, 'push-config', 60);

    return this.tracker.pushConfig();
  }

  /* ---------- F8 hall screen ---------- */

  @Get('board')
  board(@Query() query: BoardQueryDto, @Ip() ip: string) {
    this.publicLimit(ip, 'board', 90);

    return this.tracker.board(query.branch);
  }
}
