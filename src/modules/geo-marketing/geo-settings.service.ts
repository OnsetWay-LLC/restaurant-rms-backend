import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { DatabaseService } from '../../database/database.service';
import { sha256Hex } from '../marketing/common/mkt-util';
import { RestaurantService } from '../organization/restaurant/restaurant.service';

import type {
  PublishConsentTextDto,
  UpdateGeoSettingsDto,
  UpsertFenceDto,
} from './dto/geo.dto';
import { APP, GEO_PURPOSES } from './geo.constants';
import type { GeoPurpose } from './geo.constants';
import type {
  ActiveFence,
  ConsentTextRow,
  FenceView,
  GeoSettingsRow,
} from './geo.types';

interface FenceJoinRow {
  branch_id: string;
  code: string;
  name: string;
  branch_lat: string | null;
  branch_lng: string | null;
  f_lat: string | null;
  f_lng: string | null;
  radius_m: number | null;
  is_active: boolean | null;
  phone: string | null;
  address: string | null;
  website: string | null;
}

const FENCE_SELECT = [
  'b.id as branch_id',
  'b.code',
  'b.name',
  'b.latitude as branch_lat',
  'b.longitude as branch_lng',
  'f.latitude as f_lat',
  'f.longitude as f_lng',
  'f.radius_m',
  'f.is_active',
  'f.phone',
  'f.address',
  'f.website',
];

/*
 * Settings, branch fences and the versioned consent texts. A fence uses the
 * branch coordinates (branches.latitude / longitude from the delivery master)
 * unless the fence row overrides them. No fence row = inactive (opt-in per
 * branch): the owner switches each branch on.
 */
