import type { Knex } from 'knex';

const APP = 'app';

/*
 * X1_REMAINING (2026-11-10): closes the known code gaps of the earlier waves.
 *
 * 1. glue_settings: POS table-hold mode + window (warn / confirm / block a
 *    dine-in order on a table a booked reservation holds), CRM blacklist mode
 *    for the POS (off / warn / block), central numbering of journal entries.
 * 2. drc_reservations.pos_order_id: the POS order that seated the reservation.
 * 3. prd_pick_lines: manual batch override at pick time (BR-PRD-02).
 * 4. qr_kiosk_orders: refund tracking when a card approval arrives for an
 *    order that was already cancelled.
 * 5. doc_numbering_settings: acc_journal is wired (journal entry numbers).
 *
 * No sequences (uuid keys), so no sequence grants are needed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.glue_settings
      ADD COLUMN IF NOT EXISTS pos_table_hold_mode varchar(10) NOT NULL DEFAULT 'warn',
      ADD COLUMN IF NOT EXISTS pos_table_hold_minutes integer NOT NULL DEFAULT 30,
      ADD COLUMN IF NOT EXISTS crm_blacklist_mode varchar(10) NOT NULL DEFAULT 'block',
      ADD COLUMN IF NOT EXISTS journal_numbering_central boolean NOT NULL DEFAULT true;
    ALTER TABLE ${APP}.glue_settings
      ADD CONSTRAINT ck_glue_hold_mode CHECK (pos_table_hold_mode IN ('off','warn','confirm','block')),
      ADD CONSTRAINT ck_glue_hold_minutes CHECK (pos_table_hold_minutes BETWEEN 5 AND 240),
      ADD CONSTRAINT ck_glue_blacklist_mode CHECK (crm_blacklist_mode IN ('off','warn','block'));

    ALTER TABLE ${APP}.drc_reservations
      ADD COLUMN IF NOT EXISTS pos_order_id uuid NULL REFERENCES ${APP}.pos_orders(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS ix_drc_reservations_pos_order
      ON ${APP}.drc_reservations (pos_order_id) WHERE pos_order_id IS NOT NULL;

    ALTER TABLE ${APP}.prd_pick_lines
      ADD COLUMN IF NOT EXISTS override_batches jsonb NULL,
      ADD COLUMN IF NOT EXISTS override_allow_expired boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS override_by uuid NULL,
      ADD COLUMN IF NOT EXISTS override_at timestamptz NULL;

    ALTER TABLE ${APP}.qr_kiosk_orders
      ADD COLUMN IF NOT EXISTS refund_status varchar(20) NULL,
      ADD COLUMN IF NOT EXISTS refund_ref varchar(100) NULL,
      ADD COLUMN IF NOT EXISTS refund_note varchar(300) NULL,
      ADD COLUMN IF NOT EXISTS refund_attempts integer NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS late_approval_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS late_check_until timestamptz NULL,
      ADD COLUMN IF NOT EXISTS refund_updated_at timestamptz NULL;
    ALTER TABLE ${APP}.qr_kiosk_orders
      ADD CONSTRAINT ck_qr_kiosk_refund_status CHECK (
        refund_status IS NULL
        OR refund_status IN ('pending','refunded','manual_required','failed','resolved')
      );
    CREATE INDEX IF NOT EXISTS ix_qr_kiosk_orders_refund
      ON ${APP}.qr_kiosk_orders (refund_status, created_at DESC) WHERE refund_status IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ix_qr_kiosk_orders_late
      ON ${APP}.qr_kiosk_orders (late_check_until) WHERE late_check_until IS NOT NULL AND refund_status IS NULL;

    UPDATE ${APP}.doc_numbering_settings SET wired = true WHERE doc_type = 'acc_journal';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    UPDATE ${APP}.doc_numbering_settings SET wired = false WHERE doc_type = 'acc_journal';

    DROP INDEX IF EXISTS ${APP}.ix_qr_kiosk_orders_late;
    DROP INDEX IF EXISTS ${APP}.ix_qr_kiosk_orders_refund;
    ALTER TABLE ${APP}.qr_kiosk_orders
      DROP CONSTRAINT IF EXISTS ck_qr_kiosk_refund_status,
      DROP COLUMN IF EXISTS refund_updated_at,
      DROP COLUMN IF EXISTS late_check_until,
      DROP COLUMN IF EXISTS late_approval_at,
      DROP COLUMN IF EXISTS refund_attempts,
      DROP COLUMN IF EXISTS refund_note,
      DROP COLUMN IF EXISTS refund_ref,
      DROP COLUMN IF EXISTS refund_status;

    ALTER TABLE ${APP}.prd_pick_lines
      DROP COLUMN IF EXISTS override_at,
      DROP COLUMN IF EXISTS override_by,
      DROP COLUMN IF EXISTS override_allow_expired,
      DROP COLUMN IF EXISTS override_batches;

    DROP INDEX IF EXISTS ${APP}.ix_drc_reservations_pos_order;
    ALTER TABLE ${APP}.drc_reservations DROP COLUMN IF EXISTS pos_order_id;

    ALTER TABLE ${APP}.glue_settings
      DROP CONSTRAINT IF EXISTS ck_glue_blacklist_mode,
      DROP CONSTRAINT IF EXISTS ck_glue_hold_minutes,
      DROP CONSTRAINT IF EXISTS ck_glue_hold_mode,
      DROP COLUMN IF EXISTS journal_numbering_central,
      DROP COLUMN IF EXISTS crm_blacklist_mode,
      DROP COLUMN IF EXISTS pos_table_hold_minutes,
      DROP COLUMN IF EXISTS pos_table_hold_mode;
  `);
}
