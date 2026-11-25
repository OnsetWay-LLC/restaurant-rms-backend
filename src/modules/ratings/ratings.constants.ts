import { HttpException, HttpStatus } from '@nestjs/common';

export const APP = 'app';

export const RATING_STATUSES = [
  'published',
  'flagged',
  'hidden',
  'removed_soft',
] as const;

export type RatingStatus = (typeof RATING_STATUSES)[number];

/* order statuses a customer can rate (the sale is finished) */
export const RATEABLE_ORDER_STATUSES = ['paid', 'closed', 'refunded'];

export const COMMENT_MAX = 1000;

export const RTG_DISPATCHER = Symbol('RTG_DISPATCHER');

export const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,40}$/;

export const AXES = ['food', 'service', 'ambiance', 'waiter'] as const;

export type Axis = (typeof AXES)[number];

export function rtgError(
  status: HttpStatus,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): HttpException {
  return new HttpException({ code, message, ...extra }, status);
}

/* the 23505 unique violation of node-postgres */
export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '23505'
  );
}
