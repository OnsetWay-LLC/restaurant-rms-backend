import type { Type } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import type { XlsxColumnType } from '../common/xlsx-writer';
import type { Row } from '../common/rows';

export type ExportFormat = 'xlsx' | 'csv';

export type ExportLookup = 'branch' | 'warehouse' | 'uom';

export interface ExportColumn {
  /* key inside the row ("a.b" allowed) */
  key: string;
  header: string;
  header_ar: string;
  type?: XlsxColumnType | 'boolean';
  width?: number;
  /* replace an id by a readable label ("CODE - name", unit code) */
  lookup?: ExportLookup;
}

export interface ExportSheet {
  name: string;
  name_ar?: string;
  columns: ExportColumn[];
  rows: Row[];
}

export interface ExportResult {
  sheets: ExportSheet[];
  /* the row cap was hit: the file is partial */
  truncated?: boolean;
}

export interface PageQuery {
  page?: number;
  limit?: number;
}

export interface PagedRows {
  rows: Row[];
  truncated: boolean;
}

export interface ExportContext {
  user: AuthenticatedUserContext;
  /* branch scope of the exporter's permission (same rule as the list) */
  scope: DataScope;
  /* a service that lives in another module (no change to that module) */
  get<T>(token: Type<T>): T;
  /* validate the filters with the DTO of the list endpoint */
  query<Q extends object>(
    dto: Type<Q>,
    raw: Record<string, string>,
    overrides?: Record<string, unknown>,
  ): Promise<Q>;
  /* walk every page of a list endpoint (capped by EXPORT_MAX_ROWS) */
  pages<Q extends PageQuery>(
    dto: Type<Q>,
    raw: Record<string, string>,
    limit: number,
    fetch: (query: Q) => Promise<unknown>,
  ): Promise<PagedRows>;
}

export interface ExportFilterDoc {
  name: string;
  type: 'string' | 'uuid' | 'date' | 'boolean' | 'number' | 'enum';
  description: string;
  required?: boolean;
}

export interface ExporterDef {
  key: string;
  title: string;
  title_ar: string;
  module: string;
  /* the view permission of the list/report this export mirrors */
  permission: string;
  filters: ExportFilterDoc[];
  load(
    filters: Record<string, string>,
    ctx: ExportContext,
  ): Promise<ExportResult>;
}
