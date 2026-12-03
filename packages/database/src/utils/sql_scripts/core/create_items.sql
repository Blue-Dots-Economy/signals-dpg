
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
  created_by TEXT NOT NULL,

  lifecycle_status TEXT NOT NULL DEFAULT 'draft',

  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT items_pk PRIMARY KEY (item_network, item_domain, item_type, item_id),
  CONSTRAINT items_created_by_fk FOREIGN KEY (created_by)
    REFERENCES "user" (id) ON DELETE RESTRICT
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

-- ── exchange_items, exchange_item_search (Blue Dots Exchange) ──────────────
-- Records copied from other exchanges and their search index, written by the
-- signals-search service. Each copies its source table (items, item_search) and
-- adds exchange_id, the exchange that holds the record; exchange_id is in the
-- key because every exchange writes the same item_network. Differences from
-- items: expires_at (a copy is served only until it expires); created_by is
-- nullable with no FK (the owner is a user on another exchange);
-- item_private_state is always '' (private fields never leave the home
-- exchange); not partitioned.
CREATE TABLE IF NOT EXISTS exchange_items (
  exchange_id        text NOT NULL,
  item_network       text NOT NULL,
  item_domain        text NOT NULL,
  item_type          text NOT NULL,
  item_id            uuid NOT NULL,
  item_instance_url  text NOT NULL,
  item_schema_url    text NOT NULL,
  item_state         jsonb NOT NULL DEFAULT '{}'::jsonb,
  item_private_state text NOT NULL DEFAULT '',
  item_locations     jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by         text,
  lifecycle_status   text NOT NULL DEFAULT 'draft',
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  PRIMARY KEY (exchange_id, item_network, item_domain, item_type, item_id)
);

CREATE INDEX IF NOT EXISTS exchange_items_scope
  ON exchange_items (exchange_id, item_network, item_domain, item_type);
CREATE INDEX IF NOT EXISTS exchange_items_expires_at
  ON exchange_items (expires_at);

CREATE TABLE IF NOT EXISTS exchange_item_search (
  exchange_id       text NOT NULL,
  item_network      text NOT NULL,
  item_domain       text NOT NULL,
  item_type         text NOT NULL,
  item_id           uuid NOT NULL,
  embedding         vector(1024),
  geo               geography(MultiPoint, 4326),
  lifecycle_status  text NOT NULL DEFAULT 'draft',
  model_version     text,
  content_hash      text,
  indexed_at        timestamptz NOT NULL DEFAULT now(),
  source_updated_at timestamptz,
  PRIMARY KEY (exchange_id, item_network, item_domain, item_type, item_id)
);

CREATE INDEX IF NOT EXISTS exchange_item_search_embedding_hnsw
  ON exchange_item_search USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS exchange_item_search_geo_gist
  ON exchange_item_search USING gist (geo);
CREATE INDEX IF NOT EXISTS exchange_item_search_live
  ON exchange_item_search (item_network, item_domain, item_type) WHERE lifecycle_status = 'live';
