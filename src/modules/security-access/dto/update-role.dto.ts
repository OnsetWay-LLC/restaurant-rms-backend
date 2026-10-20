import { IsBoolean, IsOptional, IsString, Length } from 'class-validator';

/*
 * PATCH /security/roles/:id — owner-made roles only.
 */
export class UpdateRoleDto {
  @IsOptional()
  @IsString()
  @Length(2, 150)
  name?: string;

  @IsOptional()
  @IsString()
  @Length(0, 1000)
  description?: string | null;

  @IsOptional()
  @IsBoolean()
  requires_mfa?: boolean;
}
