import { Catch, PayloadTooLargeException } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';

/*
 * Multer refuses a file above the limit with a bare 413: give it the
 * contract's code.
 */
@Catch(PayloadTooLargeException)
export class RfqUploadFilter implements ExceptionFilter {
  catch(_exception: PayloadTooLargeException, host: ArgumentsHost): void {
    host.switchToHttp().getResponse<Response>().status(413).json({
      statusCode: 413,
      code: 'FILE_TOO_LARGE',
      message: 'The file is larger than 10 MB.',
    });
  }
}
