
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
  custodian_org_id TEXT,
  custodian_coordinator_id UUID,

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

-- Custodian per profile: aggregator-dpg's organisation and coordinator ids, with no
-- local row to reference (drizzle/0034, drizzle/0056_items_custodian_coordinator.sql).
ALTER TABLE items ADD COLUMN IF NOT EXISTS custodian_org_id TEXT;
ALTER TABLE items ADD COLUMN IF NOT EXISTS custodian_coordinator_id UUID;
ALTER TABLE items DROP CONSTRAINT IF EXISTS items_custodian_org_id_organization_id_fk;
CREATE INDEX IF NOT EXISTS items_custodian_org_idx
  ON items (custodian_org_id, item_domain);
CREATE INDEX IF NOT EXISTS items_custodian_coordinator_idx
  ON items (custodian_coordinator_id, item_domain);

-- Table-standard columns (signals-dpg#1093, drizzle/0038_item_tables_standard_columns.sql).
ALTER TABLE items ADD COLUMN IF NOT EXISTS updated_by TEXT;
ALTER TABLE items ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

-- Subject's birth year when the subject is not the owner (signals-dpg#1095,
-- drizzle/0044_items_subject_birth_year.sql).
ALTER TABLE items ADD COLUMN IF NOT EXISTS subject_birth_year SMALLINT
  CONSTRAINT items_subject_birth_year_chk CHECK (subject_birth_year BETWEEN 1900 AND 2100);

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

-- Table-standard comments (signals-dpg#1094). Identical to Drizzle migration
-- 0043 and the signals-search mirror; change all three together.
COMMENT ON TABLE item_search IS
  'Search read model, one row per item: embedding, location and index bookkeeping. Written by the signals-search ingestion worker, read by POST /v1/search. Rebuildable from items. Retention: a row lives as long as its item and is deleted when the item is deleted.';

COMMENT ON COLUMN item_search.item_network IS
  'Network of the indexed item (e.g. yellow_dot); first part of the primary key and the items key. Personal data: none.';
COMMENT ON COLUMN item_search.item_domain IS
  'Domain of the indexed item; second part of the primary key and the items key. Personal data: none.';
COMMENT ON COLUMN item_search.item_type IS
  'Schema-typed item type of the indexed item (e.g. profile_1.0); third part of the primary key and the items key. Personal data: none.';
COMMENT ON COLUMN item_search.item_id IS
  'Id of the indexed item in items; last part of the primary key. Personal data: none.';
COMMENT ON COLUMN item_search.embedding IS
  'Vector (1024 dimensions) of the item fields marked vectorize in the network schema, for cosine similarity ranking. NULL when the item has no vectorizable content. Personal data: private, derived from item content.';
COMMENT ON COLUMN item_search.geo IS
  'Item locations as a MultiPoint (WGS 84 lon/lat), used for distance filters and sorting. NULL when the item has no location. Personal data: private, derived from item location.';
COMMENT ON COLUMN item_search.lifecycle_status IS
  'Copy of the item lifecycle status (draft, live, paused). Search only returns live rows. Personal data: none.';
COMMENT ON COLUMN item_search.model_version IS
  'Embedding model that produced the vector, so rows can be re-embedded after a model change. Personal data: none.';
COMMENT ON COLUMN item_search.content_hash IS
  'Hash of the content that was embedded; when it is unchanged the worker skips the embedding call. Personal data: none.';
COMMENT ON COLUMN item_search.indexed_at IS
  'When the worker last wrote this row (write time, after embedding). Used for freshness monitoring and as the recency order when no sort is given. Personal data: none.';
COMMENT ON COLUMN item_search.source_updated_at IS
  'The items.updated_at version that was indexed. The sweep re-indexes a row when items.updated_at is later than this. NULL means indexed before the column existed; the sweep falls back to indexed_at. Personal data: none.';
-- Kept last: CI schema-parity strips the item_search block up to this index.
CREATE INDEX IF NOT EXISTS item_search_live
  ON item_search (item_network, item_domain, item_type) WHERE lifecycle_status = 'live';

-- ── Copies from other Blue Dots exchanges (drizzle/0059_items_copies.sql) ────
-- A record copied from another exchange is a row of items with item_network =
-- that exchange's id (its own partition, created by signals-search),
-- created_by = the system account and expires_at set; local records have
-- expires_at NULL. The system account is a service account with no contact,
-- organization membership, API key or login.
ALTER TABLE items ADD COLUMN IF NOT EXISTS expires_at timestamptz;
COMMENT ON COLUMN items.expires_at IS
  'When a copy of another exchange''s record stops being shown and may be deleted; null for this exchange''s own records. Written by signals-search. Personal data: none.';

INSERT INTO users (id, account_type, created_by, updated_by)
VALUES ('00000000-0000-4000-8000-000000000001', 'service', 'service:migration', 'service:migration')
ON CONFLICT (id) DO NOTHING;
