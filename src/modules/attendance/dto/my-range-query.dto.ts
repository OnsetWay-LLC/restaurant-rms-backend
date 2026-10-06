import { IsDateString } from 'class-validator';

export class MyRangeQueryDto {
  @IsDateString({ strict: true })
  date_from!: string;

  @IsDateString({ strict: true })
  date_to!: string;
}
