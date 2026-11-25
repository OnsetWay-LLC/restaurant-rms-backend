import { Injectable } from '@nestjs/common';

export interface PrintItemLine {
  name: string;
  quantity: string;
  course: number;
  notes: string | null;
  modifiers: string[];
}

/* what a kitchen printer receives (FR-KDS-007) */
export interface PrintDocument {
  job_id: string;
  ticket_id: string;
  reprint: boolean;
  order_no: number;
  order_type: string;
  table_code: string | null;
  station_name: string | null;
  fired_at: string | null;
  items: PrintItemLine[];
  /* from the printer settings: paper width and copies per print */
  paper_width?: string;
  copies?: number;
}

export interface PrinterTarget {
  id: string;
  name: string;
  provider_key: string;
  address: string | null;
  connection_type?: string;
  paper_width?: string;
  copies?: number;
}

export interface PrintResult {
  ok: boolean;
  error_code?: string;
  error?: string;
}

/*
 * Printer provider interface. A real driver (ESC/POS over the network, the
 * DEV print agent...) implements this and is added to the registry; the
 * built-in "mock" provider never touches the network.
 */
export interface PrinterProvider {
  readonly key: string;
  print(printer: PrinterTarget, doc: PrintDocument): Promise<PrintResult>;
}

/*
 * Mock provider: prints into memory. A printer whose name starts with FAIL
 * (or whose address contains "fail") always fails with PRINTER_OFFLINE, one
 * whose address contains "paper" fails with PRINTER_OUT_OF_PAPER — this is
 * how the failover is tested without hardware.
 */
@Injectable()
export class MockPrinterProvider implements PrinterProvider {
  readonly key = 'mock';
  readonly printed: { printer_id: string; doc: PrintDocument }[] = [];

  print(printer: PrinterTarget, doc: PrintDocument): Promise<PrintResult> {
    const name = printer.name.toLowerCase();
    const address = (printer.address ?? '').toLowerCase();

    if (address.includes('paper')) {
      return Promise.resolve({
        ok: false,
        error_code: 'PRINTER_OUT_OF_PAPER',
        error: 'Mock printer is out of paper.',
      });
    }

    if (name.startsWith('fail') || address.includes('fail')) {
      return Promise.resolve({
        ok: false,
        error_code: 'PRINTER_OFFLINE',
        error: 'Mock printer is offline.',
      });
    }

    this.printed.push({ printer_id: printer.id, doc });

    if (this.printed.length > 200) this.printed.shift();

    return Promise.resolve({ ok: true });
  }
}

@Injectable()
export class PrinterProviderRegistry {
  private readonly providers = new Map<string, PrinterProvider>();

  constructor(mock: MockPrinterProvider) {
    this.register(mock);
  }

  register(provider: PrinterProvider): void {
    this.providers.set(provider.key, provider);
  }

  get(key: string): PrinterProvider | undefined {
    return this.providers.get(key);
  }

  keys(): string[] {
    return [...this.providers.keys()];
  }
}
