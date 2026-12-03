-- Custom migration: exchange_items and exchange_item_search, the records copied
-- from other Blue Dots exchanges and their search index. Raw because
-- exchange_item_search uses pgvector + PostGIS types Drizzle can't express.
-- Co-owned by the signals-search service, which writes both tables.
--
-- Each table copies its source table (items, item_search) and adds exchange_id,
-- the exchange that holds the record. exchange_id is in the key because every
-- exchange writes the same item_network. Differences from items:
--   expires_at          a copy is served only until it expires
--   created_by          nullable, no FK: the owner is a user on another exchange
--   item_private_state  always '': private fields never leave the home exchange
--   no partitioning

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
  CONSTRAINT exchange_items_pk PRIMARY KEY (exchange_id, item_network, item_domain, item_type, item_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS exchange_items_scope ON exchange_items (exchange_id, item_network, item_domain, item_type);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS exchange_items_expires_at ON exchange_items (expires_at);--> statement-breakpoint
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
  CONSTRAINT exchange_item_search_pk PRIMARY KEY (exchange_id, item_network, item_domain, item_type, item_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS exchange_item_search_embedding_hnsw ON exchange_item_search USING hnsw (embedding vector_cosine_ops);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS exchange_item_search_geo_gist ON exchange_item_search USING gist (geo);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS exchange_item_search_live ON exchange_item_search (item_network, item_domain, item_type) WHERE lifecycle_status = 'live';
