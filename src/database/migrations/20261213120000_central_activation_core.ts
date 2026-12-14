import type { Knex } from 'knex';

/*
 * Central Activation (product side). The commercial identity of this install
 * already lives in app.instance_subscription and app.instance_limits; these
 * tables only hold what the signed integration needs:
 *
 * - central_signing_keys: Central's Ed25519 public keys, cached by kid
 * - central_licenses: every license received (versions are monotonic)
 * - central_requests: Idempotency-Key replay store for Central -> RMS calls
 * - central_nonces: single-use nonces (replay protection)
 * - central_handoff_used: single-use hand-off token ids (jti)
 * - central_provisioning: the one provisioning request of this install
 * - central_state: last successful license refresh (offline clock)
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS app.central_signing_keys (
      kid varchar(64) PRIMARY KEY,
      public_key text NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'active',
      fetched_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS app.central_licenses (
      license_id uuid PRIMARY KEY,
      tenant_ref uuid NOT NULL,
      version integer NOT NULL CHECK (version >= 1),
      kid varchar(64) NOT NULL,
      token text NOT NULL,
      payload jsonb NOT NULL,
      received_at timestamptz NOT NULL DEFAULT now(),
      is_current boolean NOT NULL DEFAULT false,
      UNIQUE (tenant_ref, version)
    );
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_central_license_current
    ON app.central_licenses (tenant_ref)
    WHERE is_current;
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS app.central_requests (
      idempotency_key uuid PRIMARY KEY,
      method varchar(10) NOT NULL,
      path text NOT NULL,
      body_sha256 char(64) NOT NULL,
      status_code integer NULL,
      response jsonb NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS app.central_nonces (
      key_id varchar(100) NOT NULL,
      nonce varchar(64) NOT NULL,
      expires_at timestamptz NOT NULL,
      PRIMARY KEY (key_id, nonce)
    );
  `);

  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_central_nonces_expires
    ON app.central_nonces (expires_at);
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS app.central_handoff_used (
      jti varchar(100) PRIMARY KEY,
      expires_at timestamptz NOT NULL
    );
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS app.central_provisioning (
      provisioning_request_id uuid PRIMARY KEY,
      subscription_id integer NOT NULL UNIQUE,
      tenant_ref uuid NULL,
      tenant_code varchar(30) NULL,
      status varchar(20) NOT NULL
        CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
      attempt integer NOT NULL DEFAULT 1,
      failed_step varchar(100) NULL,
      error_code varchar(100) NULL,
      request jsonb NOT NULL,
      completed_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS app.central_state (
      id boolean PRIMARY KEY DEFAULT true CHECK (id),
      last_refresh_ok_at timestamptz NULL,
      last_refresh_attempt_at timestamptz NULL,
      last_refresh_error text NULL
    );
  `);

  await knex.raw(`
    INSERT INTO app.central_state (id) VALUES (true)
    ON CONFLICT (id) DO NOTHING;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP TABLE IF EXISTS app.central_state;');
  await knex.raw('DROP TABLE IF EXISTS app.central_provisioning;');
  await knex.raw('DROP TABLE IF EXISTS app.central_handoff_used;');
  await knex.raw('DROP TABLE IF EXISTS app.central_nonces;');
  await knex.raw('DROP TABLE IF EXISTS app.central_requests;');
  await knex.raw('DROP TABLE IF EXISTS app.central_licenses;');
  await knex.raw('DROP TABLE IF EXISTS app.central_signing_keys;');
}
