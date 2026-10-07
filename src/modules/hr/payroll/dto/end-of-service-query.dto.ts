import { IsDateString, IsOptional } from 'class-validator';

/*
 * as_of: calculation date; default = termination date, else today.
 */
export class EndOfServiceQueryDto {
  @IsOptional()
  @IsDateString({ strict: true })
  as_of?: string;
}
