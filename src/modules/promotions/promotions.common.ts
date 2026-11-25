import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

export const APP = 'app';

/* major.minor.patch of the rules engine; a simulation records it (BR-PRM-12) */
export const ENGINE_VERSION = '1.0.0';

export type Db = Knex | Knex.Transaction;

export interface PromotionRow {
  id: string;
  code: string;
  version_no: number;
  parent_promotion_id: string | null;
  name_ar: string;
  name_en: string | null;
  description: string | null;
  promo_type: string;
  status: string;
  priority: number;
  exclusivity: string;
  stacking_group_code: string | null;
  apply_on: string;
  stack_basis: string;
  valid_from: Date | null;
  valid_to: Date | null;
  requires_coupon: boolean;
  all_channels: boolean;
  all_branches: boolean;
  params: Record<string, unknown>;
  ruleset_version: string | null;
  ruleset_snapshot: Record<string, unknown> | null;
  pause_reason: string | null;
  paused_at: Date | null;
  reject_reason: string | null;
  created_by: string | null;
  updated_by: string | null;
  published_by: string | null;
  created_at: Date;
  updated_at: Date | null;
  published_at: Date | null;
}

export function notFound(code: string, message: string): NotFoundException {
  return new NotFoundException({ code, message });
}

export function unprocessable(
  code: string,
  message: string,
): UnprocessableEntityException {
  return new UnprocessableEntityException({ code, message });
}

export function conflict(code: string, message: string): ConflictException {
  return new ConflictException({ code, message });
}

export function forbidden(code: string, message: string): ForbiddenException {
  return new ForbiddenException({ code, message });
}

export function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

/* the order the "promotion row" statuses can move in (FR-PRM-024) */
export const TRANSITIONS: Record<string, string[]> = {
  draft: ['pending_approval', 'approved', 'archived'],
  rejected: ['draft', 'pending_approval', 'archived'],
  pending_approval: ['approved', 'rejected', 'draft'],
  approved: ['scheduled', 'active', 'draft', 'archived'],
  scheduled: ['active', 'paused', 'archived'],
  active: ['paused', 'expired', 'archived'],
  paused: ['active', 'expired', 'archived'],
  expired: ['archived'],
  archived: [],
};

export function assertTransition(from: string, to: string): void {
  if (!(TRANSITIONS[from] ?? []).includes(to)) {
    throw conflict(
      'PRM_INVALID_STATE_TRANSITION',
      `A promotion cannot go from ${from} to ${to}.`,
    );
  }
}

export function pageOf(
  page: number | undefined,
  limit: number | undefined,
  defaults = 25,
): { page: number; limit: number; offset: number } {
  const p = page ?? 1;
  const l = limit ?? defaults;

  return { page: p, limit: l, offset: (p - 1) * l };
}
