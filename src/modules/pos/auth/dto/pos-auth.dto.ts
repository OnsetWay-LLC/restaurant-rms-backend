import {
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

/*
 * The PIN is validated for strength only when it is SET (SetPinDto); on
 * sign-in any wrong value is simply INVALID_PIN.
 */
export class PinLoginDto {
  @IsString()
  @MaxLength(20)
  pin!: string;

  /*
   * Optional: the user picked on the lock screen. Sending it makes the
   * sign-in a single hash check; without it the PIN is searched among the
   * branch's users.
   */
  @IsOptional()
  @IsUUID()
  user_id?: string;
}

export class ApproveDto {
  @IsString()
  @MaxLength(20)
  pin!: string;

  /* the permission the approval is for, e.g. pos.discount.approve */
  @IsString()
  @Matches(/^[a-z0-9_.-]{3,100}$/)
  permission!: string;

  @IsOptional()
  @IsUUID()
  user_id?: string;
}

export class SetPinDto {
  @IsString()
  @MaxLength(20)
  pin!: string;
}

export class SetOwnPinDto extends SetPinDto {
  /* the user's current password — a PIN is never changed on a stolen session alone */
  @IsString()
  @MaxLength(200)
  password!: string;
}
