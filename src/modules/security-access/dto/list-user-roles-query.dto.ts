import { Transform } from 'class-transformer';
import type { TransformFnParams } from 'class-transformer';

import { IsBoolean, IsOptional } from 'class-validator';

/*
 * Query-string values arrive as text.
 * Only 'true' / 'false' are converted; anything else
 * is rejected by @IsBoolean().
 */
function toBooleanQuery({ value }: TransformFnParams): unknown {
  const raw: unknown = value;

  if (raw === 'true') {
    return true;
  }

  if (raw === 'false') {
    return false;
  }

  return raw;
}

export class ListUserRolesQueryDto {
  /*
   * false (default) => active assignments only
   * true            => active + revoked history
   */
  @IsOptional()
  @Transform(toBooleanQuery)
  @IsBoolean()
  include_revoked?: boolean;
}
