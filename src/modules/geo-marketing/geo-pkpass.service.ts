import {
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import {
  applePassToken,
  floorToSecond,
  parseUpdateTag,
  updateTag,
  verifyPassAuthToken,
} from './geo-pass-util';
import { GeoWalletService } from './geo-wallet.service';
import { APP } from './geo.constants';
import type { PassRow } from './geo.types';

export type RegisterOutcome = 'created' | 'exists';

export type LatestPass =
  | { kind: 'not_modified'; last_modified: Date }
  | { kind: 'pass'; buffer: Buffer; last_modified: Date; serial: string };

/*
 * The Apple PassKit web service (https://developer.apple.com/documentation/walletpasses):
 * the iPhone registers a pass with its device id, asks which serials changed
 * since a tag, and downloads the latest pass. There is no APNs push here: the
 * phone refreshes when the customer opens the pass (pull to refresh), when the
 * Wallet app opens, or when Apple's own schedule asks. The push token is stored
 * so a push sender can be added later.
 */
@Injectable()
export class GeoPkpassService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly wallet: GeoWalletService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* the pass, after the pass type id and the Authorization header were checked */
  private async authorize(
    passTypeId: string,
    serial: string,
    authHeader: string | undefined,
  ): Promise<PassRow> {
    const pass = await this.db()('mkt_geo_passes')
      .withSchema(APP)
      .where({ platform: 'apple', serial })
      .select<PassRow[]>('*')
      .first();

    if (!pass || pass.pass_type_id !== passTypeId) {
      throw new NotFoundException({
        code: 'GEO_PASS_NOT_FOUND',
        message: 'Pass was not found.',
      });
    }

    const token = applePassToken(authHeader);

    if (!token || !verifyPassAuthToken(serial, token)) {
      throw new UnauthorizedException({
        code: 'GEO_PASS_AUTH',
        message: 'The pass authentication token is wrong.',
      });
    }

    return pass;
  }

  async register(
    deviceId: string,
    passTypeId: string,
    serial: string,
    authHeader: string | undefined,
    pushToken: string | undefined,
  ): Promise<RegisterOutcome> {
    const pass = await this.authorize(passTypeId, serial, authHeader);
    const existing = await this.db()('mkt_geo_pass_registrations')
      .withSchema(APP)
      .where({ pass_id: pass.id, device_library_id: deviceId })
      .select<{ id: string }[]>('id')
      .first();

    if (existing) {
      if (pushToken) {
        await this.db()('mkt_geo_pass_registrations')
          .withSchema(APP)
          .where({ id: existing.id })
          .update({ push_token: pushToken, updated_at: this.db().fn.now() });
      }

      return 'exists';
    }

    await this.db()('mkt_geo_pass_registrations')
      .withSchema(APP)
      .insert({
        pass_id: pass.id,
        device_library_id: deviceId,
        push_token: pushToken ?? null,
      });

    return 'created';
  }

  async unregister(
    deviceId: string,
    passTypeId: string,
    serial: string,
    authHeader: string | undefined,
  ): Promise<void> {
    const pass = await this.authorize(passTypeId, serial, authHeader);

    await this.db()('mkt_geo_pass_registrations')
      .withSchema(APP)
      .where({ pass_id: pass.id, device_library_id: deviceId })
      .delete();
  }

  /* null = nothing changed (HTTP 204) */
  async serials(
    deviceId: string,
    passTypeId: string,
    since: string | undefined,
  ): Promise<{ serialNumbers: string[]; lastUpdated: string } | null> {
    const sinceDate = parseUpdateTag(since);
    const q = this.db()('mkt_geo_passes as p')
      .withSchema(APP)
      .join('mkt_geo_pass_registrations as r', 'r.pass_id', 'p.id')
      .where({
        'r.device_library_id': deviceId,
        'p.pass_type_id': passTypeId,
        'p.platform': 'apple',
      });

    if (sinceDate)
      void q.whereRaw(`date_trunc('milliseconds', p.updated_at) > ?`, [
        sinceDate,
      ]);

    const rows = await q.select<{ serial: string; updated_at: Date }[]>(
      'p.serial',
      'p.updated_at',
    );

    if (rows.length === 0) return null;

    const newest = Math.max(
      ...rows.map((r) => new Date(r.updated_at).getTime()),
    );

    return {
      serialNumbers: rows.map((r) => r.serial),
      lastUpdated: updateTag(new Date(newest)),
    };
  }

  async latest(
    passTypeId: string,
    serial: string,
    authHeader: string | undefined,
    ifModifiedSince: string | undefined,
  ): Promise<LatestPass> {
    const pass = await this.authorize(passTypeId, serial, authHeader);
    const modified = new Date(pass.updated_at);
    const since = ifModifiedSince ? Date.parse(ifModifiedSince) : Number.NaN;

    if (Number.isFinite(since) && floorToSecond(modified) <= since) {
      return { kind: 'not_modified', last_modified: modified };
    }

    const provider = await this.wallet.appleProviderForPass(pass);

    if (!provider) {
      throw new ServiceUnavailableException({
        code: 'GEO_WALLET_NOT_CONFIGURED',
        message: 'Apple Wallet is not set up (any more) for this pass.',
      });
    }

    const input = await this.wallet.inputForPass(pass);
    const built = await provider.build(input);

    return {
      kind: 'pass',
      buffer: built.buffer,
      last_modified: modified,
      serial: pass.serial,
    };
  }

  async log(messages: string[]): Promise<void> {
    if (messages.length === 0) return;

    await this.db()('mkt_geo_pass_logs')
      .withSchema(APP)
      .insert(messages.map((message) => ({ message: message.slice(0, 2000) })));
  }
}
