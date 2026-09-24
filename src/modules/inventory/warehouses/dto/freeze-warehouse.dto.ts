import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class FreezeWarehouseDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  reason!: string;
}
