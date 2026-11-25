import type { Knex } from 'knex';

const APP = 'app';

/*
 * D2_MAP (SRS FR-MAP-001..017, SaaS items BR-MAP-11/12 and FR-MAP-016 skipped):
 * - map_settings            one row: providers, quotas, cache days, tracking,
 *                           retention, proof-of-delivery defaults
 * - map_provider_usage      daily call / failure counters per provider
 * - map_geocode_cache       forward + reverse geocoding cache (30 days default)
 * - map_routes              last computed multi-stop routes (advisory)
 * - map_driver_locations    driver pings (90 days) + map_driver_trails summary
 * - map_driver_consents     driver location-tracking consent (revoked_at, no delete)
 * - map_tracking_links      public customer tracking token per delivery order
 * - map_pod_policies / map_delivery_proofs / map_pod_otps  proof of delivery
 * Delivery orders are referenced by plain uuid (no FK): the delivery module owns them.
 * No sequences are created (uuid keys), so no sequence grants are needed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.map_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      primary_provider varchar(40) NOT NULL DEFAULT 'mock',
      fallback_provider varchar(40) NULL,
      geocode_daily_quota integer NOT NULL DEFAULT 1000,
      routing_daily_quota integer NOT NULL DEFAULT 5000,
      geocode_cache_days integer NOT NULL DEFAULT 30,
      country_default char(2) NOT NULL DEFAULT 'JO',
      detour_factor numeric(4,2) NOT NULL DEFAULT 1.30,
      avg_speed_kmh numeric(5,1) NOT NULL DEFAULT 30.0,
      ping_interval_seconds integer NOT NULL DEFAULT 12,
      stale_after_seconds integer NOT NULL DEFAULT 95,
      require_driver_consent boolean NOT NULL DEFAULT false,
      location_retention_days integer NOT NULL DEFAULT 90,
      trail_retention_days integer NOT NULL DEFAULT 365,
      tracking_link_ttl_minutes integer NOT NULL DEFAULT 60,
      tracking_link_max_hours integer NOT NULL DEFAULT 12,
      pod_default_policy varchar(10) NOT NULL DEFAULT 'any',
      otp_ttl_minutes integer NOT NULL DEFAULT 60,
      otp_length smallint NOT NULL DEFAULT 4,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      updated_at timestamptz NULL,
      CONSTRAINT ck_map_settings_single CHECK (id = 1),
      CONSTRAINT ck_map_settings_cache CHECK (geocode_cache_days BETWEEN 1 AND 365),
      CONSTRAINT ck_map_settings_quota CHECK (geocode_daily_quota >= 0 AND routing_daily_quota >= 0),
      CONSTRAINT ck_map_settings_retention CHECK (
        location_retention_days BETWEEN 7 AND 365 AND trail_retention_days BETWEEN 30 AND 1825
      ),
      CONSTRAINT ck_map_settings_pod CHECK (pod_default_policy IN ('any','photo','signature','otp','none')),
      CONSTRAINT ck_map_settings_otp CHECK (otp_length BETWEEN 4 AND 8)
    );
    INSERT INTO ${APP}.map_settings (id) VALUES (1);

    CREATE TABLE ${APP}.map_provider_usage (
      day date NOT NULL,
      provider varchar(40) NOT NULL,
      op_group varchar(10) NOT NULL,
      calls integer NOT NULL DEFAULT 0,
      failures integer NOT NULL DEFAULT 0,
      PRIMARY KEY (day, provider, op_group),
      CONSTRAINT ck_map_usage_group CHECK (op_group IN ('geocode','routing'))
    );

    CREATE TABLE ${APP}.map_geocode_cache (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      kind varchar(10) NOT NULL,
      cache_key varchar(450) NOT NULL,
      query_text varchar(400) NOT NULL,
      country char(2) NULL,
      result jsonb NOT NULL,
      provider varchar(40) NOT NULL,
      hit_count integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      CONSTRAINT ux_map_geocode_cache UNIQUE (kind, cache_key),
      CONSTRAINT ck_map_geocode_kind CHECK (kind IN ('forward','reverse'))
    );
    CREATE INDEX ix_map_geocode_cache_expires ON ${APP}.map_geocode_cache (expires_at);

    CREATE TABLE ${APP}.map_routes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      trip_id uuid NULL,
      payload jsonb NOT NULL,
      provider varchar(40) NULL,
      estimated boolean NOT NULL DEFAULT false,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_map_routes_trip ON ${APP}.map_routes (trip_id, created_at DESC);

    CREATE TABLE ${APP}.map_driver_locations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      driver_id uuid NOT NULL REFERENCES ${APP}.dlv_drivers(id) ON DELETE RESTRICT,
      branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      delivery_order_id uuid NULL,
      client_generated_id varchar(100) NOT NULL,
      lat numeric(10,7) NOT NULL,
      lng numeric(10,7) NOT NULL,
      heading numeric(5,1) NULL,
      speed_kmh numeric(6,1) NULL,
      accuracy_m numeric(8,1) NULL,
      recorded_at timestamptz NOT NULL,
      received_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      CONSTRAINT ux_map_driver_locations_cgid UNIQUE (client_generated_id),
      CONSTRAINT ck_map_driver_locations_lat CHECK (lat BETWEEN -90 AND 90),
      CONSTRAINT ck_map_driver_locations_lng CHECK (lng BETWEEN -180 AND 180)
    );
    CREATE INDEX ix_map_driver_locations_driver ON ${APP}.map_driver_locations (driver_id, recorded_at DESC);
    CREATE INDEX ix_map_driver_locations_time ON ${APP}.map_driver_locations (recorded_at);
    CREATE INDEX ix_map_driver_locations_order ON ${APP}.map_driver_locations (delivery_order_id)
      WHERE delivery_order_id IS NOT NULL;

    CREATE TABLE ${APP}.map_driver_trails (
      driver_id uuid NOT NULL REFERENCES ${APP}.dlv_drivers(id) ON DELETE RESTRICT,
      day date NOT NULL,
      point_count integer NOT NULL,
      distance_km numeric(10,2) NOT NULL DEFAULT 0,
      path jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (driver_id, day)
    );

    CREATE TABLE ${APP}.map_driver_consents (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      driver_id uuid NOT NULL REFERENCES ${APP}.dlv_drivers(id) ON DELETE RESTRICT,
      consent_type varchar(30) NOT NULL DEFAULT 'location_tracking',
      granted_at timestamptz NOT NULL DEFAULT now(),
      granted_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      revoked_at timestamptz NULL,
      notes varchar(300) NULL
    );
    CREATE INDEX ix_map_driver_consents_driver ON ${APP}.map_driver_consents (driver_id)
      WHERE revoked_at IS NULL;

    CREATE TABLE ${APP}.map_tracking_links (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      token varchar(64) NOT NULL,
      delivery_order_id uuid NOT NULL,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      driver_id uuid NULL REFERENCES ${APP}.dlv_drivers(id) ON DELETE RESTRICT,
      order_ref varchar(40) NULL,
      status varchar(30) NOT NULL DEFAULT 'pending',
      dest_lat numeric(10,7) NULL,
      dest_lng numeric(10,7) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      ends_at timestamptz NULL,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      CONSTRAINT ux_map_tracking_links_token UNIQUE (token),
      CONSTRAINT ux_map_tracking_links_order UNIQUE (delivery_order_id)
    );
    CREATE INDEX ix_map_tracking_links_expires ON ${APP}.map_tracking_links (expires_at);

    CREATE TABLE ${APP}.map_pod_policies (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      policy varchar(10) NOT NULL,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_map_pod_policies CHECK (policy IN ('any','photo','signature','otp','none'))
    );

    CREATE TABLE ${APP}.map_delivery_proofs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      delivery_order_id uuid NOT NULL,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      driver_id uuid NULL REFERENCES ${APP}.dlv_drivers(id) ON DELETE RESTRICT,
      kind varchar(10) NOT NULL,
      file_path varchar(300) NULL,
      file_name varchar(255) NULL,
      mime varchar(60) NULL,
      size_bytes integer NULL,
      recipient_name varchar(150) NULL,
      lat numeric(10,7) NULL,
      lng numeric(10,7) NULL,
      idempotency_key varchar(100) NULL,
      captured_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      CONSTRAINT ck_map_delivery_proofs_kind CHECK (kind IN ('photo','signature','otp')),
      CONSTRAINT ck_map_delivery_proofs_file CHECK (kind = 'otp' OR file_path IS NOT NULL)
    );
    CREATE INDEX ix_map_delivery_proofs_order ON ${APP}.map_delivery_proofs (delivery_order_id);
    CREATE UNIQUE INDEX ux_map_delivery_proofs_idem ON ${APP}.map_delivery_proofs (idempotency_key)
      WHERE idempotency_key IS NOT NULL;

    CREATE TABLE ${APP}.map_pod_otps (
      delivery_order_id uuid PRIMARY KEY,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      code_hash varchar(128) NOT NULL,
      phone_masked varchar(30) NOT NULL,
      expires_at timestamptz NOT NULL,
      attempts smallint NOT NULL DEFAULT 0,
      verified_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.map_pod_otps;
    DROP TABLE IF EXISTS ${APP}.map_delivery_proofs;
    DROP TABLE IF EXISTS ${APP}.map_pod_policies;
    DROP TABLE IF EXISTS ${APP}.map_tracking_links;
    DROP TABLE IF EXISTS ${APP}.map_driver_consents;
    DROP TABLE IF EXISTS ${APP}.map_driver_trails;
    DROP TABLE IF EXISTS ${APP}.map_driver_locations;
    DROP TABLE IF EXISTS ${APP}.map_routes;
    DROP TABLE IF EXISTS ${APP}.map_geocode_cache;
    DROP TABLE IF EXISTS ${APP}.map_provider_usage;
    DROP TABLE IF EXISTS ${APP}.map_settings;
  `);
}
