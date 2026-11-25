import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';
import { BrandingService } from '../reports-registry/print/branding.service';
import { ChromiumCliEngine } from '../reports-registry/print/pdf-engines';
import { resolveReportFonts } from '../reports-registry/print/pdf-fonts';
import type { PdfEngine } from '../reports-registry/print/pdf-engine';

import { PosReceiptsBuilder } from './pos-receipts.builder';
import { PurReceiptsBuilder } from './pur-receipts.builder';
import { makeContext } from './receipt-common';
import type { BuildContext } from './receipt-common';
import { renderReceiptHtml } from './receipt-html.renderer';
import type {
  ReceiptQueryDto,
  UpdateReceiptSettingsDto,
} from './dto/receipt.dto';
import type {
  ReceiptDocType,
  ReceiptFormat,
  ReceiptLang,
  ReceiptModel,
  ReceiptPaper,
  ReceiptSettings,
} from './receipt.types';
import { SalReceiptsBuilder } from './sal-receipts.builder';

const APP = 'app';

export interface ReceiptFile {
  kind: 'file';
  data: Buffer | string;
  contentType: string;
  filename: string;
  /* the engine that wrote it ('html', 'chromium', 'html(fallback)') */
  engine: string;
  paper: ReceiptPaper;
  copyNo: number;
}

export interface ReceiptJson {
  kind: 'json';
  body: { model: ReceiptModel; paper: ReceiptPaper; copy_no: number };
}

type Built = { model: ReceiptModel; branchId: string };

const SETTINGS_COLUMNS = [
  'default_paper',
  'show_qr',
  'show_cashier',
  'show_printed_at',
  'show_tax_number',
  'show_branch_name',
  'thanks_text_ar',
  'thanks_text_en',
  'footer_note',
] as const;

function safeName(value: string): string {
  return (
    value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') ||
    'document'
  );
}

/*
 * X5 - the one print pipeline of the customer-facing financial documents:
 * builder (per module) -> ReceiptModel -> renderReceiptHtml (72 mm / A4) ->
 * html | pdf (Chromium, the page size comes from the @page rule) | json.
 * Every real print is logged; a second print of the same document is marked
 * "copy n" and (for a POS invoice) needs pos.invoice.reprint.
 */
