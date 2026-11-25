import type { Knex } from 'knex';

const S = 'app';

/*
 * X5: one print template for every customer-facing document (72 mm thermal
 * receipt by default, A4 as an option).
 *
 *   rcp_print_settings  ONE row: the wording and switches of the template
 *   rcp_print_log       every print / reprint of a document (copy number, who,
 *                       paper, format) - a reprint is marked "copy" on paper
 *
 * No sequences (uuid keys).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${S}.rcp_print_settings (
      singleton boolean PRIMARY KEY DEFAULT true,
      default_paper varchar(8) NOT NULL DEFAULT '72mm',
      show_qr boolean NOT NULL DEFAULT true,
      show_cashier boolean NOT NULL DEFAULT true,
      show_printed_at boolean NOT NULL DEFAULT true,
      show_tax_number boolean NOT NULL DEFAULT true,
      show_branch_name boolean NOT NULL DEFAULT false,
      thanks_text_ar varchar(200) NOT NULL DEFAULT 'شكراً لزيارتكم',
      thanks_text_en varchar(200) NOT NULL DEFAULT 'Thank you for your visit',
      footer_note varchar(300) NULL,
      updated_by uuid NULL,
      updated_at timestamptz NULL,
      CONSTRAINT ck_rcp_print_settings_singleton CHECK (singleton),
      CONSTRAINT ck_rcp_print_settings_paper CHECK (default_paper IN ('72mm','a4'))
    );
    INSERT INTO ${S}.rcp_print_settings (singleton) VALUES (true);

    CREATE TABLE ${S}.rcp_print_log (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      document_type varchar(40) NOT NULL,
      document_id uuid NOT NULL,
      document_no varchar(60) NULL,
      branch_id uuid NULL REFERENCES ${S}.branches (id) ON DELETE SET NULL,
      paper varchar(8) NOT NULL,
      format varchar(8) NOT NULL,
      copy_no integer NOT NULL DEFAULT 1,
      printed_by uuid NULL,
      printed_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_rcp_print_log_paper CHECK (paper IN ('72mm','a4')),
      CONSTRAINT ck_rcp_print_log_format CHECK (format IN ('html','pdf','json'))
    );
    CREATE INDEX ix_rcp_print_log_doc ON ${S}.rcp_print_log (document_type, document_id);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${S}.rcp_print_log;
    DROP TABLE IF EXISTS ${S}.rcp_print_settings;
  `);
}
