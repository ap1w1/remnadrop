export interface INodeConnectionOpts {
    address: string;
    port: number | null;
    proxyUrl: string | null;
    backupProxyUrl?: string | null;
    backupIpv6?: string | null;
    ipv6FailoverEnabled?: boolean;
    ipv6AutoReturn?: boolean;
    isUsingBackupIpv6?: boolean;
}

export interface IMtlsOptions {
    ca: string;
    cert: string;
    key: string;
}
