import { IsOptional, Matches } from 'class-validator';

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
}
