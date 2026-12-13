import { IsUUID } from 'class-validator';

export class ApplyRewardDto {
  @IsUUID()
  redemption_id!: string;
}
