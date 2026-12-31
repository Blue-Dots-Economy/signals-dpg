-- Custom migration: the item_actions target foreign key moves from the parent
-- to each network partition.
--
-- An action on a copy of another exchange's record is stored in a partition
-- named by that exchange's id. Copies are deleted by signals-search on expiry,
-- removal and suspend, and the action must outlive the copy, so those
-- partitions are created at runtime without the key. Every partition present
-- now is a local network's, so each one gets the key back; new local
-- partitions get it from ensureActionPartition (packages/database).

ALTER TABLE item_actions DROP CONSTRAINT IF EXISTS item_actions_target_item_fk;
--> statement-breakpoint
DO $$
DECLARE
  partition_name text;
BEGIN
  FOR partition_name IN
    SELECT child.relname
    FROM pg_inherits i
    JOIN pg_class child ON child.oid = i.inhrelid
    WHERE i.inhparent = 'item_actions'::regclass
  LOOP
    EXECUTE format(
      'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (target_item_network, target_item_domain, target_item_type, target_item_id) REFERENCES items (item_network, item_domain, item_type, item_id) ON DELETE CASCADE',
      partition_name,
      left(partition_name, 50) || '_target_fk'
    );
  END LOOP;
END $$;
