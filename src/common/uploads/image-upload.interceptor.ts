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
import {
  FileFieldsInterceptor,
  FileInterceptor,
} from '@nestjs/platform-express';
import type { Observable } from 'rxjs';

/*
 * One `file` field, refused early above `maxBytes`. Multer answers a too
 * big body with 413; the API answers 422 IMAGE_TOO_LARGE everywhere
 * (frontend issue 2.2), same as the size check in the services.
 */
export function ImageUploadInterceptor(
  maxBytes: number,
): Type<NestInterceptor> {
  const Base = FileInterceptor('file', {
    limits: { fileSize: maxBytes + 1024, files: 1 },
  });

  @Injectable()
  class ImageUpload extends Base {
    async intercept(
      context: ExecutionContext,
      next: CallHandler,
    ): Promise<Observable<unknown>> {
      try {
        return (await super.intercept(context, next)) as Observable<unknown>;
      } catch (error) {
        if (error instanceof PayloadTooLargeException) {
          throw new UnprocessableEntityException({
            code: 'IMAGE_TOO_LARGE',
            message: `The image is larger than ${Math.round(
              maxBytes / 1024 / 1024,
            )} MB; compress it and try again.`,
          });
        }

        throw error;
      }
    }
  }

  return mixin(ImageUpload);
}

/*
 * E11: the shown image (`file`) and the optional `original` in one multipart
 * body. Multer refuses bodies above the biggest limit; each field's own limit
 * is checked by the service.
 */
export function ImageWithOriginalInterceptor(
  maxBytes: number,
): Type<NestInterceptor> {
  const Base = FileFieldsInterceptor(
    [
      { name: 'file', maxCount: 1 },
      { name: 'original', maxCount: 1 },
    ],
    { limits: { fileSize: maxBytes + 1024, files: 2 } },
  );

  @Injectable()
  class ImageWithOriginal extends Base {
    async intercept(
      context: ExecutionContext,
      next: CallHandler,
    ): Promise<Observable<unknown>> {
      try {
        return (await super.intercept(context, next)) as Observable<unknown>;
      } catch (error) {
        if (error instanceof PayloadTooLargeException) {
          throw new UnprocessableEntityException({
            code: 'IMAGE_TOO_LARGE',
            message: 'An image is too large; compress it and try again.',
          });
        }

        throw error;
      }
    }
  }

  return mixin(ImageWithOriginal);
}
