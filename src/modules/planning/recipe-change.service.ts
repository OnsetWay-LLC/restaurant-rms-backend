import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { DatabaseService } from '../../database/database.service';
import { RecipeCostingService } from '../recipes/recipe-costing.service';

import { sensoryOverall } from './bom-engine';
import type {
  CreateProposalDto,
  DecisionDto,
  ListProposalsQueryDto,
  SensoryEvaluationDto,
  TrainingSessionDto,
  TrialBatchDto,
  UpdateProposalDto,
} from './dto/planning.dto';
import {
  APP,
  addDays,
  conflict,
  d,
  documentNo,
  forbidden,
  loadSettings,
  notFound,
  pgArray,
  q,
  q1,
  raiseAlert,
  today,
  unprocessable,
} from './planning.util';
import type { Db, PlanningSettings } from './planning.util';

export interface ProposalRow {
  id: string;
  proposal_no: string;
  recipe_id: string;
  recipe_name: string | null;
  base_version_id: string | null;
  proposed_version_id: string;
  status: string;
  rationale: string;
  yield_impact_note: string | null;
  cost_current: string | null;
  cost_proposed: string | null;
  delta_pct: string | null;
  cost_evaluated_at: Date | null;
  cfo_required: boolean;
  effective_date: string | null;
  previous_version_id: string | null;
  rejected_reason: string | null;
  published_at: Date | null;
  published_by: string | null;
  rolled_back_at: Date | null;
  created_by: string;
  created_at: Date;
}

export interface TrainingGate {
  affected_station_ids: string[];
  missing_station_ids: string[];
  sessions: number;
  low_readiness_station_ids: string[];
  can_publish: boolean;
}

export interface ProposalDetail extends ProposalRow {
  approvals: Record<string, unknown>[];
  trial_batches: Record<string, unknown>[];
  sensory_evaluations: Record<string, unknown>[];
  training_sessions: Record<string, unknown>[];
  training_gate: TrainingGate;
  monitoring: Record<string, unknown> | null;
  rollbacks: Record<string, unknown>[];
  propagations: Record<string, unknown>[];
  warnings: string[];
}

export interface CostEvaluation {
  cost_current: string;
  cost_proposed: string;
  delta_pct: string | null;
  cfo_required: boolean;
  cost_complete: boolean;
  margin_impact: {
    channel: string;
    price: string | null;
    current_food_cost_pct: string | null;
    proposed_food_cost_pct: string | null;
  }[];
}

export interface PublishResult {
  proposal: ProposalDetail;
  warnings: string[];
}

interface RecipeRow {
  id: string;
  name: string;
  status: string;
  current_version_id: string | null;
  menu_item_id: string | null;
  branch_id: string | null;
}

interface VersionRow {
  id: string;
  recipe_id: string;
  status: string;
  version_no: number;
}

const OPEN_STATUSES = [
  'draft',
  'cost_evaluated',
  'trial_documented',
  'chef_review',
  'cfo_review',
  'approved',
  'scheduled',
];

const PROPOSAL_COLUMNS = `p.id, p.proposal_no, p.recipe_id, r.name AS recipe_name, p.base_version_id,
  p.proposed_version_id, p.status, p.rationale, p.yield_impact_note, p.cost_current::text,
  p.cost_proposed::text, p.delta_pct::text, p.cost_evaluated_at, p.cfo_required,
  p.effective_date::text, p.previous_version_id, p.rejected_reason, p.published_at,
  p.published_by, p.rolled_back_at, p.created_by, p.created_at`;

/*
 * FR-PPL-016 .. 025 — the recipe change cycle:
 * proposal -> cost impact -> trial batch -> sensory grading -> executive chef
 * -> CFO (only above the cost-delta threshold) -> chef training gate ->
 * publish (RCP version becomes current) -> post-release monitoring ->
 * rollback with its own permission, propagated to the branch copies.
 * One open cycle per recipe (BR-PPL-11); the submitter never approves
 * (BR-PPL-15); a publish never touches a selling price (BR-PPL-17).
 */
