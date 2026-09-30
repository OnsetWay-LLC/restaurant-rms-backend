import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import * as nodemailer from 'nodemailer';

import type { Transporter } from 'nodemailer';

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);

  /*
   * Logs the real SMTP error (never the message body or credentials)
   * so delivery failures can be diagnosed from the server terminal.
   */
  private logDeliveryError(kind: string, error: unknown): void {
    const details =
      typeof error === 'object' && error !== null
        ? (error as {
            code?: unknown;
            responseCode?: unknown;
            message?: unknown;
          })
        : {};

    this.logger.error(
      `${kind} email failed: code=${String(details.code)} ` +
        `responseCode=${String(details.responseCode)} ` +
        `message=${String(details.message)}`,
    );
  }

  constructor(private readonly configService: ConfigService) {}

  private createTransporter(): Transporter {
    const host = this.configService.get<string>('SMTP_HOST');

    const port = Number(this.configService.get<string>('SMTP_PORT') ?? '587');

    const secure = this.configService.get<string>('SMTP_SECURE') === 'true';

    const user = this.configService.get<string>('SMTP_USER');

    const password = this.configService.get<string>('SMTP_PASSWORD');

    if (!host || !user || !password) {
      throw new ServiceUnavailableException({
        code: 'EMAIL_SERVICE_NOT_CONFIGURED',

        message: 'Email service is not configured.',
      });
    }

    return nodemailer.createTransport({
      host,
      port,
      secure,

      auth: {
        user,
        pass: password,
      },
    });
  }

  private getFromAddress(): string {
    const from = this.configService.get<string>('MAIL_FROM');

    if (!from) {
      throw new ServiceUnavailableException({
        code: 'EMAIL_SERVICE_NOT_CONFIGURED',

        message: 'Email service is not configured.',
      });
    }

    return from;
  }

  async sendMfaCode(
    email: string,
    code: string,
    expiresInMinutes: number,
  ): Promise<void> {
    try {
      const transporter = this.createTransporter();

      await transporter.sendMail({
        from: this.getFromAddress(),

        to: email,

        subject: 'Onset Way - Verification Code',

        text:
          `Your verification code is ${code}. ` +
          `It expires in ${expiresInMinutes} minutes.`,

        html: `
          <div style="font-family: Arial, sans-serif;">
            <h2>Onset Way Restaurant</h2>

            <p>Your verification code is:</p>

            <div
              style="
                font-size: 32px;
                font-weight: bold;
                letter-spacing: 8px;
                margin: 24px 0;
              "
            >
              ${code}
            </div>

            <p>
              This code expires in
              ${expiresInMinutes} minutes.
            </p>

            <p>
              If you did not attempt to sign in,
              ignore this email.
            </p>
          </div>
        `,
      });
    } catch (error) {
      this.logDeliveryError('SMTP', error);

      if (error instanceof ServiceUnavailableException) {
        throw error;
      }

      throw new ServiceUnavailableException({
        code: 'EMAIL_DELIVERY_FAILED',

        message: 'Unable to send verification email.',
      });
    }
  }

  async sendEmailVerification(
    email: string,
    verifyUrl: string,
    expiresInHours: number,
  ): Promise<void> {
    try {
      const transporter = this.createTransporter();

      await transporter.sendMail({
        from: this.getFromAddress(),

        to: email,

        subject: 'Onset Way - Verify Your Email',

        text:
          `Verify your email using this link: ${verifyUrl}. ` +
          `It expires in ${expiresInHours} hours.`,

        html: `
          <div style="font-family: Arial, sans-serif;">
            <h2>Onset Way Restaurant</h2>

            <p>
              An account was created for you. Please verify your email
              address to activate sign-in.
            </p>

            <p>
              <a
                href="${verifyUrl}"
                style="
                  display: inline-block;
                  padding: 12px 20px;
                  background: #B45309;
                  color: #ffffff;
                  text-decoration: none;
                  border-radius: 6px;
                "
              >
                Verify Email
              </a>
            </p>

            <p>This link expires in ${expiresInHours} hours.</p>
          </div>
        `,
      });
    } catch (error) {
      this.logDeliveryError('SMTP', error);

      throw new ServiceUnavailableException({
        code: 'EMAIL_DELIVERY_FAILED',

        message: 'Unable to send verification email.',
      });
    }
  }

  async sendPasswordReset(
    email: string,
    resetUrl: string,
    expiresInMinutes: number,
  ): Promise<void> {
    try {
      const transporter = this.createTransporter();

      await transporter.sendMail({
        from: this.getFromAddress(),

        to: email,

        subject: 'Onset Way - Reset Your Password',

        text:
          `Reset your password using this link: ${resetUrl}. ` +
          `It expires in ${expiresInMinutes} minutes.`,

        html: `
          <div style="font-family: Arial, sans-serif;">
            <h2>Onset Way Restaurant</h2>

            <p>
              We received a request to reset your password.
            </p>

            <p>
              <a
                href="${resetUrl}"
                style="
                  display: inline-block;
                  padding: 12px 20px;
                  background: #B45309;
                  color: #ffffff;
                  text-decoration: none;
                  border-radius: 6px;
                "
              >
                Reset Password
              </a>
            </p>

            <p>
              This link expires in
              ${expiresInMinutes} minutes.
            </p>

            <p>
              If you did not request this,
              ignore this email.
            </p>
          </div>
        `,
      });
    } catch (error) {
      this.logDeliveryError('SMTP', error);

      if (error instanceof ServiceUnavailableException) {
        throw error;
      }

      throw new ServiceUnavailableException({
        code: 'EMAIL_DELIVERY_FAILED',

        message: 'Unable to send password reset email.',
      });
    }
  }
}
