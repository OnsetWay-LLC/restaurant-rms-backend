import { Injectable } from '@nestjs/common';

import { MailService } from '../../../mail/mail.service';

import type { StatementMail, StatementMailer } from './sal-gateways';

/*
 * FR-SAL-009: the statement really leaves the server, through the project's
 * MailService (SMTP settings in the environment). When SMTP is not configured
 * the send fails with EMAIL_SERVICE_NOT_CONFIGURED; StatementsService records
 * that as status 'failed' with the error in sal_statement_sends (never as 'sent').
 */
@Injectable()
export class SmtpStatementMailer implements StatementMailer {
  readonly provider = 'smtp';

  constructor(private readonly mail: MailService) {}

  async send(mail: StatementMail): Promise<void> {
    await this.mail.sendStatement(mail.to, {
      customerName: mail.customer_name,
      dateFrom: mail.date_from,
      dateTo: mail.date_to,
      attachment: {
        filename: mail.filename,
        content: mail.content,
        contentType: mail.content_type ?? 'text/csv; charset=utf-8',
      },
    });
  }
}
