import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { CrmAuditService } from '../common/crm-audit.service';
import { hasCrmPermission } from '../common/crm-perms';
import type { CreateNoteDto, UpdateNoteDto } from '../dto/crm-extra.dto';

const APP = 'app';

export interface NoteRow {
  id: string;
  customer_id: string;
  body: string;
  visibility: string;
  is_pinned: boolean;
  created_at: Date;
  updated_at: Date | null;
  created_by: string;
}

/*
 * FR-CRM-009 — internal notes (up to 1000 chars), visible to all staff or
 * to managers only. The filter is applied here, on the server.
 */
@Injectable()
export class NotesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: CrmAuditService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private canSeeManagerNotes(user: AuthenticatedUserContext): boolean {
    return hasCrmPermission(user, 'crm.note.manage');
  }

  private async assertCustomer(customerId: string): Promise<void> {
    const row = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .select<{ id: string }[]>('id')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'Customer was not found.',
      });
    }
  }

  async list(customerId: string, user: AuthenticatedUserContext) {
    await this.assertCustomer(customerId);

    const q = this.db()('crm_customer_notes as n')
      .withSchema(APP)
      .leftJoin('users as u', 'u.id', 'n.created_by')
      .where('n.customer_id', customerId)
      .select(
        'n.id',
        'n.customer_id',
        'n.body',
        'n.visibility',
        'n.is_pinned',
        'n.created_at',
        'n.updated_at',
        'n.created_by',
        'u.full_name as created_by_name',
        'u.full_name as author_name',
      )
      .orderBy([
        { column: 'n.is_pinned', order: 'desc' },
        { column: 'n.created_at', order: 'desc' },
      ]);

    if (!this.canSeeManagerNotes(user)) q.where('n.visibility', 'all');

    return q;
  }

  async create(
    customerId: string,
    dto: CreateNoteDto,
    user: AuthenticatedUserContext,
  ): Promise<NoteRow> {
    await this.assertCustomer(customerId);

    if (dto.visibility === 'managers' && !this.canSeeManagerNotes(user)) {
      throw new ForbiddenException({
        code: 'CRM_NOTE_MANAGERS_ONLY',
        message: 'Only managers can write a managers-only note.',
      });
    }

    const [row] = await this.db()('crm_customer_notes')
      .withSchema(APP)
      .insert({
        customer_id: customerId,
        body: dto.body,
        visibility: dto.visibility ?? 'all',
        is_pinned: dto.is_pinned ?? false,
        created_by: user.claims.sub,
      })
      .returning<NoteRow[]>('*');

    await this.audit.record({
      customerId,
      entityType: 'crm_note',
      entityId: row.id,
      eventType: 'note_created',
      after: { visibility: row.visibility, is_pinned: row.is_pinned },
      actorUserId: user.claims.sub,
    });

    return row;
  }

  async update(
    customerId: string,
    noteId: string,
    dto: UpdateNoteDto,
    user: AuthenticatedUserContext,
  ): Promise<NoteRow> {
    const before = await this.db()('crm_customer_notes')
      .withSchema(APP)
      .where({ id: noteId, customer_id: customerId })
      .select<NoteRow[]>('*')
      .first();

    if (
      !before ||
      (before.visibility === 'managers' && !this.canSeeManagerNotes(user))
    ) {
      throw new NotFoundException({
        code: 'CRM_NOTE_NOT_FOUND',
        message: 'Note was not found.',
      });
    }

    if (dto.visibility === 'managers' && !this.canSeeManagerNotes(user)) {
      throw new ForbiddenException({
        code: 'CRM_NOTE_MANAGERS_ONLY',
        message: 'Only managers can write a managers-only note.',
      });
    }

    const patch: Record<string, unknown> = {};
    if (dto.body !== undefined) patch.body = dto.body;
    if (dto.visibility !== undefined) patch.visibility = dto.visibility;
    if (dto.is_pinned !== undefined) patch.is_pinned = dto.is_pinned;

    if (Object.keys(patch).length === 0) return before;

    const [row] = await this.db()('crm_customer_notes')
      .withSchema(APP)
      .where({ id: noteId })
      .update({ ...patch, updated_at: this.db().fn.now() })
      .returning<NoteRow[]>('*');

    await this.audit.record({
      customerId,
      entityType: 'crm_note',
      entityId: noteId,
      eventType: 'note_updated',
      before: { body: before.body, visibility: before.visibility },
      after: { body: row.body, visibility: row.visibility },
      actorUserId: user.claims.sub,
    });

    return row;
  }

  async remove(
    customerId: string,
    noteId: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    const before = await this.db()('crm_customer_notes')
      .withSchema(APP)
      .where({ id: noteId, customer_id: customerId })
      .select<NoteRow[]>('*')
      .first();

    if (
      !before ||
      (before.visibility === 'managers' && !this.canSeeManagerNotes(user))
    ) {
      throw new NotFoundException({
        code: 'CRM_NOTE_NOT_FOUND',
        message: 'Note was not found.',
      });
    }

    await this.db()('crm_customer_notes')
      .withSchema(APP)
      .where({ id: noteId })
      .delete();

    await this.audit.record({
      customerId,
      entityType: 'crm_note',
      entityId: noteId,
      eventType: 'note_removed',
      before,
      actorUserId: user.claims.sub,
    });
  }
}
