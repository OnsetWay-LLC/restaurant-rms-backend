export type BackupKind = 'manual' | 'scheduled' | 'pre_restore';
export type BackupStatus = 'running' | 'completed' | 'failed';

export interface BackupRow {
  id: string;
  kind: BackupKind;
  status: BackupStatus;
  file_name: string;
  size_bytes: string | null;
  sha256: string | null;
  db_schema: string;
  tool_version: string | null;
  error_message: string | null;
  note: string | null;
  created_by: string | null;
  created_at: Date;
  finished_at: Date | null;
  restored_at: Date | null;
  restored_by: string | null;
  encrypted: boolean;
  key_id: string | null;
}

export interface BackupView {
  id: string;
  kind: BackupKind;
  status: BackupStatus;
  file_name: string;
  size_bytes: number | null;
  sha256: string | null;
  db_schema: string;
  tool_version: string | null;
  error_message: string | null;
  note: string | null;
  created_by: string | null;
  created_at: Date;
  finished_at: Date | null;
  restored_at: Date | null;
  restored_by: string | null;
  encrypted: boolean;
  key_id: string | null;
  /* the file is still on the server disk */
  file_exists: boolean;
}

export interface BackupSettingsRow {
  id: number;
  backup_enabled: boolean;
  backup_hour: number;
  retention_days: number;
  last_auto_backup_at: Date | null;
  backup_encrypt: boolean;
  restore_requires_approval: boolean;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface DbConnectionInfo {
  host: string;
  port: string;
  database: string;
  user: string;
  password: string;
  schema: string;
}

export interface ToolResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface RestoreResult {
  restored: true;
  backup_id: string;
  pre_restore_backup_id: string;
  restored_at: string;
  warnings: string[];
}
