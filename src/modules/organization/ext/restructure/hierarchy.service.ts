import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../../../database/database.service';
import { APP } from '../common/org.util';
import type { Db } from '../common/org.util';

export interface StructureNode {
  id: string;
  code: string;
  name: string;
  parent_branch_id: string | null;
  level_no: number;
}

interface BranchRow {
  id: string;
  code: string;
  name: string;
  parent_branch_id: string | null;
}

interface HistoryRow {
  branch_id: string;
  old_parent_branch_id: string | null;
}

/*
 * BR-ORG-19 - the tree as it was on a given day. The branches table holds
 * the structure of today; every applied restructure is kept in
 * org_branch_hierarchy_history, so the parent of a branch on day D is the
 * old parent of the first restructure applied AFTER D (or its current
 * parent when none). Consolidation and any historical report read the tree
 * through here, never from branches.hierarchy_path directly.
 */
@Injectable()
export class HierarchyService {
  constructor(private readonly databaseService: DatabaseService) {}

  async structureAsOf(day: string, db?: Db): Promise<StructureNode[]> {
    const connection = db ?? this.databaseService.getConnection();
    const branches = await connection('branches')
      .withSchema(APP)
      .select<BranchRow[]>('id', 'code', 'name', 'parent_branch_id')
      .whereNull('archived_at');
    const history = await connection('org_branch_hierarchy_history')
      .withSchema(APP)
      .select<HistoryRow[]>('branch_id', 'old_parent_branch_id')
      .where({ status: 'applied' })
      .where('effective_date', '>', day)
      .orderBy('effective_date', 'asc')
      .orderBy('created_at', 'asc');
    const parentAt = new Map<string, string | null>(
      branches.map((row) => [row.id, row.parent_branch_id]),
    );
    const done = new Set<string>();

    for (const row of history) {
      if (done.has(row.branch_id)) continue;

      done.add(row.branch_id);
      parentAt.set(row.branch_id, row.old_parent_branch_id);
    }

    const levelOf = (id: string): number => {
      let level = 0;
      let cursor: string | null | undefined = parentAt.get(id);
      const seen = new Set<string>([id]);

      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        level += 1;
        cursor = parentAt.get(cursor);
      }

      return level;
    };

    return branches.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      parent_branch_id: parentAt.get(row.id) ?? null,
      level_no: levelOf(row.id),
    }));
  }

  /* the root and everything below it in the given structure */
  descendantIds(nodes: StructureNode[], rootId: string): string[] {
    const children = new Map<string, string[]>();

    for (const node of nodes) {
      if (!node.parent_branch_id) continue;

      children.set(node.parent_branch_id, [
        ...(children.get(node.parent_branch_id) ?? []),
        node.id,
      ]);
    }

    const result: string[] = [];
    const queue: string[] = [rootId];

    while (queue.length > 0) {
      const id = queue.shift() as string;

      if (result.includes(id)) continue;

      result.push(id);
      queue.push(...(children.get(id) ?? []));
    }

    return result;
  }
}
