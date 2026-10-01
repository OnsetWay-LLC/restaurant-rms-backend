import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

export class BlockBatchDto {
  @IsString()
  @IsNotEmpty()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}
