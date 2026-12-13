import { Injectable } from '@nestjs/common';
import { Socket } from 'node:net';

import { PrinterProviderRegistry } from './printer-provider';
import type {
  PrintDocument,
  PrinterProvider,
  PrinterTarget,
  PrintResult,
} from './printer-provider';

const DEFAULT_PORT = 9100;
const CONNECT_TIMEOUT_MS = 4000;

/* ESC/POS commands (the common subset every thermal printer understands) */
const ESC = 0x1b;
const GS = 0x1d;
const INIT = Buffer.from([ESC, 0x40]);
const BOLD_ON = Buffer.from([ESC, 0x45, 1]);
const BOLD_OFF = Buffer.from([ESC, 0x45, 0]);
const DOUBLE_ON = Buffer.from([GS, 0x21, 0x11]);
const DOUBLE_OFF = Buffer.from([GS, 0x21, 0x00]);
const ALIGN_CENTER = Buffer.from([ESC, 0x61, 1]);
const ALIGN_LEFT = Buffer.from([ESC, 0x61, 0]);
/* feed 4 lines then a full cut: every sheet ends with a cut */
const CUT = Buffer.from([ESC, 0x64, 4, GS, 0x56, 0x00]);

/* "host" or "host:port" (default port 9100) */
export function parseAddress(
  address: string | null,
): { host: string; port: number } | null {
  const text = (address ?? '').trim();

  if (!text) return null;

  const m = /^(.+?)(?::(\d{1,5}))?$/.exec(text);

  if (!m) return null;

  const port = m[2] ? Number(m[2]) : DEFAULT_PORT;

  return port >= 1 && port <= 65535 ? { host: m[1], port } : null;
}

/* printable ASCII only: other characters (Arabic...) print as "?" */
const ascii = (text: string): string => text.replace(/[^\x20-\x7e]/g, '?');

const KIND_LABEL: Record<string, string> = {
  addition: '*** ADDITION ***',
  void: '*** VOID ***',
  reprint: '*** REPRINT ***',
  expo: '*** EXPO / CHECK ***',
};

/*
 * Real printer driver: ESC/POS over TCP (port 9100 by default). The printer
 * address ("192.168.1.50" or "192.168.1.50:9100") comes from the printer
 * settings, so no model is fixed. Latin text and digits only. The paper
 * width of the printer (58mm / 80mm) sets the line length.
 */
@Injectable()
export class EscPosNetworkProvider implements PrinterProvider {
  readonly key = 'escpos_network';

  constructor(registry: PrinterProviderRegistry) {
    registry.register(this);
  }

  async print(
    printer: PrinterTarget,
    doc: PrintDocument,
  ): Promise<PrintResult> {
    const target = parseAddress(printer.address);

    if (!target) {
      return {
        ok: false,
        error_code: 'PRINTER_UNREACHABLE',
        error: 'The printer address must be "host" or "host:port".',
      };
    }

    const sheet = this.render(printer, doc);
    const copies = Math.max(1, Math.min(printer.copies ?? doc.copies ?? 1, 5));
    const data = Buffer.concat(Array.from({ length: copies }, () => sheet));

    return this.send(target.host, target.port, data);
  }

  /* the sheet as bytes */
  render(printer: PrinterTarget, doc: PrintDocument): Buffer {
    const width = printer.paper_width === '58mm' ? 32 : 48;
    const line = '-'.repeat(width);
    const out: Buffer[] = [INIT];
    const text = (value: string) =>
      out.push(Buffer.from(`${ascii(value)}\n`, 'latin1'));
    const center = (value: string, big = false) => {
      out.push(ALIGN_CENTER, BOLD_ON);
      if (big) out.push(DOUBLE_ON);
      text(value);
      if (big) out.push(DOUBLE_OFF);
      out.push(BOLD_OFF, ALIGN_LEFT);
    };

    if (doc.test) center('TEST - NOT AN ORDER');

    const label = doc.kind ? KIND_LABEL[doc.kind] : undefined;

    if (label) center(label);
    else if (doc.reprint) center('*** REPRINT ***');

    center(`ORDER ${doc.order_no}`, true);

    const head: string[] = [];

    if (doc.table_label ?? doc.table_code)
      head.push(`Table ${doc.table_label ?? doc.table_code}`);

    if (doc.show_source !== false && doc.source)
      head.push(
        [doc.source, doc.service_type]
          .filter((v) => v)
          .join(' / ')
          .toUpperCase(),
      );

    if (doc.scheduled_for)
      head.push(`For ${doc.scheduled_for.slice(0, 16).replace('T', ' ')}`);

    if (doc.station_name) head.push(`Station: ${doc.station_name}`);

    if (doc.part_no && doc.part_count)
      head.push(`Part ${doc.part_no} of ${doc.part_count}`);

    for (const h of head) text(h);

    if (doc.instead_of_name) text(`INSTEAD OF: ${doc.instead_of_name}`);

    text(doc.fired_at ? doc.fired_at.slice(11, 16) : '');
    text(line);

    for (const item of doc.items) {
      const qty = `${Number(item.quantity)}x`;
      const prefix = item.void ? 'VOID ' : item.check ? '[ ] ' : '';
      const strong = item.highlight === true;

      if (strong) out.push(BOLD_ON, DOUBLE_ON);

      text(`${prefix}${qty} ${item.name}`);

      if (strong) out.push(DOUBLE_OFF, BOLD_OFF);

      if (item.check && item.station_name) text(`    (${item.station_name})`);

      if (item.meal_name)
        text(
          `    in meal: ${item.meal_name}${item.meal_seq ? ` #${item.meal_seq}` : ''}`,
        );

      for (const m of item.modifiers) text(`    + ${m}`);

      if (item.notes) text(`    NOTE: ${item.notes}`);
    }

    text(line);

    if (doc.test) center('TEST - NOT AN ORDER');

    out.push(CUT);

    return Buffer.concat(out);
  }

  private send(host: string, port: number, data: Buffer): Promise<PrintResult> {
    return new Promise((resolve) => {
      const socket = new Socket();
      let settled = false;
      const done = (result: PrintResult) => {
        if (settled) return;

        settled = true;
        socket.destroy();
        resolve(result);
      };

      socket.setTimeout(CONNECT_TIMEOUT_MS);
      socket.once('timeout', () =>
        done({
          ok: false,
          error_code: 'PRINTER_UNREACHABLE',
          error: `Timed out connecting to ${host}:${port}.`,
        }),
      );
      socket.once('error', (error: NodeJS.ErrnoException) =>
        done({
          ok: false,
          error_code: 'PRINTER_OFFLINE',
          error: `${error.code ?? 'ERROR'}: ${error.message}`.slice(0, 300),
        }),
      );
      socket.connect(port, host, () => {
        socket.write(data, (error) => {
          if (error) {
            done({
              ok: false,
              error_code: 'PRINTER_OFFLINE',
              error: error.message,
            });

            return;
          }

          /* give the printer time to take the bytes, then close */
          socket.end(() => done({ ok: true }));
        });
      });
    });
  }
}
