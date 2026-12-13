import { IsIn, IsOptional } from 'class-validator';

export class ListRolesQueryDto {
  /* A11: archived toggle. Default = active only (the old behaviour). */
  @IsOptional()
  @IsIn(['active', 'archived', 'all'])
  status?: 'active' | 'archived' | 'all';
}
