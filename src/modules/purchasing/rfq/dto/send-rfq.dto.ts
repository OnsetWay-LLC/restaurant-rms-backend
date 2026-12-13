import { IsIn, IsOptional } from 'class-validator';

export const RFQ_LANGUAGES = [
  'ar',
  'en',
  'de',
  'es',
  'fr',
  'it',
  'pt',
  'tr',
  'zh',
] as const;

/* B28: optional body of send / resend - the language of the invitation email */
export class SendRfqDto {
  @IsOptional()
  @IsIn(RFQ_LANGUAGES)
  language?: (typeof RFQ_LANGUAGES)[number];
}
