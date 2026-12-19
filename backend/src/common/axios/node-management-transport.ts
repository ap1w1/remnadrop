import axios, { AxiosAdapter } from 'axios';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { isIPv6 } from 'node:net';
import type { TLSSocket } from 'node:tls';

import type { INodeConnectionOpts } from './axios.interfaces';

const networkFailures = new Set([
    'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EADDRNOTAVAIL',
    'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNABORTED', 'ECONNRESET',
    'ERR_PROXY_CONNECTION_FAILED',
]);

export function nodeUrl(address: string, path: string, port: number | null): string {
    const host = isIPv6(address) ? `[${address}]` : address;
    return `https://${host}${port ? ':' + port : ''}${path}`;
}

export function reserveEnabled(opts: INodeConnectionOpts): opts is INodeConnectionOpts & { backupIpv6: string } {
    if (opts.ipv6FailoverEnabled === false || !opts.backupIpv6 ||
        !isIPv6(opts.backupIpv6) || opts.backupIpv6.includes('%')) {
        return false;
    }
    const primary = opts.address.replace(/^\[|\]$/g, '');
    // Expanded and compressed notation may identify the very same interface.
    return !isIPv6(primary) || primary.includes('%') ||
        new URL(`https://[${primary}]`).hostname !== new URL(`https://[${opts.backupIpv6}]`).hostname;
}

export function connectionFailed(error: unknown): boolean {
    return axios.isAxiosError(error) && !error.response && networkFailures.has(error.code ?? '');
}

/**
 * Choose the management endpoint only. opts.address remains the logical node
 * identity for accounting, permissions and queue jobs. A health read is the
 * only operation that proactively tests a recovered primary address.
 */
export function managementUrls(opts: INodeConnectionOpts, path: string, healthRead: boolean): string[] {
    const primary = nodeUrl(opts.address, path, opts.port);
    if (!reserveEnabled(opts)) return [primary];
    const reserve = nodeUrl(opts.backupIpv6, path, opts.port);
    const tryPrimary = !opts.isUsingBackupIpv6 || (healthRead && opts.ipv6AutoReturn !== false);
    return tryPrimary ? [primary, reserve] : [reserve, primary];
}

/**
 * Each request owns its own ordered routes. A shared keep-alive or SOCKS agent
 * must never carry another node's fallback. The adapter receives already encoded
 * JSON/buffers and never replays a command after the TLS session was established.
 */
export function managementAdapter(
    urls: string[],
    agents: https.Agent[],
): AxiosAdapter {
    const http = axios.getAdapter('http');
    const routes = urls.flatMap(url => agents.map(httpsAgent => ({ url, httpsAgent })));
    return async config => {
        for (const [index, route] of routes.entries()) {
            const last = index === routes.length - 1;
            const controller = new AbortController();
            // A filtered IPv4 port should not stall a 60s Xray command. Stop this
            // deadline at secureConnect so large transfers retain their normal timeout.
            const connectMs = agents.length > 1 ? 2_000 : 3_000;
            const deadline = setTimeout(() => controller.abort(), urls.length > 1 || config.signal ? connectMs : 10_000);
            let established = false;
            const ready = () => {
                established = true;
                clearTimeout(deadline);
            };
            const transport = {
                request(options: https.RequestOptions, callback: (response: IncomingMessage) => void) {
                    const req = https.request(options, callback);
                    req.once('socket', (socket: TLSSocket) => {
                        if (req.reusedSocket || socket.authorized) ready();
                        else socket.once('secureConnect', ready);
                    });
                    return req;
                },
            };
            try {
                const signal = config.signal
                    ? AbortSignal.any([config.signal as AbortSignal, controller.signal])
                    : controller.signal;
                return await http({
                    ...config, ...route, transport, signal, proxy: false, maxRedirects: 0,
                });
            } catch (error) {
                if (last || established || config.signal?.aborted) throw error;
                if (!controller.signal.aborted && !connectionFailed(error)) throw error;
            } finally {
                clearTimeout(deadline);
            }
        }
        throw new Error('No node management route configured');
    };
}
