import { UnprocessableEntityException } from '@nestjs/common';
import type { Knex } from 'knex';

/*
 * PPL chef-training gate for the plain RCP approve endpoint. Plain function
 * over a Knex handle (no Nest provider) so the recipes module can use it
 * without importing PlanningModule (PlanningModule already imports
 * RecipesModule). Mirrors RecipeChangeService.trainingGate: every affected
 * station needs a non-voided training session, and a proposal needs at least
 * one session when no station is affected. A version without an open change
 * proposal is not gated.
 */
export async function assertTrainingGateForVersion(
  db: Knex | Knex.Transaction,
  versionId: string,
): Promise<void> {
  const proposals = await db.raw<{
    rows: { id: string; recipe_id: string }[];
  }>(
    `SELECT id, recipe_id FROM app.ppl_change_proposals
      WHERE proposed_version_id = ?
        AND status NOT IN ('published', 'rejected', 'cancelled', 'rolled_back')`,
    [versionId],
  );
  const proposal = proposals.rows[0];

  if (!proposal) return;

  const stations = await db.raw<{ rows: { station_id: string }[] }>(
    `SELECT station_id FROM app.ppl_recipe_params WHERE recipe_id = ? AND station_id IS NOT NULL
     UNION
     SELECT sr.station_id FROM app.kds_station_routes sr
       JOIN app.rcp_recipes r ON r.menu_item_id = sr.item_id WHERE r.id = ?`,
    [proposal.recipe_id, proposal.recipe_id],
  );
  const sessions = await db.raw<{ rows: { station_id: string | null }[] }>(
    `SELECT station_id FROM app.ppl_training_sessions
      WHERE proposal_id = ? AND voided_at IS NULL`,
    [proposal.id],
  );
  const affected = stations.rows.map((r) => r.station_id);
  const missing = affected.filter(
    (station) => !sessions.rows.some((s) => s.station_id === station),
  );
  const noneAtAll = affected.length === 0 && sessions.rows.length === 0;

  if (missing.length > 0 || noneAtAll) {
    throw new UnprocessableEntityException({
      code: 'TRAINING_REQUIRED',
      message:
        'This version belongs to a recipe change proposal: create a training session for every affected station before approving.',
      missing_station_ids: missing,
    });
  }
}
