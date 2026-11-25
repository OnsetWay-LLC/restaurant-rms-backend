import { IsIn, IsOptional, Matches } from 'class-validator';

export const OWNERSHIP_SCOPES = ['owned', 'all', 'franchise'] as const;

export type OwnershipScope = (typeof OWNERSHIP_SCOPES)[number];

/*
 * ACC-ENT — GET /accounting/reports/consolidated
 * Net movement of every account between `from` (default: all history)
 * and `to` (default: today), per entity.
 */
export class ConsolidatedQueryDto {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string;

  /*
   * O1 (FR-ORG-003) - which branches the group owns:
   * owned (default) = company_owned + managed_third_party,
   * franchise = franchisees only, all = everything.
   */
  @IsOptional()
  @IsIn(OWNERSHIP_SCOPES)
  ownership_scope?: OwnershipScope;
}
