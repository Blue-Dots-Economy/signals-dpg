
CREATE TABLE IF NOT EXISTS items (
  item_network TEXT NOT NULL,
  item_domain TEXT NOT NULL,
  item_type TEXT NOT NULL,
  item_id UUID DEFAULT gen_random_uuid() NOT NULL,

  item_instance_url TEXT NOT NULL,
  item_schema_url TEXT NOT NULL,

  item_state JSONB NOT NULL DEFAULT '{}'::jsonb,
  item_private_state TEXT NOT NULL DEFAULT '',

  item_locations JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by UUID NOT NULL CONSTRAINT items_created_by_users_id_fk REFERENCES users (id),
  custodian_org_id TEXT CONSTRAINT items_custodian_org_id_organization_id_fk REFERENCES organization (id),

  lifecycle_status TEXT NOT NULL DEFAULT 'draft',

  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT items_pk PRIMARY KEY (item_network, item_domain, item_type, item_id)
)
PARTITION BY LIST (item_network);

CREATE INDEX IF NOT EXISTS items_lookup_idx
ON items (item_network, item_domain, created_at DESC);

CREATE INDEX IF NOT EXISTS items_instance_url_idx
ON items (item_instance_url);

CREATE INDEX IF NOT EXISTS items_schema_url_idx
ON items (item_schema_url);

CREATE INDEX IF NOT EXISTS items_created_by_idx
ON items (created_by, created_at DESC);

CREATE INDEX IF NOT EXISTS items_state_gin_idx
ON items USING GIN (item_state);

-- Upgrade guards for databases created before these columns existed in the
-- CREATE TABLE above. Each new items column must appear BOTH in the create
-- statement (fresh installs) and as an ADD COLUMN IF NOT EXISTS here
-- (existing deployments re-applying the bundle).

-- Multi-location items (2026-06 #112).
ALTER TABLE items ADD COLUMN IF NOT EXISTS item_locations JSONB NOT NULL DEFAULT '[]'::jsonb;

-- Lifecycle status (2026-06-03 spec).
-- The allowed values (draft | live | paused | retired) are owned by the
-- application (`LifecycleStatus` in apps/api services/items/classifier.ts).
-- Deliberately NO CHECK constraint: only the classifier + lifecycle route write
-- this column, and a DB enum would force a migration for every new state (#347).
ALTER TABLE items
  ADD COLUMN IF NOT EXISTS lifecycle_status TEXT NOT NULL DEFAULT 'draft';

-- Drop the legacy CHECK if an older schema created it (superseded by #347).
ALTER TABLE items DROP CONSTRAINT IF EXISTS items_lifecycle_status_chk;

CREATE INDEX IF NOT EXISTS items_lifecycle_idx
  ON items (item_network, item_domain, lifecycle_status);

-- Custodian org per profile (signals-dpg#1045, drizzle/0034_items_custodian_org.sql).
ALTER TABLE items ADD COLUMN IF NOT EXISTS custodian_org_id TEXT
  CONSTRAINT items_custodian_org_id_organization_id_fk REFERENCES organization (id);
CREATE INDEX IF NOT EXISTS items_custodian_org_idx
  ON items (custodian_org_id, item_domain);

-- Table-standard columns (signals-dpg#1093, drizzle/0038_item_tables_standard_columns.sql).
ALTER TABLE items ADD COLUMN IF NOT EXISTS updated_by TEXT;
ALTER TABLE items ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

-- Profile side of the Drizzle-owned profile_contact link (signals-dpg#1047,
-- drizzle/0036_profile_contact_item_fk.sql): the whole items key, as items is
-- partitioned. ADD CONSTRAINT has no IF NOT EXISTS, hence the guard.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'profile_contact_item_fk'
                   AND conrelid = 'profile_contact'::regclass) THEN
    ALTER TABLE profile_contact ADD CONSTRAINT profile_contact_item_fk
      FOREIGN KEY (item_id, item_network, item_domain, item_type)
      REFERENCES items (item_id, item_network, item_domain, item_type) ON DELETE CASCADE;
  END IF;
END $$;

-- Facet filter indexes (#203, drizzle/0006_facet_item_state_indexes.sql).
-- Expression btree per declared `filterable` facet path, NOT a blanket GIN —
-- a GIN on item_state only accelerates `@>`/`?` operators, not the
-- `item_state->>'field' = ANY(...)` pattern the map/list facet filters use.
CREATE INDEX IF NOT EXISTS items_item_state_gender_idx
  ON items ((item_state ->> 'gender'));
CREATE INDEX IF NOT EXISTS items_item_state_work_experience_idx
  ON items ((item_state ->> 'workExperience'));
CREATE INDEX IF NOT EXISTS items_item_state_nature_of_jobs_interested_in_idx
  ON items ((item_state ->> 'natureOfJobsInterestedIn'));

-- ── item_search (Signals search engine V1) ──────────────────────────────────
-- Search/discovery index maintained by the signals-search service.
-- DDL authority lives here (shared dpg DB); the signals-search repo carries an
-- identical dev/test mirror. No FK to items: deletes are handled by the
-- 'delete' item-event + the reconciliation sweep.
CREATE TABLE IF NOT EXISTS item_search (
  item_network     text NOT NULL,
  item_domain      text NOT NULL,
  item_type        text NOT NULL,
  item_id          uuid NOT NULL,
  embedding        vector(1024),
  geo              geography(MultiPoint, 4326),
  lifecycle_status text NOT NULL DEFAULT 'draft',
  model_version    text,
  content_hash     text,
  indexed_at       timestamptz NOT NULL DEFAULT now(),
  -- The items.updated_at of the row version actually indexed (signals-search#122).
  -- The sweep's staleness check compares this against the live items.updated_at,
  -- so it compares VERSIONS rather than clocks: indexed_at is stamped at write
  -- time, after the embed, so an update committed during the embed window looks
  -- OLDER than the stale write that overwrote it and was never re-swept.
  -- NULL = indexed before this column existed (sweep COALESCEs to indexed_at).
  source_updated_at timestamptz,
  PRIMARY KEY (item_network, item_domain, item_type, item_id)
);

CREATE INDEX IF NOT EXISTS item_search_embedding_hnsw
  ON item_search USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS item_search_geo_gist
  ON item_search USING gist (geo);
CREATE INDEX IF NOT EXISTS item_search_live
  ON item_search (item_network, item_domain, item_type) WHERE lifecycle_status = 'live';
