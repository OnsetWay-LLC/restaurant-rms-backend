import type { Type } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

export interface ImportColumn {
  name: string;
  required: boolean;
  description: string;
  description_ar: string;
  example: string;
}

export interface ImportContext {
  user: AuthenticatedUserContext;
  db: Knex;
  get<T>(token: Type<T>): T;
  /* per-run cache for code -> id lookups */
  cache: Map<string, Map<string, string>>;
}

export interface PreparedRow {
  /* the DTO fields (ids already resolved) */
  input: Record<string, unknown>;
  /* problems found while reading the row (unknown code, bad boolean ...) */
  errors: ImportRowIssue[];
  /* same value twice in one file -> second one is an error */
  uniqueKey?: string;
}

export interface ImportRowIssue {
  column: string | null;
  message: string;
}

export interface ImporterDef {
  key: string;
  title: string;
  title_ar: string;
  module: string;
  /* the create permission of the target */
  permission: string;
  /* 'tenant' permissions are checked at restaurant level (as the create route does) */
  permissionScope: 'tenant' | 'any';
  columns: ImportColumn[];
  /* class-validator DTO that the create method of the module expects */
  dto: Type<object>;
  prepare(
    row: Record<string, string>,
    ctx: ImportContext,
  ): Promise<PreparedRow>;
  create(dto: object, ctx: ImportContext): Promise<string | null>;
}

export interface ImportRowError {
  row: number;
  column: string | null;
  message: string;
}

export interface ImportReport {
  key: string;
  file_name: string;
  total_rows: number;
  valid_rows: number;
  invalid_rows: number;
  ignored_columns: string[];
  errors: ImportRowError[];
  /* first rows as they would be sent to the module */
  preview: Record<string, unknown>[];
}

export interface ImportCommitRow {
  row: number;
  status: 'created' | 'failed' | 'skipped';
  id: string | null;
  code: string | null;
  message: string | null;
}

export interface ImportCommitReport extends ImportReport {
  created: number;
  failed: number;
  skipped: number;
  results: ImportCommitRow[];
}

export interface UploadedImportFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}
