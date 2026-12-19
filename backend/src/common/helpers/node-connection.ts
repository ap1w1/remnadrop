import type { INodeConnectionOpts } from '@common/axios/axios.interfaces';

// Persisted rows always have all fields, including those optional in older queued jobs.
type NodeConnection = Required<INodeConnectionOpts>;

export const NODE_CONNECTION_SELECT = {
    address: true,
    port: true,
    proxyUrl: true,
    backupProxyUrl: true,
    backupIpv6: true,
    ipv6FailoverEnabled: true,
    ipv6AutoReturn: true,
    isUsingBackupIpv6: true,
} satisfies Record<keyof NodeConnection, true>;

export const NODE_CONNECTION_COLUMNS = Object.keys(NODE_CONNECTION_SELECT) as (keyof NodeConnection)[];

export function getNodeConnectionOpts(node: NodeConnection): NodeConnection {
    return {
        address: node.address,
        port: node.port,
        proxyUrl: node.proxyUrl,
        backupProxyUrl: node.backupProxyUrl,
        backupIpv6: node.backupIpv6,
        ipv6FailoverEnabled: node.ipv6FailoverEnabled,
        ipv6AutoReturn: node.ipv6AutoReturn,
        isUsingBackupIpv6: node.isUsingBackupIpv6,
    };
}
