import {
  IsNotEmpty,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

/*
 * FR-SEC-007 — POST /security/users/:id/change-password
 * The user changes their own password.
 * Same rules as create-user and reset-password.
 */
export class ChangePasswordDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  current_password!: string;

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
  new_password!: string;
}
