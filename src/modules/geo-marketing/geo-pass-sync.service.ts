import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type { ListPassesQueryDto, VoidPassesDto } from './dto/geo-wallet.dto';
import { GeoOffersService } from './geo-offers.service';
import { GeoPassEvents } from './geo-pass-events.service';
import { GeoSettingsService } from './geo-settings.service';
import { VOID_REASONS } from './geo-wallet.constants';
import { GeoWalletService } from './geo-wallet.service';
import type { GoogleSetup } from './geo-wallet.service';
import { APP } from './geo.constants';
import type { PassRow } from './geo.types';
import {
  googleClassBody,
  googleClassId,
  googleObjectBody,
  googleObjectId,
} from './providers/wallet-providers';

const MAX_GOOGLE_BATCH = 2000;

export interface PassView {
  id: string;
  platform: 'apple' | 'google';
  serial: string;
  mode: 'real' | 'mock';
  status: 'active' | 'voided';
  void_reason: string | null;
  voided_at: Date | null;
  offer_id: string | null;
  offer_code: string | null;
  branch_id: string | null;
  expires_at: Date | null;
  issued_at: Date;
  version: number;
  updated_at: Date;
  devices: number;
  google_sync_status: string | null;
  google_sync_error: string | null;
  google_synced_at: Date | null;
}

export interface GoogleSyncSummary {
  ok: number;
  skipped_not_saved: number;
  failed: number;
  not_configured: number;
}

export interface SyncSummary {
  apple_marked_for_update: number;
  google: GoogleSyncSummary | 'queued';
}

const EMPTY_GOOGLE: GoogleSyncSummary = {
  ok: 0,
  skipped_not_saved: 0,
  failed: 0,
  not_configured: 0,
};

function withoutKeys(
  body: Record<string, unknown>,
  keys: string[],
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(body).filter(([k]) => !keys.includes(k)),
  );
}

/*
 * Keeps issued passes in step with their offer. Apple: the pass row gets a
 * new version / updated_at, the iPhone asks the web service for changed
 * serials (pull, no APNs) and downloads the new pass. Google: the class and the
 * pass objects are PATCHed through the Wallet REST API (in the background; a
 * failure is stored on the pass row and retried by the hourly job).
 */
@Injectable()
export class GeoPassSyncService implements OnModuleInit {
  private readonly logger = new Logger(GeoPassSyncService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly wallet: GeoWalletService,
    private readonly offers: GeoOffersService,
    private readonly settings: GeoSettingsService,
    private readonly events: GeoPassEvents,
  ) {}

  onModuleInit(): void {
    this.events.onRevoked(async (subscriberId, reason) => {
      await this.voidForSubscriber(subscriberId, reason);
    });
  }

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------- listing ------------------------------- */

  private viewQuery() {
    return this.db()('mkt_geo_passes as p')
      .withSchema(APP)
      .leftJoin('mkt_geo_offers as o', 'o.id', 'p.offer_id')
      .select<PassView[]>(
        'p.id',
        'p.platform',
        'p.serial',
        'p.mode',
        'p.status',
        'p.void_reason',
        'p.voided_at',
        'p.offer_id',
        'o.code as offer_code',
        'p.branch_id',
        'p.expires_at',
        'p.issued_at',
        'p.version',
        'p.updated_at',
        'p.google_sync_status',
        'p.google_sync_error',
        'p.google_synced_at',
        this.db().raw(
          `(SELECT count(*)::int FROM ${APP}.mkt_geo_pass_registrations r WHERE r.pass_id = p.id) AS devices`,
        ),
      );
  }

