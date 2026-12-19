CREATE TABLE quota_templates (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name varchar(80) NOT NULL UNIQUE
);
-- Targets are immutable. Never silently narrow an assigned template on topology edits.
CREATE TABLE quota_template_targets (
    template_uuid uuid NOT NULL REFERENCES quota_templates(id) ON DELETE CASCADE,
    node_uuid uuid NOT NULL REFERENCES nodes(uuid) ON DELETE RESTRICT,
    inbound_uuid uuid NOT NULL REFERENCES config_profile_inbounds(uuid) ON DELETE RESTRICT,
    PRIMARY KEY (template_uuid, node_uuid, inbound_uuid)
);
CREATE INDEX quota_template_targets_node_uuid_idx ON quota_template_targets(node_uuid);
CREATE INDEX quota_template_targets_inbound_uuid_idx ON quota_template_targets(inbound_uuid);

-- NULL keeps existing whole-node limits. A deleted inbound must never broaden a limit.
ALTER TABLE user_node_quota_groups
    ADD COLUMN inbound_uuid uuid REFERENCES config_profile_inbounds(uuid) ON DELETE CASCADE,
    ADD COLUMN template_uuid uuid REFERENCES quota_templates(id) ON DELETE RESTRICT,
    ADD CONSTRAINT user_node_quota_groups_scope_check CHECK (inbound_uuid IS NULL OR template_uuid IS NULL),
    ADD CONSTRAINT user_node_quota_groups_template_uuid_user_uuid_key UNIQUE (template_uuid, user_uuid),
    ADD CONSTRAINT user_node_quota_groups_scope_key UNIQUE (id, user_uuid);
CREATE INDEX user_node_quota_groups_inbound_uuid_idx ON user_node_quota_groups(inbound_uuid);

-- A node's active links are replaced on profile updates, so the counters belong to
-- the group and the node, independent of temporary changes to those links.
CREATE TABLE user_inbound_quota_members (
    alias_id bigserial PRIMARY KEY CHECK (alias_id BETWEEN 1 AND 9007199254740991),
    user_uuid uuid NOT NULL,
    node_uuid uuid NOT NULL REFERENCES nodes(uuid) ON DELETE CASCADE,
    inbound_uuid uuid NOT NULL,
    group_uuid uuid NOT NULL,
    used_bytes bigint NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
    CONSTRAINT user_inbound_quota_members_scope_fkey
        FOREIGN KEY (group_uuid, user_uuid)
        REFERENCES user_node_quota_groups(id, user_uuid) ON DELETE CASCADE,
    CONSTRAINT user_inbound_quota_members_binding_key UNIQUE (user_uuid, node_uuid, inbound_uuid)
);
CREATE INDEX user_inbound_quota_members_group_uuid_idx ON user_inbound_quota_members(group_uuid);
CREATE INDEX user_inbound_quota_members_node_uuid_idx ON user_inbound_quota_members(node_uuid);

-- Node cleanup can run after a cascade has removed the membership and the user.
-- Only active members may increment an inbound group's counter.
CREATE TABLE user_inbound_quota_aliases (
    alias_id bigint PRIMARY KEY CHECK (alias_id BETWEEN 1 AND 9007199254740991),
    user_uuid uuid NOT NULL,
    user_id bigint NOT NULL,
    node_uuid uuid NOT NULL,
    inbound_uuid uuid NOT NULL
);
CREATE INDEX user_inbound_quota_aliases_node_uuid_user_id_idx ON user_inbound_quota_aliases(node_uuid, user_id);

CREATE FUNCTION remember_inbound_quota_alias() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM user_node_quota_groups g
        WHERE g.id = NEW.group_uuid AND (g.inbound_uuid = NEW.inbound_uuid OR EXISTS (
            SELECT 1 FROM quota_template_targets t
            WHERE t.template_uuid = g.template_uuid AND t.node_uuid = NEW.node_uuid AND t.inbound_uuid = NEW.inbound_uuid
        ))
    ) THEN
        RAISE EXCEPTION 'Quota target is outside the configured group scope';
    END IF;
    INSERT INTO user_inbound_quota_aliases(alias_id, user_uuid, user_id, node_uuid, inbound_uuid)
    VALUES (NEW.alias_id, NEW.user_uuid, (SELECT t_id FROM users WHERE uuid = NEW.user_uuid),
            NEW.node_uuid, NEW.inbound_uuid);
    RETURN NEW;
END $$;
CREATE TRIGGER remember_inbound_quota_alias AFTER INSERT ON user_inbound_quota_members
    FOR EACH ROW EXECUTE FUNCTION remember_inbound_quota_alias();

-- Snapshot both fields so retries keep their original meaning after a rename/delete.
ALTER TABLE node_quota_events ADD COLUMN inbound_uuid uuid, ADD COLUMN inbound_tag text, ADD COLUMN template_uuid uuid;
