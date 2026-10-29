import { IsUUID } from 'class-validator';

export class ListAccountMappingsQueryDto {
  @IsUUID()
  book_branch_id!: string;
}
