-- TCP reachability never established which node owned the address.
-- Require a fresh cryptographic proof from the node-side agent before rotation.
UPDATE node_ip_pool
SET tcp_reachable = NULL,
    last_checked_at = NULL,
    last_error = 'Requires verification by the node IP proof agent'
WHERE tcp_reachable IS NOT NULL;
