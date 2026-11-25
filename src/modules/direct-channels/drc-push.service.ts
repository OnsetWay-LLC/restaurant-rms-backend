import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import { customerStatus } from './drc-orders.service';
import type { RegisterDeviceDto } from './dto/drc-n8.dto';
import { APP, errorMessage } from './drc.constants';
import { DRC_PUSH_PROVIDER } from './providers/drc-n8-providers';
import type {
  CustomerPushProvider,
  PushPlatform,
} from './providers/drc-n8-providers';

interface DeviceRow {
  id: string;
  customer_id: string;
  platform: PushPlatform;
  token: string;
  app_version: string | null;
  is_active: boolean;
  created_at: Date;
  last_seen_at: Date;
}

export interface PushLogRow {
  id: string;
  customer_id: string;
  event: string;
  title: string;
  body: string;
  status: string;
  provider: string;
  provider_ref: string | null;
  error: string | null;
  created_at: Date;
}

interface StatusPushRow {
  id: string;
  order_no: string;
  customer_id: string;
  status: string;
  pos_status: string | null;
  last_status: string | null;
}

export interface PushSendSummary {
  devices: number;
  delivered: number;
  failed: number;
}

/* order status -> customer message (Arabic first, English in data) */
const STATUS_MESSAGES: Record<string, { ar: string; en: string }> = {
  accepted: { ar: 'تم قبول طلبك', en: 'Your order was accepted' },
  preparing: { ar: 'طلبك قيد التحضير', en: 'Your order is being prepared' },
  ready: { ar: 'طلبك جاهز', en: 'Your order is ready' },
  completed: {
    ar: 'تم تسليم طلبك. بالهناء والشفاء',
    en: 'Your order is completed. Enjoy!',
  },
  cancelled: { ar: 'تم إلغاء طلبك', en: 'Your order was cancelled' },
  rejected: { ar: 'تعذر قبول طلبك', en: 'Your order could not be accepted' },
};

/*
 * N8_MISC / FR-DRC-015 - push notifications to customers behind the
 * CustomerPushProvider interface (default: mock, no network). Order status
 * messages are transactional (no marketing consent needed); anything else
 * sent through sendToCustomer must be a service message too - marketing
 * pushes belong to the marketing module with its consent checks.
 */
@Injectable()
export class DrcPushService {
  private readonly logger = new Logger(DrcPushService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    @Inject(DRC_PUSH_PROVIDER) private readonly provider: CustomerPushProvider,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async registerDevice(
    customerId: string,
    dto: RegisterDeviceDto,
  ): Promise<{ registered: true }> {
    await this.db()('drc_device_tokens')
      .withSchema(APP)
      .insert({
        customer_id: customerId,
        platform: dto.platform,
        token: dto.token,
        app_version: dto.app_version ?? null,
        is_active: true,
        last_seen_at: new Date(),
      })
      .onConflict('token')
      .merge({
        customer_id: customerId,
        platform: dto.platform,
        app_version: dto.app_version ?? null,
        is_active: true,
        last_seen_at: new Date(),
      });

    return { registered: true };
  }

  async removeDevice(
    customerId: string,
    token: string,
  ): Promise<{ removed: boolean }> {
    const changed = await this.db()('drc_device_tokens')
      .withSchema(APP)
      .where({ customer_id: customerId, token })
      .update({ is_active: false });

    return { removed: changed > 0 };
  }

  async sendToCustomer(
    customerId: string,
    event: string,
    title: string,
    body: string,
    data: Record<string, string> = {},
  ): Promise<PushSendSummary> {
    const devices = await this.db()('drc_device_tokens')
      .withSchema(APP)
      .where({ customer_id: customerId, is_active: true })
      .select<DeviceRow[]>('*');
    const summary: PushSendSummary = {
      devices: devices.length,
      delivered: 0,
      failed: 0,
    };

    for (const device of devices) {
      const result = await this.provider.send(
        { platform: device.platform, token: device.token },
        { title, body, data: { ...data, event } },
      );

      await this.db()('drc_push_log')
        .withSchema(APP)
        .insert({
          customer_id: customerId,
          device_id: device.id,
          event,
          title: title.slice(0, 100),
          body: body.slice(0, 300),
          status: result.ok ? 'sent' : 'failed',
          provider: this.provider.name,
          provider_ref: result.provider_ref,
          error: result.error,
        });

      if (result.ok) summary.delivered += 1;
      else summary.failed += 1;

      if (result.invalid_token) {
        await this.db()('drc_device_tokens')
          .withSchema(APP)
          .where({ id: device.id })
          .update({ is_active: false });
      }
    }

    return summary;
  }

  async log(
    customerId: string | undefined,
    limit = 100,
  ): Promise<PushLogRow[]> {
    const query = this.db()('drc_push_log')
      .withSchema(APP)
      .orderBy('created_at', 'desc')
      .limit(limit);

    if (customerId) void query.where({ customer_id: customerId });

    return query.select<PushLogRow[]>('*');
  }

  /*
   * Job: tells each customer when the customer-visible status of an order
   * of the last 2 days changed. The first sight of an order records its
   * status without a message (the customer just placed it).
   */
  async pushStatusChanges(limit = 100): Promise<number> {
    const result = await this.db().raw<{ rows: StatusPushRow[] }>(
      `SELECT o.id, o.order_no, o.customer_id, o.status, p.status AS pos_status, s.last_status
         FROM ${APP}.drc_orders o
         LEFT JOIN ${APP}.pos_orders p ON p.id = o.pos_order_id
         LEFT JOIN ${APP}.drc_status_push s ON s.order_id = o.id
        WHERE o.customer_id IS NOT NULL AND o.created_at > now() - interval '2 days'
        ORDER BY o.created_at DESC
        LIMIT ?`,
      [limit],
    );
    const rows = result.rows;
    let sent = 0;

    for (const row of rows) {
      const status = customerStatus(row.status, row.pos_status);

      if (row.last_status === status) continue;

      await this.db()('drc_status_push')
        .withSchema(APP)
        .insert({
          order_id: row.id,
          last_status: status,
          updated_at: new Date(),
        })
        .onConflict('order_id')
        .merge({ last_status: status, updated_at: new Date() });

      const message = STATUS_MESSAGES[status];

      if (row.last_status === null || !message) continue;

      try {
        await this.sendToCustomer(
          row.customer_id,
          `order.${status}`,
          `${row.order_no}`,
          message.ar,
          {
            order_id: row.id,
            order_no: row.order_no,
            status,
            title_en: row.order_no,
            body_en: message.en,
          },
        );
        sent += 1;
      } catch (error) {
        this.logger.warn(
          `Push for order ${row.order_no} failed: ${errorMessage(error)}`,
        );
      }
    }

    return sent;
  }
}
