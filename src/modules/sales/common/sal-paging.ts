import { BadRequestException } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import type { Response } from 'express';

import { MAX_PAGE_SIZE } from '../sales.constants';

export class PageQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE_SIZE)
  limit?: number;
}

export interface PageResult<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

export function pageOf(query: PageQueryDto): { page: number; limit: number } {
  return { page: query.page ?? 1, limit: query.limit ?? 25 };
}

/* X-Total-Count / X-Page-Count headers (SRS section 4) */
export function setPageHeaders<T>(res: Response, result: PageResult<T>): void {
  res.setHeader('X-Total-Count', String(result.total));
  res.setHeader(
    'X-Page-Count',
    String(Math.max(1, Math.ceil(result.total / result.limit))),
  );
}

/* the money operations need a client-generated key (8-100 chars) */
export function requireKey(key: string | undefined): string {
  if (!key || key.trim().length < 8 || key.trim().length > 100) {
    throw new BadRequestException({
      code: 'IDEMPOTENCY_KEY_INVALID',
      message: 'The Idempotency-Key header (8 to 100 characters) is required.',
    });
  }

  return key.trim();
}
