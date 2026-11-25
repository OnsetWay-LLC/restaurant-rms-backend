import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';

import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { HubQueryDto } from '../../accounting/reports-extra/report-hub.dto';
import { ReportHubService } from '../../accounting/reports-extra/report-hub.service';
import type { HubExportKey } from '../../accounting/reports-extra/report-hub.types';
import type { ReportDefinition } from '../catalog/report-definitions';
import type { OutputRunBodyDto } from '../dto/report-output.dto';
import type { ResolvedSource } from '../output/output.types';

import { jsonToTables, mainArrayKey, pageInfo } from './json-table';

/*
 * T1_REPORTS_IO: runs the `endpoint` kind reports of the catalog so that they
 * can be written as PDF / Word / Excel / CSV / HTML like every other report.
 *
 *  - accounting / tax hub reports: through ReportHubService.run (the report's
 *    own printable document, exactly what GET /accounting/report-hub/export
 *    writes);
 *  - every other endpoint: the GET route is called on this same server
 *    (loopback) with the CALLER's own bearer token, so the endpoint applies
 *    its guards, permission, branch scope and validation unchanged; the JSON
 *    answer becomes tables (json-table.ts). Paged answers are read page by
 *    page up to MAX_PAGES.
 * Loopback address: env REPORT_BRIDGE_BASE_URL (default http://127.0.0.1:PORT).
 */

export interface ForwardHeaders {
  authorization?: string;
}

const HUB_KEYS: Partial<Record<string, HubExportKey>> = {
  'acc.trial_balance_levels': 'trial_balance_levels',
  'acc.year_over_year': 'year_over_year',
  'acc.post_closing_tb': 'post_closing_trial_balance',
  'tax.sales_tax': 'sales_tax',
  'tax.declaration_summary': 'declaration_summary',
  'acc.trial_balance': 'trial_balance',
  'acc.general_ledger': 'general_ledger',
  'acc.income_statement': 'income_statement',
  'acc.balance_sheet': 'balance_sheet',
  'acc.cash_flow': 'cash_flow',
  'acc.equity_changes': 'equity_changes',
};

const MAX_PAGES = 40;
const TIMEOUT_MS = 60000;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface HttpAnswer {
  status: number;
  text: string;
}

function readAll(res: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];

    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
  });
}

function get(url: URL, headers: Record<string, string>): Promise<HttpAnswer> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(
      url,
      { method: 'GET', headers, timeout: TIMEOUT_MS },
      (res) => {
        readAll(res)
          .then((text) => resolve({ status: res.statusCode ?? 0, text }))
          .catch(reject);
      },
    );

    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function queryValue(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean')
    return value.toString();
  if (Array.isArray(value))
    return value
      .filter((v) => typeof v === 'string' || typeof v === 'number')
      .join(',');

  return null;
}

@Injectable()
export class ReportBridgeService {
  private readonly logger = new Logger(ReportBridgeService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly moduleRef: ModuleRef,
  ) {}

  private baseUrl(): string {
    const configured = this.config.get<string>('REPORT_BRIDGE_BASE_URL');

    if (configured && configured.trim() !== '')
      return configured.trim().replace(/\/+$/, '');

    return `http://127.0.0.1:${this.config.get<string>('PORT') ?? process.env.PORT ?? '3000'}`;
  }

  /* the catalog report as a ResolvedSource (document + extra sheets) */
  async resolve(
    def: ReportDefinition,
    dto: OutputRunBodyDto,
    user: AuthenticatedUserContext,
    forward: ForwardHeaders,
  ): Promise<ResolvedSource> {
    const lang = dto.lang ?? 'ar';
    const params = dto.params ?? {};
    const hubKey = HUB_KEYS[def.code];

    if (hubKey) {
      return this.viaHub(def, hubKey, params, lang, dto.orientation, user);
    }

    if (def.source.kind !== 'endpoint') {
      throw new BadRequestException({
        code: 'REPORT_NOT_BRIDGED',
        message: 'Only endpoint reports are bridged.',
      });
    }

    const body = await this.fetchJson(def.source.path, params, forward);
    const title = lang === 'ar' ? def.title_ar : def.title;
    const tables = jsonToTables(body, {
      title,
      description: lang === 'ar' ? def.description_ar : def.description,
      lang,
      orientation: dto.orientation,
    });
    const branch =
      typeof params.branch_id === 'string' && UUID_RE.test(params.branch_id)
        ? params.branch_id
        : null;

    return {
      doc: tables.doc,
      extra: tables.extra,
      kind: 'report_run',
      reportCode: def.code,
      branchId: branch,
      params,
      runId: null,
    };
  }

