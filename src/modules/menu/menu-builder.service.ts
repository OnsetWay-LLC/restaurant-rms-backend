import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import { MenuBrandingRepository } from './menu-branding.repository';
import {
  builderEnabledAt,
  builderExtra,
  builderSetupOf,
  builderSnapshot,
  builderTemplate,
  checkBuilderPicks,
  isBuilderKind,
} from './menu-builder';
import type { BuilderIssue, BuilderPick } from './menu-builder';

export interface ResolvedBuilder {
  /* what is stored on the line: kind + picks with display names and prices of that moment */
  snapshot: ReturnType<typeof builderSnapshot>;
  /* what the picks add to the price of ONE unit (4 decimals) */
  extra: string;
}

/*
 * E4: checks the "build your order" picks of a line against the template
 * PUBLISHED for the order's branch, and prices them from that template.
 * The same call serves POS, QR, kiosk and the store.
 */
@Injectable()
export class MenuBuilderService {
  constructor(private readonly branding: MenuBrandingRepository) {}

  /* null / missing builder = a normal line */
  async resolve(
    branchId: string,
    item: { id: string; builder?: string | null },
    input: unknown,
  ): Promise<ResolvedBuilder | null> {
    if (input === undefined || input === null) return null;

    const fail = (details: BuilderIssue[]): never => {
      throw new UnprocessableEntityException({
        code: 'MNU_BUILDER_INVALID',
        message: 'The "build your order" selection is not valid.',
        details,
      });
    };
    const body = input as { kind?: unknown; picks?: unknown };

    if (
      typeof input !== 'object' ||
      typeof body.kind !== 'string' ||
      !Array.isArray(body.picks)
    ) {
      return fail([{ code: 'invalid_shape' }]);
    }

    const published = await this.branding.find('published');
    const digital = (published?.settings?.digital ?? undefined) as
      Record<string, unknown> | undefined;

    if (!builderEnabledAt(digital, branchId)) {
      return fail([{ code: 'disabled', branch_id: branchId }]);
    }

    if (!item.builder || item.builder !== body.kind) {
      return fail([
        {
          code: 'kind_mismatch',
          item_id: item.id,
          kind: body.kind,
          item_kind: item.builder ?? null,
        },
      ]);
    }

    const setup = isBuilderKind(body.kind)
      ? builderSetupOf(digital, body.kind)
      : null;

    if (!setup) return fail([{ code: 'kind_not_offered', kind: body.kind }]);

    const template = builderTemplate(body.kind, setup);
    const issues = checkBuilderPicks(template, body.picks);

    if (issues.length > 0) return fail(issues);

    const picks = body.picks as BuilderPick[];

    return {
      snapshot: builderSnapshot(template, picks),
      extra: builderExtra(template, picks),
    };
  }
}

/* the picks of a stored snapshot (for duplicate / reorder): the same shape the client sends */
export function picksOfSnapshot(
  snapshot: unknown,
): { kind: string; picks: BuilderPick[] } | null {
  if (typeof snapshot !== 'object' || snapshot === null) return null;

  const { kind, picks } = snapshot as { kind?: unknown; picks?: unknown };

  if (typeof kind !== 'string' || !Array.isArray(picks)) return null;

  return {
    kind,
    picks: (picks as BuilderPick[]).map((p) => ({
      group_id: p.group_id,
      option_id: p.option_id,
    })),
  };
}