@Injectable()
export class ReceiptsService {
  private readonly engine: PdfEngine;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly branding: BrandingService,
    private readonly pos: PosReceiptsBuilder,
    private readonly sal: SalReceiptsBuilder,
    private readonly pur: PurReceiptsBuilder,
    private readonly config: ConfigService,
  ) {
    this.engine = new ChromiumCliEngine(
      this.config.get<string>('CHROMIUM_PATH'),
    );
  }

  private db() {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ settings ------------------------------ */

  async getSettings(): Promise<ReceiptSettings> {
    const row = await this.db()('rcp_print_settings')
      .withSchema(APP)
      .select<ReceiptSettings[]>(...SETTINGS_COLUMNS)
      .first();

    return (
      row ?? {
        default_paper: '72mm',
        show_qr: true,
        show_cashier: true,
        show_printed_at: true,
        show_tax_number: true,
        show_branch_name: false,
        thanks_text_ar: 'شكراً لزيارتكم',
        thanks_text_en: 'Thank you for your visit',
        footer_note: null,
      }
    );
  }

  async updateSettings(
    dto: UpdateReceiptSettingsDto,
    userId: string,
  ): Promise<ReceiptSettings> {
    const patch: Record<string, unknown> = {};

    for (const key of SETTINGS_COLUMNS) {
      if (dto[key] !== undefined) patch[key] = dto[key];
    }

    if (Object.keys(patch).length === 0) {
      throw new UnprocessableEntityException({
        code: 'RECEIPT_SETTINGS_EMPTY',
        message: 'Nothing to update.',
      });
    }

    await this.db()('rcp_print_settings')
      .withSchema(APP)
      .where({ singleton: true })
      .update({ ...patch, updated_by: userId, updated_at: new Date() });

    return this.getSettings();
  }

  /* ------------------------------ printing ------------------------------ */

  private async printedBefore(
    docType: ReceiptDocType,
    docId: string,
  ): Promise<number> {
    const row = await this.db()('rcp_print_log')
      .withSchema(APP)
      .where({ document_type: docType, document_id: docId })
      .count<{ n: string }[]>({ n: '*' })
      .first();

    return Number(row?.n ?? 0);
  }

  async print(
    docType: ReceiptDocType,
    id: string,
    query: ReceiptQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<ReceiptFile | ReceiptJson> {
    const settings = await this.getSettings();
    const paper: ReceiptPaper = query.paper ?? settings.default_paper;
    const lang: ReceiptLang = query.lang ?? 'ar';
    const format: ReceiptFormat = query.format ?? 'html';
    const preview = query.preview === true;
    const before = preview ? 0 : await this.printedBefore(docType, id);
    const ctxFor = async (branchId: string | null): Promise<BuildContext> =>
      makeContext({
        lang,
        settings,
        branding: await this.branding.resolve(branchId, lang),
        printedByName: user.user.full_name,
        copyNo: before,
      });
    const built = await this.build(
      docType,
      id,
      user,
      scope,
      ctxFor,
      before > 0,
    );

    if (!preview) {
      await this.db()('rcp_print_log')
        .withSchema(APP)
        .insert({
          document_type: docType,
          document_id: id,
          document_no: built.model.doc_no.slice(0, 60),
          branch_id: built.branchId,
          paper,
          format,
          copy_no: before + 1,
          printed_by: user.claims.sub,
        });
    }

    if (format === 'json') {
      return {
        kind: 'json',
        body: { model: built.model, paper, copy_no: before },
      };
    }

    const html = renderReceiptHtml(built.model, {
      paper,
      autoprint: query.autoprint === true,
      fontCss:
        resolveReportFonts({
          fontPath: this.config.get<string>('REPORT_FONT_PATH'),
          fontPackage: this.config.get<string>('REPORT_FONT_PACKAGE'),
        })?.css ?? null,
    });
    const base = `${safeName(docType)}-${safeName(built.model.doc_no)}`;

    if (format === 'html') {
      return {
        kind: 'file',
        data: html,
        contentType: 'text/html; charset=utf-8',
        filename: `${base}.html`,
        engine: 'html',
        paper,
        copyNo: before,
      };
    }

    const pdf = await this.engine.render(html, {
      paper: 'A4',
      landscape: false,
    });

    return {
      kind: 'file',
      data: pdf.extension === 'pdf' ? pdf.data : html,
      contentType:
        pdf.extension === 'pdf'
          ? 'application/pdf'
          : 'text/html; charset=utf-8',
      filename: `${base}.${pdf.extension}`,
      engine: pdf.engine,
      paper,
      copyNo: before,
    };
  }

  private build(
    docType: ReceiptDocType,
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ctxFor: (branchId: string | null) => Promise<BuildContext>,
    isReprint: boolean,
  ): Promise<Built> {
    switch (docType) {
      case 'pos_invoice':
        return this.pos.invoice(id, user, scope, ctxFor, () => isReprint);
      case 'pos_refund':
        return this.pos.refund(id, user, scope, ctxFor);
      case 'sal_invoice':
        return this.sal.invoice(id, user, scope, ctxFor);
      case 'sal_credit_note':
        return this.sal.creditNote(id, user, scope, ctxFor);
      case 'sal_receipt':
        return this.sal.receiptVoucher(id, user, scope, ctxFor);
      case 'pur_request':
        return this.pur.request(id, user, scope, ctxFor);
      case 'pur_order':
        return this.pur.order(id, user, scope, ctxFor);
      case 'pur_receipt':
        return this.pur.goodsReceipt(id, user, scope, ctxFor);
      case 'pur_invoice':
        return this.pur.invoice(id, user, scope, ctxFor);
      case 'pur_return':
        return this.pur.purchaseReturn(id, user, scope, ctxFor);
    }
  }
}
