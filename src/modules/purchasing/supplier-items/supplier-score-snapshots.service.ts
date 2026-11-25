import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { QualityAlertsService } from '../../quality/alerts/quality-alerts.service';

import type {
  ListSupplierScoresQueryDto,
  OverrideSupplierScoreDto,
} from './dto/supplier-score.dto';
import { SupplierScoringService } from './supplier-scoring.service';

const APP = 'app';

/* below this final score the purchasing managers get an alert (BR-PUR-15) */
export const SCORE_ALERT_THRESHOLD = 60;

export interface SupplierScoreSnapshot {
  id: string;
  supplier_id: string;
  supplier_name: string;
  period_from: string;
  period_to: string;
  receipts: number;
  on_time_pct: string | null;
  reject_pct: string | null;
  price_adherence_pct: string | null;
  return_pct: string | null;
  computed_score: string | null;
  grade: string | null;
  override_score: string | null;
  override_reason: string | null;
  override_by: string | null;
  override_at: Date | null;
  final_score: string | null;
  alerted_at: Date | null;
}

interface LowScoreRow {
  id: string;
  supplier_id: string;
  supplier_name: string;
  final_score: string;
}

const VIEW_SQL = `
  SELECT sc.id, sc.supplier_id, s.name AS supplier_name,
         sc.period_from::text AS period_from, sc.period_to::text AS period_to,
         sc.receipts, sc.on_time_pct::text AS on_time_pct,
         sc.reject_pct::text AS reject_pct,
         sc.price_adherence_pct::text AS price_adherence_pct,
         sc.return_pct::text AS return_pct,
         sc.computed_score::text AS computed_score, sc.grade,
         sc.override_score::text AS override_score, sc.override_reason,
         sc.override_by, sc.override_at,
         COALESCE(sc.override_score, sc.computed_score)::text AS final_score,
         sc.alerted_at
    FROM ${APP}.pur_supplier_scores sc
    JOIN ${APP}.pur_suppliers s ON s.id = sc.supplier_id
`;

/*
 * FR-PUR-003 / BR-PUR-15 — the score of every supplier is calculated
 * from the documents for a period and kept; a manager may replace the
 * calculated score with a reason; a low score raises one alert.
 */
