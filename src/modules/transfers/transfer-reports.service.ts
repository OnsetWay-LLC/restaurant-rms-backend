import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

import type { DataScope } from '../../auth/authorization/data-scope';

import type {
  BatchTraceQueryDto,
  InTransitQueryDto,
  PerformanceQueryDto,
} from './dto/transfer-reports-query.dto';
import type { ListTransfersQueryDto } from './dto/list-transfers-query.dto';

import { TransfersRepository } from './transfers.repository';
import { TransfersService } from './transfers.service';

import type {
  BatchTraceRow,
  ControlTowerSummary,
  InTransitRow,
  PerformanceMetrics,
  TransferDetail,
  TransferListResult,
  TransferStatus,
  VoucherView,
} from './transfers.types';

export interface DocumentChain {
  transfer: TransferDetail;
  vouchers: VoucherView[];
}

export interface ControlTowerResult extends TransferListResult {
  summary: ControlTowerSummary[];
  overdue_count: number;
}

function ratio(part: Decimal, whole: Decimal): string | null {
  return whole.isZero() ? null : part.div(whole).times(100).toFixed(2);
}

/*
 * TRF — read side: reconciliation / document chain (FR-TRF-013 / 021),
 * goods in transit (008), batch trace (020), control tower (029), KPIs
 * (030).
 */
@Injectable()
export class TransferReportsService {
  constructor(
    private readonly transfersRepository: TransfersRepository,
    private readonly transfersService: TransfersService,
  ) {}

  /*
   * FR-TRF-021 — request, every voucher with its lines and journal
   * entries, and the history.
   */
  async getDocumentChain(id: string, scope: DataScope): Promise<DocumentChain> {
    const transfer = await this.transfersService.getTransfer(id, scope);

    const lines = await this.transfersRepository.findVoucherLines(
      transfer.vouchers.map((voucher) => voucher.id),
    );

    const groupIds = [
      ...new Set(
        lines
          .map((line) => line.movement_group_id)
          .filter((groupId): groupId is string => groupId !== null),
      ),
    ];

    const entries =
      await this.transfersRepository.findEntriesForGroups(groupIds);
    const entriesByGroup = new Map<
      string,
      { id: string; entry_number: string }[]
    >();

    for (const entry of entries) {
      const list = entriesByGroup.get(entry.source_event_id) ?? [];

      list.push({ id: entry.id, entry_number: entry.entry_number });
      entriesByGroup.set(entry.source_event_id, list);
    }

    const vouchers = transfer.vouchers.map((voucher) => {
      const voucherLines = lines.filter(
        (line) => line.voucher_id === voucher.id,
      );
      const journal = new Map<string, { id: string; entry_number: string }>();

      for (const line of voucherLines) {
        for (const entry of entriesByGroup.get(line.movement_group_id ?? '') ??
          []) {
          journal.set(entry.id, entry);
        }
      }

      return {
        ...voucher,
        lines: voucherLines,
        journal_entries: [...journal.values()],
      };
    });

    return { transfer, vouchers };
  }

  /*
   * FR-TRF-013 — three-way reconciliation (requested / issued /
   * received) per line.
   */
  async getReconciliation(
    id: string,
    scope: DataScope,
  ): Promise<{
    transfer_id: string;
    transfer_number: string;
    status: TransferStatus;
    is_reconciled: boolean;
    lines: TransferDetail['lines'];
  }> {
    const transfer = await this.transfersService.getTransfer(id, scope);

    return {
      transfer_id: transfer.id,
      transfer_number: transfer.transfer_number,
      status: transfer.status,
      is_reconciled: transfer.lines.every((line) =>
        new Decimal(line.in_transit_qty).isZero(),
      ),
      lines: transfer.lines,
    };
  }

  getInTransit(
    query: InTransitQueryDto,
    scope: DataScope,
  ): Promise<InTransitRow[]> {
    return this.transfersRepository.findInTransit(query, scope);
  }

  getBatchTrace(
    query: BatchTraceQueryDto,
    scope: DataScope,
  ): Promise<BatchTraceRow[]> {
    return this.transfersRepository.findBatchTrace(query.batch_id, scope);
  }

  /*
   * FR-TRF-029 — open transfers with counts per status and overdue
   * shipments (in transit > 24 h or past the expected arrival).
   */
  async getControlTower(
    query: ListTransfersQueryDto,
    scope: DataScope,
  ): Promise<ControlTowerResult> {
    const list = await this.transfersService.listTransfers(query, scope);

    const baseFilters = {
      branch_id: query.branch_id,
      source_warehouse_id: query.source_warehouse_id,
      destination_warehouse_id: query.destination_warehouse_id,
      limit: 1,
      offset: 0,
    };

    const [summary, overdue] = await Promise.all([
      this.transfersRepository.countByStatus(baseFilters, scope),
      this.transfersRepository.count(
        { ...baseFilters, overdue_only: true },
        scope,
      ),
    ]);

    return { ...list, summary, overdue_count: overdue };
  }

  /*
   * FR-TRF-030 — KPIs over the transfers created in the period.
   */
  async getPerformance(
    query: PerformanceQueryDto,
    scope: DataScope,
  ): Promise<PerformanceMetrics> {
    const { row, byStatus } = await this.transfersRepository.findMetrics(
      query,
      scope,
    );

    const requested = new Decimal(row?.requested_qty ?? 0);
    const issued = new Decimal(row?.issued_qty ?? 0);
    const received = new Decimal(row?.received_qty ?? 0);

    return {
      date_from: query.date_from ?? null,
      date_to: query.date_to ?? null,
      branch_id: query.branch_id ?? null,
      transfers_total: Number(row?.transfers_total ?? 0),
      by_status: byStatus.map((status) => ({
        status: status.status as TransferStatus,
        count: Number(status.count),
      })),
      avg_approval_hours: row?.avg_approval_hours ?? null,
      avg_transit_hours: row?.avg_transit_hours ?? null,
      avg_cycle_hours: row?.avg_cycle_hours ?? null,
      requested_qty: requested.toFixed(4),
      issued_qty: issued.toFixed(4),
      received_qty: received.toFixed(4),
      returned_qty: new Decimal(row?.returned_qty ?? 0).toFixed(4),
      written_off_qty: new Decimal(row?.written_off_qty ?? 0).toFixed(4),
      fill_rate: ratio(issued, requested),
      receipt_accuracy: ratio(received, issued),
    };
  }
}
