import { Type } from 'class-transformer';

import {
  IsArray,
  IsIn,
  IsString,
  Length,
  ValidateNested,
} from 'class-validator';

export class RolePermissionDto {
  @IsString()
  @Length(3, 150)
  code!: string;

  @IsIn(['allow', 'deny'])
  effect!: 'allow' | 'deny';
}

export class UpdateRolePermissionsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => RolePermissionDto)
  permissions!: RolePermissionDto[];
}