@Injectable()
export class GeoSettingsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly restaurant: RestaurantService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ settings ------------------------------ */

  async get(): Promise<GeoSettingsRow> {
    const row = await this.db()('mkt_geo_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<GeoSettingsRow[]>('*')
      .first();

    if (!row) throw new Error('mkt_geo_settings row is missing');

    return row;
  }

  async update(
    dto: UpdateGeoSettingsDto,
    user: AuthenticatedUserContext,
  ): Promise<GeoSettingsRow> {
    const patch: Record<string, unknown> = {
      updated_at: this.db().fn.now(),
      updated_by: user.claims.sub,
    };
    const keys = Object.keys(dto) as (keyof UpdateGeoSettingsDto)[];

    for (const key of keys) {
      const value = dto[key];

      if (value === undefined) continue;

      patch[key] = key === 'paid_channel_order' ? JSON.stringify(value) : value;
    }

    await this.db()('mkt_geo_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .update(patch);

    return this.get();
  }

  async timezone(): Promise<string> {
    return (await this.restaurant.getProfile()).timezone;
  }

  async restaurantName(): Promise<string> {
    return (await this.restaurant.getProfile()).name;
  }

  async profile(): Promise<{
    name: string;
    phone: string | null;
    email: string | null;
  }> {
    const p = await this.restaurant.getProfile();

    return { name: p.name, phone: p.phone, email: p.email };
  }

  /* ------------------------------- fences ------------------------------- */

  private toView(r: FenceJoinRow): FenceView {
    return {
      branch_id: r.branch_id,
      code: r.code,
      name: r.name,
      latitude: r.f_lat ?? r.branch_lat,
      longitude: r.f_lng ?? r.branch_lng,
      radius_m: r.radius_m,
      is_active: r.is_active ?? false,
      phone: r.phone,
      address: r.address,
      website: r.website,
      has_override_coordinates: r.f_lat !== null,
    };
  }

  async listFences(): Promise<{
    items: FenceView[];
    default_radius_m: number;
  }> {
    const rows = await this.db()('branches as b')
      .withSchema(APP)
      .leftJoin('mkt_geo_fences as f', 'f.branch_id', 'b.id')
      .where('b.status', 'active')
      .select<FenceJoinRow[]>(FENCE_SELECT)
      .orderBy('b.code');
    const settings = await this.get();

    return {
      items: rows.map((r) => this.toView(r)),
      default_radius_m: settings.default_radius_m,
    };
  }

  async upsertFence(
    branchId: string,
    dto: UpsertFenceDto,
    user: AuthenticatedUserContext,
  ): Promise<FenceView> {
    const before = await this.fenceView(branchId);

    if ((dto.latitude === undefined) !== (dto.longitude === undefined)) {
      throw new ConflictException({
        code: 'GEO_COORDINATES_INCOMPLETE',
        message: 'Send latitude and longitude together.',
      });
    }

    const willBeActive = dto.is_active ?? before.is_active;
    const hasCoordinates =
      dto.latitude !== undefined || before.latitude !== null;

    if (willBeActive && !hasCoordinates) {
      throw new ConflictException({
        code: 'GEO_BRANCH_NO_COORDINATES',
        message:
          'This branch has no coordinates. Send latitude and longitude or set them on the branch.',
      });
    }

    const values: Record<string, unknown> = {
      updated_at: this.db().fn.now(),
      updated_by: user.claims.sub,
    };

    if (dto.latitude !== undefined) values.latitude = dto.latitude;
    if (dto.longitude !== undefined) values.longitude = dto.longitude;
    if (dto.radius_m !== undefined) values.radius_m = dto.radius_m;
    if (dto.is_active !== undefined) values.is_active = dto.is_active;
    if (dto.phone !== undefined) values.phone = dto.phone;
    if (dto.address !== undefined) values.address = dto.address;
    if (dto.website !== undefined) values.website = dto.website;

    await this.db()('mkt_geo_fences')
      .withSchema(APP)
      .insert({ branch_id: branchId, ...values })
      .onConflict('branch_id')
      .merge(values);

    return this.fenceView(branchId);
  }

  async fenceView(branchId: string): Promise<FenceView> {
    const row = await this.db()('branches as b')
      .withSchema(APP)
      .leftJoin('mkt_geo_fences as f', 'f.branch_id', 'b.id')
      .where('b.id', branchId)
      .select<FenceJoinRow[]>(FENCE_SELECT)
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    return this.toView(row);
  }

  private toActive(view: FenceView, defaultRadius: number): ActiveFence | null {
    if (!view.is_active || view.latitude === null || view.longitude === null)
      return null;

    return {
      branch_id: view.branch_id,
      code: view.code,
      name: view.name,
      latitude: Number(view.latitude),
      longitude: Number(view.longitude),
      radius_m: view.radius_m ?? defaultRadius,
      phone: view.phone,
      address: view.address,
      website: view.website,
    };
  }

  /* every active fence that has coordinates */
  async activeFences(): Promise<ActiveFence[]> {
    const { items, default_radius_m } = await this.listFences();
    const out: ActiveFence[] = [];

    for (const v of items) {
      const f = this.toActive(v, default_radius_m);

      if (f) out.push(f);
    }

    return out;
  }

  /* one branch by its code; null when it is not an active fence */
  async activeFenceByCode(code: string): Promise<ActiveFence | null> {
    return (await this.activeFences()).find((f) => f.code === code) ?? null;
  }

  async activeFenceById(branchId: string): Promise<ActiveFence | null> {
    return (
      (await this.activeFences()).find((f) => f.branch_id === branchId) ?? null
    );
  }

  /* ---------------------------- consent texts ---------------------------- */

  currentTexts(): Promise<ConsentTextRow[]> {
    return this.db()('mkt_geo_consent_texts')
      .withSchema(APP)
      .where({ is_current: true })
      .select<ConsentTextRow[]>('*')
      .orderBy('purpose');
  }

  async listTexts(purpose?: GeoPurpose): Promise<{ items: ConsentTextRow[] }> {
    const query = this.db()('mkt_geo_consent_texts')
      .withSchema(APP)
      .select<ConsentTextRow[]>('*');

    if (purpose) void query.where({ purpose });

    return {
      items: await query.orderBy([
        { column: 'purpose' },
        { column: 'version', order: 'desc' },
      ]),
    };
  }

  /* publishing a new wording bumps the version; old versions stay for evidence */
  async publishText(
    dto: PublishConsentTextDto,
    user: AuthenticatedUserContext,
  ): Promise<ConsentTextRow> {
    return this.db().transaction(async (trx) => {
      const last = await trx('mkt_geo_consent_texts')
        .withSchema(APP)
        .where({ purpose: dto.purpose })
        .select<{ max: number | null }[]>(trx.raw('max(version) as max'))
        .first();
      const version = (last?.max ?? 0) + 1;

      await trx('mkt_geo_consent_texts')
        .withSchema(APP)
        .where({ purpose: dto.purpose, is_current: true })
        .update({ is_current: false });

      const [row] = await trx('mkt_geo_consent_texts')
        .withSchema(APP)
        .insert({
          purpose: dto.purpose,
          version,
          text_ar: dto.text_ar,
          text_en: dto.text_en,
          text_hash: sha256Hex(
            `${dto.purpose}:${version}:${dto.text_ar}:${dto.text_en}`,
          ),
          is_current: true,
          created_by: user.claims.sub,
        })
        .returning<ConsentTextRow[]>('*');

      return row;
    });
  }

  allPurposes(): readonly GeoPurpose[] {
    return GEO_PURPOSES;
  }
}
