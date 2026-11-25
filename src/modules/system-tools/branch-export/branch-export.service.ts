import { createReadStream } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';

import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { SysAuditService } from '../audit/sys-audit.service';
import { XLSX_CONTENT_TYPE } from '../common/send-file';

import type {
  BranchExportFormat,
  CreateBranchExportDto,
  ListBranchExportsQueryDto,
} from './branch-export.dto';
import { runBranchExport } from './branch-export.runner';
import type {
  BranchExportManifest,
  BranchInfo,
  ExportProgress,
  ExportedFile,
} from './branch-export.runner';
import { tableTitlesAr } from './branch-export.titles';

const APP = 'app';
const TICK_MS = 10 * 60 * 1000;
const STALE_MS = 6 * 3600 * 1000;

interface StoredFile extends ExportedFile {
  path: string;
}

export interface BranchExportRow {
  id: string;
  branch_id: string;
  branch_code: string;
  branch_name: string;
  formats: BranchExportFormat[];
  include_archived: boolean;
  include_reference_rows: boolean;
  date_from: string | null;
  date_to: string | null;
  note: string | null;
  status: string;
  progress: ExportProgress | null;
  requested_by: string;
  requested_by_name: string | null;
  requested_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  files: StoredFile[];
  table_count: number | null;
  row_count: string | null;
  reference_row_count: string | null;
  manifest: BranchExportManifest | null;
  warnings: string[];
  download_count: number;
  expires_at: Date | null;
  error_code: string | null;
  error_message: string | null;
}

export interface PublicBranchExportFile {
  format: BranchExportFormat;
  file_name: string;
  size_bytes: number;
  sha256: string;
}

export type PublicBranchExport = Omit<BranchExportRow, 'files' | 'manifest'> & {
  files: PublicBranchExportFile[];
  manifest?: BranchExportManifest | null;
};

export interface BranchExportDownload {
  filename: string;
  contentType: string;
  stream: Readable;
  size: number;
  sha256: string;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function validDate(text: string): boolean {
  if (!DATE_ONLY.test(text)) {
    return false;
  }

  const d = new Date(`${text}T00:00:00Z`);

  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text;
}

function toPublic(
  row: BranchExportRow,
  withManifest: boolean,
): PublicBranchExport {
  const { files, manifest, ...rest } = row;
  const out: PublicBranchExport = {
    ...rest,
    files: files.map((f) => ({
      format: f.format,
      file_name: f.file_name,
      size_bytes: f.size_bytes,
      sha256: f.sha256,
    })),
  };

  if (withManifest) {
    out.manifest = manifest;
  }

  return out;
}

@Injectable()
export class BranchExportService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(BranchExportService.name);
  private timer: NodeJS.Timeout | null = null;
  private readonly dir: string;
  private readonly retentionMs: number;
  private readonly extraExcluded: string[];

