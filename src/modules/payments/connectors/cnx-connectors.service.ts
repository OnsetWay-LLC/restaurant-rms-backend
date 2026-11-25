import {
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import {
  canEncryptSecrets,
  decryptJson,
  encryptJson,
} from '../common/pay-crypto';
import { APP } from '../payments.constants';

import { validateRules } from './cnx-mapping';
import { assertUrlAllowed } from './cnx-ssrf';
import { CNX_CREDENTIAL_FIELDS } from './cnx.types';
import type { ConnectorRow, EndpointRow } from './cnx.types';
import type {
  CreateConnectorDto,
  CreateEndpointDto,
  UpdateConnectorDto,
  UpdateEndpointDto,
} from './dto/cnx.dto';

export interface ConnectorView {
  id: string;
  code: string;
  name: string;
  description: string | null;
  base_url: string;
  auth_type: string;
  auth_config: Record<string, unknown>;
  default_headers: Record<string, string>;
  timeout_ms: number;
  retry_max: number;
  retry_backoff_ms: number;
  enabled: boolean;
  /* names only: the values are never returned */
  credential_fields_required: string[];
  credential_fields_set: string[];
  created_at: Date;
  updated_at: Date | null;
}

const BODY_LIMIT = 50000;

@Injectable()
export class CnxConnectorsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private view(row: ConnectorRow): ConnectorView {
    let set: string[] = [];

    if (row.credentials_enc && canEncryptSecrets()) {
      try {
        set = Object.keys(decryptJson(row.credentials_enc));
      } catch {
        set = [];
      }
    }

    return {
      id: row.id,
      code: row.code,
      name: row.name,
      description: row.description,
      base_url: row.base_url,
      auth_type: row.auth_type,
      auth_config: row.auth_config,
      default_headers: row.default_headers,
      timeout_ms: row.timeout_ms,
      retry_max: row.retry_max,
      retry_backoff_ms: row.retry_backoff_ms,
      enabled: row.enabled,
      credential_fields_required: CNX_CREDENTIAL_FIELDS[row.auth_type],
      credential_fields_set: set,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  async list(): Promise<{ items: ConnectorView[] }> {
    const rows = await this.db()('cnx_connectors')
      .withSchema(APP)
      .orderBy('code')
      .select<ConnectorRow[]>('*');

    return { items: rows.map((r) => this.view(r)) };
  }

  async getRow(id: string): Promise<ConnectorRow> {
    const row = await this.db()('cnx_connectors')
      .withSchema(APP)
      .where({ id })
      .select<ConnectorRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CNX_CONNECTOR_NOT_FOUND',
        message: 'Connector was not found.',
      });
    }

    return row;
  }

  async getByCode(code: string): Promise<ConnectorRow> {
    const row = await this.db()('cnx_connectors')
      .withSchema(APP)
      .where({ code })
      .select<ConnectorRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CNX_CONNECTOR_NOT_FOUND',
        message: `Connector "${code}" was not found.`,
      });
    }

    return row;
  }

  async get(id: string): Promise<ConnectorView & { endpoints: EndpointRow[] }> {
    const row = await this.getRow(id);
    const endpoints = await this.listEndpoints(id);

    return { ...this.view(row), endpoints };
  }

  async create(
    dto: CreateConnectorDto,
    userId: string,
  ): Promise<ConnectorView> {
    assertUrlAllowed(dto.base_url);

    const dup = await this.db()('cnx_connectors')
      .withSchema(APP)
      .where({ code: dto.code })
      .select<{ id: string }[]>('id')
      .first();

    if (dup) {
      throw new ConflictException({
        code: 'CNX_CODE_EXISTS',
        message: 'A connector with this code already exists.',
      });
    }

    const [row] = await this.db()('cnx_connectors')
      .withSchema(APP)
      .insert({
        code: dto.code,
        name: dto.name,
        description: dto.description ?? null,
        base_url: dto.base_url.replace(/\/+$/, ''),
        auth_type: dto.auth_type ?? 'none',
        auth_config: JSON.stringify(dto.auth_config ?? {}),
        default_headers: JSON.stringify(dto.default_headers ?? {}),
        timeout_ms: dto.timeout_ms ?? 10000,
        retry_max: dto.retry_max ?? 2,
        retry_backoff_ms: dto.retry_backoff_ms ?? 500,
        created_by: userId,
      })
      .returning<ConnectorRow[]>('*');

    return this.view(row);
  }

  async update(
    id: string,
    dto: UpdateConnectorDto,
    userId: string,
  ): Promise<ConnectorView> {
    const current = await this.getRow(id);
    const patch: Record<string, unknown> = {};

    if (dto.base_url !== undefined) {
      assertUrlAllowed(dto.base_url);
      patch.base_url = dto.base_url.replace(/\/+$/, '');
    }

    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.description !== undefined) patch.description = dto.description;
    if (dto.auth_type !== undefined) patch.auth_type = dto.auth_type;
    if (dto.auth_config !== undefined)
      patch.auth_config = JSON.stringify(dto.auth_config);
    if (dto.default_headers !== undefined)
      patch.default_headers = JSON.stringify(dto.default_headers);
    if (dto.timeout_ms !== undefined) patch.timeout_ms = dto.timeout_ms;
    if (dto.retry_max !== undefined) patch.retry_max = dto.retry_max;
    if (dto.retry_backoff_ms !== undefined)
      patch.retry_backoff_ms = dto.retry_backoff_ms;

    /* another auth type means the old credentials no longer fit */
    if (dto.auth_type !== undefined && dto.auth_type !== current.auth_type) {
      patch.credentials_enc = null;
      patch.enabled = false;
    }

    if (Object.keys(patch).length > 0) {
      await this.db()('cnx_connectors')
        .withSchema(APP)
        .where({ id })
        .update({ ...patch, updated_by: userId, updated_at: new Date() });
    }

    return this.view(await this.getRow(id));
  }

  async setCredentials(
    id: string,
    values: Record<string, string>,
    userId: string,
  ): Promise<ConnectorView> {
    const row = await this.getRow(id);
    const allowed = CNX_CREDENTIAL_FIELDS[row.auth_type];

    if (allowed.length === 0) {
      throw new UnprocessableEntityException({
        code: 'CNX_NO_CREDENTIALS_NEEDED',
        message: 'This connector uses auth_type "none".',
      });
    }

    const keys = Object.keys(values);
    const bad = keys.filter((k) => !allowed.includes(k));
    const missing = allowed.filter((k) => !values[k]);

    if (bad.length > 0 || missing.length > 0) {
      throw new UnprocessableEntityException({
        code: 'CNX_CREDENTIAL_FIELDS_INVALID',
        message: `Credentials for ${row.auth_type} are: ${allowed.join(', ')}.`,
      });
    }

    if (!canEncryptSecrets()) {
      throw new ServiceUnavailableException({
        code: 'PAY_SECRET_KEY_MISSING',
        message:
          'PAY_SECRET_KEY (16+ characters) is not set in the server configuration (.env).',
      });
    }

    const clean: Record<string, string> = {};

    for (const k of allowed) clean[k] = String(values[k]).slice(0, 2000);

    await this.db()('cnx_connectors')
      .withSchema(APP)
      .where({ id })
      .update({
        credentials_enc: encryptJson(clean),
        updated_by: userId,
        updated_at: new Date(),
      });

    return this.view(await this.getRow(id));
  }

  async setEnabled(
    id: string,
    enabled: boolean,
    userId: string,
  ): Promise<ConnectorView> {
    const row = await this.getRow(id);

    if (enabled) {
      assertUrlAllowed(row.base_url);

      if (
        CNX_CREDENTIAL_FIELDS[row.auth_type].length > 0 &&
        !row.credentials_enc
      ) {
        throw new UnprocessableEntityException({
          code: 'CNX_CREDENTIALS_MISSING',
          message: 'Set the connector credentials before enabling it.',
        });
      }
    }

    await this.db()('cnx_connectors')
      .withSchema(APP)
      .where({ id })
      .update({ enabled, updated_by: userId, updated_at: new Date() });

    return this.view(await this.getRow(id));
  }

  async remove(id: string): Promise<void> {
    const count = await this.db()('cnx_connectors')
      .withSchema(APP)
      .where({ id })
      .del();

    if (count === 0) {
      throw new NotFoundException({
        code: 'CNX_CONNECTOR_NOT_FOUND',
        message: 'Connector was not found.',
      });
    }
  }

  /* ---------------- endpoints ---------------- */

  listEndpoints(connectorId: string): Promise<EndpointRow[]> {
    return this.db()('cnx_endpoints')
      .withSchema(APP)
      .where({ connector_id: connectorId })
      .orderBy('code')
      .select<EndpointRow[]>('*');
  }

  async getEndpoint(
    connectorId: string,
    endpointId: string,
  ): Promise<EndpointRow> {
    const row = await this.db()('cnx_endpoints')
      .withSchema(APP)
      .where({ id: endpointId, connector_id: connectorId })
      .select<EndpointRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CNX_ENDPOINT_NOT_FOUND',
        message: 'Endpoint was not found.',
      });
    }

    return row;
  }

  private checkBody(template: unknown): void {
    if (template === undefined || template === null) return;

    if (typeof template !== 'object') {
      throw new UnprocessableEntityException({
        code: 'CNX_BODY_TEMPLATE_INVALID',
        message: 'body_template must be an object or an array.',
      });
    }

    if (JSON.stringify(template).length > BODY_LIMIT) {
      throw new UnprocessableEntityException({
        code: 'CNX_BODY_TEMPLATE_TOO_LARGE',
        message: 'body_template is too large.',
      });
    }
  }

  async createEndpoint(
    connectorId: string,
    dto: CreateEndpointDto,
  ): Promise<EndpointRow> {
    await this.getRow(connectorId);
    this.checkBody(dto.body_template);
    validateRules(dto.request_mapping ?? []);
    validateRules(dto.response_mapping ?? []);

    const dup = await this.db()('cnx_endpoints')
      .withSchema(APP)
      .where({ connector_id: connectorId, code: dto.code })
      .select<{ id: string }[]>('id')
      .first();

    if (dup) {
      throw new ConflictException({
        code: 'CNX_ENDPOINT_EXISTS',
        message: 'This endpoint code already exists.',
      });
    }

    const [row] = await this.db()('cnx_endpoints')
      .withSchema(APP)
      .insert({
        connector_id: connectorId,
        code: dto.code,
        name: dto.name,
        method: dto.method ?? 'POST',
        path: dto.path,
        query_template: JSON.stringify(dto.query_template ?? {}),
        headers_template: JSON.stringify(dto.headers_template ?? {}),
        body_template:
          dto.body_template === undefined
            ? null
            : JSON.stringify(dto.body_template),
        request_mapping: JSON.stringify(dto.request_mapping ?? []),
        response_mapping: JSON.stringify(dto.response_mapping ?? []),
        success_statuses: JSON.stringify(
          dto.success_statuses ?? [200, 201, 202, 204],
        ),
        idempotent: dto.idempotent ?? false,
        is_active: dto.is_active ?? true,
      })
      .returning<EndpointRow[]>('*');

    return row;
  }

  async updateEndpoint(
    connectorId: string,
    endpointId: string,
    dto: UpdateEndpointDto,
  ): Promise<EndpointRow> {
    await this.getEndpoint(connectorId, endpointId);

    const patch: Record<string, unknown> = {};

    this.checkBody(dto.body_template);

    if (dto.request_mapping) validateRules(dto.request_mapping);
    if (dto.response_mapping) validateRules(dto.response_mapping);
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.method !== undefined) patch.method = dto.method;
    if (dto.path !== undefined) patch.path = dto.path;
    if (dto.query_template !== undefined)
      patch.query_template = JSON.stringify(dto.query_template);
    if (dto.headers_template !== undefined)
      patch.headers_template = JSON.stringify(dto.headers_template);
    if (dto.body_template !== undefined)
      patch.body_template = JSON.stringify(dto.body_template);
    if (dto.request_mapping !== undefined)
      patch.request_mapping = JSON.stringify(dto.request_mapping);
    if (dto.response_mapping !== undefined)
      patch.response_mapping = JSON.stringify(dto.response_mapping);
    if (dto.success_statuses !== undefined)
      patch.success_statuses = JSON.stringify(dto.success_statuses);
    if (dto.idempotent !== undefined) patch.idempotent = dto.idempotent;
    if (dto.is_active !== undefined) patch.is_active = dto.is_active;

    if (Object.keys(patch).length > 0) {
      await this.db()('cnx_endpoints')
        .withSchema(APP)
        .where({ id: endpointId })
        .update({ ...patch, updated_at: new Date() });
    }

    return this.getEndpoint(connectorId, endpointId);
  }

  async removeEndpoint(connectorId: string, endpointId: string): Promise<void> {
    const count = await this.db()('cnx_endpoints')
      .withSchema(APP)
      .where({ id: endpointId, connector_id: connectorId })
      .del();

    if (count === 0) {
      throw new NotFoundException({
        code: 'CNX_ENDPOINT_NOT_FOUND',
        message: 'Endpoint was not found.',
      });
    }
  }
}
