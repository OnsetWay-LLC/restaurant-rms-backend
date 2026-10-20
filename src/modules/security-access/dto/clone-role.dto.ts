import { IsBoolean, IsOptional, IsString, Length } from 'class-validator';

/*
 * POST /security/roles/:id/clone — "similar role": a new editable role
 * with the same permissions (and parent) as the source role.
 */
export class CloneRoleDto {
  @IsString()
  @Length(2, 100)
  code!: string;

  @IsString()
  @Length(2, 150)
  name!: string;

  @IsOptional()
  @IsString()
  @Length(1, 1000)
  description?: string;

  /*
   * Defaults to the source role's setting.
   */
  @IsOptional()
  @IsBoolean()
  requires_mfa?: boolean;
}
