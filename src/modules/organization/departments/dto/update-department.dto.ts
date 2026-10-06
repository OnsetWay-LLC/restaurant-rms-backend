import {
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/*
 * PATCH /org/departments/:id (partial). null clears branch_id,
 * parent_department_id and manager_employee_id.
 */
export class UpdateDepartmentDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string | null;

  @IsOptional()
  @IsUUID()
  parent_department_id?: string | null;

  @IsOptional()
  @IsUUID()
  manager_employee_id?: string | null;
}
