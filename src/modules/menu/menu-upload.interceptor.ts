import {
  Injectable,
  PayloadTooLargeException,
  UnprocessableEntityException,
  mixin,
} from '@nestjs/common';
import type {
  CallHandler,
  ExecutionContext,
  NestInterceptor,
  Type,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Observable } from 'rxjs';

/*
 * Same as the shared ImageUploadInterceptor, but the 422
 * IMAGE_TOO_LARGE also carries `max_bytes` (menu branding / layer
 * images contract).
 */
export function MenuUploadInterceptor(maxBytes: number): Type<NestInterceptor> {
  const Base = FileInterceptor('file', {
    limits: { fileSize: maxBytes + 1024, files: 1 },
  });

  @Injectable()
  class MenuUpload extends Base {
    async intercept(
      context: ExecutionContext,
      next: CallHandler,
    ): Promise<Observable<unknown>> {
      try {
        return (await super.intercept(context, next)) as Observable<unknown>;
      } catch (error) {
        if (error instanceof PayloadTooLargeException) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            code: 'IMAGE_TOO_LARGE',
            message: `The image is larger than ${Math.round(
              maxBytes / 1024 / 1024,
            )} MB; compress it and try again.`,
            max_bytes: maxBytes,
          });
        }

        throw error;
      }
    }
  }

  return mixin(MenuUpload);
}
