export const EVENTS = {
    USER: {
        CREATED: 'user.created',
        MODIFIED: 'user.modified',
        DELETED: 'user.deleted',
        REVOKED: 'user.revoked',
        DISABLED: 'user.disabled',
        ENABLED: 'user.enabled',
        LIMITED: 'user.limited',
        EXPIRED: 'user.expired',
        TRAFFIC_RESET: 'user.traffic_reset',
        FIRST_CONNECTED: 'user.first_connected',
        BANDWIDTH_USAGE_THRESHOLD_REACHED: 'user.bandwidth_usage_threshold_reached',
        /**
         * Emitted when a user is not connected to the panel for a certain amount of time.
         * Active only when NOT_CONNECTED_USERS_NOTIFICATIONS_ENABLED is true in .env.
         * Note: For performance reasons, user entity's activeInternalSquads and lastConnectedNode fields are always empty.
         * Includes additional meta object with notConnectedAfterHours field.
         */
        NOT_CONNECTED: 'user.not_connected',
        /**
         * Emitted when a user is not connected to the panel for a certain amount of time.
         * Active only when EXPIRATION_NOTIFICATIONS_ENABLED is true in .env.
         * Includes additional meta object with expiration field.
         */
        EXPIRATION: 'user.expiration',
    },
    /**
     * HWID events are emitted only when HWID Device Limit feature is enabled.
     * Event payload contains user and HWID device entities.
     * Note: Telegram notifications are skipped for this event.
     * Note: For performance reasons, user entity's activeInternalSquads field is always empty.
     * Returns: user and HWID device entities.
     */
    USER_HWID_DEVICES: {
        ADDED: 'user_hwid_devices.added',
        DELETED: 'user_hwid_devices.deleted',
    },
    NODE: {
        CREATED: 'node.created',
        MODIFIED: 'node.modified',
        DISABLED: 'node.disabled',
        ENABLED: 'node.enabled',
        DELETED: 'node.deleted',
        CONNECTION_LOST: 'node.connection_lost',
        CONNECTION_RESTORED: 'node.connection_restored',
        IPV6_FAILOVER: 'node.ipv6_failover',
        IPV6_RESTORED: 'node.ipv6_restored',
        TRAFFIC_NOTIFY: 'node.traffic_notify',
    },
    SERVICE: {
        PANEL_STARTED: 'service.panel_started',
        LOGIN_ATTEMPT_FAILED: 'service.login_attempt_failed',
        LOGIN_ATTEMPT_SUCCESS: 'service.login_attempt_success',
        SUBPAGE_CONFIG_CHANGED: 'service.subpage_config_changed',
        API_TOKEN_CREATED: 'service.api_token_created',
        API_TOKEN_DELETED: 'service.api_token_deleted',
    },
    ERRORS: {
        BANDWIDTH_USAGE_THRESHOLD_REACHED_MAX_NOTIFICATIONS:
            'errors.bandwidth_usage_threshold_reached_max_notifications',
    },
    CRM: {
        INFRA_BILLING_NODE_PAYMENT_IN_7_DAYS: 'crm.infra_billing_node_payment_in_7_days',
        INFRA_BILLING_NODE_PAYMENT_IN_48HRS: 'crm.infra_billing_node_payment_in_48hrs',
        INFRA_BILLING_NODE_PAYMENT_IN_24HRS: 'crm.infra_billing_node_payment_in_24hrs',
        INFRA_BILLING_NODE_PAYMENT_DUE_TODAY: 'crm.infra_billing_node_payment_due_today',

        INFRA_BILLING_NODE_PAYMENT_OVERDUE_24HRS: 'crm.infra_billing_node_payment_overdue_24hrs',
        INFRA_BILLING_NODE_PAYMENT_OVERDUE_48HRS: 'crm.infra_billing_node_payment_overdue_48hrs',
        INFRA_BILLING_NODE_PAYMENT_OVERDUE_7_DAYS: 'crm.infra_billing_node_payment_overdue_7_days',
    },
    TORRENT_BLOCKER: {
        REPORT: 'torrent_blocker.report',
    },
    FORK: {
        NODE_QUOTA_THRESHOLD: 'node_quota.threshold',
        NODE_QUOTA_EXHAUSTED: 'node_quota.exhausted',
        NODE_QUOTA_RESET: 'node_quota.reset',
        NODE_METRIC_THRESHOLD: 'node_metric.threshold',
        NODE_METRIC_RECOVERED: 'node_metric.recovered',
        NODE_AUTOMATION_TRIGGERED: 'node_automation.triggered',
        SSL_EXPIRING: 'ssl.expiring',
        SSL_EXPIRED: 'ssl.expired',
        CLOUDFLARE_DNS_IP_UPDATED: 'cloudflare_dns.ip_updated',
        BACKUP_COMPLETED: 'backup.completed',
        BACKUP_FAILED: 'backup.failed',
        LIMITER_VIOLATION_DETECTED: 'limiter.violation_detected',
        LIMITER_SOFT_VIOLATION_DETECTED: 'limiter.soft_violation_detected',
        LIMITER_TRAFFIC_SPIKE: 'limiter.traffic_spike',
        LIMITER_TRAFFIC_HEAVY: 'limiter.traffic_heavy',
        LIMITER_SHARED_HWID: 'limiter.shared_hwid',
        LIMITER_DAILY_REPORT: 'limiter.daily_report',
        LIMITER_UPDATE_AVAILABLE: 'limiter.update_available',
        LIMITER_ACTION: 'limiter.action',
        LIMITER_SETTINGS_CHANGED: 'limiter.settings_changed',
    },
    CATCH_ALL_USER_EVENTS: 'user.*',
    CATCH_ALL_USER_HWID_DEVICES_EVENTS: 'user_hwid_devices.*',
    CATCH_ALL_NODE_EVENTS: 'node.*',
    CATCH_ALL_SERVICE_EVENTS: 'service.*',
    CATCH_ALL_ERRORS_EVENTS: 'errors.*',
    CATCH_ALL_CRM_EVENTS: 'crm.*',
    CATCH_ALL_TORRENT_BLOCKER_EVENTS: 'torrent_blocker.*',
} as const;

