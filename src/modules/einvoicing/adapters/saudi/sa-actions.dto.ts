import { IsBoolean, IsOptional, Matches } from 'class-validator';

export class SaGenerateCsrDto {
  /* replace an existing device key (this cancels the CSIDs issued for the old key) */
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}

export class SaComplianceCsidDto {
  /* the 6 digit one-time password of the Fatoora portal (valid for one hour) */
  @Matches(/^\d{6}$/, {
    message: 'otp must be the 6 digit code shown by the Fatoora portal',
  })
  otp!: string;
}
