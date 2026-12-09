-- Store the node TLS identity established through its existing management API.
ALTER TABLE node_ip_pool ADD COLUMN node_cert_fingerprint text;

-- Old TCP-only results did not prove that the configured node owns an IP.
UPDATE node_ip_pool
SET tcp_reachable = NULL,
    last_checked_at = NULL,
    last_error = 'Requires verification through the node API';
