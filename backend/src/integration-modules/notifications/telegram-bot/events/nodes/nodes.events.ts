import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';

import { TypedConfigService } from '@common/config/app-config';
import { NotificationsConfigService } from '@common/config/common-config';
import { TNodeEvents } from '@libs/contracts/constants';

import { NodeEvent, NodeIpv6Event } from '@integration-modules/notifications/interfaces';

import { TelegramBotLoggerQueueService } from '@queue/notifications/telegram-bot-logger';

import {
    IPV6_EVENTS_TEMPLATES,
    NODES_EVENTS_TEMPLATES,
    NodesEventsTemplate,
} from './nodes.events.templates';

@Injectable()
export class NodesEvents implements OnApplicationBootstrap {
    private readonly logger = new Logger(NodesEvents.name);
    private readonly chatId: string | undefined;
    private readonly threadId: string | undefined;

    constructor(
        private readonly eventEmitter: EventEmitter2,
        private readonly notificationsConfig: NotificationsConfigService,
        private readonly telegramQueue: TelegramBotLoggerQueueService,
        private readonly configService: TypedConfigService,
    ) {
        const chatId = this.configService.get('TELEGRAM_NOTIFY_NODES');
        if (chatId) {
            [this.chatId, this.threadId] = chatId.split(':');
        }
    }

    onApplicationBootstrap(): void {
        this.registerEnabledListeners(NODES_EVENTS_TEMPLATES);
        this.registerEnabledListeners(IPV6_EVENTS_TEMPLATES);
    }

    private registerEnabledListeners<T extends NodeEvent | NodeIpv6Event>(
        templates: Record<string, NodesEventsTemplate<T>>,
    ): void {
        if (!this.chatId) return;

        for (const [eventName, template] of Object.entries(templates)) {
            if (!this.notificationsConfig.isEnabled(eventName as TNodeEvents, 'telegram')) {
                this.logger.debug(`Event "${eventName}" is not enabled for Telegram`);
                continue;
            }

            this.eventEmitter.on(eventName, (event: T) => this.handleEvent(event, template));
        }
    }

    private async handleEvent<T>(event: T, template: NodesEventsTemplate<T>): Promise<void> {
        const message = template(event);

        if (!message) return;

        await this.telegramQueue.addJobToSendTelegramMessage({
            message,
            chatId: this.chatId!,
            threadId: this.threadId,
        });
    }
}
