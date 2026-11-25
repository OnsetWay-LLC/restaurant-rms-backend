import type { Knex } from 'knex';

const APP = 'app';

const CHANNELS = [
  'dine_in',
  'takeaway',
  'delivery',
  'drive_thru',
  'kiosk',
  'qr_order',
];

const BUILDERS = [
  'burger',
  'pizza',
  'sandwich',
  'bowl',
  'drink',
  'dessert',
  'wrap',
  'hotdog',
  'pasta',
  'manakish',
  'crepe',
  'waffle',
  'pancake',
  'fries',
  'omelette',
  'tacos',
  'smoothie',
  'coffee',
];

const sqlList = (values: string[]): string =>
  values.map((value) => `'${value}'`).join(', ');

/*
 * Menu branding + menu items additions (frontend requests 2026-11-01 / 02):
 * - mnu_branding: at most ONE published row and ONE draft row (the whole
 *   restaurant), the settings of each as one JSONB document; the logo /
 *   cover files are kept as relative paths in the public uploads folder.
 * - mnu_items / mnu_combos: `channels` (default: all six, so every older
 *   row keeps selling everywhere) and `badge_labels` (per language;
 *   `badge_label` stays = the first language).
 * - mnu_items.builder (null = a normal item).
 * - mnu_modifier_options: layer_art / layer_count / layer_image_path.
 *
 * No new sequence (uuid keys), so nothing to grant to the runtime role.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.mnu_branding (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      status varchar(12) NOT NULL,
      version integer NOT NULL,
      settings jsonb NOT NULL DEFAULT '{}'::jsonb,
      logo_path text NULL,
      logo_dark_path text NULL,
      cover_path text NULL,
      updated_by uuid NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      published_by uuid NULL,
      published_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_mnu_branding_status CHECK (status IN ('draft', 'published')),
      CONSTRAINT chk_mnu_branding_version CHECK (version >= 1),
      CONSTRAINT chk_mnu_branding_published CHECK (
        (status = 'published' AND published_at IS NOT NULL)
        OR (status = 'draft' AND published_at IS NULL)
      )
    )
  `);
  await knex.raw(
    `CREATE UNIQUE INDEX uq_mnu_branding_status ON ${APP}.mnu_branding (status)`,
  );

  for (const table of ['mnu_items', 'mnu_combos']) {
    await knex.raw(`
      ALTER TABLE ${APP}.${table}
        ADD COLUMN channels text[] NOT NULL DEFAULT ARRAY[${sqlList(CHANNELS)}]::text[],
        ADD COLUMN badge_labels jsonb NOT NULL DEFAULT '{}'::jsonb
    `);
    await knex.raw(`
      ALTER TABLE ${APP}.${table}
        ADD CONSTRAINT chk_${table}_channels CHECK (
          cardinality(channels) >= 1
          AND channels <@ ARRAY[${sqlList(CHANNELS)}]::text[]
        )
    `);
    /*
     * The old single badge text becomes the label of the first menu
     * language.
     */
    await knex.raw(
      `
      UPDATE ${APP}.${table}
         SET badge_labels = jsonb_build_object(
               coalesce(
                 (SELECT menu_languages[1] FROM ${APP}.restaurant_profile LIMIT 1),
                 'ar'
               ),
               badge_label
             )
       WHERE badge_label IS NOT NULL AND btrim(badge_label) <> ''
    `,
    );
  }

  await knex.raw(`
    ALTER TABLE ${APP}.mnu_items
      ADD COLUMN builder varchar(20) NULL,
      ADD CONSTRAINT chk_mnu_items_builder CHECK (
        builder IS NULL OR builder IN (${sqlList(BUILDERS)})
      )
  `);

  await knex.raw(`
    ALTER TABLE ${APP}.mnu_modifier_options
      ADD COLUMN layer_art varchar(40) NULL,
      ADD COLUMN layer_count smallint NULL,
      ADD COLUMN layer_image_path text NULL,
      ADD CONSTRAINT chk_mnu_modifier_options_layer_count CHECK (
        layer_count IS NULL OR layer_count BETWEEN 1 AND 5
      )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.mnu_modifier_options
      DROP CONSTRAINT IF EXISTS chk_mnu_modifier_options_layer_count,
      DROP COLUMN IF EXISTS layer_image_path,
      DROP COLUMN IF EXISTS layer_count,
      DROP COLUMN IF EXISTS layer_art
  `);
  await knex.raw(`
    ALTER TABLE ${APP}.mnu_items
      DROP CONSTRAINT IF EXISTS chk_mnu_items_builder,
      DROP COLUMN IF EXISTS builder
  `);

  for (const table of ['mnu_items', 'mnu_combos']) {
    await knex.raw(`
      ALTER TABLE ${APP}.${table}
        DROP CONSTRAINT IF EXISTS chk_${table}_channels,
        DROP COLUMN IF EXISTS badge_labels,
        DROP COLUMN IF EXISTS channels
    `);
  }

  await knex.raw(`DROP TABLE IF EXISTS ${APP}.mnu_branding`);
}
