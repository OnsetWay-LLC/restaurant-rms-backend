/*
 * FR-CRM-002 — the VIP tiers form a ladder: a higher priority must be
 * harder to reach (spend and visits both at least as high, and strictly
 * higher in one of them). Otherwise the tiers "overlap" and a customer
 * could qualify for a higher tier without qualifying for the lower one.
 */
export interface LadderTier {
  tier_code: string;
  priority: number;
  min_spend_threshold: number;
  min_visit_count: number;
}

export interface LadderConflict {
  lower: string;
  higher: string;
}

export function findLadderConflict(tiers: LadderTier[]): LadderConflict | null {
  const sorted = [...tiers].sort((a, b) => a.priority - b.priority);

  for (let i = 0; i < sorted.length - 1; i += 1) {
    const lower = sorted[i];
    const higher = sorted[i + 1];

    const notEasierSpend =
      higher.min_spend_threshold >= lower.min_spend_threshold;
    const notEasierVisits = higher.min_visit_count >= lower.min_visit_count;
    const strictlyHarder =
      higher.min_spend_threshold > lower.min_spend_threshold ||
      higher.min_visit_count > lower.min_visit_count;

    if (!(notEasierSpend && notEasierVisits && strictlyHarder)) {
      return { lower: lower.tier_code, higher: higher.tier_code };
    }
  }

  return null;
}
