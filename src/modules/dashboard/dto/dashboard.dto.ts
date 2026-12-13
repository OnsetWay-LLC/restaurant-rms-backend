import { Transform } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Matches, Min } from 'class-validator';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/*
 * No from / to / date = "today" (the business date of each branch in its
 * own time zone). date = a single day. from + to = a period (max 366 days).
 * No branch_id = all branches in the caller's scope.
 */
export class DashboardQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Matches(DATE, { message: 'date must be YYYY-MM-DD' })
  date?: string;

  @IsOptional()
  @Matches(DATE, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(DATE, { message: 'to must be YYYY-MM-DD' })
  to?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => {
    const n = Number(value);

    /* a too large limit is cut to 50 instead of rejecting the request */
    return Number.isFinite(n) && n > 50 ? 50 : n;
  })
  @IsInt()
  @Min(1)
  limit?: number;
}
