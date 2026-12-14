import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../database/database.service';

export interface SigningKeyRow {
  kid: string;
  public_key: string;
  status: string;
  fetched_at: Date;
}

export interface CentralRequestRow {
  idempotency_key: string;
  method: string;
  path: string;
  body_sha256: string;
  status_code: number | null;
  response: unknown;
  created_at: Date;
}

const APP = 'app';

@Injectable()
export class CentralActivationRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  /*
   * Single-use nonce. A replay inserts 0 rows (ON CONFLICT DO NOTHING), so it
   * is a normal "false", not an error that would abort a transaction.
   */
  async registerNonce(
    keyId: string,
    nonce: string,
    expiresAt: Date,
  ): Promise<boolean> {
    const rows: unknown[] = await this.databaseService
      .getConnection()('central_nonces')
      .withSchema(APP)
      .insert({ key_id: keyId, nonce, expires_at: expiresAt })
      .onConflict(['key_id', 'nonce'])
      .ignore()
      .returning('nonce');

    return rows.length === 1;
  }

  async purgeExpiredNonces(): Promise<void> {
    await this.databaseService
      .getConnection()('central_nonces')
      .withSchema(APP)
      .where('expires_at', '<', new Date())
      .delete();
  }

  /*
   * Idempotency store. The row is claimed before the work starts, so two
   * parallel calls with the same key can never both run.
   */
  async claimRequest(
    key: string,
    method: string,
    path: string,
    bodySha256: string,
  ): Promise<boolean> {
    const rows: unknown[] = await this.databaseService
      .getConnection()('central_requests')
      .withSchema(APP)
      .insert({
        idempotency_key: key,
        method,
        path,
        body_sha256: bodySha256,
      })
      .onConflict('idempotency_key')
      .ignore()
      .returning('idempotency_key');

    return rows.length === 1;
  }

  async findRequest(key: string): Promise<CentralRequestRow | undefined> {
    const row: unknown = await this.databaseService
      .getConnection()('central_requests')
      .withSchema(APP)
      .where({ idempotency_key: key })
      .first();

    return row as CentralRequestRow | undefined;
  }

  async finishRequest(
    key: string,
    statusCode: number,
    response: unknown,
  ): Promise<void> {
    await this.databaseService
      .getConnection()('central_requests')
      .withSchema(APP)
      .where({ idempotency_key: key })
      .update({
        status_code: statusCode,
        response: JSON.stringify(response ?? null),
      });
  }

  async discardRequest(key: string): Promise<void> {
    await this.databaseService
      .getConnection()('central_requests')
      .withSchema(APP)
      .where({ idempotency_key: key })
      .delete();
  }

  async listSigningKeyIds(): Promise<string[]> {
    const rows: unknown = await this.databaseService
      .getConnection()('central_signing_keys')
      .withSchema(APP)
      .select('kid')
      .orderBy('kid');

    return (rows as { kid: string }[]).map((r) => r.kid);
  }

  async findSigningKey(kid: string): Promise<SigningKeyRow | undefined> {
    const row: unknown = await this.databaseService
      .getConnection()('central_signing_keys')
      .withSchema(APP)
      .where({ kid })
      .first();

    return row as SigningKeyRow | undefined;
  }

  /*
   * Central's JWKS is the whole truth: keys it lists are stored (active or
   * retiring), keys it no longer lists become retired.
   */
  async replaceSigningKeys(
    keys: { kid: string; x: string; status: string }[],
  ): Promise<void> {
    await this.databaseService.getConnection().transaction(async (trx) => {
      for (const key of keys) {
        await trx('central_signing_keys')
          .withSchema(APP)
          .insert({
            kid: key.kid,
            public_key: key.x,
            status: key.status,
            fetched_at: new Date(),
          })
          .onConflict('kid')
          .merge(['public_key', 'status', 'fetched_at']);
      }

      await trx('central_signing_keys')
        .withSchema(APP)
        .whereNotIn(
          'kid',
          keys.map((k) => k.kid),
        )
        .update({ status: 'retired' });
    });
  }
}
