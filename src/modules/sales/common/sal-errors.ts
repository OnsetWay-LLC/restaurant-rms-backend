import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

export type Extra = Record<string, unknown>;

export function unprocessable(
  code: string,
  message: string,
  extra: Extra = {},
): UnprocessableEntityException {
  return new UnprocessableEntityException({ code, message, ...extra });
}

export function conflict(
  code: string,
  message: string,
  extra: Extra = {},
): ConflictException {
  return new ConflictException({ code, message, ...extra });
}

export function notFound(code: string, message: string): NotFoundException {
  return new NotFoundException({ code, message });
}

export function forbidden(code: string, message: string): ForbiddenException {
  return new ForbiddenException({ code, message });
}

export function badRequest(
  code: string,
  message: string,
  extra: Extra = {},
): BadRequestException {
  return new BadRequestException({ code, message, ...extra });
}
