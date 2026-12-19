import { PrismaService } from '@common/database/prisma.service';
import { ERRORS } from '@contract/constants';
import { constants as zlibConstants, zstdCompress } from 'node:zlib';
import { promisify } from 'node:util';
import axios, { AxiosError, AxiosInstance } from 'axios';
import https from 'node:https';
import { TLSSocket } from 'node:tls';

import { Injectable, Logger } from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';

import {
    AddUserCommand,
    AddUsersCommand,
    BlockIpsCommand,
    CollectReportsCommand,
    DropIpsCommand,
    DropUsersConnectionsCommand,
    GetCombinedStatsCommand,
    GetNodeHealthCheckCommand,
    GetSystemStatsCommand,
    GetUserIpListCommand,
    GetUsersIpListCommand,
    GetUsersStatsCommand,
    RecreateTablesCommand,
    RemoveUserCommand,
    RemoveUsersCommand,
    StartXrayCommand,
    StopXrayCommand,
    SyncCommand,
    UnblockIpsCommand,
} from '@remnawave/node-contract';

import { prettyBytesUtil } from '@common/utils/bytes';
import { formatExecutionTime, getTime } from '@common/utils/get-elapsed-time';

import { GetNodeJwtCommand } from '@modules/keygen/commands/get-node-jwt';

import { fail, ok, TResult } from '../types';
import { INodeConnectionOpts, IMtlsOptions } from './axios.interfaces';
import { InboundAccess, mergeIps, resolveInboundAliases } from './inbound-quota';
import { MtlsSocksProxyAgent } from './mtls-agent';
import { connectionFailed, managementAdapter, managementUrls, nodeUrl, reserveEnabled } from './node-management-transport';

@Injectable()
export class AxiosService {
    private readonly logger = new Logger(AxiosService.name);

    public axiosInstance: AxiosInstance;
    private mtlsOptions: IMtlsOptions;
    private nodeAuthReady?: Promise<void>;
    private readonly socksAgentCache = new Map<string, MtlsSocksProxyAgent>();

    constructor(private readonly commandBus: CommandBus, private readonly db: PrismaService) {
        this.axiosInstance = axios.create({
            timeout: 45_000,
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
        });
    }

    public setJwt(): Promise<void> {
        // API and scheduler can probe node IPs without running the processor bootstrap.
        // Concurrent probes share one initialization. A failed key lookup can be retried.
        this.nodeAuthReady ??= this.configureNodeAuth().catch((error) => {
            this.nodeAuthReady = undefined;
            throw error;
        });
        return this.nodeAuthReady;
    }

    private async configureNodeAuth(): Promise<void> {
        try {
            const result = await this.commandBus.execute(new GetNodeJwtCommand());

            if (!result.isOk) {
                throw new Error(
                    'There are a problem with the JWT token. Please restart Remnawave.',
                );
            }

            const jwt = result.response;

            this.axiosInstance.defaults.headers.common['Authorization'] = `Bearer ${jwt.jwtToken}`;

            this.mtlsOptions = {
                cert: jwt.clientCert,
                key: jwt.clientKey,
                ca: jwt.caCert,
            };

            this.axiosInstance.defaults.httpsAgent = this.createNodeAgent(true);

            this.logger.log('Node mTLS configured');
        } catch (error) {
            this.logger.error(`Error in onApplicationBootstrap: ${error}`);
            throw error;
        }
    }

    private createNodeAgent(keepAlive: boolean): https.Agent {
        return new https.Agent({
            ...this.mtlsOptions,
            checkServerIdentity: () => undefined,
            rejectUnauthorized: true,
            keepAlive,
            minVersion: 'TLSv1.3',
            ...(keepAlive ? {} : { maxCachedSessions: 0 }),
        });
    }

    private getProxyAgent(uri: string): MtlsSocksProxyAgent {
        let agent = this.socksAgentCache.get(uri);
        if (!agent) {
            agent = new MtlsSocksProxyAgent(uri, this.mtlsOptions);
            this.socksAgentCache.set(uri, agent);
        }
        return agent;
    }

