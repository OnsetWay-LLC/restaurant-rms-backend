import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { DatabaseService } from '../../database/database.service';

import { MailService } from '../../mail/mail.service';

import { AuthUsersRepository } from '../auth-users.repository';

import { EmailVerificationRepository } from '../email-verification.repository';

/*
 * Mandatory email verification (project decision).
 * A user whose email_verified_at is NULL cannot log in.
 */
@Injectable()
export class EmailVerificationService {
  private readonly logger = new Logger(EmailVerificationService.name);

  constructor(
    private readonly databaseService: DatabaseService,

    private readonly configService: ConfigService,

    private readonly usersRepository: AuthUsersRepository,

    private readonly verificationRepository: EmailVerificationRepository,

    private readonly mailService: MailService,
  ) {}

  private getExpiryHours(): number {
    return Number(
      this.configService.get<string>('EMAIL_VERIFICATION_EXPIRES_HOURS') ??
        '24',
    );
  }

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private getFrontendBaseUrl(): string {
    const url = this.configService.get<string>('FRONTEND_RESET_BASE_URL');

    if (!url) {
      throw new Error('FRONTEND_RESET_BASE_URL is not configured');
    }

    return url.replace(/\/+$/, '');
  }

  /*
   * Issues a new link (previous unused links are invalidated)
   * and emails it to the user's current address.
   */
  async sendVerification(
    userId: string,
  ): Promise<{ message: string; sent_to: string }> {
    const user = await this.usersRepository.findById(userId);

    if (!user) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User was not found.',
      });
    }

    if (!user.email) {
      throw new UnprocessableEntityException({
        code: 'USER_EMAIL_MISSING',
        message: 'User has no email address.',
      });
    }

    if (user.email_verified_at) {
      throw new ConflictException({
        code: 'EMAIL_ALREADY_VERIFIED',
        message: 'This email is already verified.',
      });
    }

    const email = user.email;
    const rawToken = randomBytes(32).toString('base64url');
    const tokenId = randomUUID();
    const expiresInHours = this.getExpiryHours();
    const expiresAt = new Date(Date.now() + expiresInHours * 3_600_000);

    await this.databaseService.getConnection().transaction(async (trx) => {
      await this.verificationRepository.invalidateUnusedByUser(user.id, trx);

      await this.verificationRepository.create(
        {
          id: tokenId,
          user_id: user.id,
          email,
          token_hash: this.hashToken(rawToken),
          expires_at: expiresAt,
        },
        trx,
      );
    });

    const verifyUrl =
      `${this.getFrontendBaseUrl()}/verify-email?token=` +
      encodeURIComponent(rawToken);

    try {
      await this.mailService.sendEmailVerification(
        email,
        verifyUrl,
        expiresInHours,
      );
    } catch {
      await this.verificationRepository.markUsed(tokenId);

      this.logger.error('Email verification delivery failed');

      throw new ServiceUnavailableException({
        code: 'EMAIL_DELIVERY_FAILED',
        message: 'Unable to send verification email.',
      });
    }

    return {
      message: 'Verification email sent.',
      sent_to: email,
    };
  }

  /*
   * Public: called by the frontend page opened from the email link.
   */
  async verifyEmail(
    rawToken: string,
  ): Promise<{ success: true; email: string }> {
    const tokenHash = this.hashToken(rawToken);

    return this.databaseService.getConnection().transaction(async (trx) => {
      const record = await this.verificationRepository.findByHashForUpdate(
        tokenHash,
        trx,
      );

      const invalid = new BadRequestException({
        code: 'INVALID_OR_EXPIRED_VERIFICATION_TOKEN',
        message: 'The verification link is invalid or expired.',
      });

      if (
        !record ||
        record.used_at ||
        new Date(record.expires_at).getTime() <= Date.now()
      ) {
        throw invalid;
      }

      const user = await this.usersRepository.findByIdForUpdate(
        record.user_id,
        trx,
      );

      /*
       * The link is only valid for the address it was sent to.
       */
      if (
        !user ||
        !user.email ||
        user.email.toLowerCase() !== record.email.toLowerCase()
      ) {
        throw invalid;
      }

      await this.verificationRepository.markUserEmailVerified(user.id, trx);

      await this.verificationRepository.markUsed(record.id, trx);

      return {
        success: true as const,
        email: user.email,
      };
    });
  }
}
