import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, mkdir, stat, unlink } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { PasswordService } from '../../../auth/services/password.service';
import { DatabaseService } from '../../../database/database.service';
import { SysAuditService } from '../audit/sys-audit.service';
import type {
  CreateBackupDto,
  ListBackupsQueryDto,
  RestoreBackupDto,
  UpdateBackupSettingsDto,
} from '../dto/system-tools.dto';

import {
  decryptFile,
  encryptFile,
  KEY_ID_PATTERN,
  parseKey,
} from './backup-crypto';
import { RestoreApprovalService } from './restore-approval.service';
import type {
  BackupKind,
  BackupRow,
  BackupSettingsRow,
  BackupView,
  DbConnectionInfo,
  RestoreResult,
  ToolResult,
} from './backup.types';

const APP = 'app';
/* W5: the unified audit trail, report registry and restore requests also survive a restore */
const SYS_TABLES = [
  'sys_backups',
  'sys_settings',
  'sys_audit_events',
  'sys_restore_requests',
  'aud_events',
  'aud_settings',
  'rpt_issued_reports',
  'rpt_serial_counters',
];

function sha256File(path: string): Promise<string> {
  return new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);

    stream.on('data', (chunk: string | Buffer) => {
      hash.update(chunk);
    });
    stream.on('error', rejectHash);
    stream.on('end', () => {
      resolveHash(hash.digest('hex'));
    });
  });
}

function two(n: number): string {
  return String(n).padStart(2, '0');
}

/*
 * One-click backup / restore of the restaurant data (schema `app`) with
 * pg_dump / pg_restore started as child processes (argument arrays, never
 * a shell). The connection comes from the same DB_* variables as the
 * application (BACKUP_DB_USER / BACKUP_DB_PASSWORD may point to a
 * privileged role, needed for --clean on restore). The password goes to
 * the tool through PGPASSWORD only; it is never logged or stored.
 */
