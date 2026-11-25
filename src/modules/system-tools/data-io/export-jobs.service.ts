import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';

import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { PasswordService } from '../../../auth/services/password.service';
import { DatabaseService } from '../../../database/database.service';
import { SysAuditService } from '../audit/sys-audit.service';
import { CSV_CONTENT_TYPE, XLSX_CONTENT_TYPE } from '../common/send-file';
import { ExportService } from '../export/export.service';
import type { CollectedExport } from '../export/export.service';

import { DataIoService } from './data-io.service';
import type { CreateExportJobDto } from './data-io.dto';

const APP = 'app';
const TICK_MS = 10 * 60 * 1000;
const NORMAL_TTL_MS = 24 * 3600 * 1000;
const FULL_TTL_MS = 2 * 3600 * 1000;
const STALE_MS = 60 * 60 * 1000;

export interface ExportJobRow {
  id: string;
  entity_keys: string[];
  filters: Record<string, string>;
  format: 'xlsx' | 'csv';
  lang: 'ar' | 'en';
  status: string;
  is_full_export: boolean;
  reason: string | null;
  requested_by: string;
  requested_by_name: string | null;
  requested_at: Date;
  approved_by: string | null;
  approved_by_name: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  started_at: Date | null;
  finished_at: Date | null;
  file_name: string | null;
  file_path: string | null;
  size_bytes: string | null;
  content_sha256: string | null;
  row_count: number | null;
  truncated: boolean;
  watermark: string | null;
  download_count: number;
  max_downloads: number;
  expires_at: Date | null;
  error_code: string | null;
  error_message: string | null;
}

export interface JobDownload {
  filename: string;
  contentType: string;
  stream: Readable;
  size: number;
  sha256: string;
}

type PublicJob = Omit<ExportJobRow, 'file_path'>;

function publicJob(row: ExportJobRow): PublicJob {
  const { file_path: _path, ...rest } = row;

  void _path;

  return rest;
}

