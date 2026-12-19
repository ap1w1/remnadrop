-- IPv4 pool is for subscriber hosts. Node management failover is independent.
ALTER TABLE node_automation_rules
    ADD COLUMN pending_ip text,
    DROP CONSTRAINT node_automation_trigger_type_check,
    DROP CONSTRAINT node_automation_trigger_node_check;
ALTER TABLE node_automation_rules
    ADD CONSTRAINT node_automation_trigger_type_check CHECK (
        trigger_type IN ('online_drop','online_value','node_offline','node_recovered','interval','manual','ip_unavailable')
    ),
    ADD CONSTRAINT node_automation_trigger_node_check CHECK (
        trigger_type IN ('interval','manual') OR node_uuid IS NOT NULL
    );

-- Persist the DNS hold across scheduler restarts. A short lease serializes
-- provider writes without keeping a database transaction open over the network.
CREATE TABLE node_ip_rotation_state (
    node_uuid uuid PRIMARY KEY REFERENCES nodes(uuid) ON DELETE CASCADE,
    lease_id uuid,
    lease_until timestamptz,
    dns_until timestamptz,
    verify_domains text[] NOT NULL DEFAULT '{}',
    fingerprint text
);

-- Only a previously successful certificate comparison can seed the baseline.
INSERT INTO node_ip_rotation_state (node_uuid, fingerprint)
    SELECT DISTINCT ON (node_uuid) node_uuid, node_cert_fingerprint
    FROM node_ip_pool WHERE tcp_reachable AND node_cert_fingerprint IS NOT NULL
    ORDER BY node_uuid, last_checked_at DESC NULLS LAST, id;

CREATE FUNCTION reset_node_ip_proof() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE node_ip_rotation_state SET fingerprint=NULL WHERE node_uuid=NEW.uuid;
    UPDATE node_ip_pool SET tcp_reachable=NULL, last_checked_at=NULL, last_error=NULL,
        node_cert_fingerprint=NULL WHERE node_uuid=NEW.uuid;
    RETURN NEW;
END $$;
CREATE TRIGGER node_ip_proof_changed AFTER UPDATE OF address,port,proxy_url,backup_proxy_url ON nodes
    FOR EACH ROW WHEN ((OLD.address,OLD.port,OLD.proxy_url,OLD.backup_proxy_url)
        IS DISTINCT FROM (NEW.address,NEW.port,NEW.proxy_url,NEW.backup_proxy_url))
    EXECUTE FUNCTION reset_node_ip_proof();
