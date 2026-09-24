import { IsDefined, IsUUID, ValidateIf } from 'class-validator';

export class UpdateRoleParentDto {
  /*
   * UUID  => assign parent role
   * null  => remove inheritance
   */
  @IsDefined()
  @ValidateIf((_object, value) => value !== null)
  @IsUUID()
  parent_role_id!: string | null;
}