  constructor(
    config: ConfigService,
    private readonly databaseService: DatabaseService,
    private readonly audit: SysAuditService,
  ) {
    this.dir =
      config.get<string>('BRANCH_EXPORTS_DIR') ??
      join(process.cwd(), 'exports-branch');

    const hours = Number(
      config.get<string>('BRANCH_EXPORT_RETENTION_HOURS') ?? '72',
    );

    this.retentionMs =
      (Number.isFinite(hours) && hours > 0 ? hours : 72) * 3600 * 1000;
    this.extraExcluded = (
      config.get<string>('BRANCH_EXPORT_EXTRA_EXCLUDED_TABLES') ?? ''
    )
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
  }

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      void this.tick();
    }, TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  onApplicationShutdown(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }

    this.timer = null;
  }

  private db() {
    return this.databaseService.getConnection();
  }

  /* expired files are deleted; a job left running by a crash is failed */
  async tick(): Promise<void> {
    try {
      const expired = await this.db()('sys_branch_exports')
        .withSchema(APP)
        .where('expires_at', '<', new Date())
        .where({ status: 'completed' })
        .select<BranchExportRow[]>('*');

      for (const job of expired) {
        for (const file of job.files) {
          await unlink(file.path).catch(() => undefined);
        }

        await this.db()('sys_branch_exports')
          .withSchema(APP)
          .where({ id: job.id })
          .update({ status: 'expired', files: JSON.stringify([]) });
      }

      await this.db()('sys_branch_exports')
        .withSchema(APP)
        .whereIn('status', ['queued', 'running'])
        .andWhere('requested_at', '<', new Date(Date.now() - STALE_MS))
        .update({
          status: 'failed',
          error_code: 'INTERRUPTED',
          error_message: 'The server stopped while the export was running.',
          finished_at: new Date(),
        });
    } catch (error) {
      this.logger.warn(
        `Branch export maintenance skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /* ------------------------------- create ---------------------------- */

  async create(
    dto: CreateBranchExportDto,
    user: AuthenticatedUserContext,
    ip: string | null,
  ): Promise<PublicBranchExport> {
    for (const [field, value] of [
      ['date_from', dto.date_from],
      ['date_to', dto.date_to],
    ] as const) {
      if (value !== undefined && !validDate(value)) {
        throw new UnprocessableEntityException({
          code: 'BRANCH_EXPORT_DATE_INVALID',
          message: `${field} is not a valid date.`,
        });
      }
    }

    if (
      dto.date_from !== undefined &&
      dto.date_to !== undefined &&
      dto.date_from > dto.date_to
    ) {
      throw new UnprocessableEntityException({
        code: 'BRANCH_EXPORT_DATE_RANGE',
        message: 'date_from must not be after date_to.',
      });
    }

    const branch = await this.db()('branches')
      .withSchema(APP)
      .where({ id: dto.branch_id })
      .select<{ id: string; code: string; name: string }[]>(
        'id',
        'code',
        'name',
      )
      .first();

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    const busy = await this.db()('sys_branch_exports')
      .withSchema(APP)
      .whereIn('status', ['queued', 'running'])
      .count<{ count: string }[]>({ count: '*' })
      .first();

    if (Number(busy?.count ?? 0) > 0) {
      throw new ConflictException({
        code: 'BRANCH_EXPORT_BUSY',
        message: 'Another branch export is running; wait for it to finish.',
      });
    }

    const [row] = await this.db()('sys_branch_exports')
      .withSchema(APP)
      .insert({
        branch_id: branch.id,
        branch_code: branch.code,
        branch_name: branch.name,
        formats: dto.formats,
        include_archived: dto.include_archived ?? true,
        include_reference_rows: dto.include_reference_rows ?? true,
        date_from: dto.date_from ?? null,
        date_to: dto.date_to ?? null,
        note: dto.note?.trim() || null,
        status: 'queued',
        requested_by: user.claims.sub,
        requested_by_name: user.user.full_name,
      })
      .returning<BranchExportRow[]>('*');

    await this.audit.record({
      actorUserId: user.claims.sub,
      action: 'branch_export.requested',
      entityType: 'branch_export',
      entityId: row.id,
      details: {
        branch_id: branch.id,
        branch_code: branch.code,
        formats: dto.formats,
        include_archived: row.include_archived,
        include_reference_rows: row.include_reference_rows,
        date_from: row.date_from,
        date_to: row.date_to,
      },
      ip,
    });

    setImmediate(() => {
      void this.run(row.id, user.claims.sub);
    });

    return toPublic(row, false);
  }

  /* ------------------------------- read ------------------------------ */

  private async load(id: string): Promise<BranchExportRow> {
    const row = await this.db()('sys_branch_exports')
      .withSchema(APP)
      .where({ id })
      .select<BranchExportRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'BRANCH_EXPORT_NOT_FOUND',
        message: 'Branch export was not found.',
      });
    }

    return row;
  }

  async get(id: string): Promise<PublicBranchExport> {
    return toPublic(await this.load(id), true);
  }

  async list(query: ListBranchExportsQueryDto): Promise<{
    items: PublicBranchExport[];
    total: number;
    page: number;
    limit: number;
  }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const build = () => {
      const q = this.db()('sys_branch_exports').withSchema(APP);

      if (query.status) {
        void q.where({ status: query.status });
      }

      if (query.branch_id) {
        void q.where({ branch_id: query.branch_id });
      }

      return q;
    };
    const [items, count] = await Promise.all([
      build()
        .select<BranchExportRow[]>('*')
        .orderBy('requested_at', 'desc')
        .limit(limit)
        .offset((page - 1) * limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return {
      items: items.map((r) => toPublic(r, false)),
      total: Number(count?.count ?? 0),
      page,
      limit,
    };
  }

  /* ------------------------------ generate --------------------------- */

  private async setProgress(
    id: string,
    progress: ExportProgress,
  ): Promise<void> {
    await this.db()('sys_branch_exports')
      .withSchema(APP)
      .where({ id })
      .update({ progress: JSON.stringify(progress) })
      .catch(() => undefined);
  }

  private async run(id: string, actorUserId: string): Promise<void> {
    try {
      const job = await this.load(id);

      if (job.status !== 'queued') {
        return;
      }

      await this.db()('sys_branch_exports')
        .withSchema(APP)
        .where({ id })
        .update({ status: 'running', started_at: new Date() });

      const info = await this.db()('branches')
        .withSchema(APP)
        .where({ id: job.branch_id })
        .select<BranchInfo[]>('id', 'code', 'name', 'is_head_office', 'status')
        .first();

      if (!info) {
        throw new Error('The branch no longer exists.');
      }

      const result = await runBranchExport({
        db: this.db(),
        branch: info,
        formats: job.formats,
        includeArchived: job.include_archived,
        includeReference: job.include_reference_rows,
        dateFrom:
          job.date_from === null ? null : String(job.date_from).slice(0, 10),
        dateTo: job.date_to === null ? null : String(job.date_to).slice(0, 10),
        dir: this.dir,
        fileStem: 'branch',
        extraExcluded: this.extraExcluded,
        titlesAr: tableTitlesAr(),
        appVersion: process.env.npm_package_version ?? null,
        exportedAt: new Date(),
        onProgress: (p) => this.setProgress(id, p),
      });

      await this.db()('sys_branch_exports')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'completed',
          finished_at: new Date(),
          files: JSON.stringify(result.files),
          table_count: result.tableCount,
          row_count: result.rowCount,
          reference_row_count: result.referenceRowCount,
          manifest: JSON.stringify(result.manifest),
          warnings: JSON.stringify(result.warnings),
          expires_at: new Date(Date.now() + this.retentionMs),
          progress: null,
        });
      await this.audit.record({
        actorUserId,
        action: 'branch_export.completed',
        entityType: 'branch_export',
        entityId: id,
        details: {
          branch_id: job.branch_id,
          tables: result.tableCount,
          rows: result.rowCount,
          reference_rows: result.referenceRowCount,
          formats: job.formats,
        },
      });
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message.slice(0, 800)
          : 'Unexpected error.';

      this.logger.error(`Branch export ${id} failed: ${message}`);
      await this.db()('sys_branch_exports')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'failed',
          finished_at: new Date(),
          error_code: 'EXPORT_FAILED',
          error_message: message,
        })
        .catch(() => undefined);
      await this.audit.record({
        actorUserId,
        action: 'branch_export.failed',
        entityType: 'branch_export',
        entityId: id,
        details: { error: message },
      });
    }
  }

  /* ------------------------------ download --------------------------- */

  async download(
    id: string,
    format: BranchExportFormat | undefined,
    user: AuthenticatedUserContext,
    ip: string | null,
  ): Promise<BranchExportDownload> {
    const job = await this.load(id);

    if (job.status !== 'completed' || job.files.length === 0) {
      throw new UnprocessableEntityException({
        code: 'BRANCH_EXPORT_NOT_READY',
        message: `The export is '${job.status}'.`,
        error_message: job.error_message,
      });
    }

    let file: StoredFile | undefined;

    if (format === undefined) {
      if (job.files.length > 1) {
        throw new UnprocessableEntityException({
          code: 'BRANCH_EXPORT_FORMAT_REQUIRED',
          message: `This export has several files; pass ?format= one of ${job.files.map((f) => f.format).join(', ')}.`,
        });
      }

      file = job.files[0];
    } else {
      file = job.files.find((f) => f.format === format);

      if (!file) {
        throw new NotFoundException({
          code: 'BRANCH_EXPORT_FORMAT_NOT_FOUND',
          message: `This export has no '${format}' file.`,
        });
      }
    }

    let size: number;

    try {
      size = (await stat(file.path)).size;
    } catch {
      throw new UnprocessableEntityException({
        code: 'BRANCH_EXPORT_FILE_MISSING',
        message:
          'The export file is no longer on the server; request it again.',
      });
    }

    await this.db()('sys_branch_exports')
      .withSchema(APP)
      .where({ id })
      .increment('download_count', 1);
    await this.audit.record({
      actorUserId: user.claims.sub,
      action: 'branch_export.downloaded',
      entityType: 'branch_export',
      entityId: id,
      details: {
        branch_id: job.branch_id,
        format: file.format,
        sha256: file.sha256,
      },
      ip,
    });

    return {
      filename: file.file_name,
      contentType:
        file.format === 'xlsx' ? XLSX_CONTENT_TYPE : 'application/zip',
      stream: createReadStream(file.path),
      size,
      sha256: file.sha256,
    };
  }
}
