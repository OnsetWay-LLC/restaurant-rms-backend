import {
  ArrayUnique,
  IsArray,
  IsIn,
  IsOptional,
  IsUUID,
} from 'class-validator';

export type AssignRoleScopeType = 'tenant' | 'branch' | 'station';

export class AssignUserRoleDto {
  @IsUUID()
  role_id!: string;

  @IsIn(['tenant', 'branch', 'station'])
  scope_type!: AssignRoleScopeType;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', {
    each: true,
  })
  scope_id?: string[];
}
