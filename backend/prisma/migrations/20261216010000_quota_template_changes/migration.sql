-- A confirmation is tied to a specific version, even if an edit is later reverted.
ALTER TABLE quota_templates ADD COLUMN revision bigint NOT NULL DEFAULT 1;

-- An empty target list always means a full sync. Older jobs retain their behaviour.
-- Process full jobs first, then exhausted accounts, then other template changes.
ALTER TABLE quota_sync
    ADD COLUMN target_nodes uuid[] NOT NULL DEFAULT '{}',
    ADD COLUMN priority smallint NOT NULL DEFAULT 0;
CREATE INDEX quota_sync_pending_idx ON quota_sync(priority, updated_at, user_uuid);

-- Changing a common template can add thousands of aliases in one statement.
-- Validate the new rows and persist the mapping in bulk, including during migrations.
DROP TRIGGER remember_inbound_quota_alias ON user_inbound_quota_members;
CREATE OR REPLACE FUNCTION remember_inbound_quota_alias() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM added m
        JOIN user_node_quota_groups g ON g.id=m.group_uuid
        WHERE g.inbound_uuid IS DISTINCT FROM m.inbound_uuid
          AND NOT EXISTS (
              SELECT 1 FROM quota_template_targets t
              WHERE t.template_uuid=g.template_uuid
                AND t.node_uuid=m.node_uuid AND t.inbound_uuid=m.inbound_uuid
          )
    ) THEN
        RAISE EXCEPTION 'Quota target is outside the configured group scope';
    END IF;
    INSERT INTO user_inbound_quota_aliases(alias_id,user_uuid,user_id,node_uuid,inbound_uuid)
        SELECT m.alias_id,m.user_uuid,u.t_id,m.node_uuid,m.inbound_uuid
        FROM added m JOIN users u ON u.uuid=m.user_uuid;
    RETURN NULL;
END $$;
CREATE TRIGGER remember_inbound_quota_alias AFTER INSERT ON user_inbound_quota_members
    REFERENCING NEW TABLE AS added FOR EACH STATEMENT
    EXECUTE FUNCTION remember_inbound_quota_alias();
