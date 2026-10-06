import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

/*
 * HR / manager decision on a leave or short leave.
 * A rejection needs a reason (BR-ATT-20).
 * confirm_excess_deduction: final approval of a leave above the
 * balance (the excess becomes a salary deduction).
 */
export class DecisionDto {
  @IsIn(['approve', 'reject'])
  decision!: 'approve' | 'reject';

  @ValidateIf((dto: DecisionDto) => dto.decision === 'reject')
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsBoolean()
  confirm_excess_deduction?: boolean;
}
