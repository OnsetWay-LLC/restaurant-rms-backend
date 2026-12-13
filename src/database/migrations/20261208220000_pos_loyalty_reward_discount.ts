import type { Knex } from 'knex';

const APP = 'app';

/*
 * B8: a loyalty reward (free item) is a discount on one line, source
 * "loyalty_reward", tied to the redemption. It is not a comp, so it does not
 * block move-lines / merge, and removing the line gives the points back.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.pos_order_discounts
      DROP CONSTRAINT IF EXISTS ck_pos_order_discounts_source;
    ALTER TABLE ${APP}.pos_order_discounts
      ADD CONSTRAINT ck_pos_order_discounts_source CHECK (
        source IN ('manual','promotion','vip_auto','comp','loyalty_reward')
      );
    ALTER TABLE ${APP}.pos_order_discounts
      ADD COLUMN IF NOT EXISTS reward_redemption_id uuid NULL
        REFERENCES ${APP}.loy_reward_redemptions(id) ON DELETE SET NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS ux_pos_order_discounts_redemption
      ON ${APP}.pos_order_discounts (reward_redemption_id)
      WHERE status = 'active' AND reward_redemption_id IS NOT NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP INDEX IF EXISTS ${APP}.ux_pos_order_discounts_redemption;
    ALTER TABLE ${APP}.pos_order_discounts DROP COLUMN IF EXISTS reward_redemption_id;
    ALTER TABLE ${APP}.pos_order_discounts
      DROP CONSTRAINT IF EXISTS ck_pos_order_discounts_source;
    ALTER TABLE ${APP}.pos_order_discounts
      ADD CONSTRAINT ck_pos_order_discounts_source CHECK (
        source IN ('manual','promotion','vip_auto','comp')
      );
  `);
}
