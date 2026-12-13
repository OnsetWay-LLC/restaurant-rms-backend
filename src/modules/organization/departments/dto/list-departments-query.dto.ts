import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

export class ListDepartmentsQueryDto {
  /*
   * Departments of this branch plus the restaurant-wide ones.
   */
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  /* A11: archived toggle. Default = active only (the old behaviour). */
  @IsOptional()
  @IsIn(['active', 'archived', 'all'])
  status?: 'active' | 'archived' | 'all';
}