@Injectable()
export class BackupService {
  private readonly logger = new Logger(BackupService.name);
  private busy = false;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly config: ConfigService,
    private readonly audit: SysAuditService,
    private readonly passwords: PasswordService,
    private readonly approvals: RestoreApprovalService,
  ) {}

  /* ---------------------------- encryption --------------------------- */

  private currentKeyId(): string {
    const id = this.config.get<string>('BACKUP_ENCRYPTION_KEY_ID') ?? 'k1';

    return KEY_ID_PATTERN.test(id) ? id : 'k1';
  }

  /* key of a given id: the current key, or BACKUP_ENCRYPTION_KEY_<ID> for an old one */
  private keyFor(keyId: string): Buffer | null {
    if (keyId === this.currentKeyId()) {
      return parseKey(this.config.get<string>('BACKUP_ENCRYPTION_KEY'));
    }

    return parseKey(
      this.config.get<string>(
        `BACKUP_ENCRYPTION_KEY_${keyId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`,
      ),
    );
  }

  private requireKey(keyId: string, restoring: boolean): Buffer {
    const key = this.keyFor(keyId);

    if (!key) {
      throw new UnprocessableEntityException({
        code: restoring
          ? 'RESTORE_KEY_MISSING'
          : 'BACKUP_ENCRYPTION_KEY_MISSING',
        message: restoring
          ? `The key '${keyId}' that encrypted this backup is not configured on the server.`
          : 'Encryption needs BACKUP_ENCRYPTION_KEY (64 hex characters or 32 bytes in base64) in the server environment.',
      });
    }

    return key;
  }

  /* ----------------------------- config ------------------------------ */

  backupDir(): string {
    return resolve(
      process.cwd(),
      this.config.get<string>('BACKUP_DIR') ?? './backups',
    );
  }

  private timeoutMs(): number {
    const minutes = Number(
      this.config.get<string>('BACKUP_TIMEOUT_MINUTES') ?? '30',
    );

    return (Number.isFinite(minutes) && minutes > 0 ? minutes : 30) * 60000;
  }

  private connection(): DbConnectionInfo {
    return {
      host: this.config.getOrThrow<string>('DB_HOST'),
      port: this.config.getOrThrow<string>('DB_PORT'),
      database: this.config.getOrThrow<string>('DB_NAME'),
      user:
        this.config.get<string>('BACKUP_DB_USER') ??
        this.config.getOrThrow<string>('DB_USER'),
      password:
        this.config.get<string>('BACKUP_DB_PASSWORD') ??
        this.config.getOrThrow<string>('DB_PASSWORD'),
      schema: this.config.getOrThrow<string>('DB_SCHEMA'),
    };
  }

  private binary(name: 'pg_dump' | 'pg_restore'): string {
    const dir = this.config.get<string>('PG_BIN_DIR');
    const exe = process.platform === 'win32' ? `${name}.exe` : name;

    return dir ? join(dir, exe) : exe;
  }

  private toolEnv(password?: string, lockTimeout = false): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      HOME: process.env.HOME,
      LANG: process.env.LANG,
      PGCONNECT_TIMEOUT: '15',
    };

    if (password !== undefined) {
      env.PGPASSWORD = password;
    }

    if (lockTimeout) {
      env.PGOPTIONS = '-c lock_timeout=30000';
    }

    return env;
  }

  private run(
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ): Promise<ToolResult> {
    return new Promise<ToolResult>((resolveRun, rejectRun) => {
      const child = spawn(command, args, {
        env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, this.timeoutMs());

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < 4000) {
          stdout += chunk.toString('utf8');
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 8000) {
          stderr += chunk.toString('utf8');
        }
      });
      child.on('error', (error: Error) => {
        clearTimeout(timer);
        rejectRun(error);
      });
      child.on('close', (code: number | null) => {
        clearTimeout(timer);
        resolveRun({ code, stdout, stderr, timedOut });
      });
    });
  }

  private toolMissing(name: string): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'BACKUP_TOOL_MISSING',
      message: `${name} was not found on the server. Install the PostgreSQL client tools (same major version as the database) or set PG_BIN_DIR to their folder.`,
    });
  }

  private async toolVersion(name: 'pg_dump' | 'pg_restore'): Promise<string> {
    let result: ToolResult;

    try {
      result = await this.run(this.binary(name), ['--version'], this.toolEnv());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw this.toolMissing(name);
      }

      throw error;
    }

    if (result.code !== 0) {
      throw this.toolMissing(name);
    }

    return result.stdout.trim().slice(0, 100);
  }

  /* one backup or restore at a time */
  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.busy) {
      throw new ConflictException({
        code: 'BACKUP_BUSY',
        message:
          'Another backup or restore is running. Try again when it ends.',
      });
    }

    this.busy = true;

    try {
      return await work();
    } finally {
      this.busy = false;
    }
  }

  private async ensureDir(): Promise<string> {
    const dir = this.backupDir();

    await mkdir(dir, { recursive: true, mode: 0o700 });

    return dir;
  }

  /* the file of a row, always inside the backup folder */
  private pathOf(fileName: string): string {
    return join(this.backupDir(), basename(fileName));
  }

  private async exists(path: string): Promise<boolean> {
    try {
      await access(path);

      return true;
    } catch {
      return false;
    }
  }

  private async toView(row: BackupRow): Promise<BackupView> {
    return {
      ...row,
      size_bytes: row.size_bytes === null ? null : Number(row.size_bytes),
      file_exists:
        row.status === 'completed' &&
        (await this.exists(this.pathOf(row.file_name))),
    };
  }

  private db() {
    return this.databaseService.getConnection();
  }

  private async findRow(id: string): Promise<BackupRow> {
    const row = await this.db()('sys_backups')
      .withSchema(APP)
      .where({ id })
      .select<BackupRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'BACKUP_NOT_FOUND',
        message: 'Backup was not found.',
      });
    }

    return row;
  }

  /* ------------------------------ create ----------------------------- */

  create(
    dto: CreateBackupDto,
    userId: string,
    ip: string | null,
  ): Promise<BackupView> {
    return this.exclusive(() =>
      this.doCreate('manual', userId, dto.note ?? null, ip, dto.encrypt),
    );
  }

  /* used by the nightly job */
  createScheduled(): Promise<BackupView> {
    return this.exclusive(() =>
      this.doCreate('scheduled', null, 'nightly', null),
    );
  }

  private async doCreate(
    kind: BackupKind,
    userId: string | null,
    note: string | null,
    ip: string | null,
    encryptRequested?: boolean,
  ): Promise<BackupView> {
    const encrypt =
      encryptRequested ?? (await this.getSettings()).backup_encrypt;
    const keyId = this.currentKeyId();
    const key = encrypt ? this.requireKey(keyId, false) : null;
    const conn = this.connection();
    const version = await this.toolVersion('pg_dump');
    const dir = await this.ensureDir();
    const id = randomUUID();
    const now = new Date();
    const stamp = `${now.getUTCFullYear()}${two(now.getUTCMonth() + 1)}${two(now.getUTCDate())}-${two(now.getUTCHours())}${two(now.getUTCMinutes())}${two(now.getUTCSeconds())}`;
    const fileName = `rms-${stamp}-${id.slice(0, 8)}.dump${encrypt ? '.enc' : ''}`;
    const filePath = join(dir, fileName);
    /* an encrypted backup is dumped to a temporary plain file first */
    const dumpPath = encrypt ? join(dir, `${id}.plain.tmp`) : filePath;

    await this.db()('sys_backups')
      .withSchema(APP)
      .insert({
        id,
        kind,
        status: 'running',
        file_name: fileName,
        db_schema: conn.schema,
        tool_version: version,
        note,
        created_by: userId,
        encrypted: encrypt,
        key_id: encrypt ? keyId : null,
      });

    const args = [
      `--host=${conn.host}`,
      `--port=${conn.port}`,
      `--username=${conn.user}`,
      `--dbname=${conn.database}`,
      `--schema=${conn.schema}`,
      '--format=custom',
      '--compress=6',
      '--no-owner',
      ...SYS_TABLES.map((table) => `--exclude-table=${conn.schema}.${table}`),
      `--file=${dumpPath}`,
    ];

    let result: ToolResult;

    try {
      result = await this.run(
        this.binary('pg_dump'),
        args,
        this.toolEnv(conn.password),
      );
    } catch (error) {
      await this.removeFile(dumpPath);
      await this.markFailed(
        id,
        filePath,
        error instanceof Error ? error.message : 'pg_dump could not start',
      );

      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw this.toolMissing('pg_dump');
      }

      throw error;
    }

    if (result.code !== 0) {
      const reason = result.timedOut
        ? 'pg_dump timed out.'
        : result.stderr.trim().slice(0, 600) ||
          `pg_dump exited with code ${String(result.code)}.`;

      await this.removeFile(dumpPath);
      await this.markFailed(id, filePath, reason);
      await this.audit.record({
        actorUserId: userId,
        action: 'backup.failed',
        entityType: 'backup',
        entityId: id,
        details: { kind, reason },
        ip,
      });

      throw new UnprocessableEntityException({
        code: 'BACKUP_FAILED',
        message: reason,
        backup_id: id,
      });
    }

    if (key) {
      try {
        await encryptFile(dumpPath, filePath, key);
      } catch (error) {
        await this.removeFile(dumpPath);
        await this.markFailed(
          id,
          filePath,
          `encryption failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        );

        throw new UnprocessableEntityException({
          code: 'BACKUP_ENCRYPTION_FAILED',
          message: 'The backup could not be encrypted.',
          backup_id: id,
        });
      }

      await this.removeFile(dumpPath);
    }

    const size = (await stat(filePath)).size;
    const sha256 = await sha256File(filePath);

    await this.db()('sys_backups').withSchema(APP).where({ id }).update({
      status: 'completed',
      size_bytes: size,
      sha256,
      finished_at: this.db().fn.now(),
    });

    await this.audit.record({
      actorUserId: userId,
      action: 'backup.created',
      entityType: 'backup',
      entityId: id,
      details: {
        kind,
        file: fileName,
        size_bytes: size,
        sha256,
        encrypted: encrypt,
        key_id: encrypt ? keyId : null,
      },
      ip,
    });

    return this.toView(await this.findRow(id));
  }

  private async markFailed(
    id: string,
    filePath: string,
    reason: string,
  ): Promise<void> {
    await this.removeFile(filePath);
    await this.db()('sys_backups')
      .withSchema(APP)
      .where({ id })
      .update({
        status: 'failed',
        error_message: reason.slice(0, 1000),
        finished_at: this.db().fn.now(),
      });
  }

  private async removeFile(path: string): Promise<void> {
    try {
      await unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn(`Could not delete ${basename(path)}`);
      }
    }
  }

  /* ------------------------------ read ------------------------------- */

  async list(query: ListBackupsQueryDto): Promise<{
    items: BackupView[];
    total: number;
    page: number;
    limit: number;
  }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const build = () => {
      const q = this.db()('sys_backups').withSchema(APP);

      if (query.kind) {
        void q.where('kind', query.kind);
      }

      if (query.status) {
        void q.where('status', query.status);
      }

      return q;
    };

    const [rows, count] = await Promise.all([
      build()
        .select<BackupRow[]>('*')
        .orderBy('created_at', 'desc')
        .limit(limit)
        .offset((page - 1) * limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return {
      items: await Promise.all(rows.map((row) => this.toView(row))),
      total: Number(count?.count ?? 0),
      page,
      limit,
    };
  }

  async get(id: string): Promise<BackupView> {
    return this.toView(await this.findRow(id));
  }

  /* ---------------------------- download ----------------------------- */

  async openDownload(
    id: string,
    userId: string,
    ip: string | null,
  ): Promise<{
    filename: string;
    path: string;
    size: number;
    sha256: string | null;
  }> {
    const row = await this.findRow(id);
    const path = this.pathOf(row.file_name);

    if (row.status !== 'completed' || !(await this.exists(path))) {
      throw new NotFoundException({
        code: 'BACKUP_FILE_MISSING',
        message: 'The backup file is not available on the server.',
      });
    }

    await this.audit.record({
      actorUserId: userId,
      action: 'backup.downloaded',
      entityType: 'backup',
      entityId: id,
      details: { file: row.file_name },
      ip,
    });

    return {
      filename: row.file_name,
      path,
      size: (await stat(path)).size,
      sha256: row.sha256,
    };
  }

  /* ------------------------------ delete ----------------------------- */

  remove(
    id: string,
    userId: string,
    ip: string | null,
  ): Promise<{ deleted: true }> {
    return this.exclusive(async () => {
      const row = await this.findRow(id);

      if (row.status === 'running') {
        throw new ConflictException({
          code: 'BACKUP_RUNNING',
          message: 'This backup is still running.',
        });
      }

      await this.removeFile(this.pathOf(row.file_name));
      await this.db()('sys_backups').withSchema(APP).where({ id }).delete();
      await this.audit.record({
        actorUserId: userId,
        action: 'backup.deleted',
        entityType: 'backup',
        entityId: id,
        details: { file: row.file_name },
        ip,
      });

      return { deleted: true as const };
    });
  }

  /* ------------------------------ restore ---------------------------- */

  restore(
    id: string,
    dto: RestoreBackupDto,
    user: AuthenticatedUserContext,
    ip: string | null,
  ): Promise<RestoreResult> {
    return this.exclusive(async () => {
      const userId = user.claims.sub;

      if (dto.confirm_phrase !== 'RESTORE') {
        throw new UnprocessableEntityException({
          code: 'RESTORE_CONFIRMATION_INVALID',
          message: "confirm_phrase must be exactly 'RESTORE'.",
        });
      }

      const hash = user.user.password_hash;
      const passwordOk =
        hash !== null && (await this.passwords.verify(hash, dto.password));

      if (!passwordOk) {
        await this.audit.record({
          actorUserId: userId,
          action: 'backup.restore_denied',
          entityType: 'backup',
          entityId: id,
          details: { reason: 'password' },
          ip,
        });

        throw new UnprocessableEntityException({
          code: 'RESTORE_PASSWORD_INVALID',
          message: 'The password is not correct.',
        });
      }

      const row = await this.findRow(id);
      const conn = this.connection();
      const path = this.pathOf(row.file_name);

      /* W5 (FR-DIO-011): second-person approval, when switched on */
      const requireApproval = (await this.getSettings())
        .restore_requires_approval;

      if (requireApproval) {
        try {
          await this.approvals.assertUsable(dto.approval_request_id, id);
        } catch (error) {
          await this.audit.record({
            actorUserId: userId,
            action: 'backup.restore_denied',
            entityType: 'backup',
            entityId: id,
            details: { reason: 'approval' },
            ip,
          });

          throw error;
        }
      }

      if (this.config.get<string>('ALLOW_RESTORE') !== 'true') {
        throw new UnprocessableEntityException({
          code: 'RESTORE_DISABLED',
          message:
            'Restore is switched off on this server because it overwrites all current data.',
          instructions: [
            'Choose a quiet time (no cashiers or staff using the system).',
            'Set ALLOW_RESTORE=true in the server environment and restart the API.',
            'Call this endpoint again; an automatic pre-restore backup is taken first.',
            'Set ALLOW_RESTORE back to false (or remove it) and restart the API.',
            `Manual alternative: pg_restore --clean --if-exists --no-owner --single-transaction --exit-on-error --schema=${conn.schema} --dbname=<database> "${row.file_name}"`,
          ],
        });
      }

      if (row.status !== 'completed' || !(await this.exists(path))) {
        throw new NotFoundException({
          code: 'BACKUP_FILE_MISSING',
          message: 'The backup file is not available on the server.',
        });
      }

      if (row.sha256 && (await sha256File(path)) !== row.sha256) {
        throw new UnprocessableEntityException({
          code: 'BACKUP_FILE_CORRUPT',
          message:
            'The backup file does not match its recorded checksum; it was changed or damaged.',
        });
      }

      await this.toolVersion('pg_restore');

      /* an encrypted backup needs its key before anything is touched */
      const restoreKey = row.encrypted
        ? this.requireKey(row.key_id ?? this.currentKeyId(), true)
        : null;

      /* consume the approval: one approval, one restore */
      if (requireApproval && dto.approval_request_id) {
        await this.approvals.markExecuted(dto.approval_request_id);
      }

      /* safety net: the data as it is right now */
      const safety = await this.doCreate(
        'pre_restore',
        userId,
        `before restoring ${row.file_name}`,
        ip,
      );

      await this.audit.record({
        actorUserId: userId,
        action: 'backup.restore_started',
        entityType: 'backup',
        entityId: id,
        details: { file: row.file_name, pre_restore_backup_id: safety.id },
        ip,
      });

      let result: ToolResult;
      let restorePath = path;

      if (restoreKey) {
        restorePath = join(this.backupDir(), `${randomUUID()}.restore.tmp`);

        try {
          await decryptFile(path, restorePath, restoreKey);
        } catch (error) {
          await this.removeFile(restorePath);
          await this.audit.record({
            actorUserId: userId,
            action: 'backup.restore_failed',
            entityType: 'backup',
            entityId: id,
            details: { reason: 'decrypt', pre_restore_backup_id: safety.id },
            ip,
          });

          throw new UnprocessableEntityException({
            code: 'RESTORE_DECRYPT_FAILED',
            message: `The backup could not be decrypted (${error instanceof Error ? error.message : 'unknown error'}). The data was not changed.`,
            pre_restore_backup_id: safety.id,
          });
        }
      }

      try {
        result = await this.run(
          this.binary('pg_restore'),
          [
            `--host=${conn.host}`,
            `--port=${conn.port}`,
            `--username=${conn.user}`,
            `--dbname=${conn.database}`,
            `--schema=${conn.schema}`,
            '--clean',
            '--if-exists',
            '--no-owner',
            '--single-transaction',
            '--exit-on-error',
            restorePath,
          ],
          this.toolEnv(conn.password, true),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw this.toolMissing('pg_restore');
        }

        throw error;
      } finally {
        if (restoreKey) {
          await this.removeFile(restorePath);
        }
      }

      if (result.code !== 0) {
        const reason = result.timedOut
          ? 'pg_restore timed out.'
          : result.stderr.trim().slice(0, 600) ||
            `pg_restore exited with code ${String(result.code)}.`;

        await this.audit.record({
          actorUserId: userId,
          action: 'backup.restore_failed',
          entityType: 'backup',
          entityId: id,
          details: { reason, pre_restore_backup_id: safety.id },
          ip,
        });

        throw new UnprocessableEntityException({
          code: 'RESTORE_FAILED',
          message: `${reason} The restore ran in one transaction, so the data was not changed.`,
          pre_restore_backup_id: safety.id,
        });
      }

      const restoredAt = new Date();

      await this.db()('sys_backups')
        .withSchema(APP)
        .where({ id })
        .update({ restored_at: restoredAt, restored_by: userId });
      await this.audit.record({
        actorUserId: userId,
        action: 'backup.restored',
        entityType: 'backup',
        entityId: id,
        details: { file: row.file_name, pre_restore_backup_id: safety.id },
        ip,
      });

      return {
        restored: true as const,
        backup_id: id,
        pre_restore_backup_id: safety.id,
        restored_at: restoredAt.toISOString(),
        warnings: result.stderr
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== '')
          .slice(0, 20),
      };
    });
  }

  /* ----------------------------- settings ---------------------------- */

  async getSettings(): Promise<BackupSettingsRow> {
    const row = await this.db()('sys_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<BackupSettingsRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'SYS_SETTINGS_MISSING',
        message: 'System settings row is missing (run the migration).',
      });
    }

    return row;
  }

  async updateSettings(
    dto: UpdateBackupSettingsDto,
    userId: string,
    ip: string | null,
  ): Promise<BackupSettingsRow> {
    const before = await this.getSettings();
    const patch: Record<string, unknown> = {};

    if (dto.backup_enabled !== undefined)
      patch.backup_enabled = dto.backup_enabled;
    if (dto.backup_hour !== undefined) patch.backup_hour = dto.backup_hour;
    if (dto.retention_days !== undefined)
      patch.retention_days = dto.retention_days;
    if (dto.backup_encrypt !== undefined)
      patch.backup_encrypt = dto.backup_encrypt;
    if (dto.restore_requires_approval !== undefined) {
      patch.restore_requires_approval = dto.restore_requires_approval;
    }

    if (patch.backup_encrypt === true) {
      this.requireKey(this.currentKeyId(), false);
    }

    if (Object.keys(patch).length > 0) {
      await this.db()('sys_settings')
        .withSchema(APP)
        .where({ id: 1 })
        .update({
          ...patch,
          updated_at: this.db().fn.now(),
          updated_by: userId,
        });
      await this.audit.record({
        actorUserId: userId,
        action: 'backup.settings_changed',
        entityType: 'sys_settings',
        entityId: '1',
        details: {
          before: {
            backup_enabled: before.backup_enabled,
            backup_hour: before.backup_hour,
            retention_days: before.retention_days,
            backup_encrypt: before.backup_encrypt,
            restore_requires_approval: before.restore_requires_approval,
          },
          after: patch,
        },
        ip,
      });
    }

    return this.getSettings();
  }
}
