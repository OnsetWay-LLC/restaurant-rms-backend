import {
  IsEmail,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

/*
 * FR-SEC-001 — POST /security/users
 *
 * SRS body: full_name, email, phone, default_branch_id.
 * Project adaptations:
 * - username: required because login is by username (sec_users.username
 *   is NOT NULL UNIQUE).
 * - password: initial password set by the creator; the user is forced
 *   to change it on first login (must_change_password = true).
 *   Same rules as the existing reset-password flow.
 * - user_type is not stored (service accounts are a separate FR).
 */
export class CreateSecurityUserDto {
  @IsString()
  @MinLength(3)
  @MaxLength(100)
  @Matches(/^[A-Za-z0-9._-]+$/, {
    message:
      'username may only contain letters, numbers, dot, underscore and dash',
  })
  username!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  full_name!: string;

  /*
   * Required: sign-in is by email and the address must be verified
   * through the emailed link before the user can log in.
   */
  @IsEmail()
  @MaxLength(255)
  email!: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @IsUUID()
  default_branch_id?: string;

  @IsString()
  @MinLength(8)
  @MaxLength(128)
  @Matches(/[A-Z]/, {
    message: 'Password must contain an uppercase letter',
  })
  @Matches(/[a-z]/, {
    message: 'Password must contain a lowercase letter',
  })
  @Matches(/\d/, {
    message: 'Password must contain a number',
  })
  @Matches(/[^A-Za-z0-9]/, {
    message: 'Password must contain a special character',
  })
  password!: string;
}
