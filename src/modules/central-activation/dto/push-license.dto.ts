import { IsString, Matches } from 'class-validator';

export class PushLicenseDto {
  /* compact JWS: header.payload.signature (base64url) */
  @IsString()
  @Matches(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, {
    message: 'license must be a compact JWS',
  })
  license!: string;
}
