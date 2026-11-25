import type { Knex } from 'knex';

const APP = 'app';

/*
 * POS-1b — kitchen send, stations and stock deduction.
 *
 * Decisions (team lead, 2026-10-29): B20 no "bump all", one station per
 * item; C1 stock never goes negative unless the Owner enabled it (the
 * stock movement itself enforces this); B7/B8 a sent line is cancelled only
 * as an official void with a reason.
 *
 * - kds_stations / kds_station_routes: where an item is prepared. Routing
 *   is item first, then its menu category, then the branch default.
 * - pos_branch_settings: the warehouse a branch sells from.
 * - pos_line_stock_movements: the stock movements a sent line caused, so a
 *   void "not prepared" can return exactly that stock.
 * - pos_order_lines gets its station, the send batch and void details.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.kds_stations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      code varchar(30) NOT NULL,
      name varchar(100) NOT NULL,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL
    );
    CREATE UNIQUE INDEX ux_kds_stations_branch_code
      ON ${APP}.kds_stations (branch_id, lower(code));

    CREATE TABLE ${APP}.kds_station_routes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      station_id uuid NOT NULL REFERENCES ${APP}.kds_stations(id) ON DELETE CASCADE,
      item_id uuid NULL REFERENCES ${APP}.mnu_items(id) ON DELETE CASCADE,
      category_id uuid NULL REFERENCES ${APP}.mnu_categories(id) ON DELETE CASCADE,
      is_default boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_kds_station_routes_one CHECK (
        (item_id IS NOT NULL)::int + (category_id IS NOT NULL)::int + is_default::int = 1
      )
    );
    CREATE UNIQUE INDEX ux_kds_routes_item
      ON ${APP}.kds_station_routes (branch_id, item_id) WHERE item_id IS NOT NULL;
    CREATE UNIQUE INDEX ux_kds_routes_category
      ON ${APP}.kds_station_routes (branch_id, category_id) WHERE category_id IS NOT NULL;
    CREATE UNIQUE INDEX ux_kds_routes_default
      ON ${APP}.kds_station_routes (branch_id) WHERE is_default;

    CREATE TABLE ${APP}.pos_branch_settings (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      sales_warehouse_id uuid NULL REFERENCES ${APP}.warehouses(id) ON DELETE SET NULL,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    ALTER TABLE ${APP}.pos_order_lines
      ADD COLUMN station_id uuid NULL REFERENCES ${APP}.kds_stations(id) ON DELETE SET NULL,
      ADD COLUMN send_batch integer NULL,
      ADD COLUMN ready_at timestamptz NULL,
      ADD COLUMN served_at timestamptz NULL,
      ADD COLUMN void_reason_code varchar(30) NULL,
      ADD COLUMN void_approved_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      ADD COLUMN voided_from_line_id uuid NULL REFERENCES ${APP}.pos_order_lines(id) ON DELETE RESTRICT;

    CREATE TABLE ${APP}.pos_line_stock_movements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      line_id uuid NOT NULL REFERENCES ${APP}.pos_order_lines(id) ON DELETE RESTRICT,
      movement_id uuid NOT NULL,
      inventory_item_id uuid NOT NULL,
      warehouse_id uuid NOT NULL,
      qty numeric(18,4) NOT NULL,
      total_cost numeric(18,4) NULL,
      reversible boolean NOT NULL DEFAULT true,
      reversed_movement_id uuid NULL,
      reversed_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_pos_line_stock_line ON ${APP}.pos_line_stock_movements (line_id);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.pos_line_stock_movements;
    ALTER TABLE ${APP}.pos_order_lines
      DROP COLUMN IF EXISTS voided_from_line_id,
      DROP COLUMN IF EXISTS void_approved_by,
      DROP COLUMN IF EXISTS void_reason_code,
      DROP COLUMN IF EXISTS served_at,
      DROP COLUMN IF EXISTS ready_at,
      DROP COLUMN IF EXISTS send_batch,
      DROP COLUMN IF EXISTS station_id;
    DROP TABLE IF EXISTS ${APP}.pos_branch_settings;
    DROP TABLE IF EXISTS ${APP}.kds_station_routes;
    DROP TABLE IF EXISTS ${APP}.kds_stations;
  `);
}
