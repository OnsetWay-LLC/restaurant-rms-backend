import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { isBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { findBranches } from '../delivery.db';
import { isUniqueViolation, money, similarity } from '../delivery.helpers';

import {
  CatalogQueryDto,
  CoverageQueryDto,
  CreateMappingDto,
  ImportCatalogDto,
  ListMappingsQueryDto,
  SuggestMappingsDto,
} from './dto/mapping.dto';
import { MappingsRepository } from './mappings.repository';
import type { MenuTarget } from './mappings.repository';
import { SUGGEST_THRESHOLD } from './mappings.types';
import type {
  CatalogEntry,
  CatalogImportResult,
  MappingCoverage,
  MappingSuggestion,
  MenuMapping,
  MenuMappingView,
  SuggestionTarget,
} from './mappings.types';

/*
 * FR-DLV-015 — the platform menu (catalog) and its mapping to our menu:
 * one to one, composite (a platform meal = several items / combos), and
 * modifier options. A mapping is never edited: void it and add a new one.
 */
@Injectable()
export class MappingsService {
  constructor(private readonly repository: MappingsRepository) {}

  /* ------------------------------ catalog --------------------------- */

  async catalog(
    providerId: string,
    query: CatalogQueryDto,
    scope: DataScope,
  ): Promise<CatalogEntry[]> {
    await this.loadProvider(providerId);
    this.assertReadable(scope, query.branch_id ?? null);

    return this.repository.catalog(this.repository.knex, providerId, {
      branch_id: query.branch_id ?? null,
      kind: query.kind,
      search: query.search?.trim() || undefined,
    });
  }

  /*
   * Upsert by code (per branch and kind); replace = true removes codes
   * missing from the file.
   */
  async importCatalog(
    providerId: string,
    dto: ImportCatalogDto,
    actorUserId: string,
  ): Promise<CatalogImportResult> {
    await this.loadProvider(providerId, true);

    const branchId = dto.branch_id ?? null;
    const kind = dto.kind ?? 'item';

    if (branchId) await this.assertProviderBranch(providerId, branchId);

    const seen = new Set<string>();

    dto.entries.forEach((entry, index) => {
      const code = entry.code.trim();

      if (seen.has(code.toLowerCase())) {
        throw new UnprocessableEntityException({
          code: 'DLV_CATALOG_DUPLICATE_CODE',
          message: `Line ${index + 1}: code ${code} is repeated.`,
          line_no: index + 1,
        });
      }

      seen.add(code.toLowerCase());
    });

    return this.repository.knex.transaction(async (trx) => {
      await this.repository.lockProvider(trx, providerId);

      const existing = new Map(
        (
          await this.repository.catalog(trx, providerId, {
            branch_id: branchId,
            exact_branch: true,
            kind,
          })
        ).map((row) => [row.code, row]),
      );
      const inserts: Record<string, unknown>[] = [];
      let updated = 0;

      for (const entry of dto.entries) {
        const code = entry.code.trim();
        const price = entry.price === undefined ? null : money(entry.price);
        const current = existing.get(code);

        if (current) {
          existing.delete(code);
          await this.repository.updateCatalog(trx, current.id, {
            name: entry.name.trim(),
            price,
            imported_at: trx.fn.now(),
            imported_by: actorUserId,
          });
          updated += 1;
        } else {
          inserts.push({
            provider_id: providerId,
            branch_id: branchId,
            kind,
            code,
            name: entry.name.trim(),
            price,
            imported_by: actorUserId,
          });
        }
      }

      await this.repository.insertCatalog(trx, inserts);

      const removed = dto.replace
        ? [...existing.values()].map((row) => row.id)
        : [];

      await this.repository.deleteCatalog(trx, removed);

      return { added: inserts.length, updated, removed: removed.length };
    });
  }

  /* ------------------------------ suggestions ----------------------- */

  async suggest(
    providerId: string,
    dto: SuggestMappingsDto,
    scope: DataScope,
  ): Promise<MappingSuggestion[]> {
    await this.loadProvider(providerId);

    const branchId = dto.branch_id ?? null;
    const kind = dto.kind ?? 'item';

    this.assertReadable(scope, branchId);

    const mapped = new Set(
      (
        await this.repository.mappings(this.repository.knex, providerId, {
          branch_id: branchId,
          exact_branch: true,
          kind,
        })
      ).map((row) => row.provider_code),
    );
    const entries = (
      await this.repository.catalog(this.repository.knex, providerId, {
        branch_id: branchId,
        exact_branch: true,
        kind,
      })
    ).filter((entry) => !mapped.has(entry.code));
    const targets: (MenuTarget & {
      target_type: SuggestionTarget['target_type'];
    })[] =
      kind === 'item'
        ? [
            ...(await this.repository.sellable('mnu_items', branchId)).map(
              (row) => ({
                ...row,
                target_type: 'menu_item' as const,
              }),
            ),
            ...(await this.repository.sellable('mnu_combos', branchId)).map(
              (row) => ({
                ...row,
                target_type: 'combo' as const,
              }),
            ),
          ]
        : (await this.repository.targets('mnu_modifier_options'))
            .filter((row) => row.status === 'active')
            .map((row) => ({
              ...row,
              target_type: 'modifier_option' as const,
            }));

    const suggestions: MappingSuggestion[] = [];

    for (const entry of entries) {
      const scored = targets
        .map((target) => ({
          target_type: target.target_type,
          target_id: target.id,
          name: target.name,
          score: Math.max(
            ...[target.name, ...Object.values(target.names ?? {})]
              .filter(
                (name): name is string =>
                  typeof name === 'string' && name.length > 0,
              )
              .map((name) => similarity(entry.name, name)),
          ),
        }))
        .filter((target) => target.score >= SUGGEST_THRESHOLD)
        .sort((a, b) => b.score - a.score)
        .map((target) => ({
          ...target,
          score: Number(target.score.toFixed(4)),
        }));

      if (scored.length > 0) {
        suggestions.push({
          catalog_id: entry.id,
          provider_code: entry.code,
          provider_name: entry.name,
          best: scored[0],
          alternatives: scored.slice(1, 4),
        });
      }
    }

    return suggestions;
  }

  /* ------------------------------ mappings -------------------------- */

  async list(
    providerId: string,
    query: ListMappingsQueryDto,
    scope: DataScope,
  ): Promise<MenuMappingView[]> {
    await this.loadProvider(providerId);
    this.assertReadable(scope, query.branch_id ?? null);

    return this.views(
      await this.repository.mappings(this.repository.knex, providerId, {
        branch_id: query.branch_id ?? null,
        kind: query.kind,
        status: query.status,
        search: query.search?.trim() || undefined,
      }),
    );
  }

  async create(
    providerId: string,
    dto: CreateMappingDto,
    actorUserId: string,
  ): Promise<MenuMappingView> {
    await this.loadProvider(providerId, true);

    const branchId = dto.branch_id ?? null;

    if (branchId) await this.assertProviderBranch(providerId, branchId);

    const code = dto.provider_code.trim();
    const items: Record<string, unknown>[] = [];
    let mappingType = dto.mapping_type ?? 'one_to_one';

    if (dto.kind === 'modifier') {
      if (!dto.modifier_option_id || (dto.components?.length ?? 0) > 0) {
        throw this.invalid(
          'A modifier mapping needs modifier_option_id and no components.',
        );
      }

      const [option] = await this.repository.targets('mnu_modifier_options', [
        dto.modifier_option_id,
      ]);

      if (!option || option.status !== 'active') {
        throw this.invalid(
          'The modifier option was not found or is not active.',
        );
      }

      mappingType = 'one_to_one';
    } else {
      const components = dto.components ?? [];

      if (dto.modifier_option_id || components.length === 0) {
        throw this.invalid(
          'An item mapping needs components and no modifier_option_id.',
        );
      }

      const itemIds = components.flatMap((row) =>
        row.menu_item_id ? [row.menu_item_id] : [],
      );
      const comboIds = components.flatMap((row) =>
        row.combo_id ? [row.combo_id] : [],
      );
      const found = new Map(
        [
          ...(await this.repository.targets('mnu_items', itemIds)),
          ...(await this.repository.targets('mnu_combos', comboIds)),
        ].map((row) => [row.id, row]),
      );

      components.forEach((row, index) => {
        if (Boolean(row.menu_item_id) === Boolean(row.combo_id)) {
          throw this.invalid(
            `Component ${index + 1}: give menu_item_id or combo_id.`,
          );
        }

        const target = found.get((row.menu_item_id ?? row.combo_id) as string);

        if (!target || target.archived_at || target.status !== 'active') {
          throw this.invalid(
            `Component ${index + 1}: not found or not active.`,
          );
        }

        items.push({
          menu_item_id: row.menu_item_id ?? null,
          combo_id: row.combo_id ?? null,
          quantity: (row.quantity ?? 1).toFixed(4),
          sort_order: index,
        });
      });

      const single =
        components.length === 1 && (components[0].quantity ?? 1) === 1;

      if (mappingType === 'one_to_one' && !single) {
        throw this.invalid(
          'one_to_one maps to exactly one item / combo with quantity 1.',
        );
      }

      if (mappingType === 'composite' && single) {
        throw this.invalid(
          'composite needs several components (or a quantity above 1).',
        );
      }
    }

    const catalogName = (
      await this.repository.catalog(this.repository.knex, providerId, {
        branch_id: branchId,
        exact_branch: true,
        kind: dto.kind,
      })
    ).find((row) => row.code === code)?.name;

    try {
      const id = await this.repository.knex.transaction(async (trx) => {
        await this.repository.lockProvider(trx, providerId);

        return this.repository.insertMapping(
          trx,
          {
            provider_id: providerId,
            branch_id: branchId,
            kind: dto.kind,
            provider_code: code,
            provider_name: dto.provider_name?.trim() || catalogName || null,
            modifier_option_id:
              dto.kind === 'modifier' ? dto.modifier_option_id : null,
            mapping_type: mappingType,
            match_source:
              dto.similarity_score === undefined
                ? 'manual'
                : 'suggested_confirmed',
            similarity_score:
              dto.similarity_score === undefined
                ? null
                : dto.similarity_score.toFixed(4),
            status: 'active',
            created_by: actorUserId,
          },
          items,
        );
      });
      const [view] = await this.views(
        await this.repository.mappings(this.repository.knex, providerId, {
          ids: [id],
        }),
      );

      return view;
    } catch (error) {
      if (isUniqueViolation(error, 'uq_dlv_menu_mappings_active')) {
        throw new ConflictException({
          code: 'DLV_MAPPING_DUPLICATE',
          message:
            'This platform code is already mapped. Void the old mapping first.',
        });
      }

      throw error;
    }
  }

  async void(id: string, actorUserId: string): Promise<MenuMappingView> {
    const mapping = await this.repository.findMapping(this.repository.knex, id);

    if (!mapping) {
      throw new NotFoundException({
        code: 'DLV_MAPPING_NOT_FOUND',
        message: 'Mapping was not found.',
      });
    }

    if (mapping.status === 'void') {
      throw new ConflictException({
        code: 'DLV_MAPPING_ALREADY_VOID',
        message: 'The mapping is already void.',
      });
    }

    await this.repository.voidMapping(this.repository.knex, id, actorUserId);

    const [view] = await this.views(
      await this.repository.mappings(
        this.repository.knex,
        mapping.provider_id,
        {
          ids: [id],
          status: 'all',
        },
      ),
    );

    return view;
  }

  /*
   * For a branch: its own catalog / mappings plus the shared ones (a
   * branch mapping wins over a shared one with the same code).
   */
  async coverage(
    providerId: string,
    query: CoverageQueryDto,
    scope: DataScope,
  ): Promise<MappingCoverage> {
    await this.loadProvider(providerId);

    const branchId = query.branch_id ?? null;

    this.assertReadable(scope, branchId);

    const catalog = await this.repository.catalog(
      this.repository.knex,
      providerId,
      {
        branch_id: branchId,
      },
    );
    const mappings = await this.views(
      await this.repository.mappings(this.repository.knex, providerId, {
        branch_id: branchId,
      }),
    );
    const effective = new Map<string, MenuMappingView>();

    for (const mapping of mappings) {
      const key = `${mapping.kind}:${mapping.provider_code}`;
      const current = effective.get(key);

      if (
        !current ||
        (current.branch_id === null && mapping.branch_id !== null)
      ) {
        effective.set(key, mapping);
      }
    }

    const codes = new Map<string, CatalogEntry>();

    for (const entry of catalog) {
      const key = `${entry.kind}:${entry.code}`;
      const current = codes.get(key);

      if (
        !current ||
        (current.branch_id === null && entry.branch_id !== null)
      ) {
        codes.set(key, entry);
      }
    }

    const used = new Set(
      [...effective.values()].flatMap((mapping) =>
        mapping.components.map((row) => row.menu_item_id ?? row.combo_id),
      ),
    );
    const sold = [
      ...(await this.repository.sellable('mnu_items', branchId)).map((row) => ({
        target_type: 'menu_item' as const,
        id: row.id,
        name: row.name,
      })),
      ...(await this.repository.sellable('mnu_combos', branchId)).map(
        (row) => ({
          target_type: 'combo' as const,
          id: row.id,
          name: row.name,
        }),
      ),
    ];

    return {
      branch_id: branchId,
      catalog_total: codes.size,
      mapped: [...codes.keys()].filter((key) => effective.has(key)).length,
      catalog_unmapped: [...codes.entries()]
        .filter(([key]) => !effective.has(key))
        .map(([, entry]) => entry),
      broken: [...effective.values()].filter((mapping) => mapping.broken),
      system_not_on_platform: sold.filter((row) => !used.has(row.id)),
    };
  }

  /* ------------------------------ helpers --------------------------- */

  private async views(mappings: MenuMapping[]): Promise<MenuMappingView[]> {
    const items = await this.repository.mappingItems(
      mappings.map((row) => row.id),
    );
    const targets = new Map(
      [
        ...(await this.repository.targets('mnu_items', [
          ...new Set(
            items.flatMap((row) =>
              row.menu_item_id ? [row.menu_item_id] : [],
            ),
          ),
        ])),
        ...(await this.repository.targets('mnu_combos', [
          ...new Set(
            items.flatMap((row) => (row.combo_id ? [row.combo_id] : [])),
          ),
        ])),
      ].map((row) => [row.id, row]),
    );
    const options = new Map(
      (
        await this.repository.targets('mnu_modifier_options', [
          ...new Set(
            mappings.flatMap((row) =>
              row.modifier_option_id ? [row.modifier_option_id] : [],
            ),
          ),
        ])
      ).map((row) => [row.id, row]),
    );

    return mappings.map((mapping) => {
      const components = items
        .filter((row) => row.mapping_id === mapping.id)
        .map((row) => {
          const target = targets.get(
            (row.menu_item_id ?? row.combo_id) as string,
          );

          return {
            menu_item_id: row.menu_item_id,
            combo_id: row.combo_id,
            name: target?.name ?? '',
            quantity: row.quantity,
            status: target?.status ?? 'archived',
            archived: !target || target.archived_at !== null,
          };
        });
      const option = mapping.modifier_option_id
        ? options.get(mapping.modifier_option_id)
        : undefined;

      return {
        ...mapping,
        components,
        modifier_option: option
          ? { id: option.id, name: option.name, status: option.status }
          : null,
        broken:
          mapping.kind === 'modifier'
            ? !option || option.status !== 'active'
            : components.some((row) => row.archived || row.status !== 'active'),
      };
    });
  }

  private assertReadable(scope: DataScope, branchId: string | null): void {
    if (branchId && !isBranchInScope(scope, branchId)) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }
  }

  private async assertProviderBranch(
    providerId: string,
    branchId: string,
  ): Promise<void> {
    const [branch] = await findBranches(this.repository.knex, [branchId]);

    if (!branch || branch.archived_at) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    if (!(await this.repository.providerHasBranch(providerId, branchId))) {
      throw new UnprocessableEntityException({
        code: 'DLV_PROVIDER_BRANCH_NOT_LINKED',
        message: 'The delivery company does not work with this branch.',
      });
    }
  }

  private invalid(message: string): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'DLV_INVALID_MAPPING',
      message,
    });
  }

  private async loadProvider(id: string, forChange = false): Promise<void> {
    const provider = await this.repository.provider(id);

    if (!provider) {
      throw new NotFoundException({
        code: 'DLV_PROVIDER_NOT_FOUND',
        message: 'Delivery company was not found.',
      });
    }

    if (forChange && provider.archived_at) {
      throw new ConflictException({
        code: 'DLV_PROVIDER_ARCHIVED',
        message: 'The delivery company is archived.',
      });
    }
  }
}
