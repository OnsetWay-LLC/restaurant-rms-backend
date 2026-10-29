import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsUUID, Matches } from 'class-validator';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

export class PartyStatementQueryDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string;
}

export class PartyBalancesQueryDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'as_of must be YYYY-MM-DD' })
  as_of?: string;

  /* hide parties with a zero balance and nothing unapplied (default) */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  only_open?: boolean;
}
