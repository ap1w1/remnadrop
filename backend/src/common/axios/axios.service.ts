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
import { MtlsSocksProxyAgent } from './mtls-agent';

@Injectable()
export class AxiosService {
    private readonly logger = new Logger(AxiosService.name);

    public axiosInstance: AxiosInstance;
    private mtlsOptions: IMtlsOptions;
    private nodeAuthReady?: Promise<void>;
    private readonly socksAgentCache = new Map<string, MtlsSocksProxyAgent>();
    private readonly fallbackAgents = new WeakMap<object, MtlsSocksProxyAgent>();
    private readonly triedBackup = new WeakSet<object>();

    constructor(private readonly commandBus: CommandBus, private readonly db: PrismaService) {
        this.axiosInstance = axios.create({
            timeout: 45_000,
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
        });
        // Fallback only if the TCP connection could not be established.
        // Retrying write requests after a timeout/connection reset may duplicate an operation.
        this.axiosInstance.interceptors.response.use(undefined, async (error: AxiosError) => {
            const config = error.config;
            const fallback = config?.httpsAgent && this.fallbackAgents.get(config.httpsAgent);
            const safeConnectErrors = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ERR_PROXY_CONNECTION_FAILED']);
            if (!config || !fallback || this.triedBackup.has(config) || error.response || !safeConnectErrors.has(error.code ?? '')) {
                return Promise.reject(error);
            }
            this.triedBackup.add(config);
            config.httpsAgent = fallback;
            this.logger.warn('Primary node proxy connection failed; retrying through backup proxy');
            return this.axiosInstance.request(config);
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

            this.logger.log('Axios interceptor registered');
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

    private resolveAgentAndUrl(
        path: string,
        opts: INodeConnectionOpts,
    ): { httpsAgent: https.Agent; url: string } {
        const url = this.getNodeUrl(opts.address, path, opts.port);
        const httpsAgent = opts.proxyUrl
            ? this.getProxyAgent(opts.proxyUrl)
            : opts.backupProxyUrl
              ? this.createNodeAgent(true)
              : (this.axiosInstance.defaults.httpsAgent as https.Agent);
        if (opts.backupProxyUrl && opts.backupProxyUrl !== opts.proxyUrl) {
            this.fallbackAgents.set(httpsAgent, this.getProxyAgent(opts.backupProxyUrl));
        }
        return { httpsAgent, url };
    }

    private getNodeUrl(url: string, path: string, port: null | number): string {
        const protocol = 'https';
        const portSuffix = port ? `:${port}` : '';

        return `${protocol}://${url}${portSuffix}${path}`;
    }

    /*
     * XRAY MANAGEMENT
     */

    public async startXray(
        data: StartXrayCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<StartXrayCommand.Response>> {
        const { url, httpsAgent } = this.resolveAgentAndUrl(StartXrayCommand.url, opts);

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
                    httpsAgent,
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
        const { url, httpsAgent } = this.resolveAgentAndUrl(StopXrayCommand.url, opts);
        try {
            const response = await this.axiosInstance.get<StopXrayCommand.Response>(url, {
                httpsAgent,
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
            const { url, httpsAgent } = this.resolveAgentAndUrl(
                GetNodeHealthCheckCommand.url,
                opts,
            );
            const { data } = await this.axiosInstance.get<GetNodeHealthCheckCommand.Response>(url, {
                timeout: 15_000,
                httpsAgent,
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
        const { url, httpsAgent } = this.resolveAgentAndUrl(GetUsersStatsCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<GetUsersStatsCommand.Response>(
                url,
                data,
                {
                    timeout: 15_000,
                    httpsAgent,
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
        const { url, httpsAgent } = this.resolveAgentAndUrl(GetUserIpListCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<GetUserIpListCommand.Response>(
                url,
                data,
                {
                    timeout: 5_000,
                    httpsAgent,
                },
            );

            return ok(response.data);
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
        const { url, httpsAgent } = this.resolveAgentAndUrl(GetUsersIpListCommand.url, opts);

        try {
            const response = await this.axiosInstance.get<GetUsersIpListCommand.Response>(
                url,

                {
                    timeout: 10_000,
                    httpsAgent,
                },
            );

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
    ): Promise<TResult<GetSystemStatsCommand.Response>> {
        const { url, httpsAgent } = this.resolveAgentAndUrl(GetSystemStatsCommand.url, opts);

        try {
            const response = await this.axiosInstance.get<GetSystemStatsCommand.Response>(url, {
                timeout: 15_000,
                httpsAgent,
            });

            return ok(response.data);
        } catch (error) {
            if (error instanceof AxiosError) {
                // this.logger.error(`Error in axios request: ${JSON.stringify(error.message)}`);

                if (error.code === '500') {
                    return fail(
                        ERRORS.NODE_ERROR_500_WITH_MSG.withMessage(JSON.stringify(error.message)),
                    );
                }

                return fail(ERRORS.NODE_ERROR_WITH_MSG.withMessage(JSON.stringify(error.message)));
            } else {
                this.logger.error('Error in getSystemStats:', error);

                return fail(
                    ERRORS.NODE_ERROR_WITH_MSG.withMessage(
                        JSON.stringify(error) ?? 'Unknown error',
                    ),
                );
            }
        }
    }

    /** Check the real node API through a temporary address override, without updating DB state. */
    public async probeNodeCertificate(
        opts: INodeConnectionOpts,
    ): Promise<{ fingerprint: string | null; error: string | null }> {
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
                this.fallbackAgents.set(httpsAgent, backup);
            }
            const url = this.getNodeUrl(opts.address, GetSystemStatsCommand.url, opts.port);
            const response = await this.axiosInstance.get<GetSystemStatsCommand.Response>(url, {
                timeout: 10_000,
                httpsAgent,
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
        const { url, httpsAgent } = this.resolveAgentAndUrl(GetCombinedStatsCommand.url, opts);

        try {
            const nodeResult = await this.axiosInstance.post<GetCombinedStatsCommand.Response>(
                url,
                data,
                {
                    httpsAgent,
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

    private async quotaBlockedUsers(address:string) {
        const rows=await this.db.$queryRaw<{t_id:bigint}[]>`SELECT u.t_id FROM user_node_quotas q JOIN users u ON u.uuid=q.user_uuid JOIN nodes n ON n.uuid=q.node_uuid WHERE n.address=${address} AND q.blocked`;
        return new Set(rows.map(r=>r.t_id.toString()));
    }
    public async addUser(
        data: AddUserCommand.Request,
        opts: INodeConnectionOpts,
    ): Promise<TResult<AddUserCommand.Response>> {
        const blocked=await this.quotaBlockedUsers(opts.address);
        const username=data.data[0]?.username;
        if(username && blocked.has(username)) return this.deleteUser({username,hashData:{vlessUuid:data.hashData.vlessUuid}},opts);
        const { url, httpsAgent } = this.resolveAgentAndUrl(AddUserCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<AddUserCommand.Response>(url, data, {
                timeout: 20_000,
                httpsAgent,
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
        const { url, httpsAgent } = this.resolveAgentAndUrl(RemoveUserCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<RemoveUserCommand.Response>(url, data, {
                timeout: 20_000,
                httpsAgent,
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
        const blocked=await this.quotaBlockedUsers(opts.address);
        data={...data,users:data.users.filter(user=>!blocked.has(user.userData.userId))};
        const { url, httpsAgent } = this.resolveAgentAndUrl(AddUsersCommand.url, opts);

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
                    httpsAgent,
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
        const { url, httpsAgent } = this.resolveAgentAndUrl(RemoveUsersCommand.url, opts);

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
                    httpsAgent,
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
        const { url, httpsAgent } = this.resolveAgentAndUrl(DropUsersConnectionsCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<DropUsersConnectionsCommand.Response>(
                url,
                data,
                {
                    timeout: 10_000,
                    httpsAgent,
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
        const { url, httpsAgent } = this.resolveAgentAndUrl(DropIpsCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<DropIpsCommand.Response>(url, data, {
                timeout: 10_000,
                httpsAgent,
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
        const { url, httpsAgent } = this.resolveAgentAndUrl(SyncCommand.url, opts);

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
                    httpsAgent,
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
        const { url, httpsAgent } = this.resolveAgentAndUrl(CollectReportsCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<CollectReportsCommand.Response>(
                url,
                {},
                {
                    timeout: 20_000,
                    httpsAgent,
                },
            );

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
        const { url, httpsAgent } = this.resolveAgentAndUrl(BlockIpsCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<BlockIpsCommand.Response>(url, data, {
                timeout: 10_000,
                httpsAgent,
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
        const { url, httpsAgent } = this.resolveAgentAndUrl(UnblockIpsCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<UnblockIpsCommand.Response>(url, data, {
                timeout: 10_000,
                httpsAgent,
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
        const { url, httpsAgent } = this.resolveAgentAndUrl(RecreateTablesCommand.url, opts);

        try {
            const response = await this.axiosInstance.post<RecreateTablesCommand.Response>(
                url,
                {},
                {
                    timeout: 10_000,
                    httpsAgent,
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
