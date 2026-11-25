import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import { EinvoiceService } from '../../einvoicing/einvoice.service';

import type { NoSaleDto, ReprintDto } from './dto/ops.dto';
import type { InvoiceRow } from './orders.types';

const APP = 'app';

/* FR-POS-024 (drawer without a sale) and FR-POS-017 (stamped reprints). */
@Injectable()
export class PosExtrasService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly einvoice: EinvoiceService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async noSale(
    dto: NoSaleDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const terminal = await this.db()('pos_terminals')
      .withSchema(APP)
      .where({ id: dto.terminal_id })
      .select<{ id: string; branch_id: string; status: string }[]>(
        'id',
        'branch_id',
        'status',
      )
      .first();

    if (!terminal || terminal.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'POS_TERMINAL_INVALID',
        message: 'The terminal is not registered or was revoked.',
      });
    }

    assertBranchInScope(scope, terminal.branch_id);

    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        'pos.drawer.open',
        terminal.branch_id,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot open the drawer without a sale.',
      });
    }

    const shift = await this.db()('ses_shifts')
      .withSchema(APP)
      .where({ terminal_id: terminal.id, status: 'open' })
      .select<{ id: string }[]>('id')
      .first();

    if (!shift) {
      throw new ConflictException({
        code: 'POS_NO_OPEN_SHIFT',
        message: 'Open a work period on this terminal first.',
      });
    }

    const [row] = await this.db()('pos_drawer_openings')
      .withSchema(APP)
      .insert({
        branch_id: terminal.branch_id,
        terminal_id: terminal.id,
        shift_id: shift.id,
        user_id: user.claims.sub,
        reason: dto.reason,
      })
      .returning<{ id: string; created_at: Date }[]>(['id', 'created_at']);

    return { id: row.id, opened_at: row.created_at, logged: true };
  }

  async reprint(
    invoiceId: string,
    dto: ReprintDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const invoice = await this.db()('pos_invoices')
      .withSchema(APP)
      .where({ id: invoiceId })
      .select<InvoiceRow[]>('*')
      .first();

    if (!invoice) {
      throw new NotFoundException({
        code: 'POS_INVOICE_NOT_FOUND',
        message: 'Invoice was not found.',
      });
    }

    assertBranchInScope(scope, invoice.branch_id);

    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        'pos.invoice.reprint',
        invoice.branch_id,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot reprint invoices in this branch.',
      });
    }

    const result = await this.db().raw<{ rows: { reprint_no: number }[] }>(
      `INSERT INTO ${APP}.pos_invoice_reprints (invoice_id, reprint_no, user_id, terminal_id)
       SELECT ?, COALESCE(MAX(reprint_no), 0) + 1, ?, ?
         FROM ${APP}.pos_invoice_reprints WHERE invoice_id = ?
       RETURNING reprint_no`,
      [invoiceId, user.claims.sub, dto.terminal_id ?? null, invoiceId],
    );
    const no = result.rows[0].reprint_no;

    /* the same invoice number and figures, stamped as a copy */
    return {
      invoice: {
        ...invoice,
        einvoice: await this.einvoice.viewFor('pos_invoice', invoice.id),
      },
      copy_no: no,
      stamp: `COPY ${no}`,
    };
  }
}
