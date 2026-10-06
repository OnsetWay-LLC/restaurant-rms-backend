import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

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
}