  private async viaHub(
    def: ReportDefinition,
    key: HubExportKey,
    params: Record<string, unknown>,
    lang: 'ar' | 'en',
    orientation: 'portrait' | 'landscape' | undefined,
    user: AuthenticatedUserContext,
  ): Promise<ResolvedSource> {
    const hub = this.moduleRef.get(ReportHubService, { strict: false });
    const pipe = new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    const query: unknown = await pipe.transform(
      { ...params, lang },
      { type: 'query', metatype: HubQueryDto },
    );
    const run = await hub.run(
      key,
      query as InstanceType<typeof HubQueryDto>,
      user,
    );

    return {
      doc: orientation ? { ...run.doc, orientation } : run.doc,
      extra: [],
      kind: 'report_run',
      reportCode: def.code,
      branchId: run.branchId,
      params: run.params,
      runId: null,
    };
  }

  /* GET path (with :name taken from params), every other param as query; follows pages */
  async fetchJson(
    path: string,
    params: Record<string, unknown>,
    forward: ForwardHeaders,
  ): Promise<unknown> {
    if (!forward.authorization) {
      throw new HttpException(
        { code: 'UNAUTHENTICATED', message: 'A bearer token is required.' },
        401,
      );
    }

    const used = new Set<string>();
    const resolvedPath = path.replace(
      /:([A-Za-z][A-Za-z0-9_]*)/g,
      (_m, name: string) => {
        const value = queryValue(params[name]);

        if (value === null || value === '') {
          throw new BadRequestException({
            code: 'MISSING_PATH_PARAM',
            param: name,
            message: `The parameter '${name}' is required for this report.`,
          });
        }

        used.add(name);

        return encodeURIComponent(value);
      },
    );
    const query = new URLSearchParams();

    for (const [k, v] of Object.entries(params)) {
      const value = queryValue(v);

      if (!used.has(k) && value !== null && value !== '') query.set(k, value);
    }

    const first = await this.call(resolvedPath, query, forward);
    const info = params.page === undefined ? pageInfo(first) : null;
    const key = mainArrayKey(first);

    if (info && info.totalPages > 1 && !Array.isArray(first)) {
      const merged: Record<string, unknown> = {
        ...(first as Record<string, unknown>),
      };
      const rows: unknown[] =
        key && Array.isArray(merged[key])
          ? [...(merged[key] as unknown[])]
          : [];

      for (
        let page = info.page + 1;
        page <= Math.min(info.totalPages, MAX_PAGES);
        page += 1
      ) {
        const q = new URLSearchParams(query);

        q.set('page', page.toString());

        const next = await this.call(resolvedPath, q, forward);

        if (
          key &&
          next &&
          typeof next === 'object' &&
          Array.isArray((next as Record<string, unknown>)[key])
        ) {
          rows.push(...((next as Record<string, unknown>)[key] as unknown[]));
        }
      }

      if (key) merged[key] = rows;

      return merged;
    }

    return first;
  }

  private async call(
    path: string,
    query: URLSearchParams,
    forward: ForwardHeaders,
  ): Promise<unknown> {
    const qs = query.toString();
    const url = new URL(
      `${this.baseUrl()}/api/v1${path}${qs === '' ? '' : `?${qs}`}`,
    );
    let answer: HttpAnswer;

    try {
      answer = await get(url, {
        authorization: forward.authorization ?? '',
        accept: 'application/json',
      });
    } catch (error) {
      this.logger.warn(
        `bridge call to ${url.pathname} failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );

      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'REPORT_BRIDGE_UNREACHABLE',
        message: `The server could not call its own report endpoint at ${this.baseUrl()}. Set REPORT_BRIDGE_BASE_URL (for example http://127.0.0.1:3000).`,
      });
    }

    let parsed: unknown = null;

    try {
      parsed = answer.text === '' ? null : (JSON.parse(answer.text) as unknown);
    } catch {
      throw new ServiceUnavailableException({
        statusCode: 502,
        code: 'REPORT_BRIDGE_NOT_JSON',
        message: `The endpoint ${url.pathname} did not answer JSON (status ${answer.status.toString()}).`,
      });
    }

    if (answer.status < 200 || answer.status >= 300) {
      throw new HttpException(
        parsed ?? {
          code: 'REPORT_ENDPOINT_FAILED',
          message: `The endpoint answered ${answer.status.toString()}.`,
        },
        answer.status,
      );
    }

    return parsed;
  }
}
