import {
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/*
 * POST /org/departments — needed by hr_positions.department_id
 * (FR-HRM-004). branch_id empty = restaurant-wide department.
 */
export class CreateDepartmentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  parent_department_id?: string;

  @IsOptional()
  @IsUUID()
  manager_employee_id?: string;
}
