import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { tryHardDelete } from '../../../../common/database/hard-delete';
import { DatabaseService } from '../../../../database/database.service';
import { OrgAuditService } from '../common/org-audit.service';
import { APP, pgCode } from '../common/org.util';
import type { Db } from '../common/org.util';
import type {
  CreateDimensionDto,
  CreateDimensionValueDto,
  ListTagsQueryDto,
  SetDimensionTagsDto,
  UpdateDimensionDto,
  UpdateDimensionValueDto,
} from '../dto/org-ext.dto';
import { OrgSettingsService } from '../settings/org-settings.service';

export interface Dimension {
  id: string;
  code: string;
  name_ar: string;
  name_en: string | null;
  description: string | null;
  status: 'active' | 'inactive';
  created_at: Date;
  updated_at: Date | null;
}

export interface DimensionValue {
  id: string;
  dimension_id: string;
  parent_value_id: string | null;
  code: string;
  name_ar: string;
  name_en: string | null;
  level: number;
  status: 'active' | 'inactive';
  created_at: Date;
  updated_at: Date | null;
}

export interface DimensionValueNode extends DimensionValue {
  children: DimensionValueNode[];
}

export interface DimensionWithValues extends Dimension {
  values: DimensionValueNode[];
}

export interface DimensionTag {
  dimension_id: string;
  dimension_code: string;
  dimension_value_id: string;
  value_code: string;
  value_name_ar: string;
  value_name_en: string | null;
}

const DIM_COLUMNS = [
  'id',
  'code',
  'name_ar',
  'name_en',
  'description',
  'status',
  'created_at',
  'updated_at',
];

const VALUE_COLUMNS = [
  'id',
  'dimension_id',
  'parent_value_id',
  'code',
  'name_ar',
  'name_en',
  'level',
  'status',
  'created_at',
  'updated_at',
];

const MAX_LEVEL = 8;

/*
 * FR-ORG-011 / BR-ORG-08 - free analytical dimensions (product line,
 * channel, region...) with hierarchical values, used as optional tags on
 * any document: setTags() is exported for the other modules. A value that
 * is tagged anywhere cannot be deleted (409) - it is deactivated.
 */
