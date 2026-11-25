import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import type { Knex } from 'knex';

import type { BranchExportFormat } from './branch-export.dto';
import {
  REDACTION_PREFIX,
  archivedFilters,
  copyTextLine,
  csvDataLine,
  dateColumnOf,
  isSecretColumn,
  lateForeignKeys,
  loadOrder,
  planExport,
  qi,
  qlit,
} from './branch-export.plan';
import type {
  ColumnMeta,
  ExportPlan,
  FkMeta,
  MemberPlan,
  SchemaMeta,
  TableMeta,
} from './branch-export.plan';
import { XlsxStreamWriter } from './xlsx-stream-writer';
import type { XlsxCellKind, XlsxStreamColumn } from './xlsx-stream-writer';
import { ZipFileWriter } from './zip-file-writer';

const APP = 'app';
const FETCH_SIZE = 2000;
const MAX_REFERENCE_PASSES = 30;

export interface BranchInfo {
  id: string;
  code: string;
  name: string;
  is_head_office: boolean;
  status: string;
}

export interface RunOptions {
  db: Knex;
  branch: BranchInfo;
  formats: BranchExportFormat[];
  includeArchived: boolean;
  includeReference: boolean;
  dateFrom: string | null;
  dateTo: string | null;
  dir: string;
  fileStem: string;
  extraExcluded: readonly string[];
  titlesAr: ReadonlyMap<string, string>;
  appVersion: string | null;
  exportedAt: Date;
  onProgress: (progress: ExportProgress) => Promise<void>;
}

export interface ExportProgress {
  phase: 'schema' | 'keys' | 'references' | 'tables' | 'packing';
  table: string | null;
  done: number;
  total: number;
  rows: number;
}

export interface ExportedFile {
  format: BranchExportFormat;
  file_name: string;
  path: string;
  size_bytes: number;
  sha256: string;
}

export interface ManifestTable {
  table: string;
  group: 'branch' | 'reference';
  title_ar: string | null;
  rows: number;
  columns: string[];
  redacted_columns: string[];
  dat_file: string | null;
  dat_sha256: string | null;
  csv_file: string | null;
  csv_sha256: string | null;
}

export interface BranchExportManifest {
  format_version: 1;
  kind: 'onsetway-branch-export';
  schema: string;
  app_version: string | null;
  last_migration: string | null;
  exported_at: string;
  snapshot: string;
  branch: BranchInfo;
  options: {
    formats: BranchExportFormat[];
    include_archived: boolean;
    include_reference_rows: boolean;
    date_from: string | null;
    date_to: string | null;
  };
  totals: {
    tables: number;
    rows: number;
    reference_tables: number;
    reference_rows: number;
  };
  tables: ManifestTable[];
  empty_tables: string[];
  excluded_tables: string[];
  load_order: string[];
  late_foreign_keys: {
    table: string;
    constraint: string;
    references: string;
  }[];
  checksum: { algorithm: 'sha256'; over: string; value: string };
}

export interface RunResult {
  files: ExportedFile[];
  manifest: BranchExportManifest;
  tableCount: number;
  rowCount: number;
  referenceRowCount: number;
  warnings: string[];
}

interface ColumnRow {
  table_name: string;
  column_name: string;
  udt_name: string;
  is_nullable: string;
  character_maximum_length: number | null;
  column_default: string | null;
  is_generated: string;
  is_identity: string;
  identity_generation: string | null;
}

interface PkRow {
  table_name: string;
  cols: string[];
}

interface FkRow {
  name: string;
  child: string;
  parent: string;
  child_cols: string[];
  parent_cols: string[];
  deferrable: boolean;
}

interface ExportColumn {
  meta: ColumnMeta;
  expr: string;
  kind: XlsxCellKind;
  redacted: boolean;
}

interface Dataset {
  table: string;
  group: 'branch' | 'reference';
  from: string;
  order: string[];
}

const NUMBER_TYPES = new Set([
  'int2',
  'int4',
  'int8',
  'float4',
  'float8',
  'numeric',
  'oid',
]);

function kindOf(udt: string): XlsxCellKind {
  if (NUMBER_TYPES.has(udt)) {
    return 'number';
  }

  return udt === 'bool' ? 'boolean' : 'text';
}

