import { BadRequestException, Injectable, Logger } from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { DatabaseService } from '../../database/database.service';

import { MailService } from '../../mail/mail.service';

import { AuthSessionsRepository } from '../auth-sessions.repository';

import { AuthUsersRepository } from '../auth-users.repository';

import { PasswordResetRepository } from '../password-reset.repository';

import { PasswordService } from './password.service';

import { SecurityNotifierService } from './security-notifier.service';

@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);

  constructor(
    private readonly databaseService: DatabaseService,

    private readonly configService: ConfigService,

    private readonly usersRepository: AuthUsersRepository,

    private readonly sessionsRepository: AuthSessionsRepository,

    private readonly resetRepository: PasswordResetRepository,

    private readonly passwordService: PasswordService,

    private readonly mailService: MailService,

    private readonly securityNotifier: SecurityNotifierService,
  ) {}

  private getExpiryMinutes(): number {
    return Number(
      this.configService.get<string>('PASSWORD_RESET_EXPIRES_MINUTES') ?? '30',
    );
  }

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private generateToken(): string {
    return randomBytes(32).toString('base64url');
  }

  private getFrontendBaseUrl(): string {
    const url = this.configService.get<string>('FRONTEND_RESET_BASE_URL');

    if (!url) {
      throw new Error('FRONTEND_RESET_BASE_URL is not configured');
    }

    return url.replace(/\/+$/, '');
  }

  async forgotPassword(email: string): Promise<{
    success: true;
    message: string;
  }> {
    const normalizedEmail = email.trim().toLowerCase();

    const user = await this.usersRepository.findByEmail(normalizedEmail);

    const response = {
      success: true as const,

      message:
        'If an account exists for this email, password reset instructions will be sent.',
    };

    if (!user || !user.email || user.status !== 'active') {
      return response;
    }

    const rawToken = this.generateToken();

    const tokenHash = this.hashToken(rawToken);

    const expiresInMinutes = this.getExpiryMinutes();

    const expiresAt = new Date(Date.now() + expiresInMinutes * 60_000);

    const resetId = randomUUID();

    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      await this.resetRepository.invalidateUnusedByUser(user.id, trx);

      await this.resetRepository.create(
        {
          id: resetId,

          user_id: user.id,

          token_hash: tokenHash,

          expires_at: expiresAt,
        },
        trx,
      );
    });

    const resetUrl =
      `${this.getFrontendBaseUrl()}` +
      `/reset-password?token=` +
      encodeURIComponent(rawToken);

    try {
      await this.mailService.sendPasswordReset(
        user.email,
        resetUrl,
        expiresInMinutes,
      );
    } catch {
      await this.resetRepository.markUsed(resetId);

      this.logger.error('Password reset email delivery failed');
    }

    return response;
  }

  async validateToken(rawToken: string): Promise<{
    valid: boolean;
  }> {
    const tokenHash = this.hashToken(rawToken);

    const record = await this.resetRepository.findByHash(tokenHash);

    if (
      !record ||
      record.used_at ||
      new Date(record.expires_at).getTime() <= Date.now()
    ) {
      return {
        valid: false,
      };
    }

    return {
      valid: true,
    };
  }

  async resetPassword(
    rawToken: string,
    newPassword: string,
  ): Promise<{
    success: true;
  }> {
    const tokenHash = this.hashToken(rawToken);

    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      const resetToken = await this.resetRepository.findByHashForUpdate(
        tokenHash,
        trx,
      );

      if (
        !resetToken ||
        resetToken.used_at ||
        new Date(resetToken.expires_at).getTime() <= Date.now()
      ) {
        throw new BadRequestException({
          code: 'INVALID_OR_EXPIRED_RESET_TOKEN',

          message: 'The password reset link is invalid or expired.',
        });
      }

      const user = await this.usersRepository.findByIdForUpdate(
        resetToken.user_id,
        trx,
      );

      if (!user || user.status !== 'active') {
        throw new BadRequestException({
          code: 'INVALID_OR_EXPIRED_RESET_TOKEN',

          message: 'The password reset link is invalid or expired.',
        });
      }

      const passwordHash = await this.passwordService.hash(newPassword);

      await this.usersRepository.updatePassword(user.id, passwordHash, trx);

      await this.resetRepository.markUsed(resetToken.id, trx);

      await this.resetRepository.invalidateUnusedByUser(user.id, trx);

      await this.sessionsRepository.revokeAllByUser(
        user.id,
        'system:password-reset',
        trx,
      );

      await this.securityNotifier.passwordChanged(trx, user.id, 'reset');
    });

    return {
      success: true,
    };
  }
}