export type TNodeEvents = (typeof EVENTS.NODE)[keyof typeof EVENTS.NODE];
export type TUserEvents = (typeof EVENTS.USER)[keyof typeof EVENTS.USER];
export type TServiceEvents = (typeof EVENTS.SERVICE)[keyof typeof EVENTS.SERVICE];
export type TErrorsEvents = (typeof EVENTS.ERRORS)[keyof typeof EVENTS.ERRORS];
export type TCRMEvents = (typeof EVENTS.CRM)[keyof typeof EVENTS.CRM];
export type TUserHwidDevicesEvents =
    (typeof EVENTS.USER_HWID_DEVICES)[keyof typeof EVENTS.USER_HWID_DEVICES];

export type TTorrentBlockerEvents =
    (typeof EVENTS.TORRENT_BLOCKER)[keyof typeof EVENTS.TORRENT_BLOCKER];
export type TForkEvents = (typeof EVENTS.FORK)[keyof typeof EVENTS.FORK];

export type TAllEvents =
    | TUserEvents
    | TNodeEvents
    | TServiceEvents
    | TErrorsEvents
    | TCRMEvents
    | TUserHwidDevicesEvents
    | TTorrentBlockerEvents
    | TForkEvents;
export type TAllEventChannels = 'telegram' | 'webhook';

export const EVENTS_SCOPES = {
    USER: 'user',
    USER_HWID_DEVICES: 'user_hwid_devices',
    NODE: 'node',
    SERVICE: 'service',
    ERRORS: 'errors',
    CRM: 'crm',
    TORRENT_BLOCKER: 'torrent_blocker',
} as const;

export type TEventsScope = (typeof EVENTS_SCOPES)[keyof typeof EVENTS_SCOPES];

type ObjectValues<T> = T[keyof T];
type NonEmptyArray<T> = [T, ...T[]];

export const toZodEnum = <T extends Record<string, string>>(obj: T) =>
    Object.values(obj) as NonEmptyArray<ObjectValues<T>>;
