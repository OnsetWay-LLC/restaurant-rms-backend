import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as nodemailer from 'nodemailer';

import type { Transporter } from 'nodemailer';

import { DatabaseService } from '../database/database.service';

import { LOGO_CID, renderMailLayout } from './mail-layout';
import type { MailLayoutInput } from './mail-layout';

export interface MailAttachment {
  filename: string;
  content: Buffer | string;
  contentType: string;
}

const LOGO_PATH = join(process.cwd(), 'assets', 'email', 'onset-way-logo.png');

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

  private logo: Buffer | null | undefined;

  constructor(
    private readonly configService: ConfigService,
    private readonly databaseService: DatabaseService,
  ) {}

  /*
   * The logo file ships with the backend (assets/email). Read once;
   * a missing file only drops the image (text brand instead).
   */
  private getLogo(): Buffer | null {
    if (this.logo === undefined) {
      try {
        this.logo = readFileSync(LOGO_PATH);
      } catch {
        this.logger.warn(`Email logo not found at ${LOGO_PATH}`);
        this.logo = null;
      }
    }

    return this.logo;
  }

  private async getRestaurantName(): Promise<string> {
    try {
      const row: unknown = await this.databaseService
        .getConnection()('restaurant_profile')
        .withSchema('app')
        .select('name')
        .first();

      const name = (row as { name?: string } | undefined)?.name?.trim();

      return name || 'Onset Way';
    } catch {
      return 'Onset Way';
    }
  }

  /*
   * One branded layout for every email (Pending_Changes C).
   */
  private async send(
    to: string,
    subject: string,
    text: string,
    layout: Omit<MailLayoutInput, 'restaurantName'>,
    extraAttachments: MailAttachment[] = [],
  ): Promise<void> {
    const transporter = this.createTransporter();
    const from = this.getFromAddress();
    const restaurantName = await this.getRestaurantName();
    const logo = this.getLogo();

    await transporter.sendMail({
      from,
      to,
      subject: `${restaurantName} - ${subject}`,
      text,
      html: renderMailLayout({ ...layout, restaurantName }, logo !== null),
      attachments: [
        ...(logo
          ? [
              {
                filename: 'onset-way-logo.png',
                content: logo,
                cid: LOGO_CID,
                contentType: 'image/png',
              },
            ]
          : []),
        ...extraAttachments,
      ],
    });
  }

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
      await this.send(
        email,
        'Verification Code',
        `Your verification code is ${code}. ` +
          `It expires in ${expiresInMinutes} minutes.`,
        {
          title: 'Your verification code',
          intro: 'Use this code to finish signing in:',
          code,
          note:
            `This code expires in ${expiresInMinutes} minutes. ` +
            'If you did not try to sign in, ignore this email and consider changing your password.',
        },
      );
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
      await this.send(
        email,
        'Verify Your Email',
        `Verify your email using this link: ${verifyUrl}. ` +
          `It expires in ${expiresInHours} hours.`,
        {
          title: 'Verify your email',
          intro:
            'An account was created for you. Please verify your email address to activate sign-in.',
          button: { label: 'Verify Email', url: verifyUrl },
          note: `This link expires in ${expiresInHours} hours.`,
          footerNote:
            'If you were not expecting this account, you can ignore this email.',
        },
      );
    } catch (error) {
      this.logDeliveryError('SMTP', error);

      throw new ServiceUnavailableException({
        code: 'EMAIL_DELIVERY_FAILED',

        message: 'Unable to send verification email.',
      });
    }
  }

  async sendRfqInvitation(
    email: string,
    input: {
      rfqNumber: string;
      supplierName: string;
      link: string;
      deadline: string | null;
      expiresOn: string;
    },
  ): Promise<void> {
    const deadline = input.deadline
      ? ` Please answer by ${input.deadline}.`
      : '';

    try {
      await this.send(
        email,
        `Request for quotation ${input.rfqNumber}`,
        `Dear ${input.supplierName}, you are invited to quote on ${input.rfqNumber}.` +
          `${deadline} Open ${input.link} (valid until ${input.expiresOn}).`,
        {
          title: `Request for quotation ${input.rfqNumber}`,
          intro:
            `Dear ${input.supplierName}, we invite you to submit your prices.` +
            deadline,
          button: { label: 'View and answer', url: input.link },
          note: `This personal link is valid until ${input.expiresOn}. Do not forward it.`,
        },
      );
    } catch (error) {
      this.logDeliveryError('SMTP', error);

      throw new ServiceUnavailableException({
        code: 'EMAIL_DELIVERY_FAILED',
        message: 'Unable to send the quotation request email.',
      });
    }
  }

  /*
   * SAL - customer statement with the CSV / XLSX file attached. A transport
   * problem is thrown as EMAIL_DELIVERY_FAILED (not configured:
   * EMAIL_SERVICE_NOT_CONFIGURED) so the caller can record the failed send.
   */
  async sendStatement(
    email: string,
    input: {
      customerName: string;
      dateFrom: string;
      dateTo: string;
      attachment: MailAttachment;
    },
  ): Promise<void> {
    const period = `${input.dateFrom} to ${input.dateTo}`;

    try {
      await this.send(
        email,
        `Account statement ${period}`,
        `Dear ${input.customerName}, your account statement for ${period} is attached.`,
        {
          title: 'Your account statement',
          intro: `Dear ${input.customerName}, please find attached your account statement for ${period}.`,
          note: 'If you see a difference, please reply to this email with the document number.',
        },
        [input.attachment],
      );
    } catch (error) {
      this.logDeliveryError('SMTP', error);

      if (error instanceof ServiceUnavailableException) {
        throw error;
      }

      throw new ServiceUnavailableException({
        code: 'EMAIL_DELIVERY_FAILED',
        message: 'Unable to send the statement email.',
      });
    }
  }

  async sendPasswordReset(
    email: string,
    resetUrl: string,
    expiresInMinutes: number,
  ): Promise<void> {
    try {
      await this.send(
        email,
        'Reset Your Password',
        `Reset your password using this link: ${resetUrl}. ` +
          `It expires in ${expiresInMinutes} minutes.`,
        {
          title: 'Reset your password',
          intro: 'We received a request to reset your password.',
          button: { label: 'Reset Password', url: resetUrl },
          note:
            `This link expires in ${expiresInMinutes} minutes. ` +
            'If you did not request this, ignore this email; your password stays the same.',
        },
      );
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

  /*
   * Z2_FIN - true when SMTP_HOST / SMTP_USER / SMTP_PASSWORD and MAIL_FROM are
   * all set (nothing is sent). Used by the notification e-mail channel to
   * report "not configured" instead of pretending to send.
   */
  isConfigured(): boolean {
    return Boolean(
      this.configService.get<string>('SMTP_HOST') &&
      this.configService.get<string>('SMTP_USER') &&
      this.configService.get<string>('SMTP_PASSWORD') &&
      this.configService.get<string>('MAIL_FROM'),
    );
  }

  /*
   * Z2_FIN - a plain notification e-mail (cheque alerts, period close ...) in
   * the branded layout. Failures are thrown as EMAIL_SERVICE_NOT_CONFIGURED /
   * EMAIL_DELIVERY_FAILED so the caller can record an honest status.
   */
  async sendNotice(
    email: string,
    input: {
      subject: string;
      title: string;
      intro: string;
      note: string;
      text: string;
    },
  ): Promise<void> {
    try {
      await this.send(email, input.subject, input.text, {
        title: input.title,
        intro: input.intro,
        note: input.note,
      });
    } catch (error) {
      this.logDeliveryError('SMTP', error);

      if (error instanceof ServiceUnavailableException) {
        throw error;
      }

      throw new ServiceUnavailableException({
        code: 'EMAIL_DELIVERY_FAILED',
        message: 'Unable to send the notification email.',
      });
    }
  }
}
