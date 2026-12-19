import { Job } from 'bullmq';
import ems from 'enhanced-ms';

import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';

import { GetUsersStatsCommand } from '@remnawave/node-contract';

import { AxiosService } from '@common/axios';
import { resolveInboundAliases } from '@common/axios/inbound-quota';
import { PrismaService } from '@common/database/prisma.service';
import { TypedConfigService } from '@common/config/app-config';
import { RawCacheService } from '@common/raw-cache';
import { multiplyConsumption } from '@common/utils/nano';
import {
    CACHE_KEYS,
    CACHE_KEYS_TTL,
    INTERNAL_CACHE_KEYS,
    INTERNAL_CACHE_KEYS_TTL,
} from '@libs/contracts/constants';

import { UsersQueuesService } from '@queue/_users';
import type { IUserUsageDelta } from '@queue/_users/interfaces/user-usage.interface';
import { PushFromRedisQueueService } from '@queue/push-from-redis/push-from-redis.service';
import { QUEUES_NAMES } from '@queue/queue.enum';

import { NODES_JOB_NAMES } from '../constants/nodes-job-name.constant';
import { IRecordUserUsagePayload } from '../interfaces';

@Processor(QUEUES_NAMES.NODES.RECORD_USER_USAGE, {
    concurrency: 20,
})
export class RecordUserUsageQueueProcessor extends WorkerHost {
    private readonly logger = new Logger(RecordUserUsageQueueProcessor.name);
    private readonly ignoreBelowBytes: bigint;

    constructor(
        private readonly commandBus: CommandBus,
        private readonly axios: AxiosService,
        private readonly configService: TypedConfigService,
        private readonly usersQueuesService: UsersQueuesService,
        private readonly pushFromRedisQueueService: PushFromRedisQueueService,
        private readonly rawCacheService: RawCacheService,
        private readonly db: PrismaService,
    ) {
        super();

        this.ignoreBelowBytes = this.configService.getOrThrow('USER_USAGE_IGNORE_BELOW_BYTES');
    }

    async process(job: Job<IRecordUserUsagePayload>) {
        try {
            const { nodeUuid, connectionOpts, consumptionMultiplier, nodeId } = job.data;

            const response = await this.axios.getUsersStats({ reset: true }, connectionOpts);

            switch (response.isOk) {
                case true:
                    return await this.handleOk(
                        nodeUuid,
                        BigInt(nodeId),
                        response.response!,
                        consumptionMultiplier,
                    );
                case false:
                    await this.rawCacheService.set(
                        CACHE_KEYS.NODE_USERS_ONLINE(nodeUuid),
                        0,
                        CACHE_KEYS_TTL.NODE_USERS_ONLINE,
                    );

                    this.logger.error(
                        `Failed to get users stats, node: ${nodeUuid} – ${connectionOpts.address}:${connectionOpts.port}, error: ${JSON.stringify(
                            response,
                        )}`,
                    );

                    return;
            }
        } catch (error) {
            this.logger.error(
                `Error handling "${NODES_JOB_NAMES.RECORD_USER_USAGE}" job: ${error}`,
            );
            return;
        }
    }

    private async handleOk(
        nodeUuid: string,
        nodeId: bigint,
        response: GetUsersStatsCommand.Response,
        consumptionMultiplier: string,
    ) {
        const start = performance.now();

        try {
            if (response.response.users.length === 0) {
                await this.rawCacheService.set(
                    CACHE_KEYS.NODE_USERS_ONLINE(nodeUuid),
                    0,
                    CACHE_KEYS_TTL.NODE_USERS_ONLINE,
                );

                return;
            }

            const userUsageList: IUserUsageDelta[] = [];
            let onlineUsers = 0;

            const nodeRedisKey = INTERNAL_CACHE_KEYS.NODE_USER_USAGE(nodeId);

            const pipeline = this.rawCacheService.createPipeline();

            const aliases = await resolveInboundAliases(this.db, { uuid: nodeUuid },
                response.response.users.map(row => row.username));
            const totals = new Map<string, { bytes: number; first: IUserUsageDelta }>();
            for (const user of response.response.users) {
                const owner = aliases.get(user.username);
                const id = owner ?? user.username;
                if (!/^\d+$/.test(id)) continue;
                const bytes = user.downlink + user.uplink;
                if (bytes <= 0) continue;
                const row: IUserUsageDelta = {
                    u: id, n: nodeUuid, rawBytes: bytes.toString(), b: '0', skipGlobal: true,
                    ...(owner ? { inboundAliasId: user.username.slice(1) } : {}),
                };
                userUsageList.push(row);
                const total = totals.get(id);
                if (total) total.bytes += bytes;
                else totals.set(id, { bytes, first: row });
            }

            // Apply the ignore floor and multiplier once to the complete user sample.
            // Splitting Xray labels must not change subscription usage or online counts.
            for (const [id, { bytes: totalBytes, first }] of totals) {
                const skipGlobal = totalBytes < this.ignoreBelowBytes;
                if (!skipGlobal) onlineUsers++;
                pipeline.hincrby(nodeRedisKey, id, totalBytes);
                first.b = skipGlobal ? '0' : multiplyConsumption(consumptionMultiplier, totalBytes).toString();
                first.skipGlobal = skipGlobal;
            }

            pipeline.expire(nodeRedisKey, INTERNAL_CACHE_KEYS_TTL.NODE_USER_USAGE);

            // Persist the quota/global accounting job before updating display caches.
            await this.usersQueuesService.updateUserUsage(userUsageList);

            await pipeline.exec();

            await this.rawCacheService.set(
                CACHE_KEYS.NODE_USERS_ONLINE(nodeUuid),
                onlineUsers,
                CACHE_KEYS_TTL.NODE_USERS_ONLINE,
            );

            await this.pushFromRedisQueueService.recordUserUsageDelayed({
                redisKey: nodeRedisKey,
            });

            return;
        } catch (error) {
            this.logger.error(
                `Error handling "${NODES_JOB_NAMES.RECORD_USER_USAGE}" job: ${error}`,
            );
            return { isOk: false };
        } finally {
            const elapsedTime = performance.now() - start;
            if (elapsedTime > 2_000) {
                this.logger.warn(
                    `[${nodeUuid}] took ${ems(elapsedTime, {
                        extends: 'short',
                        includeMs: true,
                    })}`,
                );
            }
        }
    }
}
