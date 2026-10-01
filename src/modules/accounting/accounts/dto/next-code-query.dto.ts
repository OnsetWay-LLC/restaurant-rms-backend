import { IsUUID } from 'class-validator';

export class NextCodeQueryDto {
  @IsUUID()
  parent_account_id!: string;
}
