import { SocksProxyAgent, type SocksProxyAgentOptions } from 'socks-proxy-agent';

import { IMtlsOptions } from './axios.interfaces';

type SocksConnectOpts = Parameters<SocksProxyAgent['connect']>[1];

export class MtlsSocksProxyAgent extends SocksProxyAgent {
    constructor(
        uri: string,
        private readonly mtls: IMtlsOptions,
        options: SocksProxyAgentOptions = { keepAlive: true },
    ) {
        super(uri, options);
    }

    async connect(
        req: Parameters<SocksProxyAgent['connect']>[0],
        opts: SocksConnectOpts,
    ): ReturnType<SocksProxyAgent['connect']> {
        try {
            return await super.connect(req, {
                ...opts,
                ...this.mtls,
                checkServerIdentity: () => undefined,
                minVersion: 'TLSv1.3',
                rejectUnauthorized: true,
            } as SocksConnectOpts);
        } catch (error) {
            // SOCKS handshake errors often lack a system code. No HTTP request
            // can have been sent until the agent returns the connected socket.
            if (error instanceof Error && error.constructor.name === 'SocksClientError') {
                Object.assign(error, { code: 'ERR_PROXY_CONNECTION_FAILED' });
            }
            throw error;
        }
    }
}
