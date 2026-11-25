import type { Knex } from 'knex';

const APP = 'app';

/*
 * X4 (2026-11-11): purchasing barcodes.
 *
 * pur_item_barcodes - one row = one barcode printed on a purchased pack.
 *   - supplier_id NULL     : the barcode of the inventory item's purchase unit
 *                            (manufacturer EAN, the same whoever delivers it)
 *   - supplier_id NOT NULL : the barcode the supplier uses for that item/unit
 *                            (the supplier-item barcode)
 * Rule (trigger trg_pur_item_barcodes_same_pack): one barcode (case
 * insensitive) always means the SAME item + unit, even when it is registered
 * for several suppliers. A barcode cannot be used for two different packs.
 * The barcode must be unique per supplier (NULL = the item level).
 *
 * No sequences (uuid keys), so no sequence grants are needed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.pur_item_barcodes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      barcode varchar(60) NOT NULL,
      barcode_type varchar(20) NOT NULL DEFAULT 'ean13',
      item_id uuid NOT NULL REFERENCES ${APP}.inv_items (id) ON DELETE CASCADE,
      uom_id uuid NOT NULL REFERENCES ${APP}.uom_units (id) ON DELETE RESTRICT,
      supplier_id uuid NULL REFERENCES ${APP}.pur_suppliers (id) ON DELETE CASCADE,
      is_primary boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      CONSTRAINT ck_pur_item_barcodes_type CHECK (
        barcode_type IN ('ean13', 'ean8', 'upc', 'code128', 'gs1_128', 'qr', 'other')
      )
    );
    CREATE UNIQUE INDEX uq_pur_item_barcodes_scope
      ON ${APP}.pur_item_barcodes (
        upper(barcode),
        COALESCE(supplier_id, '00000000-0000-0000-0000-000000000000'::uuid)
      );
    CREATE INDEX ix_pur_item_barcodes_item
      ON ${APP}.pur_item_barcodes (item_id, uom_id);
    CREATE INDEX ix_pur_item_barcodes_supplier
      ON ${APP}.pur_item_barcodes (supplier_id) WHERE supplier_id IS NOT NULL;

    CREATE OR REPLACE FUNCTION ${APP}.fn_pur_item_barcodes_same_pack()
    RETURNS trigger AS $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM ${APP}.pur_item_barcodes b
         WHERE upper(b.barcode) = upper(NEW.barcode)
           AND b.id <> NEW.id
           AND (b.item_id <> NEW.item_id OR b.uom_id <> NEW.uom_id)
      ) THEN
        RAISE EXCEPTION 'BARCODE_CONFLICT: barcode % already identifies another item or unit', NEW.barcode
          USING ERRCODE = '23505';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    CREATE TRIGGER trg_pur_item_barcodes_same_pack
      BEFORE INSERT OR UPDATE ON ${APP}.pur_item_barcodes
      FOR EACH ROW EXECUTE FUNCTION ${APP}.fn_pur_item_barcodes_same_pack();
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TRIGGER IF EXISTS trg_pur_item_barcodes_same_pack ON ${APP}.pur_item_barcodes;
    DROP FUNCTION IF EXISTS ${APP}.fn_pur_item_barcodes_same_pack();
    DROP TABLE IF EXISTS ${APP}.pur_item_barcodes;
  `);
}
