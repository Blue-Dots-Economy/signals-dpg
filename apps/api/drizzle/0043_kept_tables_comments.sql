-- Custom migration: table-standard comments on the remaining kept tables
-- (signals-dpg#1094). Drizzle cannot declare comments. The item_search text is
-- identical to signals-search's dev/test mirror (src/db/migrations/0003) and to
-- the schema bundle (create_items.sql); change all three together.
COMMENT ON TABLE "action_events" IS 'Ledger of action status changes: one row per change, insert only. Partitioned by network. Retention: no delete path; kept as action history.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."partition_network" IS 'Network the event is stored under; partition key.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."action_type" IS 'Interaction type from network.json, e.g. connect.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."event_id" IS 'Event id (uuid).';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."origin_instance_domain" IS 'Base URL of the instance that recorded the change.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."action_id" IS 'The action that changed (item_actions.action_id).';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."action_status" IS 'Status the action moved to.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."update_count" IS 'The action''s update_count after this change; unique per origin instance and action.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."source_item_network" IS 'Network of the item that started the action.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."source_item_domain" IS 'Domain of the item that started the action.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."source_item_type" IS 'Schema identifier of the item that started the action.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."source_item_id" IS 'Id of the item that started the action.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."source_item_instance_url" IS 'Instance that holds the source item.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."source_item_owner" IS 'Owner account of the source item at the time of the change; null when unknown.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."source_item_locations" IS 'Locations of the source item at the time of the change (stored, already jittered when private).';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."target_item_network" IS 'Network of the item the action is aimed at.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."target_item_domain" IS 'Domain of the item the action is aimed at.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."target_item_type" IS 'Schema identifier of the item the action is aimed at.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."target_item_id" IS 'Id of the item the action is aimed at.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."target_item_instance_url" IS 'Instance that holds the target item.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."target_item_owner" IS 'Owner account of the target item at the time of the change; null when unknown.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."target_item_locations" IS 'Locations of the target item at the time of the change (stored, already jittered when private).';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."event_payload" IS 'Event body built from the interaction''s event_schema in network.json.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."remarks" IS 'Free-text note given with the change.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."created_at" IS 'When the change was recorded.';--> statement-breakpoint
COMMENT ON TABLE "consent_record" IS 'Consent ledger: one row per consent given, insert only. The latest row per subject and type wins by seq. Consent text is not stored; it is looked up from consent.json by type and version. Retention: kept as evidence of consent.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."id" IS 'Consent record id (uuid).';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."seq" IS 'Insert order; the latest consent per subject and type is the highest seq, never the latest timestamp.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."level" IS 'user (terms, privacy; keyed on user_id) or item (profile_creation, action; keyed on item_id).';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."consent_category" IS 'terms, privacy, profile_creation or action.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."action_type" IS 'Interaction type for action consent, e.g. connect; null otherwise.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."action_stage" IS 'initiate or accept for action consent; null otherwise.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."user_id" IS 'Account the consent is for.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."item_id" IS 'Profile the consent is for, on item-level rows; null on user-level rows.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."action_id" IS 'Action the consent is for, on action rows; null otherwise.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."network" IS 'Network whose consent documents applied.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."brand" IS 'Brand variant of the documents shown, as sent by the client; null when none.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."document_version" IS 'Version of the consent document accepted, from consent.json.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."source" IS 'Where the consent was given, e.g. signup, login, profile, action, guardian, self.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."accepted_at" IS 'When the consent was given.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."created_at" IS 'When the row was written.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."metadata" IS 'Extra detail about the consent, e.g. the document variant (adult or u18).';--> statement-breakpoint
COMMENT ON TABLE "item_metrics" IS 'Cache of dashboard figures, one row per profile, rebuilt by the metrics recompute (its only writer). Retention: rebuilt on read after its time to live; rebuildable from items and actions.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."item_id" IS 'Profile the figures are for (items.item_id).';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."item_network" IS 'Network of the profile.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."item_domain" IS 'Domain of the profile.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."item_type" IS 'Schema identifier of the profile.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."owner_user_id" IS 'Owner account of the profile.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."onboarded_by_org_id" IS 'Custodian org of the profile (items.custodian_org_id), despite the name; null when none.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."onboarded_via" IS 'Channel the owner account was onboarded through, copied from users.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."display_name" IS 'Name shown on the dashboard: the schema''s display name field, or the item id.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."profile_status" IS 'Dashboard status from the domain''s status rules.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."profile_completion_pct" IS 'Share of schema fields filled, 0 to 100.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."profile_created_at" IS 'When the profile was created (items.created_at).';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."profile_last_updated_at" IS 'When the profile last changed (items.updated_at).';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."age_days" IS 'Days from profile creation to the last recompute.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."initiated" IS 'Counts of actions the profile started, per bucket (create, accept, reject, cancel).';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."received" IS 'Counts of actions aimed at the profile, per bucket (create, accept, reject, cancel).';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."last_initiated_at" IS 'Latest time per bucket of an action the profile started; only buckets that occurred.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."last_received_at" IS 'Latest time per bucket of an action aimed at the profile; only buckets that occurred.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."actionable_tags" IS 'Tags that flag follow-up work on the profile, from the schema.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."last_computed_at" IS 'When the row was last recomputed; drives the time to live.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."lifecycle_status" IS 'Copy of the profile''s lifecycle status at the last recompute; can lag a change by the time to live.';--> statement-breakpoint
COMMENT ON TABLE "organization" IS 'Orgs that act in Signals (aggregators and network services). Aggregator rows are a reference copy of aggregator-dpg orgs, kept current by POST /admin/aggregator/upsert; network-service rows are created by the service seed. Retention: no delete path; an org stays while profiles or history refer to it.';--> statement-breakpoint
COMMENT ON COLUMN "organization"."id" IS 'Org id, normally org_<uuid>; also the acting-org id and items.custodian_org_id.';--> statement-breakpoint
COMMENT ON COLUMN "organization"."name" IS 'Display name of the org.';--> statement-breakpoint
COMMENT ON COLUMN "organization"."slug" IS 'Unique short name; for a service org, its Keycloak client id.';--> statement-breakpoint
COMMENT ON COLUMN "organization"."logo" IS 'Logo URL; null when none.';--> statement-breakpoint
COMMENT ON COLUMN "organization"."created_at" IS 'When the row was created in Signals.';--> statement-breakpoint
COMMENT ON COLUMN "organization"."metadata" IS 'JSON text: external_id (the aggregator-dpg org id), domains and other source fields.';--> statement-breakpoint
COMMENT ON COLUMN "organization"."type" IS 'aggregator or network_service; decides what the org may do when acting.';--> statement-breakpoint
COMMENT ON COLUMN "organization"."default_for_bindings" IS 'Bindings (<network>/<domain>) for which this org is the default aggregator; one org per binding, enforced by trigger.';--> statement-breakpoint
COMMENT ON COLUMN "organization"."source_version" IS 'Version of the aggregator-dpg org this row was copied from; null until aggregator-dpg sends it.';--> statement-breakpoint
COMMENT ON COLUMN "organization"."synced_at" IS 'When the row was last copied from aggregator-dpg; null for rows not synced since signals-dpg#1094 and for local service orgs.';--> statement-breakpoint
COMMENT ON TABLE "pii_reveal_audit" IS 'Ledger of contact-detail reveals: one row per successful reveal, insert only. Retention: kept until telemetry takes over this record.';--> statement-breakpoint
COMMENT ON COLUMN "pii_reveal_audit"."reveal_id" IS 'Reveal id (uuid).';--> statement-breakpoint
COMMENT ON COLUMN "pii_reveal_audit"."action_id" IS 'Action whose contact details were revealed.';--> statement-breakpoint
COMMENT ON COLUMN "pii_reveal_audit"."viewer_user_id" IS 'Account that viewed the contact details.';--> statement-breakpoint
COMMENT ON COLUMN "pii_reveal_audit"."revealed_item_id" IS 'Profile whose contact details were shown.';--> statement-breakpoint
COMMENT ON COLUMN "pii_reveal_audit"."revealed_item_owner" IS 'Owner account of the revealed profile.';--> statement-breakpoint
COMMENT ON COLUMN "pii_reveal_audit"."revealed_action_type" IS 'Interaction type of the action, e.g. connect.';--> statement-breakpoint
COMMENT ON COLUMN "pii_reveal_audit"."revealed_action_status_at_view" IS 'Status of the action when the details were shown.';--> statement-breakpoint
COMMENT ON COLUMN "pii_reveal_audit"."viewed_at" IS 'When the details were shown.';--> statement-breakpoint
COMMENT ON COLUMN "pii_reveal_audit"."created_at" IS 'When the row was written; equal to viewed_at.';--> statement-breakpoint
COMMENT ON TABLE "aggregator_default_audit" IS 'Ledger of default-aggregator changes, one row per binding gained or lost, written by the organization_default_aggregator_audit trigger; insert only. Retention: kept until telemetry takes over this record.';--> statement-breakpoint
COMMENT ON COLUMN "aggregator_default_audit"."change_id" IS 'Change id (uuid).';--> statement-breakpoint
COMMENT ON COLUMN "aggregator_default_audit"."binding" IS 'Binding that changed, <network>/<domain>, e.g. blue_dot/seeker.';--> statement-breakpoint
COMMENT ON COLUMN "aggregator_default_audit"."from_org_id" IS 'Org that was the default before; null on a first assignment.';--> statement-breakpoint
COMMENT ON COLUMN "aggregator_default_audit"."to_org_id" IS 'Org that became the default; null when the binding was revoked.';--> statement-breakpoint
COMMENT ON COLUMN "aggregator_default_audit"."changed_by" IS 'Postgres role that ran the change. No foreign key, so the row outlives the role.';--> statement-breakpoint
COMMENT ON COLUMN "aggregator_default_audit"."changed_at" IS 'When the change was made; the two rows of a hand-over share it.';--> statement-breakpoint
COMMENT ON COLUMN "aggregator_default_audit"."created_at" IS 'When the row was written; equal to changed_at.';--> statement-breakpoint
COMMENT ON TABLE "item_search" IS 'Search read model, one row per item: embedding, location and index bookkeeping. Written by the signals-search ingestion worker, read by POST /v1/search. Rebuildable from items. Retention: a row lives as long as its item and is deleted when the item is deleted.';--> statement-breakpoint
COMMENT ON COLUMN "item_search"."item_network" IS 'Network of the indexed item (e.g. yellow_dot); first part of the primary key and the items key. Personal data: none.';--> statement-breakpoint
COMMENT ON COLUMN "item_search"."item_domain" IS 'Domain of the indexed item; second part of the primary key and the items key. Personal data: none.';--> statement-breakpoint
COMMENT ON COLUMN "item_search"."item_type" IS 'Schema-typed item type of the indexed item (e.g. profile_1.0); third part of the primary key and the items key. Personal data: none.';--> statement-breakpoint
COMMENT ON COLUMN "item_search"."item_id" IS 'Id of the indexed item in items; last part of the primary key. Personal data: none.';--> statement-breakpoint
COMMENT ON COLUMN "item_search"."embedding" IS 'Vector (1024 dimensions) of the item fields marked vectorize in the network schema, for cosine similarity ranking. NULL when the item has no vectorizable content. Personal data: private, derived from item content.';--> statement-breakpoint
COMMENT ON COLUMN "item_search"."geo" IS 'Item locations as a MultiPoint (WGS 84 lon/lat), used for distance filters and sorting. NULL when the item has no location. Personal data: private, derived from item location.';--> statement-breakpoint
COMMENT ON COLUMN "item_search"."lifecycle_status" IS 'Copy of the item lifecycle status (draft, live, paused). Search only returns live rows. Personal data: none.';--> statement-breakpoint
COMMENT ON COLUMN "item_search"."model_version" IS 'Embedding model that produced the vector, so rows can be re-embedded after a model change. Personal data: none.';--> statement-breakpoint
COMMENT ON COLUMN "item_search"."content_hash" IS 'Hash of the content that was embedded; when it is unchanged the worker skips the embedding call. Personal data: none.';--> statement-breakpoint
COMMENT ON COLUMN "item_search"."indexed_at" IS 'When the worker last wrote this row (write time, after embedding). Used for freshness monitoring and as the recency order when no sort is given. Personal data: none.';--> statement-breakpoint
COMMENT ON COLUMN "item_search"."source_updated_at" IS 'The items.updated_at version that was indexed. The sweep re-indexes a row when items.updated_at is later than this. NULL means indexed before the column existed; the sweep falls back to indexed_at. Personal data: none.';