@Injectable()
export class ExportJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(ExportJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private readonly dir: string;
  private readonly requireMfa: boolean;

  constructor(
    config: ConfigService,
    private readonly databaseService: DatabaseService,
    private readonly dataIo: DataIoService,
    private readonly exports: ExportService,
    private readonly passwords: PasswordService,
    private readonly audit: SysAuditService,
  ) {
    this.dir =
      config.get<string>('EXPORT_JOBS_DIR') ??
      join(process.cwd(), 'exports-jobs');
    this.requireMfa =
      config.get<string>('DIO_FULL_EXPORT_REQUIRE_MFA') === 'true';
  }

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);

    this.timer = null;
  }

  private db() {
    return this.databaseService.getConnection();
  }

  /* expired files are deleted; a job left running by a crash is failed */
  async tick(): Promise<void> {
    try {
      const expired = await this.db()('dio_export_jobs')
        .withSchema(APP)
        .where('expires_at', '<', new Date())
        .whereIn('status', ['completed', 'approved', 'pending_approval'])
        .select<ExportJobRow[]>('*');

      for (const job of expired) {
        if (job.file_path) await unlink(job.file_path).catch(() => undefined);

        await this.db()('dio_export_jobs')
          .withSchema(APP)
          .where({ id: job.id })
          .update({ status: 'expired', file_path: null });
      }

      await this.db()('dio_export_jobs')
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
        `Export job maintenance skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /* ------------------------------- create ---------------------------- */

  async create(
    dto: CreateExportJobDto,
    user: AuthenticatedUserContext,
    ip: string | null,
  ): Promise<PublicJob> {
    const keys = [...new Set(dto.entity_keys)];
    const known = new Set(this.exports.exporterKeys());
    const unknown = keys.filter((k) => !known.has(k));

    if (unknown.length > 0) {
      throw new NotFoundException({
        code: 'ENTITY_NOT_FOUND',
        message: `Unknown or non-exportable entities: ${unknown.join(', ')}.`,
      });
    }

    for (const key of keys) {
      if (!(await this.dataIo.isActive(key))) {
        throw new UnprocessableEntityException({
          code: 'ENTITY_INACTIVE',
          message: `The entity '${key}' is switched off.`,
        });
      }
    }

    const format = dto.format ?? 'xlsx';

    if (format === 'csv' && keys.length > 1) {
      throw new UnprocessableEntityException({
        code: 'EXPORT_FORMAT_INVALID',
        message: 'csv supports exactly one entity; use xlsx for several.',
      });
    }

    const sensitive = this.dataIo.sensitiveKeys();
    const sensitiveCount = keys.filter((k) => sensitive.has(k)).length;
    const isFull =
      dto.full_export === true || sensitiveCount >= 2 || keys.length >= 8;

    if (isFull) {
      if (!this.dataIo.holds(user, 'dio.export.full.request')) {
        throw new ForbiddenException({
          statusCode: 403,
          code: 'FULL_EXPORT_REQUIRES_ELEVATED_PERMISSION',
          message:
            "A full export needs the permission 'dio.export.full.request'.",
          required_permission: 'dio.export.full.request',
        });
      }

      if (this.requireMfa && !user.user.mfa_enabled) {
        throw new UnprocessableEntityException({
          code: 'MFA_REQUIRED',
          message:
            'Turn on two-factor authentication before requesting a full export.',
        });
      }

      if (!dto.reason || dto.reason.trim().length < 10) {
        throw new UnprocessableEntityException({
          code: 'FULL_EXPORT_REASON_REQUIRED',
          message: 'A full export needs a reason of at least 10 characters.',
        });
      }

      const hash = user.user.password_hash;
      const ok =
        hash !== null &&
        dto.password !== undefined &&
        (await this.passwords.verify(hash, dto.password));

      if (!ok) {
        throw new UnprocessableEntityException({
          code: 'PASSWORD_INVALID',
          message:
            'Your password is required (and must be correct) for a full export.',
        });
      }
    } else if (!this.dataIo.holds(user, 'dio.export.create')) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'PERMISSION_DENIED',
        message: "Permission 'dio.export.create' is required.",
        required_permission: 'dio.export.create',
      });
    }

    /* the requester must be allowed to view every entity (checked again when the file is made) */
    const catalog = await this.dataIo.entities(user, {
      include_inactive: true,
    });

    for (const key of keys) {
      const exporter = catalog.find((e) => e.key === key);

      if (!exporter?.can_export) {
        throw new ForbiddenException({
          statusCode: 403,
          code: 'PERMISSION_DENIED',
          message: `You may not export '${key}'.`,
          required_permission: exporter?.view_permission ?? null,
        });
      }
    }

    const [row] = await this.db()('dio_export_jobs')
      .withSchema(APP)
      .insert({
        entity_keys: keys,
        filters: JSON.stringify(dto.filters ?? {}),
        format,
        lang: dto.lang ?? 'ar',
        status: isFull ? 'pending_approval' : 'queued',
        is_full_export: isFull,
        reason: dto.reason?.trim() ?? null,
        requested_by: user.claims.sub,
        requested_by_name: user.user.full_name,
        max_downloads: isFull ? 1 : 5,
        expires_at: new Date(
          Date.now() + (isFull ? 24 * 3600 * 1000 : NORMAL_TTL_MS),
        ),
      })
      .returning<ExportJobRow[]>('*');

    await this.audit.record({
      actorUserId: user.claims.sub,
      action: isFull ? 'export.full_requested' : 'export.job_created',
      entityType: 'export_job',
      entityId: row.id,
      details: {
        entities: keys,
        format,
        reason: dto.reason ?? null,
        is_full_export: isFull,
      },
      ip,
    });

    if (!isFull) {
      setImmediate(() => {
        void this.generate(row.id, user);
      });
    }

    return publicJob(row);
  }

  /* ------------------------------ approval --------------------------- */

  private async load(id: string): Promise<ExportJobRow> {
    const row = await this.db()('dio_export_jobs')
      .withSchema(APP)
      .where({ id })
      .select<ExportJobRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'EXPORT_JOB_NOT_FOUND',
        message: 'Export job was not found.',
      });
    }

    return row;
  }

  /* the owner of the job, or an approver, may look at it */
  async get(id: string, user: AuthenticatedUserContext): Promise<PublicJob> {
    const row = await this.load(id);

    if (
      row.requested_by !== user.claims.sub &&
      !this.dataIo.holds(user, 'dio.export.full.approve')
    ) {
      throw new NotFoundException({
        code: 'EXPORT_JOB_NOT_FOUND',
        message: 'Export job was not found.',
      });
    }

    return publicJob(row);
  }

  async list(
    user: AuthenticatedUserContext,
    query: { page: number; limit: number; status?: string },
  ): Promise<{
    items: PublicJob[];
    total: number;
    page: number;
    limit: number;
  }> {
    const approver = this.dataIo.holds(user, 'dio.export.full.approve');
    const build = () => {
      const q = this.db()('dio_export_jobs').withSchema(APP);

      if (!approver) void q.where({ requested_by: user.claims.sub });
      if (query.status) void q.where({ status: query.status });

      return q;
    };
    const [items, count] = await Promise.all([
      build()
        .select<ExportJobRow[]>('*')
        .orderBy('requested_at', 'desc')
        .limit(query.limit)
        .offset((query.page - 1) * query.limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return {
      items: items.map(publicJob),
      total: Number(count?.count ?? 0),
      page: query.page,
      limit: query.limit,
    };
  }

  async decide(
    id: string,
    approve: boolean,
    note: string | undefined,
    user: AuthenticatedUserContext,
    ip: string | null,
  ): Promise<PublicJob> {
    const job = await this.load(id);

    if (!this.dataIo.holds(user, 'dio.export.full.approve')) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'PERMISSION_DENIED',
        message: "Permission 'dio.export.full.approve' is required.",
        required_permission: 'dio.export.full.approve',
      });
    }

    if (job.requested_by === user.claims.sub) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'EXPORT_SELF_APPROVAL',
        message: 'You cannot approve your own export request.',
      });
    }

    if (job.status !== 'pending_approval') {
      throw new UnprocessableEntityException({
        code: 'EXPORT_JOB_NOT_PENDING',
        message: `The request is '${job.status}', not waiting for approval.`,
      });
    }

    const [row] = await this.db()('dio_export_jobs')
      .withSchema(APP)
      .where({ id, status: 'pending_approval' })
      .update({
        status: approve ? 'approved' : 'rejected',
        approved_by: user.claims.sub,
        approved_by_name: user.user.full_name,
        decided_at: new Date(),
        decision_note: note ?? null,
        expires_at: approve ? new Date(Date.now() + FULL_TTL_MS) : null,
      })
      .returning<ExportJobRow[]>('*');

    await this.audit.record({
      actorUserId: user.claims.sub,
      action: approve ? 'export.full_approved' : 'export.full_rejected',
      entityType: 'export_job',
      entityId: id,
      details: { requested_by: job.requested_by, note: note ?? null },
      ip,
    });

    return publicJob(row);
  }

  async cancel(id: string, user: AuthenticatedUserContext): Promise<PublicJob> {
    const job = await this.load(id);

    if (job.requested_by !== user.claims.sub) {
      throw new NotFoundException({
        code: 'EXPORT_JOB_NOT_FOUND',
        message: 'Export job was not found.',
      });
    }

    if (!['pending_approval', 'approved', 'queued'].includes(job.status)) {
      throw new UnprocessableEntityException({
        code: 'EXPORT_JOB_NOT_CANCELLABLE',
        message: `The job is '${job.status}'.`,
      });
    }

    const [row] = await this.db()('dio_export_jobs')
      .withSchema(APP)
      .where({ id })
      .update({ status: 'cancelled', finished_at: new Date() })
      .returning<ExportJobRow[]>('*');

    return publicJob(row);
  }

  /* ------------------------------ generate --------------------------- */

  private async generate(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    try {
      const job = await this.load(id);

      if (!['queued', 'approved'].includes(job.status)) return;

      await this.db()('dio_export_jobs')
        .withSchema(APP)
        .where({ id })
        .update({ status: 'running', started_at: new Date() });

      const parts: CollectedExport[] = [];

      for (const key of job.entity_keys) {
        parts.push(await this.exports.collectExport(key, job.filters, user));
      }

      const watermark = job.is_full_export
        ? `CONFIDENTIAL - full export ${id.slice(0, 8)} - requested by ${job.requested_by_name ?? ''}, approved by ${job.approved_by_name ?? ''} - ${new Date().toISOString()} - do not distribute`
        : null;
      const built = this.exports.buildCollected(
        parts,
        user,
        job.lang,
        job.format,
        {
          watermark,
          info: [['Job', id]],
        },
      );

      await mkdir(this.dir, { recursive: true, mode: 0o700 });

      const fileName = `export-${id.slice(0, 8)}-${new Date().toISOString().slice(0, 10)}.${job.format}`;
      const path = join(this.dir, `${randomUUID()}.${job.format}`);

      await writeFile(path, built.data, { mode: 0o600 });
      await this.db()('dio_export_jobs')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'completed',
          finished_at: new Date(),
          file_name: fileName,
          file_path: path,
          size_bytes: built.data.length,
          content_sha256: createHash('sha256').update(built.data).digest('hex'),
          row_count: built.rows,
          truncated: built.truncated,
          watermark,
        });
      await this.audit.record({
        actorUserId: user.claims.sub,
        action: 'export.job_completed',
        entityType: 'export_job',
        entityId: id,
        details: {
          entities: job.entity_keys,
          rows: built.rows,
          full: job.is_full_export,
        },
      });
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message.slice(0, 500)
          : 'Unexpected error.';

      await this.db()('dio_export_jobs').withSchema(APP).where({ id }).update({
        status: 'failed',
        finished_at: new Date(),
        error_code: 'EXPORT_FAILED',
        error_message: message,
      });
    }
  }

  /* ------------------------------ download --------------------------- */

  async download(
    id: string,
    user: AuthenticatedUserContext,
    ip: string | null,
  ): Promise<JobDownload> {
    let job = await this.load(id);

    if (job.requested_by !== user.claims.sub) {
      throw new NotFoundException({
        code: 'EXPORT_JOB_NOT_FOUND',
        message: 'Export job was not found.',
      });
    }

    /* an approved full export is made now, with the requester's current permissions */
    if (job.status === 'approved') {
      await this.generate(id, user);
      job = await this.load(id);
    }

    if (job.status !== 'completed' || !job.file_path) {
      throw new UnprocessableEntityException({
        code: 'EXPORT_NOT_READY',
        message: `The export is '${job.status}'.`,
        error_message: job.error_message,
      });
    }

    if (job.download_count >= job.max_downloads) {
      throw new UnprocessableEntityException({
        code: 'EXPORT_DOWNLOAD_LIMIT',
        message: 'This export reached its download limit; request it again.',
      });
    }

    let size: number;

    try {
      size = (await stat(job.file_path)).size;
    } catch {
      throw new UnprocessableEntityException({
        code: 'EXPORT_FILE_MISSING',
        message: 'The export file is no longer on the server.',
      });
    }

    await this.db()('dio_export_jobs')
      .withSchema(APP)
      .where({ id })
      .increment('download_count', 1);
    await this.audit.record({
      actorUserId: user.claims.sub,
      action: 'export.job_downloaded',
      entityType: 'export_job',
      entityId: id,
      details: { full: job.is_full_export, n: job.download_count + 1 },
      ip,
    });

    if (job.is_full_export && job.download_count + 1 >= job.max_downloads) {
      /* single-use: the file is removed right after it is sent */
      const path = job.file_path;

      setTimeout(() => {
        void unlink(path).catch(() => undefined);
      }, 60000).unref();
    }

    return {
      filename: job.file_name ?? `export.${job.format}`,
      contentType: job.format === 'csv' ? CSV_CONTENT_TYPE : XLSX_CONTENT_TYPE,
      stream: createReadStream(job.file_path),
      size,
      sha256: job.content_sha256 ?? '',
    };
  }
}
