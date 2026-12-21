-- Comments the table standard requires (docs/standards/table-standard.md).
-- Drizzle cannot declare comments, so they live in this custom migration.
COMMENT ON TABLE "items" IS 'Profiles and listings: one row per item, versioned by schema. Partitioned by network.';--> statement-breakpoint
COMMENT ON COLUMN "items"."item_network" IS 'Network the item belongs to; partition key.';--> statement-breakpoint
COMMENT ON COLUMN "items"."item_domain" IS 'Domain (role) inside the network.';--> statement-breakpoint
COMMENT ON COLUMN "items"."item_type" IS 'Schema identifier, e.g. profile_1.0.';--> statement-breakpoint
COMMENT ON COLUMN "items"."item_id" IS 'Item id (uuid).';--> statement-breakpoint
COMMENT ON COLUMN "items"."item_instance_url" IS 'Base URL of the instance that holds the item. Set by the server.';--> statement-breakpoint
COMMENT ON COLUMN "items"."item_schema_url" IS 'URL of the JSON schema the item validates against. Set by the server.';--> statement-breakpoint
COMMENT ON COLUMN "items"."item_state" IS 'Public fields of the item, validated against the schema.';--> statement-breakpoint
COMMENT ON COLUMN "items"."item_private_state" IS 'Private fields of the item, encrypted with the PII key.';--> statement-breakpoint
COMMENT ON COLUMN "items"."item_locations" IS 'Locations of the item as GeoJSON points; private ones are jittered before storage.';--> statement-breakpoint
COMMENT ON COLUMN "items"."lifecycle_status" IS 'draft, live, paused or retired. Retired is terminal.';--> statement-breakpoint
COMMENT ON COLUMN "items"."created_at" IS 'When the item was created.';--> statement-breakpoint
COMMENT ON COLUMN "items"."updated_at" IS 'When the item last changed.';--> statement-breakpoint
COMMENT ON COLUMN "items"."updated_by" IS 'Who last changed the row: account:<uuid> or service:<client_id>, set by the server. Null when unknown (written before signals-dpg#1093).';--> statement-breakpoint
COMMENT ON COLUMN "items"."version" IS 'Row version: 1 on insert, plus 1 on every update. Intended as the ETag (signals-dpg#1060).';--> statement-breakpoint
COMMENT ON TABLE "item_actions" IS 'Interactions between two items (connect, apply and similar) and their current status. Partitioned by network.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."partition_network" IS 'Network the action is stored under; partition key.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."action_type" IS 'Interaction type from network.json, e.g. connect.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."action_id" IS 'Action id (uuid).';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."action_status" IS 'Current status of the action, from the interaction rules in network.json.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."update_count" IS 'Number of status changes; checked on write so concurrent changes conflict.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."source_item_network" IS 'Network of the item that started the action.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."source_item_domain" IS 'Domain of the item that started the action.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."source_item_type" IS 'Schema identifier of the item that started the action.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."source_item_id" IS 'Id of the item that started the action.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."source_item_instance_url" IS 'Instance that holds the source item.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."target_item_network" IS 'Network of the item the action is aimed at.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."target_item_domain" IS 'Domain of the item the action is aimed at.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."target_item_type" IS 'Schema identifier of the item the action is aimed at.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."target_item_id" IS 'Id of the item the action is aimed at.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."target_item_instance_url" IS 'Instance that holds the target item.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."performed_by_org_id" IS 'Org the action was performed on behalf of; null when the participant acted.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."requirements_snapshot" IS 'Requirements the target item stated when the action was made.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."remarks" IS 'Free-text note from the last status change.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."match_score" IS 'Compatibility score between the two items; null until scored.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."created_at" IS 'When the action was made.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."updated_at" IS 'When the action last changed.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."created_by" IS 'Who created the row: account:<uuid> or service:<client_id>, set by the server; service:peer when another instance stored it (the instance token proves a network peer, not which one). Null for rows written before signals-dpg#1093.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."updated_by" IS 'Who last changed the row: account:<uuid> or service:<client_id>, set by the server. Null when unknown (written before signals-dpg#1093).';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."version" IS 'Row version: 1 on insert, plus 1 on every update. Intended as the ETag (signals-dpg#1060).';--> statement-breakpoint
COMMENT ON TABLE "item_verification" IS 'Signed verification records for profiles; at most one active record per profile.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."record_id" IS 'Id of the signed record, from the issuer.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."network" IS 'Network of the verified profile.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."domain" IS 'Domain of the verified profile.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."item_type" IS 'Schema identifier of the verified profile.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."item_id" IS 'Id of the verified profile. No foreign key: items is partitioned.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."level" IS 'Verification level; only verification today.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."record_type" IS 'Type of the signed record.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."credential_service" IS 'Service that signed the record, e.g. sunbird-rc.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."issuer_org_id" IS 'Org id of the issuer in the credential service.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."issuer_did" IS 'DID of the issuer.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."issuer_name" IS 'Display name of the issuer.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."verified_by" IS 'Acting org that attached the record.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."source" IS 'How the record arrived: individual or bulk_upload.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."upload_id" IS 'Bulk upload that carried the record; null for individual.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."record_status" IS 'active, superseded or invalid.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."status_reason" IS 'Why the record became invalid: edited, retired or deleted.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."changed_fields" IS 'Required fields whose edit invalidated the record.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."fields_to_check_again" IS 'Optional or new fields that changed since signing and need a fresh check.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."attributes" IS 'Keyed hash of each signed field and whether it was required.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."normalisation_version" IS 'Version of the value normalisation used before hashing.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."hash_key_version" IS 'Version of the hash key used for attributes.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."signed_record" IS 'The signed record as received.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."issued_at" IS 'When the issuer signed the record.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."signature_checked_at" IS 'When the signature was checked.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."created_at" IS 'When the record was attached.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."updated_at" IS 'When the record last changed.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."created_by" IS 'Who created the row: account:<uuid> or service:<client_id>, set by the server. Null for rows written before signals-dpg#1093.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."updated_by" IS 'Who last changed the row: account:<uuid> or service:<client_id>, set by the server. Null when unknown (written before signals-dpg#1093).';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."version" IS 'Row version: 1 on insert, plus 1 on every update. Intended as the ETag (signals-dpg#1060).';
