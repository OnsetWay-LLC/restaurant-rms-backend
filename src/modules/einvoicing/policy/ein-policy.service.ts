import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { loadPolicy } from '../common/ein-policy';
import type { PolicyRow } from '../common/ein-policy';
import type { UpdatePolicyDto } from '../dto/einvoicing-wave.dto';
import { APP, ERR } from '../einvoicing.constants';

export interface PolicyView extends PolicyRow {
  /* the SRS values the policy starts from (BR-EIV-05 / BR-EIV-11) */
  srs_defaults: {
    backoff_base_seconds: number;
    backoff_max_seconds: number;
    retention_years: number;
  };
}

/*
 * BR-EIV-05: retry backoff (30 s doubling up to 30 min) and
 * BR-EIV-11: archive retention (5 years, per country) are SETTINGS, not constants.
 */
@Injectable()
export class EinPolicyService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async get(): Promise<PolicyView> {
    return {
      ...(await loadPolicy(this.db())),
      srs_defaults: {
        backoff_base_seconds: 30,
        backoff_max_seconds: 1800,
        retention_years: 5,
      },
    };
  }

  async update(dto: UpdatePolicyDto, userId: string): Promise<PolicyView> {
    const current = await loadPolicy(this.db());
    const base = dto.backoff_base_seconds ?? current.backoff_base_seconds;
    const max = dto.backoff_max_seconds ?? current.backoff_max_seconds;

    if (max < base) {
      throw new UnprocessableEntityException({
        code: ERR.POLICY_INVALID,
        message:
          'backoff_max_seconds cannot be smaller than backoff_base_seconds.',
      });
    }

    const byCountry: Record<string, number> = {
      ...(current.retention_by_country ?? {}),
    };

    for (const [code, years] of Object.entries(
      dto.retention_by_country ?? {},
    )) {
      const key = code.toUpperCase();

      if (!/^[A-Z]{2}$/.test(key)) {
        throw new UnprocessableEntityException({
          code: ERR.POLICY_INVALID,
          message: `retention_by_country key ${code} is not a two letter country code.`,
        });
      }

      if (years === null) delete byCountry[key];
      else byCountry[key] = years;
    }

    await this.db().transaction(async (trx) => {
      await trx.raw(
        `INSERT INTO ${APP}.ein_policy
           (id, backoff_base_seconds, backoff_max_seconds, retention_years, retention_by_country, updated_at, updated_by)
         VALUES (1, ?, ?, ?, ?::jsonb, now(), ?)
         ON CONFLICT (id) DO UPDATE SET
           backoff_base_seconds = EXCLUDED.backoff_base_seconds,
           backoff_max_seconds = EXCLUDED.backoff_max_seconds,
           retention_years = EXCLUDED.retention_years,
           retention_by_country = EXCLUDED.retention_by_country,
           updated_at = now(),
           updated_by = EXCLUDED.updated_by`,
        [
          base,
          max,
          dto.retention_years ?? current.retention_years,
          JSON.stringify(byCountry),
          userId,
        ],
      );
      await trx('ein_audit')
        .withSchema(APP)
        .insert({
          document_id: null,
          country_code: null,
          action: 'policy_update',
          actor_user_id: userId,
          details: JSON.stringify({ before: current, dto }),
        });
    });

    return this.get();
  }
}
