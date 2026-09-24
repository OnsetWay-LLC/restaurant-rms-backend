import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';

import { ConfigService } from '@nestjs/config';
import type { Knex } from 'knex';

import {
  createHmac,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';

import { DatabaseService } from '../../database/database.service';
import { MailService } from '../../mail/mail.service';

import { MfaChallengesRepository } from '../mfa-challenges.repository';

import type { AuthUserRecord } from '../auth.types';

export type EmailMfaVerificationResult =
  | {
      status: 'verified';
    }
  | {
      status: 'invalid_code';
      attempts_remaining: number;
    }
  | {
      status: 'expired';
    }
  | {
      status: 'not_found';
    }
  | {
      status: 'too_many_attempts';
    };

@Injectable()
export class EmailMfaService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly configService: ConfigService,
    private readonly challengesRepository: MfaChallengesRepository,
    private readonly mailService: MailService,
  ) {}

  private getExpiryMinutes(): number {
    return Number(
      this.configService.get<string>('MFA_EMAIL_OTP_EXPIRES_MINUTES') ?? '5',
    );
  }

  private getResendSeconds(): number {
    return Number(
      this.configService.get<string>('MFA_EMAIL_OTP_RESEND_SECONDS') ?? '60',
    );
  }

  private getMaxAttempts(): number {
    return Number(
      this.configService.get<string>('MFA_EMAIL_OTP_MAX_ATTEMPTS') ?? '5',
    );
  }

  private getPepper(): string {
    const pepper = this.configService.get<string>('MFA_OTP_PEPPER');

    if (!pepper) {
      throw new Error('MFA_OTP_PEPPER is not configured');
    }

    return pepper;
  }

  private generateCode(): string {
    return randomInt(100000, 1000000).toString();
  }

  private hashCode(code: string): string {
    return createHmac('sha256', this.getPepper()).update(code).digest('hex');
  }

  private codesMatch(storedHash: string, submittedCode: string): boolean {
    const submittedHash = this.hashCode(submittedCode);

    const expected = Buffer.from(storedHash, 'hex');

    const actual = Buffer.from(submittedHash, 'hex');

    if (expected.length !== actual.length) {
      return false;
    }

    return timingSafeEqual(expected, actual);
  }

  private maskEmail(email: string): string {
    const [localPart, domain] = email.split('@');

    if (!domain) {
      return '***';
    }

    const visible = localPart.length > 0 ? localPart[0] : '';

    return `${visible}***@${domain}`;
  }

  async issueCode(user: AuthUserRecord): Promise<{
    challenge_id: string;
    destination: string;
    expires_at: string;
  }> {
    if (!user.email) {
      throw new ConflictException({
        code: 'MFA_EMAIL_NOT_AVAILABLE',
        message: 'This user does not have an email address for MFA.',
      });
    }

    const code = this.generateCode();

    const codeHash = this.hashCode(code);

    const expiresInMinutes = this.getExpiryMinutes();

    const expiresAt = new Date(Date.now() + expiresInMinutes * 60_000);

    const challengeId = randomUUID();

    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      await this.challengesRepository.invalidateUnusedByUser(user.id, trx);

      await this.challengesRepository.create(
        {
          id: challengeId,
          user_id: user.id,
          channel: 'email',
          code_hash: codeHash,
          expires_at: expiresAt,
        },
        trx,
      );
    });

    try {
      await this.mailService.sendMfaCode(user.email, code, expiresInMinutes);
    } catch (error) {
      await this.challengesRepository.markUsed(challengeId);

      throw error;
    }

    return {
      challenge_id: challengeId,
      destination: this.maskEmail(user.email),
      expires_at: expiresAt.toISOString(),
    };
  }

  async resendCode(
    user: AuthUserRecord,
    currentChallengeId: string,
  ): Promise<{
    challenge_id: string;
    destination: string;
    expires_at: string;
  }> {
    const currentChallenge =
      await this.challengesRepository.findById(currentChallengeId);

    if (
      !currentChallenge ||
      currentChallenge.user_id !== user.id ||
      currentChallenge.channel !== 'email' ||
      currentChallenge.used_at ||
      new Date(currentChallenge.expires_at).getTime() <= Date.now()
    ) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,
        code: 'INVALID_MFA_CHALLENGE',
        message: 'MFA challenge is invalid or expired.',
      });
    }

    const elapsedSeconds = Math.floor(
      (Date.now() - new Date(currentChallenge.created_at).getTime()) / 1000,
    );

    const cooldown = this.getResendSeconds();

    if (elapsedSeconds < cooldown) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          code: 'MFA_RESEND_TOO_SOON',
          message: 'Please wait before requesting another code.',
          retry_after_seconds: cooldown - elapsedSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return this.issueCode(user);
  }

  async verifyCode(
    challengeId: string,
    userId: string,
    code: string,
    trx: Knex.Transaction,
  ): Promise<EmailMfaVerificationResult> {
    const challenge = await this.challengesRepository.findByIdForUpdate(
      challengeId,
      trx,
    );

    if (
      !challenge ||
      challenge.user_id !== userId ||
      challenge.channel !== 'email' ||
      challenge.used_at
    ) {
      return {
        status: 'not_found',
      };
    }

    if (new Date(challenge.expires_at).getTime() <= Date.now()) {
      await this.challengesRepository.markUsed(challenge.id, trx);

      return {
        status: 'expired',
      };
    }

    const maxAttempts = this.getMaxAttempts();

    if (challenge.attempt_count >= maxAttempts) {
      await this.challengesRepository.markUsed(challenge.id, trx);

      return {
        status: 'too_many_attempts',
      };
    }

    const matched = this.codesMatch(challenge.code_hash, code);

    if (!matched) {
      await this.challengesRepository.incrementAttempts(challenge.id, trx);

      const nextAttemptCount = challenge.attempt_count + 1;

      if (nextAttemptCount >= maxAttempts) {
        await this.challengesRepository.markUsed(challenge.id, trx);

        return {
          status: 'too_many_attempts',
        };
      }

      return {
        status: 'invalid_code',
        attempts_remaining: maxAttempts - nextAttemptCount,
      };
    }

    await this.challengesRepository.markUsed(challenge.id, trx);

    return {
      status: 'verified',
    };
  }
}
