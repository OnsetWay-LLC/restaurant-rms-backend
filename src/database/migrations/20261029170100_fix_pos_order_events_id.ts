import type { Knex } from 'knex';

const APP = 'app';

/*
 * pos_order_events.id was a bigserial: the application database role has
 * no USAGE on sequences (every other table uses uuid ids). Switch it to a
 * uuid default. Ordering is by (order_id, seq), so nothing depends on id.
 * No-op where the table was already created with a uuid id.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    DO $$
    BEGIN
      IF (SELECT data_type FROM information_schema.columns
           WHERE table_schema = '${APP}' AND table_name = 'pos_order_events'
             AND column_name = 'id') = 'bigint' THEN
        ALTER TABLE ${APP}.pos_order_events DROP CONSTRAINT pos_order_events_pkey;
        ALTER TABLE ${APP}.pos_order_events ALTER COLUMN id DROP DEFAULT;
        ALTER TABLE ${APP}.pos_order_events
          ALTER COLUMN id TYPE uuid USING gen_random_uuid();
        ALTER TABLE ${APP}.pos_order_events
          ALTER COLUMN id SET DEFAULT gen_random_uuid();
        ALTER TABLE ${APP}.pos_order_events ADD PRIMARY KEY (id);
        DROP SEQUENCE IF EXISTS ${APP}.pos_order_events_id_seq;
      END IF;
    END
    $$;
  `);
}

export async function down(): Promise<void> {
  /* the uuid id is kept; nothing to undo */
}