    private resolveAgentAndUrl(path: string, opts: INodeConnectionOpts) {
        return this.nodeTransport(opts, managementUrls(opts, path, false));
    }

    private nodeTransport(opts: INodeConnectionOpts, urls: string[]) {
        const httpsAgent = opts.proxyUrl
            ? this.getProxyAgent(opts.proxyUrl)
            : (this.axiosInstance.defaults.httpsAgent as https.Agent);
        const agents = [httpsAgent];
        if (opts.backupProxyUrl && opts.backupProxyUrl !== opts.proxyUrl) {
            agents.push(this.getProxyAgent(opts.backupProxyUrl));
        }
        if (urls.length === 1 && agents.length === 1) return { url: urls[0], httpsAgent };
        return { url: urls[0], httpsAgent, adapter: managementAdapter(urls, agents) };
    }

    /*
     * XRAY MANAGEMENT
     */

    public async startXray(
        data: StartXrayCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<StartXrayCommand.Response>> {
        const { url, ...transport } = this.resolveAgentAndUrl(StartXrayCommand.url, opts);

        try {
            const startTime = getTime();
            const compressedData = await this.compressData(data);

            this.logger.log(
                `[ZSTD] [START XRAY] ${formatExecutionTime(startTime)} | ${prettyBytesUtil(compressedData.length)}`,
            );

            const response = await this.axiosInstance.post<StartXrayCommand.Response>(
                url,
                compressedData,
                {
                    timeout: 60_000,
                    headers: {
                        'Content-Encoding': 'zstd',
                    },
                    ...transport,
                },
            );

            return ok(response.data);
        } catch (error) {
            if (error instanceof AxiosError) {
                // this.logger.error(
                //     'Error in Axios StartXray Request:',
                //     JSON.stringify(error.message),
                // );

                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in Axios StartXray Request:', error);

                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error)));
            }
        }
    }

    public async stopXray(opts: INodeConnectionOpts): Promise<TResult<StopXrayCommand.Response>> {
        const { url, ...transport } = this.resolveAgentAndUrl(StopXrayCommand.url, opts);
        try {
            const response = await this.axiosInstance.get<StopXrayCommand.Response>(url, {
                ...transport,
            });

            return ok(response.data);
        } catch (error) {
            if (error instanceof AxiosError) {
                this.logger.error(
                    'Error in Axios StopXray Request:',
                    JSON.stringify(error.message),
                );

                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in Axios StopXray Request:', error);

                return fail(
                    ERRORS.NODE_ERROR_WITH_MSG.withMessage(
                        JSON.stringify(error) ?? 'Unknown error',
                    ),
                );
            }
        }
    }

    public async getNodeHealth(
        opts: INodeConnectionOpts,
    ): Promise<TResult<GetNodeHealthCheckCommand.Response['response']>> {
        try {
            const { url, ...transport } = this.resolveAgentAndUrl(
                GetNodeHealthCheckCommand.url,
                opts,
            );
            const { data } = await this.axiosInstance.get<GetNodeHealthCheckCommand.Response>(url, {
                timeout: 15_000,
                ...transport,
            });

            return ok(data.response);
        } catch (error) {
            if (error instanceof AxiosError) {
                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in Axios getNodeHealth:', error);

                return fail(
                    ERRORS.NODE_ERROR_WITH_MSG.withMessage(
                        JSON.stringify(error) ?? 'Unknown error',
                    ),
                );
            }
        }
    }

    /*
     * STATS MANAGEMENT
     */

    public async getUsersStats(
        data: GetUsersStatsCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<GetUsersStatsCommand.Response>> {
        const { url, ...transport } = this.resolveAgentAndUrl(GetUsersStatsCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<GetUsersStatsCommand.Response>(
                url,
                data,
                {
                    timeout: 15_000,
                    ...transport,
                },
            );

            return ok(response.data);
        } catch (error) {
            if (error instanceof AxiosError) {
                this.logger.error(
                    `Error in Axios getUsersStats: ${error.message}, JSON: ${JSON.stringify(error.response?.data)}`,
                );

                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in getUsersStats:', error);

                return fail(
                    ERRORS.NODE_ERROR_WITH_MSG.withMessage(
                        JSON.stringify(error) ?? 'Unknown error',
                    ),
                );
            }
        }
    }

    public async getIpsList(
        data: GetUserIpListCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<GetUserIpListCommand.Response>> {
        const { url, ...transport } = this.resolveAgentAndUrl(GetUserIpListCommand.url, opts);

        try {
            const access = await InboundAccess.forUsers(this.db, opts.address, [data.userId]);
            const ids = [data.userId, ...(access.names.get(data.userId) ?? [])];
            const ips: GetUserIpListCommand.Response['response']['ips'] = [];
            for (let i = 0; i < ids.length; i += 8) {
                const batch = await Promise.all(ids.slice(i, i + 8).map(userId =>
                    this.axiosInstance.post<GetUserIpListCommand.Response>(
                        url, { ...data, userId }, { timeout: 5_000, ...transport },
                    ),
                ));
                for (const result of batch) ips.push(...result.data.response.ips);
            }
            return ok({ response: { ips: mergeIps(ips) } });
        } catch (error) {
            if (error instanceof AxiosError) {
                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in getIpsList:', error);

                return fail(
                    ERRORS.NODE_ERROR_WITH_MSG.withMessage(
                        JSON.stringify(error) ?? 'Unknown error',
                    ),
                );
            }
        }
    }

    public async getUsersIpsList(
        opts: INodeConnectionOpts,
    ): Promise<TResult<GetUsersIpListCommand.Response>> {
        const { url, ...transport } = this.resolveAgentAndUrl(GetUsersIpListCommand.url, opts);

        try {
            const response = await this.axiosInstance.get<GetUsersIpListCommand.Response>(
                url,

                {
                    timeout: 10_000,
                    ...transport,
                },
            );

            const users = response.data.response.users;
            if (users.some(u => u.userId.startsWith('-'))) {
                const aliases = await resolveInboundAliases(this.db, opts, users.map(u => u.userId));
                const byUser = new Map<string, typeof users[number]>();
                for (const item of users) {
                    const id = item.userId.startsWith('-') ? aliases.get(item.userId) : item.userId;
                    if (!id) continue;
                    const old = byUser.get(id);
                    if (old) old.ips.push(...item.ips);
                    else byUser.set(id, { ...item, userId: id, ips: [...item.ips] });
                }
                response.data.response.users = [...byUser.values()].map(item => ({
                    ...item, ips: mergeIps(item.ips),
                }));
            }
            return ok(response.data);
        } catch (error) {
            if (error instanceof AxiosError) {
                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in getUsersIpsList:', error);

                return fail(
                    ERRORS.NODE_ERROR_WITH_MSG.withMessage(
                        JSON.stringify(error) ?? 'Unknown error',
                    ),
                );
            }
        }
    }

    public async getSystemStats(
        opts: INodeConnectionOpts,
    ): Promise<TResult<GetSystemStatsCommand.Response & { isUsingBackupIpv6: boolean }>> {
        const path = GetSystemStatsCommand.url;
        const urls = managementUrls(opts, path, true);
        const reserve = reserveEnabled(opts) ? nodeUrl(opts.backupIpv6, path, opts.port) : null;
        for (const [index, target] of urls.entries()) {
            const hasNext = index + 1 < urls.length;
            const recoveryProbe = hasNext && opts.isUsingBackupIpv6 && target !== reserve;
            // Keep a working reserve active until the primary returns valid stats.
            // Unlike usage polls (reset: true), this particular GET is read-only.
            const deadline = hasNext ? AbortSignal.timeout(3_000) : undefined;
            try {
                const { url, ...transport } = this.nodeTransport(opts, [target]);
                const response = await this.axiosInstance.get<GetSystemStatsCommand.Response>(url, {
                    ...transport, timeout: 15_000, signal: deadline, proxy: false, maxRedirects: 0,
                });
                const stats = response.data?.response;
                if (recoveryProbe && (!stats?.xrayInfo || !stats.system?.stats)) continue;
                if (!stats?.system?.stats || stats.xrayInfo === undefined) {
                    return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage('Incomplete node system stats'));
                }
                return ok({ ...response.data, isUsingBackupIpv6: target === reserve });
            } catch (error) {
                if (recoveryProbe || (hasNext && (deadline?.aborted || connectionFailed(error)))) continue;
                const message = error instanceof AxiosError ? error.message : 'Node health check failed';
                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(message));
            }
        }
        return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage('No healthy node management route'));
    }

    /** Check the real node API through a temporary address override, without updating DB state. */
    public async probeNodeCertificate(
        opts: INodeConnectionOpts,
    ): Promise<{ fingerprint: string | null; error: string | null; networkError?: true }> {
        let httpsAgent: https.Agent | undefined;
        let backup: MtlsSocksProxyAgent | undefined;
        try {
            await this.setJwt();
            // A probe must authenticate the endpoint currently behind this IP, even
            // when a pooled connection or a cached TLS session still points elsewhere.
            const proxyOptions = { keepAlive: false, timeout: 10_000 };
            httpsAgent = opts.proxyUrl
                ? new MtlsSocksProxyAgent(opts.proxyUrl, this.mtlsOptions, proxyOptions)
                : this.createNodeAgent(false);
            if (opts.backupProxyUrl && opts.backupProxyUrl !== opts.proxyUrl) {
                backup = new MtlsSocksProxyAgent(opts.backupProxyUrl, this.mtlsOptions, proxyOptions);
            }
            const url = nodeUrl(opts.address, GetSystemStatsCommand.url, opts.port);
            const response = await this.axiosInstance.get<GetSystemStatsCommand.Response>(url, {
                timeout: 10_000,
                httpsAgent,
                ...(backup ? { adapter: managementAdapter([url], [httpsAgent, backup]) } : {}),
                proxy: false,
                maxRedirects: 0,
            });
            if (!response.data?.response?.system?.stats) {
                return { fingerprint: null, error: 'Node API returned incomplete system stats' };
            }
            // IncomingMessage.socket can be detached by the time Axios resolves.
            const socket = response.request?.socket as TLSSocket | undefined;
            const fingerprint = socket?.authorized && socket.getPeerCertificate()?.fingerprint256;
            if (!fingerprint) {
                return { fingerprint: null, error: 'Node TLS certificate is unavailable' };
            }
            return { fingerprint, error: null };
        } catch (error) {
            return {
                fingerprint: null,
                error: error instanceof AxiosError ? error.message : 'Node API connection failed',
                ...(connectionFailed(error) ? { networkError: true as const } : {}),
            };
        } finally {
            httpsAgent?.destroy();
            backup?.destroy();
        }
    }

    public async getCombinedStats(
        data: GetCombinedStatsCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<GetCombinedStatsCommand.Response['response']>> {
        const { url, ...transport } = this.resolveAgentAndUrl(GetCombinedStatsCommand.url, opts);

        try {
            const nodeResult = await this.axiosInstance.post<GetCombinedStatsCommand.Response>(
                url,
                data,
                {
                    ...transport,
                },
            );

            return ok(nodeResult.data.response);
        } catch (error) {
            if (error instanceof AxiosError) {
                if (error.code === '500') {
                    return fail(
                        ERRORS.NODE_ERROR_500_WITH_MSG.withMessage(JSON.stringify(error.message)),
                    );
                }

                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in getAllInboundStats:', error);

                return fail(
                    ERRORS.NODE_ERROR_WITH_MSG.withMessage(
                        JSON.stringify(error) ?? 'Unknown error',
                    ),
                );
            }
        }
    }

    /*
     * User management
     */

    private async quotaBlockedUsers(address: string, ids: string[]) {
        const rows = await this.db.$queryRaw<{ t_id: bigint }[]>`
            SELECT u.t_id FROM user_node_quotas q JOIN users u ON u.uuid=q.user_uuid
            JOIN nodes n ON n.uuid=q.node_uuid
            WHERE n.address=${address} AND q.blocked AND u.t_id=ANY(${ids}::bigint[])`;
        return new Set(rows.map(r => r.t_id.toString()));
    }

    public async addUser(
        data: AddUserCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<AddUserCommand.Response>> {
        const username = data.data[0]?.username;
        const previous = data.hashData.prevVlessUuid ?? data.hashData.vlessUuid;
        if (username && (await this.quotaBlockedUsers(opts.address, [username])).has(username)) {
            return this.deleteUser({ username, hashData: { vlessUuid: previous } }, opts);
        }
        if (username) {
            const access = await InboundAccess.forUsers(this.db, opts.address, [username]);
            const cleanup = access.cleanup(username, previous);
            if (cleanup.length) {
                const result = await this.sendAddUsers({
                    affectedInboundTags: data.data.map(item => item.tag), users: cleanup,
                }, opts);
                if (!result.isOk || !result.response.response.success) return result;
                data = access.projectSingle(data);
                if (!data.data.length) return result;
            }
        }
        const { url, ...transport } = this.resolveAgentAndUrl(AddUserCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<AddUserCommand.Response>(url, data, {
                timeout: 20_000,
                ...transport,
            });

            return ok(response.data);
        } catch (error) {
            if (error instanceof AxiosError) {
                this.logger.error(`Error in axios request: ${error.message}`);

                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in addUser:', error);

                return fail(
                    ERRORS.NODE_ERROR_WITH_MSG.withMessage(
                        JSON.stringify(error) ?? 'Unknown error',
                    ),
                );
            }
        }
    }

    public async deleteUser(
        data: RemoveUserCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<RemoveUserCommand.Response>> {
        const access = await InboundAccess.forUsers(this.db, opts.address, [data.username]);
        if (access.names.has(data.username)) {
            return this.sendDeleteUsers({
                users: access.removalNames(data.username, data.hashData.vlessUuid),
            }, opts);
        }
        const { url, ...transport } = this.resolveAgentAndUrl(RemoveUserCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<RemoveUserCommand.Response>(url, data, {
                timeout: 20_000,
                ...transport,
            });

            return ok(response.data);
        } catch (error) {
            if (error instanceof AxiosError) {
                this.logger.error('Error in deleteUser:', error.response?.data);
            } else {
                this.logger.error('Error in deleteUser:', error);
            }

            return fail(ERRORS.INTERNAL_SERVER_ERROR);
        }
    }

    public async addUsers(
        data: AddUsersCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<AddUsersCommand.Response>> {
        const ids = data.users.map(u => u.userData.userId);
        const [blocked, access] = await Promise.all([
            this.quotaBlockedUsers(opts.address, ids),
            InboundAccess.forUsers(this.db, opts.address, ids),
        ]);
        const users = data.users.filter(user => !blocked.has(user.userData.userId));
        const cleanup = users.flatMap(({ userData }) =>
            access.cleanup(userData.userId, userData.hashUuid),
        );
        const projected = users.flatMap(user => access.projectBulk(user));
        if (cleanup.length) {
            const result = await this.sendAddUsers({ ...data, users: cleanup }, opts);
            if (!result.isOk || !result.response.response.success || !projected.length) return result;
        }
        return this.sendAddUsers({ ...data, users: projected }, opts);
    }

    private async sendAddUsers(
        data: AddUsersCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<AddUsersCommand.Response>> {
        const { url, ...transport } = this.resolveAgentAndUrl(AddUsersCommand.url, opts);

        try {
            const startTime = getTime();
            const compressedData = await this.compressData(data);

            this.logger.log(
                `[ZSTD] [ADD USERS] ${formatExecutionTime(startTime)} | ${prettyBytesUtil(compressedData.length)}`,
            );

            const response = await this.axiosInstance.post<AddUsersCommand.Response>(
                url,
                compressedData,
                {
                    timeout: 20_000,
                    headers: {
                        'Content-Encoding': 'zstd',
                    },
                    ...transport,
                },
            );

            return ok(response.data);
        } catch (error) {
            if (error instanceof AxiosError) {
                this.logger.error(`Error in axios request: ${error.message}`);

                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in addUser:', error);

                return fail(
                    ERRORS.NODE_ERROR_WITH_MSG.withMessage(
                        JSON.stringify(error) ?? 'Unknown error',
                    ),
                );
            }
        }
    }

    public async deleteUsers(
        data: RemoveUsersCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<RemoveUsersCommand.Response>> {
        const access = await InboundAccess.forUsers(this.db, opts.address, data.users.map(u => u.userId));
        return this.sendDeleteUsers({
            ...data, users: data.users.flatMap(u => access.removalNames(u.userId, u.hashUuid)),
        }, opts);
    }

    private async sendDeleteUsers(
        data: RemoveUsersCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<RemoveUsersCommand.Response>> {
        const { url, ...transport } = this.resolveAgentAndUrl(RemoveUsersCommand.url, opts);

        try {
            const startTime = getTime();
            const compressedData = await this.compressData(data);

            this.logger.log(
                `[ZSTD] [DELETE USERS] ${formatExecutionTime(startTime)} | ${prettyBytesUtil(compressedData.length)}`,
            );

            const response = await this.axiosInstance.post<RemoveUsersCommand.Response>(
                url,
                compressedData,
                {
                    timeout: 20_000,
                    headers: {
                        'Content-Encoding': 'zstd',
                    },
                    ...transport,
                },
            );

            return ok(response.data);
        } catch (error) {
            if (error instanceof AxiosError) {
                this.logger.error('Error in deleteUser:', error.response?.data);
            } else {
                this.logger.error('Error in deleteUser:', error);
            }

            return fail(ERRORS.INTERNAL_SERVER_ERROR);
        }
    }

    public async dropUsersConnections(
        data: DropUsersConnectionsCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<DropUsersConnectionsCommand.Response>> {
        const { url, ...transport } = this.resolveAgentAndUrl(DropUsersConnectionsCommand.url, opts);

        try {
            const access = await InboundAccess.forUsers(this.db, opts.address, data.userIds);
            data = { ...data, userIds: [...data.userIds, ...[...access.names.values()].flat()] };
            const response = await this.axiosInstance.post<DropUsersConnectionsCommand.Response>(
                url,
                data,
                {
                    timeout: 10_000,
                    ...transport,
                },
            );

            return ok(response.data);
        } catch (error) {
            if (error instanceof AxiosError) {
                this.logger.error(`Error in axios dropUsersConnections request: ${error.message}`);

                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in dropUsersConnections:', error);

                return fail(
                    ERRORS.NODE_ERROR_WITH_MSG.withMessage(
                        JSON.stringify(error) ?? 'Unknown error',
                    ),
                );
            }
        }
    }

    public async dropIpsConnections(
        data: DropIpsCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<DropIpsCommand.Response>> {
        const { url, ...transport } = this.resolveAgentAndUrl(DropIpsCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<DropIpsCommand.Response>(url, data, {
                timeout: 10_000,
                ...transport,
            });

            return ok(response.data);
        } catch (error) {
            if (error instanceof AxiosError) {
                this.logger.error(`Error in axios dropIpsConnections request: ${error.message}`);

                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in dropIpsConnections:', error);

                return fail(
                    ERRORS.NODE_ERROR_WITH_MSG.withMessage(
                        JSON.stringify(error) ?? 'Unknown error',
                    ),
                );
            }
        }
    }

    public async syncNodePlugins(
        data: SyncCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<SyncCommand.Response>> {
        const { url, ...transport } = this.resolveAgentAndUrl(SyncCommand.url, opts);

        try {
            const startTime = getTime();
            const compressedData = await this.compressData(data);

            this.logger.log(
                `[ZSTD] [SYNC-NODE-PLUGINS] ${formatExecutionTime(startTime)} | ${prettyBytesUtil(compressedData.length)}`,
            );

            const response = await this.axiosInstance.post<SyncCommand.Response>(
                url,
                compressedData,
                {
                    timeout: 10_000,
                    headers: {
                        'Content-Encoding': 'zstd',
                    },
                    ...transport,
                },
            );

            return ok(response.data);
        } catch (error) {
            if (error instanceof AxiosError) {
                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in Axios SyncNodePlugins Request:', error);

                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error)));
            }
        }
    }

    public async collectTorrentBlockerReports(
        opts: INodeConnectionOpts,
    ): Promise<TResult<CollectReportsCommand.Response['response']>> {
        const { url, ...transport } = this.resolveAgentAndUrl(CollectReportsCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<CollectReportsCommand.Response>(
                url,
                {},
                {
                    timeout: 20_000,
                    ...transport,
                },
            );

            const reports = response.data.response.reports;
            const aliases = await resolveInboundAliases(this.db, opts, reports.map(r => r.actionReport.userId));
            response.data.response.reports = reports.flatMap(report => {
                const id = String(report.actionReport.userId);
                if (!id.startsWith('-')) return [report];
                const userId = aliases.get(id);
                return userId ? [{ ...report, actionReport: { ...report.actionReport, userId } }] : [];
            });
            return ok(response.data.response);
        } catch (error) {
            if (error instanceof AxiosError) {
                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in Axios CollectTorrentBlockerReports Request:', error);

                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error)));
            }
        }
    }

    public async blockIps(
        data: BlockIpsCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<BlockIpsCommand.Response>> {
        const { url, ...transport } = this.resolveAgentAndUrl(BlockIpsCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<BlockIpsCommand.Response>(url, data, {
                timeout: 10_000,
                ...transport,
            });

            return ok(response.data);
        } catch (error) {
            if (error instanceof AxiosError) {
                this.logger.error(`Error in axios blockIps request: ${error.message}`);

                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in blockIps:', error);

                return fail(
                    ERRORS.NODE_ERROR_WITH_MSG.withMessage(
                        JSON.stringify(error) ?? 'Unknown error',
                    ),
                );
            }
        }
    }

    public async unblockIps(
        data: UnblockIpsCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<UnblockIpsCommand.Response>> {
        const { url, ...transport } = this.resolveAgentAndUrl(UnblockIpsCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<UnblockIpsCommand.Response>(url, data, {
                timeout: 10_000,
                ...transport,
            });

            return ok(response.data);
        } catch (error) {
            if (error instanceof AxiosError) {
                this.logger.error(`Error in axios unblockIps request: ${error.message}`);

                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in unblockIps:', error);

                return fail(
                    ERRORS.NODE_ERROR_WITH_MSG.withMessage(
                        JSON.stringify(error) ?? 'Unknown error',
                    ),
                );
            }
        }
    }

    public async recreateTables(
        opts: INodeConnectionOpts,
    ): Promise<TResult<RecreateTablesCommand.Response>> {
        const { url, ...transport } = this.resolveAgentAndUrl(RecreateTablesCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<RecreateTablesCommand.Response>(
                url,
                {},
                {
                    timeout: 10_000,
                    ...transport,
                },
            );

            return ok(response.data);
        } catch (error) {
            if (error instanceof AxiosError) {
                this.logger.error(`Error in axios recreateTables request: ${error.message}`);

                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in recreateTables:', error);

                return fail(
                    ERRORS.NODE_ERROR_WITH_MSG.withMessage(
                        JSON.stringify(error) ?? 'Unknown error',
                    ),
                );
            }
        }
    }

    private async compressData(data: any): Promise<Buffer> {
        return await promisify(zstdCompress)(Buffer.from(JSON.stringify(data)), {
            params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 },
        });
    }
}