export async function loadSchemaMeta(
  trx: Knex.Transaction,
): Promise<SchemaMeta> {
  const columns = await trx.raw<{ rows: ColumnRow[] }>(
    `SELECT c.table_name::text AS table_name, c.column_name::text AS column_name, c.udt_name::text AS udt_name,
            c.is_nullable::text AS is_nullable, c.character_maximum_length, c.column_default::text AS column_default,
            c.is_generated::text AS is_generated, c.is_identity::text AS is_identity,
            c.identity_generation::text AS identity_generation
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = '${APP}'
      ORDER BY c.table_name, c.ordinal_position`,
  );
  const pks = await trx.raw<{ rows: PkRow[] }>(
    `SELECT cl.relname::text AS table_name, array_agg(a.attname::text ORDER BY k.ord)::text[] AS cols
       FROM pg_index i
       JOIN pg_class cl ON cl.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = cl.relnamespace
       CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
       JOIN pg_attribute a ON a.attrelid = cl.oid AND a.attnum = k.attnum
      WHERE i.indisprimary AND n.nspname = '${APP}'
      GROUP BY cl.relname`,
  );
  const fks = await trx.raw<{ rows: FkRow[] }>(
    `SELECT c.conname::text AS name, cl.relname::text AS child, pl.relname::text AS parent,
            (SELECT array_agg(a.attname::text ORDER BY k.ord)
               FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum)::text[] AS child_cols,
            (SELECT array_agg(a.attname::text ORDER BY k.ord)
               FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum)::text[] AS parent_cols,
            c.condeferrable AS deferrable
       FROM pg_constraint c
       JOIN pg_class cl ON cl.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = cl.relnamespace
       JOIN pg_class pl ON pl.oid = c.confrelid
       JOIN pg_namespace pn ON pn.oid = pl.relnamespace
      WHERE c.contype = 'f' AND n.nspname = '${APP}' AND pn.nspname = '${APP}'
      ORDER BY cl.relname, c.conname`,
  );

  const pkOf = new Map<string, string[]>(
    pks.rows.map((r: PkRow) => [r.table_name, r.cols]),
  );
  const tables = new Map<string, TableMeta>();

  for (const row of columns.rows) {
    let table = tables.get(row.table_name);

    if (!table) {
      table = {
        name: row.table_name,
        columns: [],
        pk: pkOf.get(row.table_name) ?? [],
      };
      tables.set(row.table_name, table);
    }

    table.columns.push({
      name: row.column_name,
      udt: row.udt_name,
      nullable: row.is_nullable === 'YES',
      charMax: row.character_maximum_length,
      generated:
        row.is_generated === 'ALWAYS' ||
        (row.is_identity === 'YES' && row.identity_generation === 'ALWAYS'),
      serial:
        row.column_default !== null &&
        row.column_default.startsWith('nextval('),
    });
  }

  const fkList: FkMeta[] = fks.rows.map((r: FkRow) => ({
    name: r.name,
    child: r.child,
    parent: r.parent,
    childCols: r.child_cols,
    parentCols: r.parent_cols,
    deferrable: r.deferrable,
  }));

  return {
    tables,
    fks: fkList.filter((fk) => tables.has(fk.child) && tables.has(fk.parent)),
  };
}

function exportColumns(table: TableMeta): ExportColumn[] {
  const out: ExportColumn[] = [];

  for (const meta of table.columns) {
    if (meta.generated) {
      continue;
    }

    const redacted = isSecretColumn(meta);
    let expr: string;

    if (!redacted) {
      expr = `${qi(meta.name)}::text`;
    } else if (meta.nullable) {
      expr = 'NULL::text';
    } else if (meta.udt === 'jsonb' || meta.udt === 'json') {
      expr = `'{}'::text`;
    } else if (meta.udt === 'bytea') {
      expr = `'\\x00'::text`;
    } else {
      const marker = `'${REDACTION_PREFIX}' || substr(md5(random()::text || clock_timestamp()::text), 1, 24)`;

      expr =
        meta.charMax !== null ? `left(${marker}, ${meta.charMax})` : marker;
    }

    out.push({ meta, expr, kind: kindOf(meta.udt), redacted });
  }

  return out;
}

function fileSafe(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]/g, '_');
}

async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash('sha256');

  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }

  return hash.digest('hex');
}

interface Sink {
  zip: ZipFileWriter;
  hash: ReturnType<typeof createHash>;
}