  async list(query: ListPassesQueryDto): Promise<{
    items: PassView[];
    total: number;
    page: number;
    limit: number;
  }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const filter = <T extends Knex.QueryBuilder>(q: T): T => {
      if (query.platform) void q.where('p.platform', query.platform);
      if (query.status) void q.where('p.status', query.status);
      if (query.offer_id) void q.where('p.offer_id', query.offer_id);

      return q;
    };
    const totalRow = await filter(
      this.db()('mkt_geo_passes as p').withSchema(APP),
    )
      .count<{ n: string }[]>('p.id as n')
      .first();
    const items = await filter(this.viewQuery())
      .orderBy('p.issued_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(totalRow?.n ?? 0), page, limit };
  }

  async get(id: string): Promise<PassRow> {
    const row = await this.db()('mkt_geo_passes')
      .withSchema(APP)
      .where({ id })
      .select<PassRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'GEO_PASS_NOT_FOUND',
        message: 'Pass was not found.',
      });
    }

    return row;
  }

  private async view(id: string): Promise<PassView> {
    const row = await this.viewQuery()
      .where('p.id', id)
      .first<PassView | undefined>();

    if (!row) {
      throw new NotFoundException({
        code: 'GEO_PASS_NOT_FOUND',
        message: 'Pass was not found.',
      });
    }

    return row;
  }

  /* ------------------------------ Apple marker ------------------------------ */

  private async bumpApple(
    apply: (q: Knex.QueryBuilder) => void,
  ): Promise<number> {
    const q = this.db()('mkt_geo_passes')
      .withSchema(APP)
      .where({ platform: 'apple' });

    apply(q);

    const count = await q.update({
      version: this.db().raw('version + 1'),
      updated_at: this.db().fn.now(),
    });

    return count;
  }

  /* ------------------------------ Google push ------------------------------ */

  private async mark(
    id: string,
    status: 'ok' | 'skipped' | 'failed',
    error: string | null,
  ): Promise<void> {
    await this.db()('mkt_geo_passes').withSchema(APP).where({ id }).update({
      google_sync_status: status,
      google_sync_error: error,
      google_synced_at: this.db().fn.now(),
    });
  }

  /* full content: class (once per class) + every object */
  private async pushGoogleFull(
    passes: PassRow[],
    setup: GoogleSetup,
  ): Promise<GoogleSyncSummary> {
    const summary: GoogleSyncSummary = { ...EMPTY_GOOGLE };
    const classDone = new Map<string, boolean>();

    for (const pass of passes.slice(0, MAX_GOOGLE_BATCH)) {
      try {
        const input = await this.wallet.inputForPass(pass);
        const classId = googleClassId(setup.config.issuer_id, input.class_key);

        if (!classDone.has(classId)) {
          const classResult = await setup.api.upsertClass(
            classId,
            googleClassBody(input, setup.config.issuer_id),
          );

          classDone.set(classId, classResult.ok);

          if (!classResult.ok) {
            this.logger.warn(
              `google class ${classId} sync failed: ${classResult.error_code ?? classResult.status}`,
            );
          }
        }

        const objectId =
          pass.external_id ??
          googleObjectId(setup.config.issuer_id, pass.serial);
        const result = await setup.api.patchObject(
          objectId,
          withoutKeys(googleObjectBody(input, setup.config.issuer_id), [
            'id',
            'classId',
          ]),
        );

        if (result.ok) {
          summary.ok += 1;
          await this.mark(pass.id, 'ok', null);
        } else if (result.status === 404) {
          /* the customer never tapped "save": Google does not know the object yet */
          summary.skipped_not_saved += 1;
          await this.mark(pass.id, 'skipped', 'NOT_SAVED');
        } else {
          summary.failed += 1;
          await this.mark(
            pass.id,
            'failed',
            (result.error_code ?? `HTTP_${result.status}`).slice(0, 100),
          );
        }
      } catch (error: unknown) {
        summary.failed += 1;
        await this.mark(
          pass.id,
          'failed',
          error instanceof Error ? error.name.slice(0, 100) : 'ERROR',
        );
      }
    }

    return summary;
  }

  /* only the state (ACTIVE / INACTIVE): needs no pass content, works for erased people */
  private async pushGoogleState(
    passes: PassRow[],
    setup: GoogleSetup,
    state: 'ACTIVE' | 'INACTIVE',
  ): Promise<GoogleSyncSummary> {
    const summary: GoogleSyncSummary = { ...EMPTY_GOOGLE };

    for (const pass of passes.slice(0, MAX_GOOGLE_BATCH)) {
      const objectId =
        pass.external_id ?? googleObjectId(setup.config.issuer_id, pass.serial);
      const result = await setup.api.patchObject(objectId, { state });

      if (result.ok) {
        summary.ok += 1;
        await this.mark(pass.id, 'ok', null);
      } else if (result.status === 404) {
        summary.skipped_not_saved += 1;
        await this.mark(pass.id, 'skipped', 'NOT_SAVED');
      } else {
        summary.failed += 1;
        await this.mark(
          pass.id,
          'failed',
          (result.error_code ?? `HTTP_${result.status}`).slice(0, 100),
        );
      }
    }

    return summary;
  }

  private async googlePasses(
    apply: (q: Knex.QueryBuilder) => void,
  ): Promise<PassRow[]> {
    const q = this.db()('mkt_geo_passes')
      .withSchema(APP)
      .where({ platform: 'google', mode: 'real' });

    apply(q);

    const rows = await q.select<PassRow[]>('*').limit(MAX_GOOGLE_BATCH);

    return rows;
  }

  private async runGoogle(
    passes: PassRow[],
    mode: 'full' | 'ACTIVE' | 'INACTIVE',
    wait: boolean,
  ): Promise<GoogleSyncSummary | 'queued'> {
    if (passes.length === 0) return { ...EMPTY_GOOGLE };

    const setup = await this.wallet.googleSetup();

    if (!setup) return { ...EMPTY_GOOGLE, not_configured: passes.length };

    const job = (): Promise<GoogleSyncSummary> =>
      mode === 'full'
        ? this.pushGoogleFull(passes, setup)
        : this.pushGoogleState(passes, setup, mode);

    if (wait) return job();

    void job().catch((error: unknown) => {
      this.logger.error(
        `google pass sync failed: ${error instanceof Error ? error.message : 'error'}`,
      );
    });

    return 'queued';
  }

  /* ------------------------------ offer changed ------------------------------ */

  /*
   * Call after an offer was edited, activated or deactivated. Sets the expiry
   * of its passes, voids / restores them when the offer is switched off / on,
   * marks the Apple passes as changed and pushes to Google.
   */
  async offerChanged(offerId: string, wait = false): Promise<SyncSummary> {
    const offer = await this.offers.get(offerId);
    const settings = await this.settings.get();
    const total = await this.db()('mkt_geo_passes')
      .withSchema(APP)
      .where({ offer_id: offerId })
      .count<{ n: string }[]>('id as n')
      .first();

    if (Number(total?.n ?? 0) === 0)
      return { apple_marked_for_update: 0, google: { ...EMPTY_GOOGLE } };

    /* expiry = the shorter of the offer end and the pass validity */
    await this.db()('mkt_geo_passes')
      .withSchema(APP)
      .where({ offer_id: offerId })
      .update({
        expires_at: offer.valid_to
          ? this.db().raw(
              `LEAST(issued_at + (? * interval '1 day'), ?::timestamptz)`,
              [settings.pass_validity_days, offer.valid_to],
            )
          : this.db().raw(`issued_at + (? * interval '1 day')`, [
              settings.pass_validity_days,
            ]),
      });

    if (offer.is_active) {
      await this.db()('mkt_geo_passes')
        .withSchema(APP)
        .where({
          offer_id: offerId,
          status: 'voided',
          void_reason: VOID_REASONS.OFFER_INACTIVE,
        })
        .update({ status: 'active', void_reason: null, voided_at: null });
    } else {
      await this.db()('mkt_geo_passes')
        .withSchema(APP)
        .where({ offer_id: offerId, status: 'active' })
        .update({
          status: 'voided',
          void_reason: VOID_REASONS.OFFER_INACTIVE,
          voided_at: this.db().fn.now(),
        });
    }

    const apple = await this.bumpApple((q) => {
      void q.where({ offer_id: offerId });
    });
    const google = await this.runGoogle(
      await this.googlePasses((q) => {
        void q.where({ offer_id: offerId });
      }),
      'full',
      wait,
    );

    return { apple_marked_for_update: apple, google };
  }

  /* the same, but a failure only goes to the log (an offer edit must not fail because of Google) */
  async offerChangedSafe(offerId: string): Promise<SyncSummary | null> {
    try {
      return await this.offerChanged(offerId, false);
    } catch (error: unknown) {
      this.logger.error(
        `pass sync after offer change failed: ${error instanceof Error ? error.message : 'error'}`,
      );

      return null;
    }
  }

  async refreshAllSafe(): Promise<SyncSummary | null> {
    try {
      return await this.refreshAll(false);
    } catch (error: unknown) {
      this.logger.error(
        `pass refresh failed: ${error instanceof Error ? error.message : 'error'}`,
      );

      return null;
    }
  }

  /* artwork, colours or the organisation name changed: every pass is refreshed */
  async refreshAll(wait = false): Promise<SyncSummary> {
    const apple = await this.bumpApple(() => undefined);
    const google = await this.runGoogle(
      await this.googlePasses(() => undefined),
      'full',
      wait,
    );

    return { apple_marked_for_update: apple, google };
  }

  /* hourly: push again what failed */
  async retryFailed(): Promise<GoogleSyncSummary | 'queued'> {
    const failed = await this.googlePasses((q) => {
      void q.where({ google_sync_status: 'failed' });
    });

    return this.runGoogle(failed, 'full', true);
  }

  /* ---------------------------------- void ---------------------------------- */

  private async setVoided(passes: PassRow[], reason: string): Promise<void> {
    const ids = passes.map((p) => p.id);

    if (ids.length === 0) return;

    await this.db()('mkt_geo_passes')
      .withSchema(APP)
      .whereIn('id', ids)
      .update({
        status: 'voided',
        void_reason: reason,
        voided_at: this.db().fn.now(),
        version: this.db().raw('version + 1'),
        updated_at: this.db().fn.now(),
      });
  }

  async voidPass(
    id: string,
  ): Promise<{ pass: PassView; google: GoogleSyncSummary | 'queued' | null }> {
    const pass = await this.get(id);

    if (pass.status === 'voided')
      return { pass: await this.view(id), google: null };

    await this.setVoided([pass], VOID_REASONS.ADMIN);

    const google =
      pass.platform === 'google'
        ? await this.runGoogle([pass], 'INACTIVE', true)
        : null;

    return { pass: await this.view(id), google };
  }

  async reactivatePass(
    id: string,
  ): Promise<{ pass: PassView; google: GoogleSyncSummary | 'queued' | null }> {
    const pass = await this.get(id);

    if (pass.status === 'active')
      return { pass: await this.view(id), google: null };

    if (
      pass.void_reason === VOID_REASONS.CONSENT_WITHDRAWN ||
      pass.void_reason === VOID_REASONS.ERASED
    ) {
      throw new ConflictException({
        code: 'GEO_PASS_CANNOT_REACTIVATE',
        message:
          'The customer withdrew the wallet consent or was erased: the pass cannot be reactivated. They must download a new one.',
      });
    }

    if (pass.offer_id) {
      const offer = await this.offers.get(pass.offer_id);

      if (!offer.is_active) {
        throw new ConflictException({
          code: 'GEO_OFFER_INACTIVE',
          message:
            'The offer of this pass is switched off. Activate the offer first.',
        });
      }
    }

    await this.db()('mkt_geo_passes')
      .withSchema(APP)
      .where({ id })
      .update({
        status: 'active',
        void_reason: null,
        voided_at: null,
        version: this.db().raw('version + 1'),
        updated_at: this.db().fn.now(),
      });

    const fresh = await this.get(id);
    const google =
      fresh.platform === 'google'
        ? await this.runGoogle([fresh], 'full', true)
        : null;

    return { pass: await this.view(id), google };
  }

  async voidMany(dto: VoidPassesDto): Promise<{
    voided: number;
    apple_marked_for_update: number;
    google: GoogleSyncSummary | 'queued';
  }> {
    if (!dto.offer_id && !dto.subscriber_id) {
      throw new UnprocessableEntityException({
        code: 'GEO_VOID_FILTER_REQUIRED',
        message:
          'Send offer_id or subscriber_id. To refresh everything use POST /marketing/geo/passes/refresh.',
      });
    }

    const apply = (q: Knex.QueryBuilder): void => {
      void q.where({ status: 'active' });

      if (dto.offer_id) void q.where({ offer_id: dto.offer_id });
      if (dto.subscriber_id) void q.where({ subscriber_id: dto.subscriber_id });
      if (dto.platform) void q.where({ platform: dto.platform });
    };
    const q = this.db()('mkt_geo_passes').withSchema(APP);

    apply(q);

    const rows = await q.select<PassRow[]>('*');

    await this.setVoided(rows, VOID_REASONS.ADMIN);

    const google = await this.runGoogle(
      rows.filter((r) => r.platform === 'google' && r.mode === 'real'),
      'INACTIVE',
      true,
    );

    return {
      voided: rows.length,
      apple_marked_for_update: rows.filter((r) => r.platform === 'apple')
        .length,
      google,
    };
  }

  /* the consent service says: this person withdrew the wallet consent / was erased */
  async voidForSubscriber(
    subscriberId: string,
    reason: string,
  ): Promise<number> {
    const rows = await this.db()('mkt_geo_passes')
      .withSchema(APP)
      .where({ subscriber_id: subscriberId, status: 'active' })
      .select<PassRow[]>('*');

    await this.setVoided(rows, reason);
    await this.runGoogle(
      rows.filter((r) => r.platform === 'google' && r.mode === 'real'),
      'INACTIVE',
      true,
    );

    /* an erased person: forget the stored push tokens of the devices, whatever the pass state */
    if (reason === VOID_REASONS.ERASED) {
      await this.db()('mkt_geo_pass_registrations')
        .withSchema(APP)
        .whereIn(
          'pass_id',
          this.db()('mkt_geo_passes')
            .withSchema(APP)
            .select('id')
            .where({ subscriber_id: subscriberId }),
        )
        .update({ push_token: null });

      await this.db()('mkt_geo_passes')
        .withSchema(APP)
        .where({ subscriber_id: subscriberId, status: 'voided' })
        .whereNot({ void_reason: VOID_REASONS.ERASED })
        .update({ void_reason: VOID_REASONS.ERASED });
    }

    return rows.length;
  }

  /* hourly clean-up: old logs, registrations of long dead passes */
  async cleanup(): Promise<{
    logs_deleted: number;
    registrations_deleted: number;
  }> {
    const cutoff = new Date(Date.now() - 30 * 86_400_000);
    const logs = await this.db()('mkt_geo_pass_logs')
      .withSchema(APP)
      .where('received_at', '<', this.db().raw(`now() - interval '14 days'`))
      .delete();
    const dead = this.db()('mkt_geo_passes')
      .withSchema(APP)
      .select('id')
      .where((w) => {
        void w
          .where('expires_at', '<', cutoff)
          .orWhere('voided_at', '<', cutoff);
      });
    const registrations = await this.db()('mkt_geo_pass_registrations')
      .withSchema(APP)
      .whereIn('pass_id', dead)
      .delete();

    return { logs_deleted: logs, registrations_deleted: registrations };
  }
}
