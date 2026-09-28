import { createParamDecorator, ExecutionContext } from '@nestjs/common';

import type { Request } from 'express';

import type { DataScope } from '../authorization/data-scope';

type ScopedRequest = Request & {
  dataScope?: DataScope;
};

/*
 * Reads the DataScope resolved by PermissionGuard
 * for routes using @RequirePermission(code, { scope: 'any' }).
 */
export const CurrentDataScope = createParamDecorator(
  (_data: unknown, context: ExecutionContext): DataScope => {
    const request = context.switchToHttp().getRequest<ScopedRequest>();

    if (!request.dataScope) {
      throw new Error(
        "CurrentDataScope requires @RequirePermission with scope 'any'.",
      );
    }

    return request.dataScope;
  },
);
