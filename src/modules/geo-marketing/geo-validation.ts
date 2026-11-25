import { UnprocessableEntityException } from '@nestjs/common';

/* one problem in a settings form, in both languages, tied to the form field */
export interface FieldError {
  field: string;
  code: string;
  message_ar: string;
  message_en: string;
}

export function fieldError(
  field: string,
  code: string,
  messageEn: string,
  messageAr: string,
): FieldError {
  return { field, code, message_en: messageEn, message_ar: messageAr };
}

/* 422 { code, message, errors: [...] }: the screen can mark each field */
export function invalidFields(
  code: string,
  errors: FieldError[],
): UnprocessableEntityException {
  return new UnprocessableEntityException({
    code,
    message: errors.map((e) => e.message_en).join(' '),
    errors,
  });
}

/* a string that shows only its start and end: AC12...89 */
export function maskMiddle(value: string, keepStart = 4, keepEnd = 2): string {
  if (value.length <= keepStart + keepEnd + 2) return '********';

  return `${value.slice(0, keepStart)}...${value.slice(-keepEnd)}`;
}
