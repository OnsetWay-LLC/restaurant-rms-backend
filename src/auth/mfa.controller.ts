import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Ip,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { MfaVerifyDto } from './dto/mfa-verify.dto';

import { MfaService } from './services/mfa.service';

/* 10 attempts / minute / IP: a 6-digit code must not be guessable. */
@Throttle({ default: { limit: 10, ttl: 60000 } })
@Controller('security/mfa')
export class MfaController {
  constructor(private readonly mfaService: MfaService) {}

  private extractChallengeToken(authorization: string | undefined): string {
    if (!authorization) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'MFA_CHALLENGE_REQUIRED',

        message: 'MFA challenge token is required.',
      });
    }

    const [scheme, token] = authorization.trim().split(/\s+/);

    if (scheme?.toLowerCase() !== 'bearer' || !token) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'MFA_CHALLENGE_REQUIRED',

        message: 'MFA challenge token is required.',
      });
    }

    return token;
  }

  @Post('verify')
  @HttpCode(HttpStatus.OK)
  verify(
    @Headers('authorization')
    authorization: string | undefined,

    @Body()
    dto: MfaVerifyDto,

    @Ip()
    clientIp: string,
  ) {
    const challengeToken = this.extractChallengeToken(authorization);

    return this.mfaService.verify(challengeToken, dto, clientIp);
  }

  @Post('resend')
  @HttpCode(HttpStatus.OK)
  resend(
    @Headers('authorization')
    authorization: string | undefined,
  ) {
    const challengeToken = this.extractChallengeToken(authorization);

    return this.mfaService.resend(challengeToken);
  }
}
