import { IsString, Matches, MinLength } from 'class-validator';

export class SetInitialPasswordDto {
  @IsString()
  @MinLength(8)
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