export async function runBranchExport(options: RunOptions): Promise<RunResult> {
  const { db, branch } = options;
  const wantXlsx = options.formats.includes('xlsx');
  const wantCsv = options.formats.includes('csv');
  const wantDat = options.formats.includes('dat');
  const stamp = options.exportedAt.toISOString().slice(0, 10);
  const base = `${fileSafe(options.fileStem)}-${fileSafe(branch.code)}-${stamp}`;

  await mkdir(options.dir, { recursive: true, mode: 0o700 });

  const paths: Partial<Record<BranchExportFormat, string>> = {
    xlsx: join(options.dir, `${base}-${Date.now()}.xlsx`),
    csv: join(options.dir, `${base}-${Date.now()}-csv.zip`),
    dat: join(options.dir, `${base}-${Date.now()}-dat.zip`),
  };
  const names: Record<BranchExportFormat, string> = {
    xlsx: `${base}.xlsx`,
    csv: `${base}-csv.zip`,
    dat: `${base}-dat.zip`,
  };
  const xlsxZip = wantXlsx ? new ZipFileWriter(paths.xlsx as string) : null;
  const csvZip = wantCsv ? new ZipFileWriter(paths.csv as string) : null;
  const datZip = wantDat ? new ZipFileWriter(paths.dat as string) : null;
  const xlsx = xlsxZip ? new XlsxStreamWriter(xlsxZip) : null;

  try {
    const result = await db.transaction(
      async (trx) => {
        await trx.raw(`SET LOCAL TimeZone = 'UTC'`);
        await trx.raw(`SET LOCAL DateStyle = 'ISO, YMD'`);
        await trx.raw(`SET LOCAL bytea_output = 'hex'`);
        await trx.raw(`SET LOCAL statement_timeout = 0`);

        await options.onProgress({
          phase: 'schema',
          table: null,
          done: 0,
          total: 0,
          rows: 0,
        });

        const meta = await loadSchemaMeta(trx);
        const plan: ExportPlan = planExport(meta, options.extraExcluded);
        const planByName = new Map<string, MemberPlan>(
          plan.members.map((m) => [m.table, m]),
        );
        const warnings: string[] = [];

        if (!planByName.has('branches')) {
          throw new Error('The branches table was not found in the schema.');
        }

        /* ---------------- predicates and key sets ---------------- */

        const predicates = new Map<string, string>();
        const keyTables = new Map<string, string>();
        let keyCounter = 0;

        const dateFilter = (table: TableMeta): string | null => {
          if (options.dateFrom === null && options.dateTo === null) {
            return null;
          }

          const column = dateColumnOf(table);

          if (column === null) {
            return null;
          }

          const parts: string[] = [];

          if (options.dateFrom !== null) {
            parts.push(
              `${qi(column)}::date >= ${qlit(options.dateFrom)}::date`,
            );
          }

          if (options.dateTo !== null) {
            parts.push(`${qi(column)}::date <= ${qlit(options.dateTo)}::date`);
          }

          return parts.join(' AND ');
        };

        const predicate = async (name: string): Promise<string> => {
          const cached = predicates.get(name);

          if (cached !== undefined) {
            return cached;
          }

          const member = planByName.get(name);
          const table = meta.tables.get(name);

          if (!member || !table) {
            throw new Error(`Table ${name} is not part of the plan.`);
          }

          let membership: string;

          if (member.root) {
            membership = `${qi('id')} = ${qlit(branch.id)}::uuid`;
          } else if (member.direct.length > 0) {
            membership = member.direct
              .map((c) => `${qi(c)} = ${qlit(branch.id)}::uuid`)
              .join(' OR ');
          } else {
            const parts: string[] = [];

            for (const fk of member.via) {
              const key = await keyTable(fk.parent, fk.parentCols);

              parts.push(
                `(${fk.childCols.map(qi).join(', ')}) IN (SELECT ${fk.parentCols.map(qi).join(', ')} FROM ${key})`,
              );
            }

            membership = parts.join(' OR ');
          }

          const filters: string[] = [];

          if (!member.root) {
            const date = dateFilter(table);

            if (date !== null) {
              filters.push(date);
            }

            if (!options.includeArchived) {
              filters.push(...archivedFilters(table));
            }
          }

          const full = [
            `(${membership})`,
            ...filters.map((f) => `(${f})`),
          ].join(' AND ');

          predicates.set(name, full);

          return full;
        };

        async function keyTable(
          parent: string,
          cols: string[],
        ): Promise<string> {
          const id = `${parent}|${cols.join(',')}`;
          const cached = keyTables.get(id);

          if (cached !== undefined) {
            return cached;
          }

          const where = await predicate(parent);

          keyCounter += 1;

          const name = `bx_k${keyCounter}`;

          await trx.raw(
            `CREATE TEMP TABLE ${name} ON COMMIT DROP AS SELECT DISTINCT ${cols.map(qi).join(', ')} FROM ${APP}.${qi(parent)} WHERE ${where}`,
          );
          keyTables.set(id, name);

          return name;
        }

        /* member predicates, parents first (the plan is already in level order) */
        let doneKeys = 0;

        for (const member of plan.members) {
          await predicate(member.table);
          doneKeys += 1;

          if (doneKeys % 25 === 0) {
            await options.onProgress({
              phase: 'keys',
              table: member.table,
              done: doneKeys,
              total: plan.members.length,
              rows: 0,
            });
          }
        }

        /* ---------------- reference rows ---------------- */

        const refTemp = new Map<string, string>();

        if (options.includeReference) {
          let refCounter = 0;

          for (const name of plan.references) {
            refCounter += 1;
            refTemp.set(name, `bx_r${refCounter}`);
            await trx.raw(
              `CREATE TEMP TABLE bx_r${refCounter} ON COMMIT DROP AS SELECT * FROM ${APP}.${qi(name)} WHERE false`,
            );
          }

          const insertEdge = async (
            fk: FkMeta,
            source: string,
          ): Promise<number> => {
            const target = refTemp.get(fk.parent) as string;
            const parentTable = meta.tables.get(fk.parent) as TableMeta;
            const keyCols =
              parentTable.pk.length > 0 ? parentTable.pk : fk.parentCols;
            const notMember = planByName.has(fk.parent)
              ? ` AND NOT COALESCE((${await predicate(fk.parent)}), false)`
              : '';
            const result = await trx.raw<{ rowCount: number | null }>(
              `INSERT INTO ${target}
               SELECT r.* FROM ${APP}.${qi(fk.parent)} r
                WHERE (${fk.parentCols.map((c) => `r.${qi(c)}`).join(', ')}) IN (${source})${notMember}
                  AND NOT EXISTS (SELECT 1 FROM ${target} x WHERE ${keyCols.map((c) => `x.${qi(c)} = r.${qi(c)}`).join(' AND ')})`,
            );

            return result.rowCount ?? 0;
          };

          const memberEdges = meta.fks.filter(
            (fk) => planByName.has(fk.child) && refTemp.has(fk.parent),
          );
          let doneEdges = 0;

          for (const fk of memberEdges) {
            const where = await predicate(fk.child);

            await insertEdge(
              fk,
              `SELECT ${fk.childCols.map(qi).join(', ')} FROM ${APP}.${qi(fk.child)} WHERE ${where}`,
            );
            doneEdges += 1;

            if (doneEdges % 20 === 0) {
              await options.onProgress({
                phase: 'references',
                table: fk.child,
                done: doneEdges,
                total: memberEdges.length,
                rows: 0,
              });
            }
          }

          const refEdges = meta.fks.filter(
            (fk) => refTemp.has(fk.child) && refTemp.has(fk.parent),
          );

          for (let pass = 0; pass < MAX_REFERENCE_PASSES; pass += 1) {
            let changed = false;

            for (const fk of refEdges) {
              const source = `SELECT ${fk.childCols.map((c) => `s.${qi(c)}`).join(', ')} FROM ${refTemp.get(fk.child) as string} s`;

              if ((await insertEdge(fk, source)) > 0) {
                changed = true;
              }
            }

            if (!changed) {
              break;
            }

            if (pass === MAX_REFERENCE_PASSES - 1) {
              warnings.push(
                'Reference rows stopped growing only because of the pass limit; some referenced rows may be missing.',
              );
            }
          }
        }

        /* ---------------- datasets in load order ---------------- */

        const datasets: Dataset[] = [];

        for (const member of plan.members) {
          datasets.push({
            table: member.table,
            group: 'branch',
            from: `FROM ${APP}.${qi(member.table)} WHERE ${await predicate(member.table)}`,
            order: meta.tables.get(member.table)?.pk ?? [],
          });
        }

        if (options.includeReference) {
          for (const name of plan.references) {
            datasets.push({
              table: name,
              group: 'reference',
              from: `FROM ${refTemp.get(name) as string}`,
              order: meta.tables.get(name)?.pk ?? [],
            });
          }
        }

        /* ---------------- stream every dataset ---------------- */

        const manifestTables: ManifestTable[] = [];
        const empty: string[] = [];
        const datHashes: { path: string; sha256: string }[] = [];
        const csvHashes: { path: string; sha256: string }[] = [];
        const datScripts: ScriptTable[] = [];
        let rowTotal = 0;
        let refRowTotal = 0;
        let datBranchNo = 0;
        let datRefNo = 0;
        let doneTables = 0;

        for (const dataset of datasets) {
          const table = meta.tables.get(dataset.table) as TableMeta;
          const cols = exportColumns(table);

          doneTables += 1;
          await options.onProgress({
            phase: 'tables',
            table: dataset.table,
            done: doneTables,
            total: datasets.length,
            rows: rowTotal + refRowTotal,
          });

          if (cols.length === 0) {
            continue;
          }

          const select = cols.map((c, i) => `${c.expr} AS c${i}`).join(', ');
          const order =
            dataset.order.length > 0
              ? ` ORDER BY ${dataset.order.map(qi).join(', ')}`
              : '';

          await trx.raw(
            `DECLARE bx_cur NO SCROLL CURSOR FOR SELECT ${select} ${dataset.from}${order}`,
          );

          const title = options.titlesAr.get(dataset.table) ?? dataset.table;
          const isRef = dataset.group === 'reference';
          let rows = 0;
          let csvSink: Sink | null = null;
          let datSink: Sink | null = null;
          let datPath: string | null = null;
          let csvPath: string | null = null;
          let xlsxOpen = false;

          try {
            for (;;) {
              const fetched = await trx.raw<{
                rows: Array<Record<string, string | null>>;
              }>(`FETCH FORWARD ${FETCH_SIZE} FROM bx_cur`);

              if (fetched.rows.length === 0) {
                break;
              }

              const matrix: (string | null)[][] = fetched.rows.map(
                (r: Record<string, string | null>) =>
                  cols.map((_, i) => r[`c${i}`] ?? null),
              );

              if (rows === 0) {
                if (csvZip) {
                  csvPath = `csv/${isRef ? 'reference/' : ''}${dataset.table}.csv`;
                  await csvZip.beginEntry(csvPath);
                  csvSink = { zip: csvZip, hash: createHash('sha256') };

                  const head = `\uFEFF${csvDataLine(cols.map((c) => c.meta.name))}`;

                  csvSink.hash.update(head);
                  await csvZip.write(head);
                }

                if (datZip) {
                  const no = isRef ? (datRefNo += 1) : (datBranchNo += 1);

                  datPath = `${isRef ? 'reference' : 'data'}/${String(no).padStart(3, '0')}_${dataset.table}.dat`;
                  await datZip.beginEntry(datPath);
                  datSink = { zip: datZip, hash: createHash('sha256') };
                }

                if (xlsx) {
                  const columns: XlsxStreamColumn[] = cols.map((c) => ({
                    header: c.meta.name,
                    kind: c.kind,
                  }));

                  await xlsx.beginTable(
                    isRef ? `reference/${dataset.table}` : dataset.table,
                    isRef ? `مرجع - ${title}` : title,
                    columns,
                  );
                  xlsxOpen = true;
                }
              }

              rows += matrix.length;

              if (csvSink) {
                const text = matrix.map((r) => csvDataLine(r)).join('');

                csvSink.hash.update(text);
                await csvSink.zip.write(text);
              }

              if (datSink) {
                const text = matrix.map((r) => copyTextLine(r)).join('');

                datSink.hash.update(text);
                await datSink.zip.write(text);
              }

              if (xlsx && xlsxOpen) {
                await xlsx.writeRows(matrix);
              }
            }
          } finally {
            await trx.raw('CLOSE bx_cur').catch(() => undefined);
          }

          if (rows === 0) {
            empty.push(isRef ? `reference/${dataset.table}` : dataset.table);
            continue;
          }

          if (csvSink && csvPath) {
            await csvSink.zip.endEntry();
            csvHashes.push({
              path: csvPath,
              sha256: csvSink.hash.digest('hex'),
            });
          }

          if (datSink && datPath) {
            await datSink.zip.endEntry();
            datHashes.push({
              path: datPath,
              sha256: datSink.hash.digest('hex'),
            });
            datScripts.push({
              group: dataset.group,
              table: dataset.table,
              file: datPath,
              columns: cols.map((c) => c.meta.name),
              serial: cols.filter((c) => c.meta.serial).map((c) => c.meta.name),
            });
          }

          if (isRef) {
            refRowTotal += rows;
          } else {
            rowTotal += rows;
          }

          manifestTables.push({
            table: dataset.table,
            group: dataset.group,
            title_ar: options.titlesAr.get(dataset.table) ?? null,
            rows,
            columns: cols.map((c) => c.meta.name),
            redacted_columns: cols
              .filter((c) => c.redacted)
              .map((c) => c.meta.name),
            dat_file: datPath,
            dat_sha256:
              datHashes.find((h) => h.path === datPath)?.sha256 ?? null,
            csv_file: csvPath,
            csv_sha256:
              csvHashes.find((h) => h.path === csvPath)?.sha256 ?? null,
          });
        }

        /* ---------------- load order and deferred foreign keys ---------------- */

        const exportedTables = [...new Set(datScripts.map((d) => d.table))];
        const order = loadOrder(exportedTables, meta);
        const twoStatements = new Set<string>(
          exportedTables.filter(
            (t) => datScripts.filter((d) => d.table === t).length > 1,
          ),
        );
        const lateFks = lateForeignKeys(order, meta, twoStatements);

        if (lateFks.length > 0) {
          warnings.push(
            `${lateFks.length} foreign key(s) point to rows loaded later (created_by / cyclic references); load.sql defers them (needs the table owner or a superuser).`,
          );
        }

        /* ---------------- migrations marker ---------------- */

        let lastMigration: string | null = null;

        for (const candidate of [
          'app.knex_migrations',
          'public.knex_migrations',
        ]) {
          const exists = await trx.raw<{ rows: Array<{ ok: boolean }> }>(
            `SELECT to_regclass('${candidate}') IS NOT NULL AS ok`,
          );

          if (exists.rows[0]?.ok) {
            const last = await trx.raw<{ rows: Array<{ name: string }> }>(
              `SELECT name::text AS name FROM ${candidate} ORDER BY id DESC LIMIT 1`,
            );

            lastMigration = last.rows[0]?.name ?? null;
            break;
          }
        }

        const redactedCount = manifestTables.reduce(
          (n, t) => n + t.redacted_columns.length,
          0,
        );

        if (redactedCount > 0) {
          warnings.push(
            `${redactedCount} secret column(s) were replaced by NULL or a '${REDACTION_PREFIX}...' marker (password hashes, tokens, credentials). Users must reset their passwords after a restore.`,
          );
        }

        const hashLines = [...datHashes, ...csvHashes]
          .sort((a, b) => a.path.localeCompare(b.path))
          .map((h) => `${h.sha256}  ${h.path}`);
        const manifest: BranchExportManifest = {
          format_version: 1,
          kind: 'onsetway-branch-export',
          schema: APP,
          app_version: options.appVersion,
          last_migration: lastMigration,
          exported_at: options.exportedAt.toISOString(),
          snapshot: 'REPEATABLE READ (one consistent snapshot for all tables)',
          branch,
          options: {
            formats: options.formats,
            include_archived: options.includeArchived,
            include_reference_rows: options.includeReference,
            date_from: options.dateFrom,
            date_to: options.dateTo,
          },
          totals: {
            tables: manifestTables.filter((t) => t.group === 'branch').length,
            rows: rowTotal,
            reference_tables: manifestTables.filter(
              (t) => t.group === 'reference',
            ).length,
            reference_rows: refRowTotal,
          },
          tables: manifestTables,
          empty_tables: empty,
          excluded_tables: plan.excluded,
          load_order: order,
          late_foreign_keys: lateFks.map((fk) => ({
            table: fk.child,
            constraint: fk.name,
            references: fk.parent,
          })),
          checksum: {
            algorithm: 'sha256',
            over: 'sha256 of the sorted "<file sha256>  <path>" lines of every data file',
            value: createHash('sha256')
              .update(hashLines.join('\n'))
              .digest('hex'),
          },
        };

        return {
          manifest,
          warnings,
          datScripts,
          rowTotal,
          refRowTotal,
          order,
          lateFks,
        };
      },
      { isolationLevel: 'repeatable read' },
    );

    /* ---------------- finish the archives ---------------- */

    await options.onProgress({
      phase: 'packing',
      table: null,
      done: 0,
      total: 0,
      rows: result.rowTotal + result.refRowTotal,
    });

    const manifestJson = JSON.stringify(result.manifest, null, 2);

    if (xlsx) {
      await xlsx.finish('الفهرس - Index', ['table', 'sheet', 'rows']);
    }

    if (csvZip) {
      await csvZip.addFile('manifest.json', manifestJson);
      await csvZip.addFile('README.txt', readmeText(result.manifest, 'csv'));
      await csvZip.finish();
    }

    if (datZip) {
      await datZip.addFile('manifest.json', manifestJson);
      await datZip.addFile(
        'load.sql',
        loadScript(result.datScripts, result.order, result.lateFks, false),
      );
      await datZip.addFile(
        'load_safe.sql',
        loadScript(result.datScripts, result.order, result.lateFks, true),
      );
      await datZip.addFile('README.txt', readmeText(result.manifest, 'dat'));
      await datZip.finish();
    }

    const files: ExportedFile[] = [];

    for (const format of options.formats) {
      const path = paths[format] as string;
      const { size } = await stat(path);

      files.push({
        format,
        file_name: names[format],
        path,
        size_bytes: size,
        sha256: await sha256OfFile(path),
      });
    }

    return {
      files,
      manifest: result.manifest,
      tableCount: result.manifest.totals.tables,
      rowCount: result.rowTotal,
      referenceRowCount: result.refRowTotal,
      warnings: result.warnings,
    };
  } catch (error) {
    xlsxZip?.abort();
    csvZip?.abort();
    datZip?.abort();

    for (const path of Object.values(paths)) {
      if (path) {
        await unlink(path).catch(() => undefined);
      }
    }

    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* generated SQL / text files                                          */
/* ------------------------------------------------------------------ */

export interface ScriptTable {
  group: 'branch' | 'reference';
  table: string;
  file: string;
  columns: string[];
  serial: string[];
}

function copyLine(entry: ScriptTable, target: string): string {
  return `\\copy ${target} (${entry.columns.map(qi).join(', ')}) FROM '${entry.file}' WITH (FORMAT text, ENCODING 'UTF8')`;
}

export function loadScript(
  tables: ScriptTable[],
  order: string[],
  lateFks: FkMeta[],
  safe: boolean,
): string {
  const pos = new Map<string, number>(order.map((t, i) => [t, i]));
  const picked = [...tables].sort((a, b) => {
    const d = (pos.get(a.table) ?? 0) - (pos.get(b.table) ?? 0);

    if (d !== 0) {
      return d;
    }

    return a.group === b.group ? 0 : a.group === 'reference' ? -1 : 1;
  });
  const toDefer = lateFks.filter((fk) => !fk.deferrable);
  const alter = (fk: FkMeta, clause: string): string =>
    `ALTER TABLE ${APP}.${qi(fk.child)} ALTER CONSTRAINT ${qi(fk.name)} ${clause};`;
  const lines: string[] = [
    '-- Generated by the branch export. Run with psql FROM THE FOLDER WHERE THIS ZIP WAS EXTRACTED:',
    `--   psql -v ON_ERROR_STOP=1 -d <database> -f ${safe ? 'load_safe.sql' : 'load.sql'}`,
    safe
      ? '-- Safe mode: rows that already exist (same key) are skipped (ON CONFLICT DO NOTHING). Use it on a database that already holds the shared data.'
      : '-- Plain mode: the target tables must not contain these rows yet (use load_safe.sql otherwise).',
    '-- Nothing is created: the tables must already exist (run the application migrations first).',
    '-- Foreign keys that point to rows loaded later (created_by, cyclic references) are made DEFERRABLE for the load',
    '-- (needs the table owner) and put back afterwards. Alternative for a superuser: psql -v no_fk_checks=1 ...',
    '\\set ON_ERROR_STOP on',
    '\\if :{?no_fk_checks}',
    '  SET session_replication_role = replica;',
    '\\endif',
    'BEGIN;',
    `SET LOCAL TimeZone = 'UTC';`,
    `SET LOCAL DateStyle = 'ISO, YMD';`,
  ];

  for (const fk of toDefer) {
    lines.push(alter(fk, 'DEFERRABLE INITIALLY DEFERRED'));
  }

  if (lateFks.some((fk) => fk.deferrable)) {
    lines.push('SET CONSTRAINTS ALL DEFERRED;');
  }

  for (const entry of picked) {
    const target = `${APP}.${qi(entry.table)}`;

    lines.push('', `-- ${entry.group}: ${entry.table}`);

    if (safe) {
      lines.push(
        `CREATE TEMP TABLE bx_stage ON COMMIT DROP AS SELECT ${entry.columns.map(qi).join(', ')} FROM ${target} WITH NO DATA;`,
        copyLine(entry, 'bx_stage'),
        `INSERT INTO ${target} (${entry.columns.map(qi).join(', ')}) SELECT ${entry.columns.map(qi).join(', ')} FROM bx_stage ON CONFLICT DO NOTHING;`,
        'DROP TABLE bx_stage;',
      );
    } else {
      lines.push(copyLine(entry, target));
    }
  }

  const serials = picked.filter((t) => t.serial.length > 0);

  if (serials.length > 0) {
    lines.push('', '-- keep sequences ahead of the loaded keys');

    for (const entry of serials) {
      for (const column of entry.serial) {
        lines.push(
          `SELECT setval(pg_get_serial_sequence('${APP}.${entry.table}', '${column}'), GREATEST((SELECT COALESCE(MAX(${qi(column)}), 1) FROM ${APP}.${qi(entry.table)}), 1));`,
        );
      }
    }
  }

  lines.push('', 'COMMIT;');

  if (toDefer.length > 0) {
    lines.push('', '-- put the foreign keys back as they were', 'BEGIN;');

    for (const fk of toDefer) {
      lines.push(alter(fk, 'NOT DEFERRABLE'));
    }

    lines.push('COMMIT;');
  }

  lines.push('');

  return lines.join('\n');
}

export function readmeText(
  manifest: BranchExportManifest,
  kind: 'csv' | 'dat',
): string {
  const b = manifest.branch;
  const lines = [
    `Branch export: ${b.code} - ${b.name}`,
    `Exported at : ${manifest.exported_at}`,
    `Snapshot    : ${manifest.snapshot}`,
    `Branch rows : ${manifest.totals.rows} in ${manifest.totals.tables} tables`,
    `Reference   : ${manifest.totals.reference_rows} rows in ${manifest.totals.reference_tables} tables (rows outside the branch that these rows point to)`,
    `Last migration of the source database: ${manifest.last_migration ?? 'unknown'}`,
    '',
  ];

  if (kind === 'dat') {
    lines.push(
      'HOW TO LOAD INTO POSTGRES',
      '1. Create the schema with the application migrations (same version as above). Nothing here creates tables.',
      '2. Extract this ZIP and open a terminal INSIDE the extracted folder (the .dat paths are relative).',
      '3. Empty / fresh database (none of the rows exist, not even users, items, units ...):',
      '     psql -v ON_ERROR_STOP=1 -d <db> -f load.sql',
      '   Database that already holds the shared data (a restored backup, the original server):',
      '     psql -v ON_ERROR_STOP=1 -d <db> -f load_safe.sql      (rows that exist are skipped)',
      '4. Each script is one transaction: a failure loads nothing. Foreign keys that point forward (created_by ...)',
      '   are deferred for the load (run as the table owner). A superuser may add -v no_fk_checks=1 instead.',
      '',
      'FILES: data/NNN_<table>.dat and reference/NNN_<table>.dat are PostgreSQL COPY text format (tab separated,',
      '\\N = NULL, backslash escapes), numbered in foreign-key dependency order. manifest.json lists row counts and sha256.',
      "Secrets (password hashes, tokens, API credentials) are NOT exported: they are NULL or a '!R:...' marker; users reset passwords.",
      '',
      'ملاحظات بالعربي: هذه الملفات بصيغة COPY الخاصة بـ PostgreSQL. شغّل الأوامر من داخل المجلد بعد فك الضغط.',
      'استخدم load.sql لقاعدة فارغة، أو load_safe.sql لقاعدة فيها البيانات المشتركة (يتخطى الصفوف الموجودة). كلمات المرور والرموز السرية لا تُصدَّر.',
    );
  } else {
    lines.push(
      'One UTF-8 (BOM) CSV file per table: csv/<table>.csv, rows that other branches point to are in csv/reference/.',
      'Empty cell = NULL, "" = empty text. manifest.json lists row counts and sha256.',
      "Secrets are NOT exported (NULL or a '!R:...' marker).",
    );
  }

  return `${lines.join('\r\n')}\r\n`;
}
