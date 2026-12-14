import { Catch, HttpException, Logger } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';

/*
 * Errors of the Central <-> RMS contract are application/problem+json with a
 * stable lowercase `code` (internal-api.openapi.yaml, "Errors").
 */
export type ProblemCode =
  | 'signature_invalid'
  | 'idempotency_conflict'
  | 'tenant_not_found'
  | 'subscription_already_provisioned'
  | 'license_invalid'
  | 'license_stale'
  | 'validation_failed'
  | 'provisioning_locked'
  | 'product_mismatch'
  | 'not_found'
  | 'internal_error';

export function problem(
  status: number,
  code: ProblemCode,
  detail: string,
  errors?: Record<string, string[]>,
): HttpException {
  return new HttpException({ code, detail, errors }, status);
}

const TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  404: 'Not Found',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  423: 'Locked',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickDetail(body: Record<string, unknown>, fallback: string): string {
  if (typeof body.detail === 'string') return body.detail;
  if (typeof body.message === 'string') return body.message;

  if (Array.isArray(body.message)) {
    return body.message.filter((m) => typeof m === 'string').join('; ');
  }

  return fallback;
}

/* ValidationPipe errors: [{ field, reasons[] }] -> { field: reasons[] } */
function pickErrors(body: Record<string, unknown>) {
  const flat = body.errors;

  if (isRecord(body.errors) && !Array.isArray(flat)) {
    return body.errors as Record<string, string[]>;
  }

  if (!Array.isArray(flat)) return undefined;

  const out: Record<string, string[]> = {};

  for (const entry of flat as unknown[]) {
    if (
      isRecord(entry) &&
      typeof entry.field === 'string' &&
      Array.isArray(entry.reasons)
    ) {
      out[entry.field] = entry.reasons.filter(
        (r): r is string => typeof r === 'string',
      );
    }
  }

  return out;
}

function defaultCode(status: number): ProblemCode {
  if (status === 401) return 'signature_invalid';
  if (status === 404) return 'not_found';
  if (status === 409) return 'idempotency_conflict';
  if (status === 422) return 'validation_failed';

  return 'internal_error';
}

@Catch()
export class CentralProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger(CentralProblemFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();

    let status = 500;
    let code = 'internal_error';
    let detail = 'Unexpected error.';
    let errors: Record<string, string[]> | undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();

      const raw = exception.getResponse();
      const body: Record<string, unknown> = isRecord(raw)
        ? raw
        : { message: typeof raw === 'string' ? raw : exception.message };

      if (body.code === 'VALIDATION_FAILED') {
        status = 422;
        code = 'validation_failed';
      } else {
        code = typeof body.code === 'string' ? body.code : defaultCode(status);
      }

      detail = pickDetail(body, exception.message);
      errors = pickErrors(body);
    } else {
      this.logger.error(
        exception instanceof Error
          ? (exception.stack ?? exception.message)
          : 'Unknown error',
      );
    }

    res
      .status(status)
      .type('application/problem+json')
      .json({
        type: 'about:blank',
        title: TITLES[status] ?? 'Error',
        status,
        code,
        detail,
        ...(errors ? { errors } : {}),
      });
  }
}