@Injectable()
export class RecipeChangeService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly costing: RecipeCostingService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ read ------------------------------ */

  list(query: ListProposalsQueryDto): Promise<ProposalRow[]> {
    return q<ProposalRow>(
      this.db(),
      `SELECT ${PROPOSAL_COLUMNS}
         FROM ${APP}.ppl_change_proposals p JOIN ${APP}.rcp_recipes r ON r.id = p.recipe_id
        WHERE (?::uuid IS NULL OR p.recipe_id = ?::uuid) AND (?::text IS NULL OR p.status = ?::text)
        ORDER BY p.created_at DESC LIMIT 200`,
      [
        query.recipe_id ?? null,
        query.recipe_id ?? null,
        query.status ?? null,
        query.status ?? null,
      ],
    );
  }

  private async load(db: Db, id: string): Promise<ProposalRow> {
    const row = await q1<ProposalRow>(
      db,
      `SELECT ${PROPOSAL_COLUMNS}
         FROM ${APP}.ppl_change_proposals p JOIN ${APP}.rcp_recipes r ON r.id = p.recipe_id
        WHERE p.id = ?`,
      [id],
    );

    if (!row)
      throw notFound(
        'PROPOSAL_NOT_FOUND',
        'Recipe change proposal was not found.',
      );

    return row;
  }

  async get(id: string): Promise<ProposalDetail> {
    const db = this.db();
    const proposal = await this.load(db, id);
    const settings = await loadSettings(db);
    const warnings: string[] = [];

    const gate = await this.trainingGate(db, proposal, settings);

    if (gate.low_readiness_station_ids.length > 0)
      warnings.push('TRAINING_READINESS_LOW');

    if (proposal.status === 'cfo_review' || proposal.status === 'chef_review') {
      const approvedDelta = await q1<{ delta_pct_at_decision: string | null }>(
        db,
        `SELECT delta_pct_at_decision::text FROM ${APP}.ppl_change_approvals
          WHERE proposal_id = ? AND approval_level = 'chef_executive' AND decision = 'approved'
          ORDER BY decided_at DESC LIMIT 1`,
        [id],
      );

      if (
        approvedDelta?.delta_pct_at_decision &&
        proposal.delta_pct &&
        d(approvedDelta.delta_pct_at_decision)
          .minus(proposal.delta_pct)
          .abs()
          .gt(1)
      ) {
        warnings.push('COST_CHANGED_SINCE_QUALITY_APPROVAL');
      }
    }

    return {
      ...proposal,
      approvals: await q(
        db,
        `SELECT id, approval_level, decision, note, delta_pct_at_decision::text, decided_by, decided_at
           FROM ${APP}.ppl_change_approvals WHERE proposal_id = ? ORDER BY decided_at`,
        [id],
      ),
      trial_batches: await q(
        db,
        `SELECT id, batch_date::text, quantity::text, yield_pct::text, cost_total::text, outcome, notes,
                created_by, created_at
           FROM ${APP}.ppl_trial_batches WHERE proposal_id = ? ORDER BY created_at`,
        [id],
      ),
      sensory_evaluations: await q(
        db,
        `SELECT id, trial_batch_id, evaluator_id, scores, overall_score::text, passed, comments, created_at
           FROM ${APP}.ppl_sensory_evaluations WHERE proposal_id = ? ORDER BY created_at`,
        [id],
      ),
      training_sessions: await q(
        db,
        `SELECT t.id, t.station_id, s.name AS station_name, t.session_date::text, t.trainer_id,
                t.attendee_count, t.readiness_pct::text, t.notes, t.voided_at, t.void_reason, t.created_at
           FROM ${APP}.ppl_training_sessions t LEFT JOIN ${APP}.kds_stations s ON s.id = t.station_id
          WHERE t.proposal_id = ? ORDER BY t.created_at`,
        [id],
      ),
      training_gate: gate,
      monitoring:
        (await q1<Record<string, unknown>>(
          db,
          `SELECT id, recipe_id, version_id, start_date::text, end_date::text, status, consecutive_over, closed_at
           FROM ${APP}.ppl_release_monitoring WHERE proposal_id = ?`,
          [id],
        )) ?? null,
      rollbacks: await q(
        db,
        `SELECT id, from_version_id, restored_from_version_id, new_version_id, reason, requested_by, created_at
           FROM ${APP}.ppl_rollbacks WHERE proposal_id = ? ORDER BY created_at`,
        [id],
      ),
      propagations: await q(
        db,
        `SELECT id, rollback_id, action, branch_recipe_id, branch_id, result, new_version_id, created_at
           FROM ${APP}.ppl_propagations WHERE proposal_id = ? ORDER BY created_at`,
        [id],
      ),
      warnings,
    };
  }

  /* ------------------------------ create / edit --------------------- */

  async create(
    dto: CreateProposalDto,
    user: AuthenticatedUserContext,
  ): Promise<ProposalDetail> {
    const recipe = await q1<RecipeRow>(
      this.db(),
      `SELECT id, name, status, current_version_id, menu_item_id, branch_id
         FROM ${APP}.rcp_recipes WHERE id = ?`,
      [dto.recipe_id],
    );

    if (!recipe) throw notFound('RECIPE_NOT_FOUND', 'Recipe was not found.');

    if (recipe.status !== 'active' || !recipe.current_version_id) {
      throw unprocessable(
        'RECIPE_UNAVAILABLE',
        'The recipe has no approved version to change.',
      );
    }

    const version = await q1<VersionRow>(
      this.db(),
      `SELECT id, recipe_id, status, version_no FROM ${APP}.rcp_recipe_versions WHERE id = ?`,
      [dto.proposed_version_id],
    );

    if (!version || version.recipe_id !== recipe.id) {
      throw unprocessable(
        'VERSION_MISMATCH',
        'The proposed version belongs to another recipe.',
      );
    }

    if (version.status !== 'draft' && version.status !== 'pending_approval') {
      throw unprocessable(
        'VERSION_NOT_DRAFT',
        'The proposed version must be an open (draft) version of the recipe.',
      );
    }

    await this.assertNoOpenCycle(recipe.id);

    let id: string;

    try {
      const rows = await q<{ id: string }>(
        this.db(),
        `INSERT INTO ${APP}.ppl_change_proposals
           (proposal_no, recipe_id, base_version_id, proposed_version_id, rationale, yield_impact_note, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [
          documentNo('RCP-CHG'),
          recipe.id,
          recipe.current_version_id,
          version.id,
          dto.rationale,
          dto.yield_impact_note ?? null,
          user.user.id,
        ],
      );

      id = rows[0].id;
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw this.cycleInProgress();
      }

      throw error;
    }

    return this.get(id);
  }

  private cycleInProgress(): Error {
    return conflict(
      'CHANGE_CYCLE_IN_PROGRESS',
      'This recipe already has an open change cycle.',
    );
  }

  private async assertNoOpenCycle(recipeId: string): Promise<void> {
    const open = await q1<{ id: string }>(
      this.db(),
      `SELECT id FROM ${APP}.ppl_change_proposals WHERE recipe_id = ? AND status = ANY(?::text[])`,
      [recipeId, pgArray(OPEN_STATUSES)],
    );

    if (open) {
      throw conflict(
        'CHANGE_CYCLE_IN_PROGRESS',
        'This recipe already has an open change cycle.',
        { existing_proposal_id: open.id },
      );
    }
  }

  async update(id: string, dto: UpdateProposalDto): Promise<ProposalDetail> {
    const proposal = await this.load(this.db(), id);

    if (proposal.status !== 'draft') {
      throw conflict(
        'PROPOSAL_LOCKED',
        'The proposal can only be edited freely while it is a draft.',
      );
    }

    await this.db().raw(
      `UPDATE ${APP}.ppl_change_proposals
          SET rationale = COALESCE(?, rationale), yield_impact_note = COALESCE(?, yield_impact_note),
              updated_at = now()
        WHERE id = ?`,
      [dto.rationale ?? null, dto.yield_impact_note ?? null, id],
    );

    return this.get(id);
  }

  async cancel(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<ProposalDetail> {
    const proposal = await this.load(this.db(), id);

    if (!OPEN_STATUSES.includes(proposal.status)) {
      throw conflict('INVALID_STATE', 'The proposal is already finished.');
    }

    if (proposal.created_by !== user.user.id) {
      throw forbidden(
        'NOT_PROPOSAL_OWNER',
        'Only the submitter can cancel the proposal.',
      );
    }

    await this.db().raw(
      `UPDATE ${APP}.ppl_change_proposals SET status = 'cancelled', updated_at = now() WHERE id = ?`,
      [id],
    );

    return this.get(id);
  }

  /* ------------------------------ cost impact ----------------------- */

  /*
   * BR-PPL-12: always priced with the current ingredient costs (RCP costing),
   * never a stored price. Without persisting: used by the preview and the
   * decisions.
   */
  async computeCost(proposal: ProposalRow): Promise<CostEvaluation> {
    const settings = await loadSettings(this.db());
    const current = await this.costing.recipeCost(
      proposal.recipe_id,
      proposal.base_version_id ?? undefined,
    );
    const proposed = await this.costing.recipeCost(
      proposal.recipe_id,
      proposal.proposed_version_id,
    );
    const before = d(current.cost_per_unit);
    const after = d(proposed.cost_per_unit);
    const delta = before.gt(0)
      ? after.minus(before).div(before).mul(100)
      : null;
    const channels = new Set<string>([
      ...(current.food_cost ?? []).map((c) => String(c.channel)),
      ...(proposed.food_cost ?? []).map((c) => String(c.channel)),
    ]);

    return {
      cost_current: before.toFixed(4),
      cost_proposed: after.toFixed(4),
      delta_pct: delta ? delta.toFixed(2) : null,
      cfo_required: delta
        ? delta.abs().gt(settings.cfo_cost_delta_threshold_pct)
        : false,
      cost_complete: current.cost_complete && proposed.cost_complete,
      margin_impact: [...channels].map((channel) => {
        const a = (current.food_cost ?? []).find(
          (c) => String(c.channel) === channel,
        );
        const b = (proposed.food_cost ?? []).find(
          (c) => String(c.channel) === channel,
        );

        return {
          channel,
          price: b?.price ?? a?.price ?? null,
          current_food_cost_pct: a?.food_cost_pct ?? null,
          proposed_food_cost_pct: b?.food_cost_pct ?? null,
        };
      }),
    };
  }

  async preview(id: string): Promise<CostEvaluation> {
    return this.computeCost(await this.load(this.db(), id));
  }

  async evaluateCost(id: string): Promise<ProposalDetail> {
    const proposal = await this.load(this.db(), id);

    if (proposal.status !== 'draft' && proposal.status !== 'cost_evaluated') {
      throw conflict(
        'INVALID_STATE',
        'The cost can only be evaluated before the trial batch.',
      );
    }

    const cost = await this.computeCost(proposal);

    await this.db().raw(
      `UPDATE ${APP}.ppl_change_proposals
          SET status = 'cost_evaluated', cost_current = ?, cost_proposed = ?, delta_pct = ?,
              cfo_required = ?, cost_evaluated_at = now(), updated_at = now()
        WHERE id = ?`,
      [
        cost.cost_current,
        cost.cost_proposed,
        cost.delta_pct,
        cost.cfo_required,
        id,
      ],
    );

    return this.get(id);
  }

  /* ------------------------------ trial / sensory ------------------- */

  async addTrial(
    id: string,
    dto: TrialBatchDto,
    user: AuthenticatedUserContext,
  ): Promise<ProposalDetail> {
    const proposal = await this.load(this.db(), id);

    if (proposal.status === 'draft') {
      throw conflict(
        'COST_NOT_EVALUATED',
        'Evaluate the cost impact before the trial batch.',
      );
    }

    if (
      proposal.status !== 'cost_evaluated' &&
      proposal.status !== 'trial_documented'
    ) {
      throw conflict(
        'INVALID_STATE',
        'A trial batch cannot be added in this state.',
      );
    }

    await this.db().transaction(async (trx) => {
      await trx.raw(
        `INSERT INTO ${APP}.ppl_trial_batches
           (proposal_id, batch_date, quantity, yield_pct, cost_total, outcome, notes, created_by)
         VALUES (?, COALESCE(?::date, CURRENT_DATE), ?, ?, ?, ?, ?, ?)`,
        [
          id,
          dto.batch_date ?? null,
          dto.quantity,
          dto.yield_pct ?? null,
          dto.cost_total ?? null,
          dto.outcome,
          dto.notes ?? null,
          user.user.id,
        ],
      );
      await trx.raw(
        `UPDATE ${APP}.ppl_change_proposals SET status = 'trial_documented', updated_at = now() WHERE id = ?`,
        [id],
      );
    });

    return this.get(id);
  }

  /* BR-PPL-13 / 14: a graded evaluation needs a documented trial; a pass opens chef review */
  async addSensory(
    id: string,
    dto: SensoryEvaluationDto,
    user: AuthenticatedUserContext,
  ): Promise<ProposalDetail> {
    const proposal = await this.load(this.db(), id);
    const trial = await q1<{ id: string }>(
      this.db(),
      `SELECT id FROM ${APP}.ppl_trial_batches WHERE id = ? AND proposal_id = ?`,
      [dto.trial_batch_id, id],
    );

    if (
      proposal.status === 'draft' ||
      proposal.status === 'cost_evaluated' ||
      !trial
    ) {
      throw conflict(
        'TRIAL_REQUIRED',
        'Document a trial batch before the sensory evaluation.',
      );
    }

    if (
      proposal.status !== 'trial_documented' &&
      proposal.status !== 'chef_review'
    ) {
      throw conflict(
        'INVALID_STATE',
        'A sensory evaluation cannot be added in this state.',
      );
    }

    const settings = await loadSettings(this.db());
    const overall = sensoryOverall({ ...dto.scores });
    const passed = overall.gte(settings.sensory_pass_score);

    try {
      await this.db().transaction(async (trx) => {
        await trx.raw(
          `INSERT INTO ${APP}.ppl_sensory_evaluations
             (proposal_id, trial_batch_id, evaluator_id, scores, overall_score, passed, comments)
           VALUES (?, ?, ?, ?::jsonb, ?, ?, ?)`,
          [
            id,
            dto.trial_batch_id,
            user.user.id,
            JSON.stringify(dto.scores),
            overall.toFixed(2),
            passed,
            dto.comments ?? null,
          ],
        );

        if (passed && proposal.status === 'trial_documented') {
          await trx.raw(
            `UPDATE ${APP}.ppl_change_proposals SET status = 'chef_review', updated_at = now() WHERE id = ?`,
            [id],
          );
        }
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw conflict(
          'ALREADY_EVALUATED',
          'You already graded this trial batch.',
        );
      }

      throw error;
    }

    return this.get(id);
  }

  /* ------------------------------ approvals ------------------------- */

  private assertNotSubmitter(
    proposal: ProposalRow,
    user: AuthenticatedUserContext,
  ): void {
    if (proposal.created_by === user.user.id) {
      throw forbidden(
        'SELF_APPROVAL_FORBIDDEN',
        'You cannot decide on your own proposal.',
      );
    }
  }

  async decideChef(
    id: string,
    dto: DecisionDto,
    user: AuthenticatedUserContext,
  ): Promise<ProposalDetail> {
    const proposal = await this.load(this.db(), id);

    this.assertNotSubmitter(proposal, user);

    if (proposal.status !== 'chef_review') {
      throw conflict(
        'SENSORY_NOT_PASSED',
        'The proposal needs a passed sensory evaluation before the executive chef decides.',
      );
    }

    if (dto.decision === 'rejected') {
      await this.reject(id, 'chef_executive', dto, user, proposal.delta_pct);

      return this.get(id);
    }

    const cost = await this.computeCost(proposal);
    const next = cost.cfo_required ? 'cfo_review' : 'approved';

    await this.db().transaction(async (trx) => {
      await trx.raw(
        `INSERT INTO ${APP}.ppl_change_approvals
           (proposal_id, approval_level, decision, note, delta_pct_at_decision, decided_by)
         VALUES (?, 'chef_executive', 'approved', ?, ?, ?)`,
        [id, dto.note ?? null, cost.delta_pct, user.user.id],
      );
      await trx.raw(
        `UPDATE ${APP}.ppl_change_proposals
            SET status = ?, cost_current = ?, cost_proposed = ?, delta_pct = ?, cfo_required = ?,
                cost_evaluated_at = now(), updated_at = now()
          WHERE id = ?`,
        [
          next,
          cost.cost_current,
          cost.cost_proposed,
          cost.delta_pct,
          cost.cfo_required,
          id,
        ],
      );
    });

    return this.get(id);
  }

  async decideCfo(
    id: string,
    dto: DecisionDto,
    user: AuthenticatedUserContext,
  ): Promise<ProposalDetail> {
    const proposal = await this.load(this.db(), id);

    this.assertNotSubmitter(proposal, user);

    if (proposal.status === 'chef_review') {
      throw conflict(
        'CHEF_APPROVAL_REQUIRED',
        'The executive chef must decide before the CFO.',
      );
    }

    if (proposal.status !== 'cfo_review') {
      throw conflict(
        'INVALID_STATE',
        'The proposal is not waiting for the CFO.',
      );
    }

    if (dto.decision === 'rejected') {
      await this.reject(id, 'cfo', dto, user, proposal.delta_pct);

      return this.get(id);
    }

    const cost = await this.computeCost(proposal);

    await this.db().transaction(async (trx) => {
      await trx.raw(
        `INSERT INTO ${APP}.ppl_change_approvals
           (proposal_id, approval_level, decision, note, delta_pct_at_decision, decided_by)
         VALUES (?, 'cfo', 'approved', ?, ?, ?)`,
        [id, dto.note ?? null, cost.delta_pct, user.user.id],
      );
      await trx.raw(
        `UPDATE ${APP}.ppl_change_proposals
            SET status = 'approved', cost_current = ?, cost_proposed = ?, delta_pct = ?, updated_at = now()
          WHERE id = ?`,
        [cost.cost_current, cost.cost_proposed, cost.delta_pct, id],
      );
    });

    return this.get(id);
  }

  private async reject(
    id: string,
    level: 'chef_executive' | 'cfo',
    dto: DecisionDto,
    user: AuthenticatedUserContext,
    delta: string | null,
  ): Promise<void> {
    if (!dto.note) {
      throw unprocessable(
        'REJECTION_NOTE_REQUIRED',
        'A reason is required to reject.',
      );
    }

    await this.db().transaction(async (trx) => {
      await trx.raw(
        `INSERT INTO ${APP}.ppl_change_approvals
           (proposal_id, approval_level, decision, note, delta_pct_at_decision, decided_by)
         VALUES (?, ?, 'rejected', ?, ?, ?)`,
        [id, level, dto.note ?? null, delta, user.user.id],
      );
      await trx.raw(
        `UPDATE ${APP}.ppl_change_proposals
            SET status = 'rejected', rejected_reason = ?, updated_at = now() WHERE id = ?`,
        [dto.note ?? null, id],
      );
    });
  }

  /* ------------------------------ training -------------------------- */

  async addTraining(
    id: string,
    dto: TrainingSessionDto,
    user: AuthenticatedUserContext,
  ): Promise<ProposalDetail> {
    const proposal = await this.load(this.db(), id);

    if (
      !OPEN_STATUSES.includes(proposal.status) &&
      proposal.status !== 'published'
    ) {
      throw conflict(
        'INVALID_STATE',
        'Training cannot be added in this state.',
      );
    }

    if (dto.station_id) {
      const station = await q1<{ id: string }>(
        this.db(),
        `SELECT id FROM ${APP}.kds_stations WHERE id = ?`,
        [dto.station_id],
      );

      if (!station)
        throw unprocessable('STATION_NOT_FOUND', 'Station was not found.');
    }

    await this.db().raw(
      `INSERT INTO ${APP}.ppl_training_sessions
         (proposal_id, station_id, session_date, trainer_id, attendee_count, readiness_pct, notes, created_by)
       VALUES (?, ?, COALESCE(?::date, CURRENT_DATE), ?, ?, ?, ?, ?)`,
      [
        id,
        dto.station_id ?? null,
        dto.session_date ?? null,
        dto.trainer_id ?? null,
        dto.attendee_count,
        dto.readiness_pct,
        dto.notes ?? null,
        user.user.id,
      ],
    );

    return this.get(id);
  }

  /* BR-PPL-02 (training): never deleted, only voided with a reason */
  async voidTraining(
    id: string,
    sessionId: string,
    reason: string,
    user: AuthenticatedUserContext,
  ): Promise<ProposalDetail> {
    const result = await this.db().raw<{ rowCount: number }>(
      `UPDATE ${APP}.ppl_training_sessions
          SET voided_at = now(), voided_by = ?, void_reason = ?
        WHERE id = ? AND proposal_id = ? AND voided_at IS NULL`,
      [user.user.id, reason, sessionId, id],
    );

    if (result.rowCount === 0) {
      throw notFound(
        'SESSION_NOT_FOUND',
        'Training session was not found or already voided.',
      );
    }

    return this.get(id);
  }

  /* stations the recipe is prepared at (recipe params + menu item routes) */
  private async affectedStations(db: Db, recipeId: string): Promise<string[]> {
    const rows = await q<{ station_id: string }>(
      db,
      `SELECT station_id FROM ${APP}.ppl_recipe_params WHERE recipe_id = ? AND station_id IS NOT NULL
       UNION
       SELECT sr.station_id FROM ${APP}.kds_station_routes sr
         JOIN ${APP}.rcp_recipes r ON r.menu_item_id = sr.item_id WHERE r.id = ?`,
      [recipeId, recipeId],
    );

    return rows.map((r) => r.station_id);
  }

  private async trainingGate(
    db: Db,
    proposal: ProposalRow,
    settings: PlanningSettings,
  ): Promise<TrainingGate> {
    const affected = await this.affectedStations(db, proposal.recipe_id);
    const sessions = await q<{
      station_id: string | null;
      readiness_pct: string;
    }>(
      db,
      `SELECT station_id, readiness_pct::text FROM ${APP}.ppl_training_sessions
        WHERE proposal_id = ? AND voided_at IS NULL`,
      [proposal.id],
    );
    const missing =
      affected.length > 0
        ? affected.filter(
            (station) => !sessions.some((s) => s.station_id === station),
          )
        : [];
    const low = affected.filter(
      (station) =>
        sessions
          .filter((s) => s.station_id === station)
          .every((s) => d(s.readiness_pct).lt(settings.readiness_min_pct)) &&
        sessions.some((s) => s.station_id === station),
    );
    const noneAtAll = affected.length === 0 && sessions.length === 0;

    return {
      affected_station_ids: affected,
      missing_station_ids: missing,
      sessions: sessions.length,
      low_readiness_station_ids: low,
      can_publish: missing.length === 0 && !noneAtAll,
    };
  }

  /* ------------------------------ publish --------------------------- */

  async publish(
    id: string,
    effectiveDate: string | undefined,
    publishKey: string | undefined,
    user: AuthenticatedUserContext,
  ): Promise<PublishResult> {
    const proposal = await this.load(this.db(), id);

    /* a double click returns the same result instead of a second version */
    if (
      proposal.status === 'published' ||
      (proposal.status === 'scheduled' && publishKey)
    ) {
      return { proposal: await this.get(id), warnings: [] };
    }

    if (proposal.status !== 'approved') {
      throw conflict(
        'INVALID_STATE',
        'Only an approved proposal can be published.',
      );
    }

    if (effectiveDate && effectiveDate.slice(0, 10) < today()) {
      throw unprocessable(
        'VALIDATION_ERROR',
        'The effective date cannot be in the past.',
      );
    }

    const settings = await loadSettings(this.db());
    const gate = await this.trainingGate(this.db(), proposal, settings);

    if (!gate.can_publish) {
      throw unprocessable(
        'TRAINING_REQUIRED',
        'Create a training session for every affected station before publishing.',
        { missing_station_ids: gate.missing_station_ids },
      );
    }

    const warnings =
      gate.low_readiness_station_ids.length > 0
        ? ['TRAINING_READINESS_LOW']
        : [];

    if (effectiveDate && effectiveDate.slice(0, 10) > today()) {
      await this.db().raw(
        `UPDATE ${APP}.ppl_change_proposals
            SET status = 'scheduled', effective_date = ?::date, publish_key = ?, updated_at = now()
          WHERE id = ?`,
        [effectiveDate.slice(0, 10), publishKey ?? null, id],
      );

      return { proposal: await this.get(id), warnings };
    }

    await this.applyPublish(
      proposal,
      user.user.id,
      publishKey ?? null,
      settings,
    );

    return { proposal: await this.get(id), warnings };
  }

  /* the RCP side: the proposed version becomes the current one (no price change, BR-PPL-17) */
  private async applyPublish(
    proposal: ProposalRow,
    userId: string,
    publishKey: string | null,
    settings: PlanningSettings,
  ): Promise<void> {
    const cost = await this.costing.recipeCost(
      proposal.recipe_id,
      proposal.proposed_version_id,
    );

    await this.db().transaction(async (trx) => {
      const recipe = await q1<RecipeRow>(
        trx,
        `SELECT id, name, status, current_version_id, menu_item_id, branch_id
           FROM ${APP}.rcp_recipes WHERE id = ? FOR UPDATE`,
        [proposal.recipe_id],
      );
      const version = await q1<VersionRow>(
        trx,
        `SELECT id, recipe_id, status, version_no FROM ${APP}.rcp_recipe_versions WHERE id = ?`,
        [proposal.proposed_version_id],
      );

      if (!recipe || !version) {
        throw notFound('RECIPE_NOT_FOUND', 'Recipe or version was not found.');
      }

      if (version.status !== 'draft' && version.status !== 'pending_approval') {
        throw conflict(
          'VERSION_NOT_DRAFT',
          'The proposed version is no longer open.',
        );
      }

      const ingredients = await q1<{ n: string }>(
        trx,
        `SELECT count(*)::text AS n FROM ${APP}.rcp_recipe_ingredients WHERE version_id = ?`,
        [version.id],
      );

      if (d(ingredients?.n ?? 0).lte(0)) {
        throw unprocessable(
          'NO_INGREDIENTS',
          'The proposed version has no ingredients.',
        );
      }

      const previous = recipe.current_version_id;

      if (previous) {
        await trx.raw(
          `UPDATE ${APP}.rcp_recipe_versions SET status = 'superseded' WHERE id = ?`,
          [previous],
        );
      }

      await trx.raw(
        `UPDATE ${APP}.rcp_recipe_versions
            SET status = 'approved', approved_by = ?, approved_at = now(),
                submitted_by = COALESCE(submitted_by, ?), submitted_at = COALESCE(submitted_at, now())
          WHERE id = ?`,
        [userId, proposal.created_by, version.id],
      );
      await trx.raw(
        `UPDATE ${APP}.rcp_recipes SET current_version_id = ?, status = 'active', updated_by = ?, updated_at = now()
          WHERE id = ?`,
        [version.id, userId, recipe.id],
      );
      await trx.raw(
        `INSERT INTO ${APP}.rcp_cost_snapshots
           (recipe_id, version_id, reason, cost_total, cost_per_unit, cost_complete, breakdown, computed_by)
         VALUES (?, ?, 'approval', ?, ?, ?, ?::jsonb, ?)`,
        [
          recipe.id,
          version.id,
          cost.cost_total,
          cost.cost_per_unit,
          cost.cost_complete,
          JSON.stringify(cost),
          userId,
        ],
      );
      await trx.raw(
        `UPDATE ${APP}.ppl_change_proposals
            SET status = 'published', published_at = now(), published_by = ?, previous_version_id = ?,
                publish_key = COALESCE(?, publish_key), updated_at = now()
          WHERE id = ?`,
        [userId, previous, publishKey, proposal.id],
      );
      await trx.raw(
        `INSERT INTO ${APP}.ppl_release_monitoring (proposal_id, recipe_id, version_id, start_date, end_date)
         VALUES (?, ?, ?, CURRENT_DATE, CURRENT_DATE + ?::int)
         ON CONFLICT (proposal_id) DO NOTHING`,
        [proposal.id, recipe.id, version.id, settings.monitoring_days],
      );

      /* branch copies derived from the old head-office version are now behind */
      if (recipe.branch_id === null && previous) {
        await trx.raw(
          `INSERT INTO ${APP}.ppl_propagations (proposal_id, action, branch_recipe_id, branch_id, result)
           SELECT ?, 'publish', c.id, c.branch_id, 'pending_sync'
             FROM ${APP}.rcp_recipes c
            WHERE c.source_recipe_id = ? AND c.archived_at IS NULL AND c.source_version_id = ?`,
          [proposal.id, recipe.id, previous],
        );
      }
    });
  }

  /* daily: publishes the proposals scheduled for today or earlier */
  async runScheduledPublishes(): Promise<number> {
    const due = await q<{ id: string; created_by: string }>(
      this.db(),
      `SELECT id, created_by FROM ${APP}.ppl_change_proposals
        WHERE status = 'scheduled' AND effective_date <= CURRENT_DATE`,
    );
    const settings = await loadSettings(this.db());
    let done = 0;

    for (const row of due) {
      const proposal = await this.load(this.db(), row.id);
      const approver = await q1<{ decided_by: string }>(
        this.db(),
        `SELECT decided_by FROM ${APP}.ppl_change_approvals
          WHERE proposal_id = ? AND decision = 'approved' ORDER BY decided_at DESC LIMIT 1`,
        [row.id],
      );

      try {
        const gate = await this.trainingGate(this.db(), proposal, settings);

        if (!gate.can_publish)
          throw new Error('Training gate is not satisfied.');

        await this.applyPublish(
          proposal,
          approver?.decided_by ?? row.created_by,
          null,
          settings,
        );
        done += 1;
      } catch (error) {
        await raiseAlert(this.db(), {
          alert_type: 'publish_failed',
          severity: 'critical',
          branch_id: null,
          recipe_id: proposal.recipe_id,
          ref_id: proposal.id,
          message: `Scheduled publish of ${proposal.proposal_no} failed: ${(error as Error).message}`,
          dedupe_key: `publish_failed:${proposal.id}:${today()}`,
        });
      }
    }

    return done;
  }

  /* ------------------------------ rollback -------------------------- */

  private async copyVersion(
    trx: Db,
    fromVersionId: string,
    toRecipeId: string,
    userId: string,
  ): Promise<string> {
    const open = await q1<{ id: string }>(
      trx,
      `SELECT id FROM ${APP}.rcp_recipe_versions
        WHERE recipe_id = ? AND status IN ('draft', 'pending_approval')`,
      [toRecipeId],
    );

    if (open) {
      throw conflict(
        'RECIPE_HAS_OPEN_DRAFT',
        'The recipe has an open draft version: finish or delete it first.',
        { recipe_id: toRecipeId },
      );
    }

    const created = await q<{ id: string }>(
      trx,
      `INSERT INTO ${APP}.rcp_recipe_versions
         (recipe_id, version_no, status, yield_qty, yield_uom_id, expected_yield_pct, total_input_qty,
          total_output_qty, portion_size, portion_uom_id, portion_tolerance_pct, notes, created_by)
       SELECT ?, (SELECT COALESCE(max(version_no), 0) + 1 FROM ${APP}.rcp_recipe_versions WHERE recipe_id = ?),
              'draft', yield_qty, yield_uom_id, expected_yield_pct, total_input_qty, total_output_qty,
              portion_size, portion_uom_id, portion_tolerance_pct, notes, ?
         FROM ${APP}.rcp_recipe_versions WHERE id = ?
       RETURNING id`,
      [toRecipeId, toRecipeId, userId, fromVersionId],
    );
    const newId = created[0].id;

    await trx.raw(
      `INSERT INTO ${APP}.rcp_recipe_ingredients
         (version_id, inventory_item_id, net_qty, uom_id, shrinkage_pct, base_qty, is_optional, sort_order, notes)
       SELECT ?, inventory_item_id, net_qty, uom_id, shrinkage_pct, base_qty, is_optional, sort_order, notes
         FROM ${APP}.rcp_recipe_ingredients WHERE version_id = ?`,
      [newId, fromVersionId],
    );

    return newId;
  }

  private async makeCurrent(
    trx: Db,
    recipeId: string,
    versionId: string,
    sourceVersionId: string | null,
    userId: string,
  ): Promise<void> {
    await trx.raw(
      `UPDATE ${APP}.rcp_recipe_versions SET status = 'superseded'
        WHERE recipe_id = ? AND status = 'approved'`,
      [recipeId],
    );
    await trx.raw(
      `UPDATE ${APP}.rcp_recipe_versions
          SET status = 'approved', approved_by = ?, approved_at = now(), submitted_by = ?, submitted_at = now()
        WHERE id = ?`,
      [userId, userId, versionId],
    );
    await trx.raw(
      `UPDATE ${APP}.rcp_recipes
          SET current_version_id = ?, source_version_id = COALESCE(?, source_version_id),
              updated_by = ?, updated_at = now()
        WHERE id = ?`,
      [versionId, sourceVersionId, userId, recipeId],
    );
  }

  /* BR-PPL-05 (rollback permission) is enforced by the route; BR-PPL-11: all branches or none */
  async rollback(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
  ): Promise<ProposalDetail> {
    const proposal = await this.load(this.db(), id);

    if (proposal.status !== 'published') {
      throw conflict(
        'INVALID_STATE',
        'Only a published change can be rolled back.',
      );
    }

    if (!proposal.previous_version_id) {
      throw unprocessable(
        'NO_PREVIOUS_VERSION',
        'There is no previous version to restore.',
      );
    }

    const previousVersionId = proposal.previous_version_id;
    const recipe = await q1<RecipeRow>(
      this.db(),
      `SELECT id, name, status, current_version_id, menu_item_id, branch_id
         FROM ${APP}.rcp_recipes WHERE id = ?`,
      [proposal.recipe_id],
    );

    if (!recipe || recipe.current_version_id !== proposal.proposed_version_id) {
      throw conflict(
        'NOT_CURRENT_VERSION',
        'The published version is no longer the current version of the recipe.',
      );
    }

    await this.db().transaction(async (trx) => {
      const newVersion = await this.copyVersion(
        trx,
        previousVersionId,
        recipe.id,
        user.user.id,
      );

      await this.makeCurrent(trx, recipe.id, newVersion, null, user.user.id);

      const rollbackRows = await q<{ id: string }>(
        trx,
        `INSERT INTO ${APP}.ppl_rollbacks
           (proposal_id, recipe_id, from_version_id, restored_from_version_id, new_version_id, reason, requested_by)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [
          id,
          recipe.id,
          proposal.proposed_version_id,
          previousVersionId,
          newVersion,
          reason,
          user.user.id,
        ],
      );
      const rollbackId = rollbackRows[0].id;

      /* branch copies that were synced to the rolled-back version go back together */
      if (recipe.branch_id === null) {
        const copies = await q<{ id: string; branch_id: string | null }>(
          trx,
          `SELECT id, branch_id FROM ${APP}.rcp_recipes
            WHERE source_recipe_id = ? AND archived_at IS NULL AND source_version_id = ?`,
          [recipe.id, proposal.proposed_version_id],
        );

        for (const copy of copies) {
          const copyVersion = await this.copyVersion(
            trx,
            previousVersionId,
            copy.id,
            user.user.id,
          );

          await this.makeCurrent(
            trx,
            copy.id,
            copyVersion,
            newVersion,
            user.user.id,
          );
          await trx.raw(
            `INSERT INTO ${APP}.ppl_propagations
               (proposal_id, rollback_id, action, branch_recipe_id, branch_id, result, new_version_id)
             VALUES (?, ?, 'rollback', ?, ?, 'applied', ?)`,
            [id, rollbackId, copy.id, copy.branch_id, copyVersion],
          );
        }
      }

      await trx.raw(
        `UPDATE ${APP}.ppl_change_proposals SET status = 'rolled_back', rolled_back_at = now(), updated_at = now()
          WHERE id = ?`,
        [id],
      );
      await trx.raw(
        `UPDATE ${APP}.ppl_release_monitoring SET status = 'closed', closed_at = now() WHERE proposal_id = ?`,
        [id],
      );
    });

    return this.get(id);
  }

  /* ------------------------------ monitoring ------------------------ */

  async monitoring(id: string): Promise<Record<string, unknown>> {
    const head = await q1<Record<string, unknown>>(
      this.db(),
      `SELECT id, recipe_id, version_id, start_date::text, end_date::text, status, consecutive_over, closed_at
         FROM ${APP}.ppl_release_monitoring WHERE proposal_id = ?`,
      [id],
    );

    if (!head)
      throw notFound(
        'MONITORING_NOT_FOUND',
        'The proposal has no monitoring yet.',
      );

    const days = await q(
      this.db(),
      `SELECT day::text, batches, avg_yield_pct::text, expected_yield_pct::text, deviation_pct::text, over_threshold
         FROM ${APP}.ppl_monitoring_days WHERE monitoring_id = ? ORDER BY day`,
      [head.id as string],
    );

    return { ...head, days };
  }

  async extendMonitoring(
    id: string,
    days: number,
  ): Promise<Record<string, unknown>> {
    const head = await q1<{ id: string; start_date: string; end_date: string }>(
      this.db(),
      `SELECT id, start_date::text, end_date::text FROM ${APP}.ppl_release_monitoring WHERE proposal_id = ?`,
      [id],
    );

    if (!head)
      throw notFound(
        'MONITORING_NOT_FOUND',
        'The proposal has no monitoring yet.',
      );

    const maxEnd = addDays(head.start_date, 30);
    const wanted = addDays(head.end_date, days);
    const next = wanted > maxEnd ? maxEnd : wanted;

    await this.db().raw(
      `UPDATE ${APP}.ppl_release_monitoring
          SET end_date = ?::date, status = CASE WHEN status = 'closed' THEN 'active' ELSE status END,
              closed_at = NULL
        WHERE id = ?`,
      [next, head.id],
    );

    return this.monitoring(id);
  }

  /* BR-PPL-04 (monitoring): critical only after N consecutive days over the threshold */
  async evaluateMonitoring(): Promise<number> {
    const settings = await loadSettings(this.db());
    const active = await q<{
      id: string;
      proposal_id: string;
      recipe_id: string;
      version_id: string;
      start_date: string;
      end_date: string;
      status: string;
    }>(
      this.db(),
      `SELECT id, proposal_id, recipe_id, version_id, start_date::text, end_date::text, status
         FROM ${APP}.ppl_release_monitoring WHERE status IN ('active', 'critical')`,
    );

    for (const mon of active) {
      const daily = await q<{
        day: string;
        batches: string;
        avg_yield: string;
        expected: string | null;
      }>(
        this.db(),
        `SELECT b.produced_at::date::text AS day, count(*)::text AS batches,
                avg(b.yield_pct)::text AS avg_yield, v.expected_yield_pct::text AS expected
           FROM ${APP}.rcp_production_batches b
           JOIN ${APP}.rcp_recipe_versions v ON v.id = b.version_id
          WHERE b.version_id = ? AND b.produced_at::date >= ?::date AND b.produced_at::date <= ?::date
          GROUP BY b.produced_at::date, v.expected_yield_pct ORDER BY 1`,
        [mon.version_id, mon.start_date, mon.end_date],
      );
      let streak = 0;

      for (const row of daily) {
        const expected = row.expected ? d(row.expected) : null;
        const deviation =
          expected && expected.gt(0)
            ? d(row.avg_yield).minus(expected).div(expected).mul(100)
            : null;
        const over = deviation
          ? deviation.abs().gt(settings.monitor_threshold_pct)
          : false;

        streak = over ? streak + 1 : 0;
        await this.db().raw(
          `INSERT INTO ${APP}.ppl_monitoring_days
             (monitoring_id, day, batches, avg_yield_pct, expected_yield_pct, deviation_pct, over_threshold)
           VALUES (?, ?::date, ?, ?, ?, ?, ?)
           ON CONFLICT (monitoring_id, day) DO UPDATE SET batches = EXCLUDED.batches,
             avg_yield_pct = EXCLUDED.avg_yield_pct, expected_yield_pct = EXCLUDED.expected_yield_pct,
             deviation_pct = EXCLUDED.deviation_pct, over_threshold = EXCLUDED.over_threshold`,
          [
            mon.id,
            row.day,
            Number(row.batches),
            d(row.avg_yield).toFixed(2),
            expected ? expected.toFixed(2) : null,
            deviation ? deviation.toFixed(2) : null,
            over,
          ],
        );
      }

      let status = mon.status;

      if (streak >= settings.monitor_critical_days) {
        status = 'critical';
        await raiseAlert(this.db(), {
          alert_type: 'monitoring_critical',
          severity: 'critical',
          branch_id: null,
          recipe_id: mon.recipe_id,
          ref_id: mon.proposal_id,
          message: `Recipe release is critical: yield deviated more than ${settings.monitor_threshold_pct}% for ${streak} days in a row. Consider a rollback.`,
          dedupe_key: `monitor_critical:${mon.id}`,
        });
      } else if (mon.status === 'active' && today() > mon.end_date) {
        status = 'closed';
      }

      await this.db().raw(
        `UPDATE ${APP}.ppl_release_monitoring
            SET status = ?, consecutive_over = ?, closed_at = CASE WHEN ? = 'closed' THEN now() ELSE closed_at END
          WHERE id = ?`,
        [status, streak, status, mon.id],
      );
    }

    return active.length;
  }
}
