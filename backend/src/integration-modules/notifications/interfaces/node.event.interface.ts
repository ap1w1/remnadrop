import { EVENTS, TNodeEvents } from '@libs/contracts/constants';

import { NodesEntity } from '@modules/nodes/entities/nodes.entity';

export class NodeIpv6Event {
    readonly eventName: typeof EVENTS.NODE.IPV6_FAILOVER | typeof EVENTS.NODE.IPV6_RESTORED;
    readonly node: Pick<NodesEntity, 'uuid' | 'name' | 'isUsingBackupIpv6'>;

    constructor({ uuid, name }: Pick<NodesEntity, 'uuid' | 'name'>, isUsingBackupIpv6: boolean) {
        this.eventName = isUsingBackupIpv6 ? EVENTS.NODE.IPV6_FAILOVER : EVENTS.NODE.IPV6_RESTORED;
        this.node = { uuid, name, isUsingBackupIpv6 };
    }
}

type FullNodeEventName = Exclude<TNodeEvents, NodeIpv6Event['eventName']>;

export class NodeEvent {
    node: NodesEntity;
    eventName: FullNodeEventName;

    constructor(node: NodesEntity, event: FullNodeEventName) {
        this.node = node;
        this.eventName = event;
    }
}
