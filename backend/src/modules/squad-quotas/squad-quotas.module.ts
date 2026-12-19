import { MonitoringSettingsController } from './monitoring-settings.controller';
import { Global, Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';
import { GlobalNodeQuotasController, QuotaTemplatesController, SquadQuotasController } from './squad-quotas.controller';
import { QuotaTemplatesService } from './quota-templates.service';
import { SquadQuotasService } from './squad-quotas.service';
import { NodesModule } from '@modules/nodes/nodes.module';
import { QuotaMaintenanceService } from './quota-maintenance.service';
import { QuotaWebhooksService } from './quota-webhooks.service';
import { NodeHistoryService } from './node-history.service';
import { NodeHistoryController } from './node-history.controller';
import { NodeMetricAgentController } from './node-metric-agent.controller';
import { NodeMetricAlertsService } from './node-metric-alerts.service';
import { ForkWebhooksService } from './fork-webhooks.service';
import { BackupWebhooksService } from './backup-webhooks.service';

@Global()
@Module({ imports: [NodesModule, CqrsModule], controllers: [MonitoringSettingsController, SquadQuotasController, QuotaTemplatesController, GlobalNodeQuotasController, NodeHistoryController, NodeMetricAgentController], providers: [SquadQuotasService, QuotaTemplatesService, QuotaMaintenanceService, QuotaWebhooksService, BackupWebhooksService, NodeHistoryService, NodeMetricAlertsService, ForkWebhooksService], exports: [SquadQuotasService, ForkWebhooksService] })
export class SquadQuotasModule {}
