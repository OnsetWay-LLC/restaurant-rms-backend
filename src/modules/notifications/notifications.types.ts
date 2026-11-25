import type {
  NotificationCategory,
  NotificationPriority,
} from './notification-types';

/*
 * NTF — the shape the frontend reads (contract 2026-10-14). `id` is the
 * id of the user's row (one per user), so a user can only reach his own.
 */
export interface NotificationView {
  id: string;
  type: string;
  category: NotificationCategory;
  priority: NotificationPriority;
  params: Record<string, unknown>;
  entity: { kind: string; id: string; label: string | null } | null;
  branch: { id: string; name: string } | null;
  actor: { user_id: string; name: string; avatar_url: null } | null;
  group: { key: string; count: number } | null;
  is_read: boolean;
  read_at: Date | null;
  resolved_at: Date | null;
  archived_at: Date | null;
  created_at: Date;
}

export interface InboxRow {
  id: string;
  read_at: Date | null;
  resolved_at: Date | null;
  archived_at: Date | null;
  created_at: Date;
  cursor_ts: string;
  group_key: string | null;
  group_count: number;
  type: string;
  category: NotificationCategory;
  priority: NotificationPriority;
  params: Record<string, unknown>;
  entity_kind: string | null;
  entity_id: string | null;
  entity_label: string | null;
  branch_id: string | null;
  branch_name: string | null;
  actor_user_id: string | null;
  actor_name: string | null;
}

export interface InboxFilter {
  status?: 'all' | 'unread' | 'read';
  priority?: NotificationPriority;
  categories?: string[];
  q?: string;
  branch_id?: string;
  from?: string;
  to?: string;
}

export interface NotificationCounts {
  all: number;
  unread: number;
  read: number;
  urgent: number;
  action_pending: number;
  by_category: Record<string, number>;
}

export interface CategoryPreference {
  category: NotificationCategory;
  in_app: boolean;
  email: boolean;
  push: boolean;
  available: { email: boolean; push: boolean };
  locked: string[];
}

export interface NotificationPreferences {
  categories: CategoryPreference[];
  muted_types: string[];
  quiet_hours: { enabled: boolean; from: string | null; to: string | null };
}

export interface PreferencesRow {
  user_id: string;
  categories: Record<
    string,
    { in_app?: boolean; email?: boolean; push?: boolean }
  >;
  muted_types: string[];
  quiet_enabled: boolean;
  quiet_from: string | null;
  quiet_to: string | null;
}

/*
 * What a module sends to NotificationsService.notify().
 */
export interface NotifyInput {
  type: string;
  params?: Record<string, unknown>;
  entity?: { kind: string; id: string; label?: string | null };
  branchId?: string | null;
  actorUserId?: string | null;
  /*
   * Who receives it: these users and / or every active user that has
   * the permission on branchId (or restaurant-wide; branchId null =
   * restaurant-wide only).
   */
  recipients: {
    userIds?: (string | null | undefined)[];
    permissions?: { code: string; branchId: string | null }[];
  };
  /*
   * Never delivered to these users (e.g. the requester who cannot
   * approve his own request).
   */
  excludeUserIds?: (string | null | undefined)[];
  /*
   * Same key for the same user within one hour → one row with a count.
   */
  groupKey?: string;
  /*
   * Same key → the event is stored once (double click, retry).
   */
  dedupeKey?: string;
  /*
   * Z2_FIN - channels beyond the in-app inbox. true = a system rule forces the
   * channel for every recipient (e.g. the cheque alert e-mail switch); the
   * user's own e-mail / push preference is ignored (a muted type still wins).
   * Left out, a channel is used only when the user switched it on in his
   * preferences AND the channel is configured. in_app: false = e-mail / push
   * only, no inbox row.
   */
  deliver?: { in_app?: boolean; email?: boolean; push?: boolean };
}

/*
 * Z2_FIN - what notify() did, so a caller can report honestly (e.g. the
 * cheque alert log). queued = waiting in the delivery queue; skipped = the
 * channel is not configured (nothing will be sent).
 */
export interface NotifyResult {
  notification_id: string | null;
  in_app: number;
  email: { queued: number; skipped: number };
  push: { queued: number; skipped: number };
}
