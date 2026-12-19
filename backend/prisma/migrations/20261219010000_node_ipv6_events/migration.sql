ALTER TABLE panel_event_preferences ALTER COLUMN event_types SET DEFAULT ARRAY[
  'node.offline','node.online','node.ipv6_failover','node.ipv6_restored',
  'automation.triggered','automation.failed','billing.reminder','auth.login','ssl.expiring','ssl.expired',
  'metric.cpu','metric.memory','metric.online_drop','metric.traffic_drop'
];

-- Only extend subscriptions that previously included every event type.
UPDATE panel_event_preferences
SET event_types = event_types || ARRAY['node.ipv6_failover','node.ipv6_restored']
WHERE cardinality(event_types) = 12 AND event_types @> ARRAY[
  'node.offline','node.online','automation.triggered','automation.failed','billing.reminder','auth.login',
  'ssl.expiring','ssl.expired','metric.cpu','metric.memory','metric.online_drop','metric.traffic_drop'
];

CREATE FUNCTION panel_node_ipv6_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO panel_events(source_key,type,severity,title,message,node_uuid,data)
  VALUES (
    'node:' || gen_random_uuid(),
    CASE WHEN NEW.is_using_backup_ipv6 THEN 'node.ipv6_failover' ELSE 'node.ipv6_restored' END,
    CASE WHEN NEW.is_using_backup_ipv6 THEN 'warning' ELSE 'success' END,
    CASE WHEN NEW.is_using_backup_ipv6 THEN 'Переход на резервный IPv6' ELSE 'Возврат на основной адрес' END,
    NEW.name, NEW.uuid, jsonb_build_object('isUsingBackupIpv6', NEW.is_using_backup_ipv6)
  );
  RETURN NEW;
END $$;

-- Editing addresses or disabling failover can also reset the flag without a successful probe.
CREATE TRIGGER panel_node_ipv6_transition AFTER UPDATE OF is_using_backup_ipv6 ON nodes
FOR EACH ROW WHEN (
  NEW.is_using_backup_ipv6 IS DISTINCT FROM OLD.is_using_backup_ipv6
  AND NOT NEW.is_disabled AND NOT OLD.is_disabled
  AND NEW.ipv6_failover_enabled AND OLD.ipv6_failover_enabled
  AND NEW.backup_ipv6 = OLD.backup_ipv6
  AND NEW.address = OLD.address
  AND NEW.port IS NOT DISTINCT FROM OLD.port
) EXECUTE FUNCTION panel_node_ipv6_event();
