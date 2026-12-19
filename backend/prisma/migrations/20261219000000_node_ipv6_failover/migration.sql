ALTER TABLE "nodes"
    ADD COLUMN "backup_ipv6" TEXT,
    ADD COLUMN "ipv6_failover_enabled" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "ipv6_auto_return" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "is_using_backup_ipv6" BOOLEAN NOT NULL DEFAULT false;
