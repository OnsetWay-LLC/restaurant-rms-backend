import { Injectable } from '@nestjs/common';

export interface PrintItemLine {
  name: string;
  quantity: string;
  course: number;
  notes: string | null;
  modifiers: string[];
  /* routing: the station of the item, bold (highlight mode), checkbox (expo sheet) */
  station_id?: string | null;
  station_name?: string | null;
  highlight?: boolean;
  check?: boolean;
  /* a void sheet line */
  void?: boolean;
  /* E10: the meal the item belongs to ("inside meal X — no. 1") */
  meal_name?: string | null;
  meal_seq?: number | null;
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
  /* routing: what the sheet is and where it came from */
  kind?: string;
  part_no?: number | null;
  part_count?: number | null;
  source?: string | null;
  service_type?: string | null;
  table_label?: string | null;
  scheduled_for?: string | null;
  show_source?: boolean;
  /* "instead of the grill printer" after a failover */
  instead_of_name?: string | null;
  /* a test sheet: "TEST - not an order" on top and bottom */
  test?: boolean;
  /* test only: the first attempt fails (shows the failover sheet) */
  simulate_fault?: boolean;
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
  /* true when no paper came out (the mock driver): the job is "simulated", never "printed" */
  simulated?: boolean;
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

    return Promise.resolve({ ok: true, simulated: true });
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
