import { IsUUID } from 'class-validator';

export class DeleteAccountMappingQueryDto {
  @IsUUID()
  branch_id!: string;
}
