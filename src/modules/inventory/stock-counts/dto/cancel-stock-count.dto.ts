import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class CancelStockCountDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
