import { registerDecorator } from 'class-validator';
import type { ValidationOptions } from 'class-validator';

import { CHART_LANGUAGES } from '../../chart-names.i18n';

const MAX_LENGTH = 200;

/*
 * names: an object whose keys are supported languages and whose values
 * are non-empty texts (at most 200 characters). An empty object is
 * allowed (it clears the translations).
 */
export function IsAccountNames(options?: ValidationOptions) {
  return (target: object, propertyName: string): void => {
    registerDecorator({
      name: 'isAccountNames',
      target: target.constructor,
      propertyName,
      options: {
        message: `names must be an object with keys from [${CHART_LANGUAGES.join(', ')}] and non-empty texts of at most ${MAX_LENGTH} characters`,
        ...options,
      },
      validator: {
        validate(value: unknown): boolean {
          if (typeof value !== 'object' || value === null) return false;
          if (Array.isArray(value)) return false;

          return Object.entries(value as Record<string, unknown>).every(
            ([key, text]) =>
              (CHART_LANGUAGES as readonly string[]).includes(key) &&
              typeof text === 'string' &&
              text.trim().length > 0 &&
              text.trim().length <= MAX_LENGTH,
          );
        },
      },
    });
  };
}