@Injectable()
export class DimensionsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: OrgAuditService,
    private readonly settings: OrgSettingsService,
  ) {}

  async createDimension(
    dto: CreateDimensionDto,
    actorUserId: string,
  ): Promise<Dimension> {
    const knex = this.databaseService.getConnection();
    const settings = await this.settings.get();
    const code = dto.code.trim().toUpperCase();

    return knex.transaction(async (trx) => {
      const count = await trx('org_dimensions')
        .withSchema(APP)
        .where({ status: 'active' })
        .count<{ count: string }[]>('id as count');

      if (Number(count[0]?.count ?? 0) >= settings.max_dimensions) {
        throw new ForbiddenException({
          code: 'ENTITLEMENT_EXCEEDED',
          message: 'The number of analytical dimensions has reached its limit.',
          limit: settings.max_dimensions,
        });
      }

      let created: Dimension;

      try {
        const [row] = await trx('org_dimensions')
          .withSchema(APP)
          .insert({
            code,
            name_ar: dto.name_ar.trim(),
            name_en: dto.name_en?.trim() || null,
            description: dto.description?.trim() || null,
            created_by: actorUserId,
          })
          .returning<Dimension[]>(DIM_COLUMNS);

        created = row;
      } catch (error) {
        if (pgCode(error) === '23505') {
          throw new ConflictException({
            code: 'DIMENSION_CODE_EXISTS',
            message: 'A dimension with this code already exists.',
          });
        }

        throw error;
      }

      await this.audit.record(trx, {
        entity: 'dimension',
        entityId: created.id,
        eventType: 'analytical_dimension_changed',
        after: created,
        actorUserId,
      });

      return created;
    });
  }

  async updateDimension(
    id: string,
    dto: UpdateDimensionDto,
    actorUserId: string,
  ): Promise<Dimension> {
    const knex = this.databaseService.getConnection();
    const before = await this.requireDimension(knex, id);
    const patch: Record<string, unknown> = {};

    if (dto.name_ar !== undefined) patch.name_ar = dto.name_ar.trim();

    if (dto.name_en !== undefined) patch.name_en = dto.name_en.trim() || null;

    if (dto.description !== undefined) {
      patch.description = dto.description.trim() || null;
    }

    if (dto.status !== undefined) patch.status = dto.status;

    if (Object.keys(patch).length === 0) {
      throw new UnprocessableEntityException({
        code: 'DIMENSION_UPDATE_EMPTY',
        message: 'Send at least one field to change.',
      });
    }

    return knex.transaction(async (trx) => {
      const [after] = await trx('org_dimensions')
        .withSchema(APP)
        .where({ id })
        .update({ ...patch, updated_at: trx.fn.now() })
        .returning<Dimension[]>(DIM_COLUMNS);

      await this.audit.record(trx, {
        entity: 'dimension',
        entityId: id,
        eventType: 'analytical_dimension_changed',
        before,
        after,
        actorUserId,
      });

      return after;
    });
  }

  async deleteDimension(
    id: string,
    actorUserId: string,
  ): Promise<{ deleted: true }> {
    const knex = this.databaseService.getConnection();
    const before = await this.requireDimension(knex, id);

    await knex.transaction(async (trx) => {
      if (!(await tryHardDelete(trx, 'org_dimensions', id))) {
        throw new ConflictException({
          code: 'DIMENSION_IN_USE',
          message:
            'This dimension has values. Deactivate it instead (status = inactive).',
        });
      }

      await this.audit.record(trx, {
        entity: 'dimension',
        entityId: id,
        eventType: 'analytical_dimension_changed',
        before,
        actorUserId,
      });
    });

    return { deleted: true };
  }

  async listDimensions(status?: string): Promise<DimensionWithValues[]> {
    const knex = this.databaseService.getConnection();
    const builder = knex('org_dimensions')
      .withSchema(APP)
      .select<Dimension[]>(DIM_COLUMNS)
      .orderBy('code', 'asc');

    if (status === 'active' || status === 'inactive') {
      builder.where({ status });
    }

    const dimensions = await builder;
    const values = await knex('org_dimension_values')
      .withSchema(APP)
      .select<DimensionValue[]>(VALUE_COLUMNS)
      .orderBy('level', 'asc')
      .orderBy('code', 'asc');

    return dimensions.map((dimension) => ({
      ...dimension,
      values: this.toTree(
        values.filter((value) => value.dimension_id === dimension.id),
      ),
    }));
  }

  async getDimension(id: string): Promise<DimensionWithValues> {
    const knex = this.databaseService.getConnection();
    const dimension = await this.requireDimension(knex, id);
    const values = await knex('org_dimension_values')
      .withSchema(APP)
      .select<DimensionValue[]>(VALUE_COLUMNS)
      .where({ dimension_id: id })
      .orderBy('level', 'asc')
      .orderBy('code', 'asc');

    return { ...dimension, values: this.toTree(values) };
  }

  async createValue(
    dimensionId: string,
    dto: CreateDimensionValueDto,
    actorUserId: string,
  ): Promise<DimensionValue> {
    const knex = this.databaseService.getConnection();
    const dimension = await this.requireDimension(knex, dimensionId);

    if (dimension.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'DIMENSION_INACTIVE',
        message: 'The dimension is inactive.',
      });
    }

    const code = dto.code.trim().toUpperCase();

    return knex.transaction(async (trx) => {
      let level = 1;

      if (dto.parent_value_id) {
        const parent = await this.requireValue(trx, dto.parent_value_id);

        if (parent.dimension_id !== dimensionId) {
          throw new UnprocessableEntityException({
            code: 'DIMENSION_PARENT_OTHER_DIMENSION',
            message: 'The parent value belongs to another dimension.',
          });
        }

        level = parent.level + 1;

        if (level > MAX_LEVEL) {
          throw new UnprocessableEntityException({
            code: 'DIMENSION_VALUE_TOO_DEEP',
            message: `Values go at most ${MAX_LEVEL} levels deep.`,
          });
        }
      }

      let created: DimensionValue;

      try {
        const [row] = await trx('org_dimension_values')
          .withSchema(APP)
          .insert({
            dimension_id: dimensionId,
            parent_value_id: dto.parent_value_id ?? null,
            code,
            name_ar: dto.name_ar.trim(),
            name_en: dto.name_en?.trim() || null,
            level,
            created_by: actorUserId,
          })
          .returning<DimensionValue[]>(VALUE_COLUMNS);

        created = row;
      } catch (error) {
        if (pgCode(error) === '23505') {
          throw new ConflictException({
            code: 'DIMENSION_VALUE_CODE_EXISTS',
            message: 'This value code already exists in the dimension.',
          });
        }

        throw error;
      }

      await this.audit.record(trx, {
        entity: 'dimension_value',
        entityId: created.id,
        eventType: 'analytical_dimension_changed',
        after: created,
        actorUserId,
      });

      return created;
    });
  }

  async updateValue(
    dimensionId: string,
    valueId: string,
    dto: UpdateDimensionValueDto,
    actorUserId: string,
  ): Promise<DimensionValue> {
    const knex = this.databaseService.getConnection();
    const before = await this.requireValue(knex, valueId);

    if (before.dimension_id !== dimensionId) throw this.valueNotFound();

    const patch: Record<string, unknown> = {};

    if (dto.name_ar !== undefined) patch.name_ar = dto.name_ar.trim();

    if (dto.name_en !== undefined) patch.name_en = dto.name_en.trim() || null;

    if (dto.status !== undefined) patch.status = dto.status;

    if (Object.keys(patch).length === 0) {
      throw new UnprocessableEntityException({
        code: 'DIMENSION_UPDATE_EMPTY',
        message: 'Send at least one field to change.',
      });
    }

    return knex.transaction(async (trx) => {
      const [after] = await trx('org_dimension_values')
        .withSchema(APP)
        .where({ id: valueId })
        .update({ ...patch, updated_at: trx.fn.now() })
        .returning<DimensionValue[]>(VALUE_COLUMNS);

      await this.audit.record(trx, {
        entity: 'dimension_value',
        entityId: valueId,
        eventType: 'analytical_dimension_changed',
        before,
        after,
        actorUserId,
      });

      return after;
    });
  }

  async deleteValue(
    dimensionId: string,
    valueId: string,
    actorUserId: string,
  ): Promise<{ deleted: true }> {
    const knex = this.databaseService.getConnection();
    const before = await this.requireValue(knex, valueId);

    if (before.dimension_id !== dimensionId) throw this.valueNotFound();

    await knex.transaction(async (trx) => {
      if (!(await tryHardDelete(trx, 'org_dimension_values', valueId))) {
        throw new ConflictException({
          code: 'DIMENSION_VALUE_IN_USE',
          message:
            'This value is used by documents or has child values. Deactivate it instead (status = inactive).',
        });
      }

      await this.audit.record(trx, {
        entity: 'dimension_value',
        entityId: valueId,
        eventType: 'analytical_dimension_changed',
        before,
        actorUserId,
      });
    });

    return { deleted: true };
  }

  /* ------------------------------- tags -------------------------------- */

  /*
   * Replaces the tags of a document (zero or more values, at most one per
   * dimension). Dimensions are optional: an empty list clears the tags.
   * Exported so ACC / SAL / PUR can tag inside their own transaction.
   */
  async setTags(
    db: Db,
    entityType: string,
    entityId: string,
    valueIds: string[],
    actorUserId: string | null,
  ): Promise<DimensionTag[]> {
    const unique = [...new Set(valueIds)];
    const values =
      unique.length === 0
        ? []
        : await db('org_dimension_values as v')
            .withSchema(APP)
            .join('org_dimensions as d', 'd.id', 'v.dimension_id')
            .select<
              {
                id: string;
                dimension_id: string;
                v_status: string;
                d_status: string;
              }[]
            >(
              'v.id',
              'v.dimension_id',
              'v.status as v_status',
              'd.status as d_status',
            )
            .whereIn('v.id', unique);

    if (values.length !== unique.length) {
      throw new UnprocessableEntityException({
        code: 'DIMENSION_VALUE_NOT_FOUND',
        message: 'One of the dimension values does not exist.',
      });
    }

    const seen = new Set<string>();

    for (const value of values) {
      if (value.v_status !== 'active' || value.d_status !== 'active') {
        throw new UnprocessableEntityException({
          code: 'DIMENSION_VALUE_INACTIVE',
          message: 'An inactive dimension value cannot be chosen.',
          dimension_value_id: value.id,
        });
      }

      if (seen.has(value.dimension_id)) {
        throw new UnprocessableEntityException({
          code: 'DIMENSION_DUPLICATE_VALUE',
          message: 'Choose at most one value per dimension.',
          dimension_id: value.dimension_id,
        });
      }

      seen.add(value.dimension_id);
    }

    await db('org_dimension_tags')
      .withSchema(APP)
      .where({ entity_type: entityType, entity_id: entityId })
      .del();

    if (values.length > 0) {
      await db('org_dimension_tags')
        .withSchema(APP)
        .insert(
          values.map((value) => ({
            entity_type: entityType,
            entity_id: entityId,
            dimension_id: value.dimension_id,
            dimension_value_id: value.id,
            created_by: actorUserId,
          })),
        );
    }

    return this.tagsOf(db, entityType, entityId);
  }

  async replaceTags(
    dto: SetDimensionTagsDto,
    actorUserId: string,
  ): Promise<DimensionTag[]> {
    const knex = this.databaseService.getConnection();

    return knex.transaction(async (trx) => {
      const tags = await this.setTags(
        trx,
        dto.entity_type,
        dto.entity_id,
        dto.value_ids,
        actorUserId,
      );

      await this.audit.record(trx, {
        entity: 'dimension_tag',
        entityId: dto.entity_id,
        eventType: 'analytical_dimension_changed',
        after: { entity_type: dto.entity_type, value_ids: dto.value_ids },
        actorUserId,
      });

      return tags;
    });
  }

  listTags(query: ListTagsQueryDto): Promise<DimensionTag[]> {
    return this.tagsOf(
      this.databaseService.getConnection(),
      query.entity_type,
      query.entity_id,
    );
  }

  tagsOf(
    db: Db,
    entityType: string,
    entityId: string,
  ): Promise<DimensionTag[]> {
    return db('org_dimension_tags as t')
      .withSchema(APP)
      .join('org_dimensions as d', 'd.id', 't.dimension_id')
      .join('org_dimension_values as v', 'v.id', 't.dimension_value_id')
      .select<DimensionTag[]>(
        't.dimension_id',
        'd.code as dimension_code',
        't.dimension_value_id',
        'v.code as value_code',
        'v.name_ar as value_name_ar',
        'v.name_en as value_name_en',
      )
      .where({ 't.entity_type': entityType, 't.entity_id': entityId })
      .orderBy('d.code', 'asc');
  }

  /* ------------------------------ helpers ------------------------------ */

  private toTree(rows: DimensionValue[]): DimensionValueNode[] {
    const nodes = new Map<string, DimensionValueNode>(
      rows.map((row) => [row.id, { ...row, children: [] }]),
    );
    const roots: DimensionValueNode[] = [];

    for (const node of nodes.values()) {
      const parent = node.parent_value_id
        ? nodes.get(node.parent_value_id)
        : undefined;

      if (parent) parent.children.push(node);
      else roots.push(node);
    }

    return roots;
  }

  private async requireDimension(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<Dimension> {
    const row = await db('org_dimensions')
      .withSchema(APP)
      .select<Dimension[]>(DIM_COLUMNS)
      .where({ id })
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'DIMENSION_NOT_FOUND',
        message: 'Dimension was not found.',
      });
    }

    return row;
  }

  private async requireValue(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<DimensionValue> {
    const row = await db('org_dimension_values')
      .withSchema(APP)
      .select<DimensionValue[]>(VALUE_COLUMNS)
      .where({ id })
      .first();

    if (!row) throw this.valueNotFound();

    return row;
  }

  private valueNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'DIMENSION_VALUE_NOT_FOUND',
      message: 'Dimension value was not found.',
    });
  }
}