@Injectable()
export class SupplierScoreSnapshotsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly scoring: SupplierScoringService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly qualityAlerts?: QualityAlertsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async list(
    query: ListSupplierScoresQueryDto,
  ): Promise<SupplierScoreSnapshot[]> {
    const where: string[] = ['TRUE'];
    const bindings: Knex.RawBinding[] = [];

    if (query.supplier_id) {
      where.push('sc.supplier_id = ?');
      bindings.push(query.supplier_id);
    }
    if (query.period_to) {
      where.push('sc.period_to = ?::date');
      bindings.push(query.period_to);
    }

    bindings.push(query.limit ?? 200);

    const result = await this.db().raw<{ rows: SupplierScoreSnapshot[] }>(
      `${VIEW_SQL} WHERE ${where.join(' AND ')}
        ORDER BY sc.period_to DESC,
          COALESCE(sc.override_score, sc.computed_score) ASC NULLS LAST, s.name ASC
        LIMIT ?`,
      bindings,
    );

    return result.rows;
  }

  async recalculate(
    from: string,
    to: string,
  ): Promise<{
    period_from: string;
    period_to: string;
    suppliers: number;
    alerts: number;
  }> {
    const scores = await this.scoring.scores(from, to);

    for (const score of scores) {
      await this.db().raw(
        `INSERT INTO ${APP}.pur_supplier_scores
           (supplier_id, period_from, period_to, receipts, on_time_pct, reject_pct,
            price_adherence_pct, return_pct, computed_score, grade)
         VALUES (?, ?::date, ?::date, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (supplier_id, period_from, period_to) DO UPDATE SET
           receipts = EXCLUDED.receipts,
           on_time_pct = EXCLUDED.on_time_pct,
           reject_pct = EXCLUDED.reject_pct,
           price_adherence_pct = EXCLUDED.price_adherence_pct,
           return_pct = EXCLUDED.return_pct,
           computed_score = EXCLUDED.computed_score,
           grade = EXCLUDED.grade,
           updated_at = now()`,
        [
          score.supplier_id,
          from,
          to,
          score.receipts,
          score.on_time_pct,
          score.reject_pct,
          score.price_adherence_pct,
          score.return_pct,
          score.score,
          score.grade,
        ],
      );
    }

    const alerts = await this.alertLow(from, to);

    return {
      period_from: from,
      period_to: to,
      suppliers: scores.length,
      alerts,
    };
  }

  async override(
    id: string,
    dto: OverrideSupplierScoreDto,
    actorUserId: string,
  ): Promise<SupplierScoreSnapshot> {
    const count = await this.db()('pur_supplier_scores')
      .withSchema(APP)
      .where({ id })
      .update({
        override_score: dto.score.toFixed(2),
        override_reason: dto.reason.trim(),
        override_by: actorUserId,
        override_at: new Date(),
        alerted_at: null,
        updated_at: new Date(),
      });

    if (!count) throw this.notFound();

    return this.get(id);
  }

  async clearOverride(id: string): Promise<SupplierScoreSnapshot> {
    const count = await this.db()('pur_supplier_scores')
      .withSchema(APP)
      .where({ id })
      .update({
        override_score: null,
        override_reason: null,
        override_by: null,
        override_at: null,
        updated_at: new Date(),
      });

    if (!count) throw this.notFound();

    return this.get(id);
  }

  async get(id: string): Promise<SupplierScoreSnapshot> {
    const result = await this.db().raw<{ rows: SupplierScoreSnapshot[] }>(
      `${VIEW_SQL} WHERE sc.id = ?`,
      [id],
    );
    const row = result.rows[0];

    if (!row) throw this.notFound();

    return row;
  }

  /* one alert per snapshot whose final score is under the threshold */
  private async alertLow(from: string, to: string): Promise<number> {
    const result = await this.db().raw<{ rows: LowScoreRow[] }>(
      `SELECT sc.id, sc.supplier_id, s.name AS supplier_name,
              COALESCE(sc.override_score, sc.computed_score)::text AS final_score
         FROM ${APP}.pur_supplier_scores sc
         JOIN ${APP}.pur_suppliers s ON s.id = sc.supplier_id
        WHERE sc.period_from = ?::date AND sc.period_to = ?::date
          AND sc.alerted_at IS NULL
          AND COALESCE(sc.override_score, sc.computed_score) IS NOT NULL
          AND COALESCE(sc.override_score, sc.computed_score) < ?`,
      [from, to, SCORE_ALERT_THRESHOLD],
    );

    for (const row of result.rows) {
      await this.notifications.notifySafe({
        type: 'pur.document_status',
        params: {
          document_type: 'supplier_score',
          number: row.supplier_name,
          event: 'score_low',
          status: null,
          note: `Score ${row.final_score} for ${from} to ${to}`,
        },
        entity: {
          kind: 'supplier',
          id: row.supplier_id,
          label: row.supplier_name,
        },
        recipients: {
          permissions: [{ code: 'pur.score.view', branchId: null }],
        },
        dedupeKey: `pur-score-low:${row.id}:${row.final_score}`,
      });
      /* N8_MISC: the same event reaches the unified quality alerts (rule supplier_poor) */
      if (this.qualityAlerts) {
        try {
          await this.qualityAlerts.raise(this.db(), {
            eventType: 'supplier_poor',
            branchId: null,
            title: `Poor supplier performance: ${row.supplier_name} (${row.final_score})`,
            message: `Score ${row.final_score} for ${from} to ${to}`,
            entityType: 'pur_supplier',
            entityId: row.supplier_id,
            dedupeKey: `supplier-poor:${row.supplier_id}`,
          });
        } catch {
          /* an alert failure must not block the score job */
        }
      }

      await this.db()('pur_supplier_scores')
        .withSchema(APP)
        .where({ id: row.id })
        .update({ alerted_at: new Date() });
    }

    return result.rows.length;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'SUPPLIER_SCORE_NOT_FOUND',
      message: 'Supplier score was not found.',
    });
  }
}
