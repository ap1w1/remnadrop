import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { resolve, join, extname, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

// Render the actual production bundle. Only API data is synthetic; these tests
// never contact a panel, Telegram or Cloudflare account.
const root = resolve(process.env.REMNADROP_UI_DIST || 'artifacts/frontend');
const output = resolve(process.env.REMNADROP_UI_OUTPUT || 'artifacts/ui');
await mkdir(output, { recursive: true });
const { chromium } = await import(pathToFileURL(process.env.REMNADROP_PLAYWRIGHT_MODULE).href);
const mime = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff' };
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    let file = resolve(root, '.' + pathname);
    if (file !== root && !file.startsWith(root + sep)) { response.writeHead(403).end(); return; }
    const exists = await stat(file).catch(() => null);
    if (!exists?.isFile()) {
      if (extname(file)) { response.writeHead(404).end(); return; }
      file = join(root, 'index.html');
    }
    response.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream' });
    response.end(await readFile(file));
  } catch { response.writeHead(500).end(); }
});
await new Promise(accept => server.listen(0, '127.0.0.1', accept));
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ headless: true, ...(process.env.REMNADROP_CHROMIUM ? { executablePath: process.env.REMNADROP_CHROMIUM } : {}) });
const now = new Date().toISOString();
const panelFixtures = JSON.parse(await readFile(new URL('./fixtures/panel-ui.json', import.meta.url), 'utf8'));
const poolPath = `/api/nodes/${panelFixtures.node.uuid}/ip-pool`;
const spareIp = '198.51.100.35';
let ipVerified = false;
let spareActive = false;
let includeSecondNode = false;
let includeThirdNode = false;
let topologyMode = false;
let inboundQuotaMode = false;
let quotaTemplates = [];
let changePreviewVersion = 0;
const quotaTemplateId = '10000000-0000-4000-8000-000000000116';
const quotaPreviewToken = 'a'.repeat(64);
const topologyProfileId = '10000000-0000-4000-8000-000000000111';
const topologyInboundId = '10000000-0000-4000-8000-000000000112';
const topologySquadId = '10000000-0000-4000-8000-000000000113';
const topologyInbound = {uuid:topologyInboundId,profileUuid:topologyProfileId,tag:'VLESS',type:'vless',network:null,security:null,port:443,rawInbound:null};
const primaryProfile = {uuid:topologyProfileId,viewPosition:0,name:'Основной профиль',config:{},inbounds:[topologyInbound],nodes:[],createdAt:now,updatedAt:now};
const alternativeProfileId = '10000000-0000-4000-8000-000000000114';
const alternativeInbound = { ...topologyInbound, profileUuid: alternativeProfileId, uuid: '10000000-0000-4000-8000-000000000115', tag: 'SECONDARY' };
const alternativeProfile = { ...primaryProfile, uuid: alternativeProfileId, name: 'Второй профиль', viewPosition: 1, inbounds: [alternativeInbound] };
// The same tag in a different profile must never match by name alone.
const sameTagInbound = { ...alternativeInbound, tag: topologyInbound.tag };
let profileTestNode = null;
const initialGroupId = '10000000-0000-4000-8000-000000000097';
const createdGroupId = '10000000-0000-4000-8000-000000000098';
const nodeQuota = {node_uuid:panelFixtures.node.uuid,group_uuid:initialGroupId,used_bytes:'4424990',limit_bytes:null,blocked:false,period_days:null,threshold_percent:80};
const secondNodeUuid = '10000000-0000-4000-8000-000000000099';
const thirdNodeUuid = '10000000-0000-4000-8000-000000000100';
const initialGroup = {id:initialGroupId,name:'Финляндия',node_uuids:[panelFixtures.node.uuid],inbound_uuid:null,inbound_tag:null,limit_bytes:'10737418240',used_bytes:nodeQuota.used_bytes,blocked:false,threshold_percent:80};
let nodeQuotaGroups = [{...initialGroup}];
let panelPreferences = { adminUuid: '10000000-0000-4000-8000-000000000001', browserEnabled: false,
  eventTypes: ['node.offline','node.online','node.ipv6_failover','node.ipv6_restored','automation.triggered','automation.failed','billing.reminder','auth.login','ssl.expiring','ssl.expired','metric.cpu','metric.memory','metric.online_drop','metric.traffic_drop'], excludedNodeUuids: [] };
let panelUnread = 2;
const panelEvents = [
  { id:'2',type:'ssl.expiring',severity:'warning',title:'Истекает SSL-сертификат',message:'Edge TLS · vpn.example.com · Финляндия-2',createdAt:now,nodeUuid:panelFixtures.node.uuid,nodeName:panelFixtures.node.name,nodeAddress:panelFixtures.node.address,countryCode:'FI',data:{} },
  { id:'1',type:'node.offline',severity:'error',title:'Нода недоступна',message:'Финляндия-2',createdAt:now,nodeUuid:panelFixtures.node.uuid,nodeName:panelFixtures.node.name,nodeAddress:panelFixtures.node.address,countryCode:'FI',data:{} },
];
let certificates = [];
const accountA = '10000000-0000-4000-8000-000000000001';
const accountB = '10000000-0000-4000-8000-000000000002';
const nodeId = '10000000-0000-4000-8000-000000000003';
const hostId = '10000000-0000-4000-8000-000000000004';
const userId = '10000000-0000-4000-8000-000000000005';
const ruleId = '10000000-0000-4000-8000-000000000006';
const zoneId = 'a'.repeat(32), recordId = 'b'.repeat(32);
const accounts = [
  { id: accountA, name: 'Основные домены', configured: true, source: 'stored', zoneCount: 1, lastSyncedAt: now, lastError: null, updatedAt: now },
  { id: accountB, name: 'Резервные домены', configured: true, source: 'stored', zoneCount: 1, lastSyncedAt: now, lastError: null, updatedAt: now },
];
const zones = [
  { id: zoneId, name: 'example.com', status: 'active', accountId: accountA, accountName: accounts[0].name },
  { id: 'c'.repeat(32), name: 'example.net', status: 'active', accountId: accountB, accountName: accounts[1].name },
];
const records = [
  { id: recordId, name: 'vpn.example.com', type: 'A', content: '192.0.2.10', ttl: 300, proxied: false, accountId: accountA, accountName: accounts[0].name, zoneId, zoneName: 'example.com', linkedHosts: [] },
  { id: 'd'.repeat(32), name: 'vpn.example.net', type: 'AAAA', content: '2001:db8::10', ttl: 300, proxied: false, accountId: accountB, accountName: accounts[1].name, zoneId: zones[1].id, zoneName: 'example.net', linkedHosts: [] },
];
const limiterSettings = {
  enabled: true, mode: 'manual', checkIntervalSeconds: 60, activeWindowSeconds: 120,
  tolerance: 0, toleranceMultiplier: 0, defaultDeviceLimit: 5, violationThreshold: 3,
  thresholdWindowSeconds: 3600, cooldownSeconds: 300, autoRestoreMinutes: 1440, softWarnings: false,
  subnetGrouping: false, subnetPrefixV4: 24, asnGrouping: false,
  trafficMonitor: false, trafficSpikeFactor: 10, trafficSpikeMinGb: 150, trafficHeavyGb: 200,
  trafficHeavyDays: 5, sharedHwidMonitor: false, sharedHwidHistoryDays: 30, dailyReport: true,
  updateCheck: false, telegramNotifications: true, ignoredNodes: [], ignoredUsers: [], ignoredIps: [], trafficIgnoredNodes: [],
  ignoreDurationMinutes: 360, userCacheTtlSeconds: 600, logLevel: 'info', lastScanAt: now, lastError: null, engineVersion: '5.1.0',
};
const ips = Array.from({ length: 9 }, (_, index) => ({ ip: '198.51.100.' + (index + 10), node_uuid: nodeId,
  node_name: 'Финляндия-2', last_seen: now, asn: 64496, asn_org: 'Тестовый провайдер',
  nodes: [{ node_uuid: nodeId, node_name: 'Финляндия-2', last_seen: now }],
}));
const limiterEvents = [{
  id: '10000000-0000-4000-8000-000000000007', user_uuid: userId, user_id: '114644', username: '114644',
  event_type: 'violation_detected', mode: 'manual', device_limit: 5, observed_count: 9, ips,
  details: null, created_at: now, occurred_at: now, unique_ip_count: 9, connection_count: 9, violations_24h: 3,
  user_status: 'ACTIVE', subscriptionUrl: 'https://example.invalid/sub/fixture',
  state: { ignored: false, permanentIgnore: false, ignoredUntil: null, restoreAt: null }, stateAvailable: true, last_action: null,
  payload: { violation: { ips, ip_count: 9, device_limit: 5, effective_limit: 5, violation_count_24h: 3, device_group_count: 9, connection_count: 9, grouping_mode: 'none' },
    evidence: { Fetches: { Total: 1, IPs: 1, ASNs: 0, Apps: 0, Rows: [{ IP: ips[0].ip, Org: '', Apps: null, Count: 1, Online: true }] }, Devices: null },
  },
}];
const rules = [{
  id: ruleId, name: 'Резервный IP домена', node_uuid: null, node_name: null, enabled: false,
  trigger_type: 'manual', drop_percent: 50, min_online: 5, duration_minutes: 5, cooldown_minutes: 60,
  interval_minutes: 60, failure_policy: 'stop', created_at: now, updated_at: now, revision: 1,
  active_execution_id: null, execution_lease_until: null, pending_since: null, last_run_at: null, last_status: null, last_finished_at: null,
  actions: [{ type: 'cloudflare_dns', accountId: accountA, zoneId, recordId, ipSource: 'static', newIp: '192.0.2.20', expectedOldIp: '192.0.2.10', domain: 'vpn.example.com' }],
}];
const executions = [];
const automationNodes = [
  { uuid: nodeId, name: 'Финляндия-2', countryCode: 'FI', address: '198.51.100.20' },
  { uuid: secondNodeUuid, name: 'Тестовая нода', countryCode: 'DE', address: '198.51.100.21' }
];
const automationHosts = [
  { uuid: hostId, remark: 'Финляндия', address: 'vpn.example.com', node_uuids: [nodeId], is_hidden: false },
  { uuid: '10000000-0000-4000-8000-000000000022', remark: 'Германия', address: '198.51.100.21', node_uuids: [secondNodeUuid], is_hidden: false }
];
let automationFailure = '';
const calls = [], unexpected = [], pageErrors = [];
const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, locale: 'ru-RU', colorScheme: 'dark' });
await context.grantPermissions(['notifications'], { origin });
await context.addInitScript(() => {
  localStorage.setItem('sessionStore', JSON.stringify({ state: { token: 'synthetic-ui-token' }, version: 0 }));
  localStorage.setItem('updatesStore', JSON.stringify({ state: { lastUpdateTimestamp: Date.now(), remnawaveInfo: { latestVersion: '2.8.1', starsCount: 1 } }, version: 1 }));
  localStorage.setItem('i18nextLng', 'ru');
  localStorage.setItem('mantine-color-scheme-value', 'dark');
  window.permissionRequests = 0;
  const permission = Notification.requestPermission.bind(Notification);
  Notification.requestPermission = (...args) => { window.permissionRequests++; return permission(...args); };
});
function preview(input) {
  const targets = {
    cloudflare_dns: ['Изменить IP домена', 'vpn.example.com: 192.0.2.10 → 192.0.2.20'],
    hide_hosts: ['Скрыть хосты', 'Финляндия'],
    rotate_ip: ['Сменить IP ноды', '198.51.100.20 → резервный IPv4'],
    dpi_check: ['Проверить доступность', 'Финляндия']
  };
  return { valid: true, readOnly: true, failurePolicy: input.failure_policy || 'stop',
    trigger: { matched: false, ready: false, reason: 'Запускается только вручную', online: null, baseline: null, dropPercent: null, sampledAt: null, nextRunAt: null, confirmSeconds: 0, cooldownSeconds: 0 },
    actions: input.actions.map((action, index) => ({ index, type: action.type, title: targets[action.type]?.[0] ?? action.type, target: targets[action.type]?.[1] ?? '', warnings: [] })),
  };
}
await context.route('**/*', async route => {
  const request = route.request(), url = new URL(request.url());
  if (url.origin !== origin) {
    // Windows needs a flag-font fallback; Linux CI renders flags without this optional request.
    if (process.platform === 'win32' && url.href === 'https://cdn.jsdelivr.net/npm/country-flag-emoji-polyfill@0.1/dist/TwemojiCountryFlags.woff2') return route.abort();
    unexpected.push('External request: ' + url.origin + url.pathname);
    return route.abort();
  }
  if (!url.pathname.startsWith('/api/')) return route.continue();
  const pathname = url.pathname.replace(/\/+$/, ''), method = request.method(), body = request.postDataJSON();
  calls.push({ pathname, method, body });
  let result;
  if (pathname === '/api/auth/status') result = { isLoginAllowed: true, isRegisterAllowed: false, authentication: null, branding: { title: 'RemnaDrop', logoUrl: null } };
  else if (pathname === '/api/system/stats/recap') result = { thisMonth: { users: 240, traffic: '2199023255552' }, total: { users: 1200, nodes: 12, traffic: '21990232555520', nodesRam: '68719476736', nodesCpuCores: 48, distinctCountries: 6 }, version: '2.8.1', initDate: '2026-01-01T00:00:00.000Z' };
  else if (pathname === '/api/system/metadata') result = { version: '2.8.1', build: { time: now, number: 'ui-qa' }, git: { backend: { commitSha: 'ui-fixture', branch: 'qa', commitUrl: '' }, frontend: { commitSha: 'ui-fixture', commitUrl: '' } } };
  else if (pathname === '/api/monitoring/retention') result = { days: 90 };
  else if (pathname === '/api/monitoring/alerts') result = [];
  else if (pathname === '/api/nodes/metrics/history') result = {
    bucketSeconds: 180, retentionDays: 90, events: [],
    rows: Array.from({ length: 10 }, (_, i) => ({
      node_uuid: panelFixtures.node.uuid, time: new Date(Date.now() - (10 - i) * 180000).toISOString(),
      online: i === 0 ? 310 : 325, rx: i === 0 ? 10000000 : 12500000, tx: 62500,
    })),
  };
  else if (pathname === '/api/cloudflare-dns/accounts') {
    if (method === 'POST') { result = { ...accounts[0], id: '10000000-0000-4000-8000-000000000009', name: body.name, zoneCount: 0 }; accounts.push(result); }
    else result = accounts;
  } else if (pathname === '/api/cloudflare-dns/overview') result = { accounts, zones, records, bindings: [], accountErrors: [], zoneErrors: [] };
  else if (pathname === '/api/cloudflare-dns/events' || pathname === '/api/cloudflare-dns/links' || pathname === '/api/cloudflare-dns/bindings') result = [];
  else if (pathname === '/api/cloudflare-dns/zones') result = zones.filter(zone => zone.accountId === url.searchParams.get('accountId'));
  else if (/^\/api\/cloudflare-dns\/zones\/[^/]+\/records$/.test(pathname)) result = records.filter(record => record.accountId === url.searchParams.get('accountId') && record.zoneId === pathname.split('/')[4]);
  else if (pathname === '/api/cloudflare-dns/records/replace-ip') {
    const record = records.find(record => record.accountId === body.accountId && record.zoneId === body.zoneId && record.id === body.recordId);
    assert(record, 'DNS UI did not identify a record/account');
    assert.equal(body.expectedOldIp, record.content);
    record.content = body.newIp; result = { updated: true, auditRecorded: true };
  } else if (pathname === '/api/limiter/settings') { if (method === 'PUT') Object.assign(limiterSettings, body); result = limiterSettings; }
  else if (pathname === '/api/limiter/settings/runtime') result = [{ Key: 'COOLDOWN', Title: 'Пауза между нарушениями', Display: '300', Kind: 1, Allowed: null, Overridden: true }];
  else if (pathname === '/api/limiter/status') result = { embedded: true, running: true, ready: true, lastCheck: now, pid: 100, version: '5.1.0', redisDatabase: 8 };
  else if (pathname === '/api/limiter/outbound-webhook/status') result = {configured:false,destination:null,events:[],pending:0,failed:0,delivered:0};
  else if (pathname === '/api/limiter/credentials') result = { configured: false, telegramConfigured: false, maxmindConfigured: false, telegramChatId: '', telegramThreadId: '', telegramAdminIds: '', sharedHwidSquadUuids: [] };
  else if (pathname === '/api/limiter/events') result = limiterEvents;
  else if (pathname === '/api/limiter/summary') result = { count24h: 3, countWeek: 7, users24h: 1, liveAvailable: true, live: { violations: { Count24h: 3, CountWeek: 7, Top: [] }, heavyTraffic: [], lastCheck: now } };
  else if (pathname === '/api/limiter/ignored' || pathname === '/api/limiter/actions') result = [];
  else if (/^\/api\/limiter\/users\/[^/]+\/actions$/.test(pathname)) result = { success: true, action: body.action, userId: 114644, state: limiterEvents[0].state };
  else if (pathname === '/api/node-automations/options') result = { nodes: automationNodes, hosts: automationHosts, dpiCostLimitUsd: 1.5 };
  else if (pathname === '/api/node-automations/executions') result = executions;
  else if (automationFailure && pathname === automationFailure && method === 'POST') {
    automationFailure = '';
    return route.fulfill({ status: 409, json: { message: ['Пул адресов изменился', 'Повторите проверку'] } });
  }
  else if (pathname === '/api/node-automations/preview') result = preview(body);
  else if (pathname === `/api/node-automations/${ruleId}/preview`) result = preview(rules[0]);
  else if (pathname === `/api/node-automations/${ruleId}/run`) {
    assert.equal(body.confirmed, true);
    const id = '10000000-0000-4000-8000-000000000010';
    executions.unshift({ id, rule_id: ruleId, name: rules[0].name, node_name: null, source: 'manual', status: 'completed', started_at: now, finished_at: now, details: [{ type: 'cloudflare_dns', title: 'Изменить IP домена', success: true, status: 'completed', message: 'DNS → 192.0.2.20' }] });
    result = { executionId: id, status: 'running' };
  } else if (pathname === '/api/node-automations') {
    if (method === 'POST') {
      const { node_uuids, ...rule } = body;
      for (const node_uuid of node_uuids?.length ? node_uuids : [body.node_uuid]) {
        const actions = rule.actions.map(action => !action.hosts ? action : { ...action,
          hosts: action.hosts.filter(id => automationHosts.some(h => h.uuid === id && h.node_uuids.includes(node_uuid))) });
        rules.push({ ...rules[0], ...rule, node_uuid, actions,
          node_name: automationNodes.find(n => n.uuid === node_uuid)?.name ?? null,
          id: '10000000-0000-4000-8000-' + String(10 + rules.length).padStart(12, '0') });
      }
    }
    result = rules;
  } else if (method === 'PUT' && pathname.startsWith('/api/node-automations/')) {
    const rule = rules.find(r => pathname === '/api/node-automations/' + r.id);
    assert(rule);
    Object.assign(rule, body, { revision: rule.revision + 1 });
    result = rules;
  } else if (pathname === '/api/panel-events') result = { items: panelEvents.filter(event => !url.searchParams.get('type') || event.type===url.searchParams.get('type')), unread: panelUnread, latestId: '2' };
  else if (pathname === '/api/panel-events/read') { panelUnread=0; result={success:true}; }
  else if (pathname === '/api/panel-events/preferences') { if(method==='PUT') panelPreferences={...panelPreferences,...body}; result=panelPreferences; }
  else if (pathname === '/api/node-quotas/global-settings') result={periodDays:30,thresholdPercent:80,configured:true};
  else if (pathname === '/api/node-quotas/templates') {
    if (method === 'POST') {
      quotaTemplates.push({...body,id:quotaTemplateId,assignedCount:0});
      result = {id:quotaTemplateId};
    } else result = quotaTemplates;
  }
  else if (pathname === '/api/node-quotas/templates/assignments') {
    const filter=Object.fromEntries(url.searchParams);
    const page=Number(filter.page),pageSize=Number(filter.pageSize);
    const items=Array.from({length:26},(_,index)=>{
      const byTemplate=index===0||index===2,blocked=index===1;
      return {
        userUuid:panelFixtures.user.uuid,username:index===0?'test_user':'sample_'+index,
        telegramId:index===0?'114644':null,groupUuid:'group-'+index,
        name:index===2?'Архивная группа':byTemplate?'Европа плюс':'Вся нода',scope:byTemplate?'template':'node',
        templateUuid:byTemplate?quotaTemplateId:null,templateName:byTemplate?'Европа плюс':null,
        inboundUuid:null,inboundTag:null,nodeUuids:[panelFixtures.node.uuid],
        targets:byTemplate?[{nodeUuid:panelFixtures.node.uuid,inboundUuid:topologyInboundId}]:[],
        limitBytes:'10737418240',usedBytes:blocked?'10737418240':index===2?'9663676416':'3221225472',
        remainingBytes:blocked?'0':index===2?'1073741824':'7516192768',blocked,resetAt:'2027-01-05T00:00:00Z'
      };
    }).filter(row=>
      (!filter.search||[row.username,row.name,row.telegramId].some(value=>value?.includes(filter.search)))&&
      (!filter.scope||row.scope===filter.scope)&&
      (!filter.status||row.blocked===(filter.status==='blocked'))&&
      (!filter.nodeUuid||row.nodeUuids.includes(filter.nodeUuid))&&
      (!filter.inboundUuid||row.targets.some(t=>t.inboundUuid===filter.inboundUuid))&&
      (!filter.templateUuid||row.templateUuid===filter.templateUuid)
    );
    result={page,pageSize,total:items.length,items:items.slice((page-1)*pageSize,page*pageSize)};
  }
  else if (pathname === `/api/node-quotas/templates/${quotaTemplateId}/preview`) {
    result = quotaTemplates[0].assignedCount
      ? {eligibleCount:3,batchCount:3,remainingCount:0,conflictCount:1,previewToken:'b'.repeat(64)}
      : {eligibleCount:503,batchCount:500,remainingCount:3,conflictCount:1,previewToken:quotaPreviewToken};
  }
  else if (pathname === `/api/node-quotas/templates/${quotaTemplateId}/changes/preview` && method === 'POST') {
    const previous=quotaTemplates[0].targets;
    const absentFrom=list=>pair=>!list.some(item=>item.nodeUuid===pair.nodeUuid&&item.inboundUuid===pair.inboundUuid);
    changePreviewVersion++;
    result={
      assignedCount:quotaTemplates[0].assignedCount,blockedCount:1,
      conflictCount:changePreviewVersion===1?1:0,previewToken:String(changePreviewVersion).repeat(64),
      addedTargets:body.targets.filter(absentFrom(previous)),removedTargets:previous.filter(absentFrom(body.targets))
    };
  }
  else if (pathname === `/api/node-quotas/templates/${quotaTemplateId}` && method === 'PUT') {
    if (body.targets && body.previewToken==='2'.repeat(64)) {
      return route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({message:'Outdated preview'})});
    }
    quotaTemplates[0].name=body.name;
    if (body.targets) {
      quotaTemplates[0].targets=body.targets;
      nodeQuotaGroups[0].targets=body.targets;
      nodeQuotaGroups[0].node_uuids=[...new Set(body.targets.map(pair=>pair.nodeUuid))];
    }
    result={success:true,queuedCount:body.targets?quotaTemplates[0].assignedCount:0};
  }
  else if (pathname === `/api/node-quotas/templates/${quotaTemplateId}/migrate`) {
    quotaTemplates[0].assignedCount = 500;
    result = {migratedCount:500,remainingCount:3,conflictCount:1};
  }
  else if (pathname === '/api/ssl-certificates') {
    if(method==='POST') { certificates.push({...body,id:'cert-1',nodeNames:['Финляндия-2']}); result={id:'cert-1'}; }
    else result=certificates;
  } else if (pathname === '/api/ssl-certificates/cert-1') {
    if(method==='PUT') certificates[0]={...certificates[0],...body};
    if(method==='DELETE') certificates=[];
    result={success:true};
  } else if (profileTestNode && pathname === '/api/nodes' && ['PATCH', 'POST'].includes(method)) {
    profileTestNode = {
      ...profileTestNode,
      ...body,
      isUsingBackupIpv6: Boolean(profileTestNode.isUsingBackupIpv6 && body.backupIpv6 && body.ipv6FailoverEnabled),
      configProfile: {
        activeConfigProfileUuid: body.configProfile.activeConfigProfileUuid,
        activeInbounds: [topologyInbound, alternativeInbound].filter(i => body.configProfile.activeInbounds.includes(i.uuid))
      }
    };
    result = profileTestNode;
  } else if (profileTestNode && pathname === '/api/nodes') result = [profileTestNode];
  else if (inboundQuotaMode && pathname === '/api/nodes') {
    const configProfile = {activeConfigProfileUuid:topologyProfileId,activeInbounds:[topologyInbound]};
    result = [
      {...panelFixtures.node,configProfile},
      {...panelFixtures.node,uuid:secondNodeUuid,name:'Тестовая нода',viewPosition:1,configProfile},
      {...panelFixtures.node,uuid:thirdNodeUuid,name:'Резервная нода',viewPosition:2,
        configProfile:{activeConfigProfileUuid:alternativeProfileId,activeInbounds:[sameTagInbound]}}
    ];
  }
  else if (pathname === '/api/nodes') result = topologyMode
    ? [{...panelFixtures.node,configProfile:{activeConfigProfileUuid:topologyProfileId,activeInbounds:[topologyInbound]}}]
    : includeSecondNode
    ? [panelFixtures.node, {...panelFixtures.node, uuid:secondNodeUuid, name:'Тестовая нода', viewPosition:1},...(includeThirdNode?[{...panelFixtures.node,uuid:thirdNodeUuid,name:'Резервная нода',address:'198.51.100.21',viewPosition:2}]:[])]
    : [panelFixtures.node];
  else if (pathname === `/api/nodes/${panelFixtures.node.uuid}`) result = profileTestNode ?? panelFixtures.node;
  else if (method === 'GET' && pathname === poolPath) result = [
    { id: 'ip-1', ip: panelFixtures.node.address, is_active: !spareActive, tcp_reachable: true,
      last_checked_at: now, rotation_minutes: 30, last_error: null },
    { id: 'ip-2', ip: spareIp, is_active: spareActive, tcp_reachable: ipVerified,
      last_checked_at: now, rotation_minutes: null, last_error: ipVerified ? null : 'self-signed certificate in certificate chain' },
  ];
  else if (method === 'POST' && pathname === poolPath + '/probe') {
    assert.equal(body.ip, spareIp);
    ipVerified = true;
    result = { ip: spareIp, tcp_reachable: true, nodeConnected: true, error: null };
  }
  else if (method === 'POST' && pathname === poolPath + '/ip-2/rotate') {
    if (!ipVerified) return route.fulfill({ status: 409, json: {message: 'Сертификат не совпадает с сертификатом выбранной ноды.'} });
    spareActive = true;
    result = { success: true, previousIp: panelFixtures.node.address, newIp: spareIp, hostsUpdated: 2 };
  }
  else if (pathname === '/api/keygen') result={pubKey:'test-public-key'};
  else if (pathname === '/api/node-plugins') result={total:0,nodePlugins:[]};
  else if (pathname === '/api/node-plugins/torrent-blocker/stats') result = {
    stats: { distinctNodes: 1, distinctUsers: 3, totalReports: 3, reportsLast24Hours: 3 },
    topUsers: [], topNodes: []
  };
  else if (pathname === '/api/node-plugins/torrent-blocker') result = {
    total: 3,
    // Older panels omit telegramId entirely when the row is serialized.
    records: [9123456789, null, undefined].map((telegramId, index) => ({
      id: index + 1, userId: index + 1, nodeId: 1, createdAt: now,
      node: panelFixtures.node,
      user: { uuid: index ? '10000000-0000-4000-8000-00000000002' + index : panelFixtures.user.uuid, username: 'report_user_' + index, telegramId },
      report: {
        actionReport: { blocked: true, ip: '192.0.2.10', blockDuration: 60, willUnblockAt: now, processedAt: now, userId: String(index + 1) },
        xrayReport: {
          email: String(index + 1), level: 0, protocol: 'bittorrent', network: 'tcp',
          source: '192.0.2.10:5000', destination: '192.0.2.20:443', routeTarget: null,
          originalTarget: null, inboundTag: 'test', inboundName: null, inboundLocal: null,
          outboundTag: 'RW_TB_OUTBOUND_BLOCK', ts: Math.floor(Date.now() / 1000)
        }
      }
    }))
  };
  else if (pathname === '/api/nodes/tags') result={tags:[]};
  else if (pathname === `/api/metadata/node/${panelFixtures.node.uuid}`) result = { metadata: { source: 'demo_node' } };
  else if (pathname === `/api/bandwidth-stats/nodes/${panelFixtures.node.uuid}/users`) result = {
    categories: ['2026-01-01'], sparklineData: [1048576],
    topUsers: [{ color: '#12b886', username: 'node_usage_demo', total: 1048576 }]
  };
  else if (pathname === `/api/ip-control/fetch-users-ips/${panelFixtures.node.uuid}` && method === 'POST') result = { jobId: 'demo-session' };
  else if (pathname === '/api/ip-control/fetch-users-ips/result/demo-session') result = {
    isCompleted: true, isFailed: false,
    result: { success: true, nodeUuid: panelFixtures.node.uuid, users: [
      { userId: '42', ips: [{ ip: '192.0.2.10', lastSeen: now }] }
    ] }
  };
  else if (pathname === '/api/infra-billing/providers') result={total:0,providers:[]};
  else if (pathname === '/api/users') result=method==='POST'?panelFixtures.user:{users:[panelFixtures.user],total:1};
  else if (pathname === '/api/users/tags') result=panelFixtures.tags;
  else if (pathname === `/api/users/${panelFixtures.user.uuid}`) result=panelFixtures.user;
  else if (pathname === `/api/users/${panelFixtures.user.uuid}/node-quotas/groups`) {
    if(method==='POST' && body.templateUuid) {
      const template = quotaTemplates.find(item=>item.id===body.templateUuid);
      assert(template);
      nodeQuotaGroups.push({id:createdGroupId,name:template.name,template_uuid:template.id,
        node_uuids:[...new Set(template.targets.map(t=>t.nodeUuid))],targets:template.targets,
        inbound_uuid:null,inbound_tag:null,limit_bytes:body.limitBytes,used_bytes:'0',blocked:false,threshold_percent:80});
      result={id:createdGroupId};
    } else if(method==='POST') {
      assert.equal(body.nodeUuids.length,2);
      nodeQuotaGroups.push({id:createdGroupId,name:body.name,node_uuids:body.nodeUuids,
        inbound_uuid:body.inboundUuid??null,inbound_tag:body.inboundUuid?topologyInbound.tag:null,
        limit_bytes:body.limitBytes,used_bytes:'0',blocked:false,threshold_percent:80});
      result={id:createdGroupId};
    } else result=nodeQuotaGroups;
  }
  else if (pathname.startsWith(`/api/users/${panelFixtures.user.uuid}/node-quotas/groups/`)) {
    const groupId=pathname.split('/').at(-1), group=nodeQuotaGroups.find(item=>item.id===groupId);
    assert(group,'Unknown quota group');
    if(method==='PUT' && body.templateUuid) {group.limit_bytes=body.limitBytes;result={id:groupId};}
    else if(method==='PUT') {Object.assign(group,{name:body.name,node_uuids:body.nodeUuids,limit_bytes:body.limitBytes});result={id:groupId};}
    else if(method==='DELETE') {nodeQuotaGroups=nodeQuotaGroups.filter(item=>item.id!==groupId);result={success:true};}
  }
  else if (pathname.endsWith('/node-quotas/settings')) result={mode:'shared',periodDays:30,resetAt:'2026-12-23T00:00:00Z',thresholdPercent:80};
  else if (pathname.endsWith('/node-quotas/status')) result={pendingSync:false};
  else if (pathname.endsWith('/node-quotas')) result=[nodeQuota];
  else if (pathname === '/api/external-squads') result=panelFixtures.externalSquads;
  else if (pathname === '/api/system/stats') result=panelFixtures.stats;
  else if (pathname === '/api/remnawave-settings') result=panelFixtures.settings;
  else if (pathname === '/api/tokens') result={tokens:[],docs:{enabled:false,scalarPath:null,swaggerPath:null}};
  else if (pathname === '/api/tokens/scopes') result={wildcard:'*',resources:[]};
  else if (pathname === '/api/config-profiles') {
    const configProfiles = inboundQuotaMode ? [primaryProfile,{...alternativeProfile,inbounds:[sameTagInbound]}]
      : profileTestNode ? [primaryProfile, alternativeProfile] : topologyMode ? [primaryProfile] : [];
    result = { total: configProfiles.length, configProfiles };
  }
  else if (pathname === '/api/passkeys') result={passkeys:[]};
  else if (pathname.startsWith('/api/subscriptions/connection-keys/')) result={enabledKeys:[],hiddenKeys:[],disabledKeys:[]};
  else if (pathname.startsWith('/api/metadata/user/')) result={metadata:{}};
  else if (pathname === '/api/subscription-templates') result = {total:0,templates:[]};
  else if (pathname === '/api/hosts/tags') result = {tags:[]};
  else if (pathname === '/api/hosts') result = [{
    uuid:hostId,viewPosition:0,remark:topologyMode?'VPN хост':'Финляндия',address:'vpn.example.com',port:443,
    path:null,sni:null,host:null,alpn:null,fingerprint:null,isDisabled:false,xhttpExtraParams:null,muxParams:null,
    sockoptParams:null,finalMask:null,inbound:{configProfileUuid:topologyProfileId,configProfileInboundUuid:topologyInboundId},
    serverDescription:null,isHidden:false,vlessRouteId:null,pinnedPeerCertSha256:null,verifyPeerCertByName:null,
    shuffleHost:false,mihomoX25519:false,mihomoIpVersion:null,nodes:[panelFixtures.node.uuid],
    xrayJsonTemplateUuid:null,excludedInternalSquads:[],excludeFromSubscriptionTypes:[]
  }];
  else if (pathname === '/api/internal-squads') result = topologyMode
    ? {total:1,internalSquads:[{uuid:topologySquadId,viewPosition:0,name:'Основной сквад',inbounds:[topologyInbound],info:{membersCount:7,inboundsCount:1},createdAt:now,updatedAt:now}]}
    : { total: 0, internalSquads: [] };
  else {
    unexpected.push(method + ' ' + pathname);
    return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Unhandled UI fixture endpoint' }) });
  }
  await route.fulfill({ status: method === 'POST' ? 201 : 200, contentType: 'application/json', body: JSON.stringify({ response: result }) });
});
const page = await context.newPage();
page.on('pageerror', error => pageErrors.push(`${page.url()}: ${error.stack || error.message}`));
page.on('response', response => {
  if (response.url().endsWith('.js') && response.headers()['content-type']?.includes('text/html'))
    pageErrors.push(`JavaScript served as HTML: ${response.url()}`);
});
page.setDefaultTimeout(12000);
const visible = locator => locator.waitFor({ state: 'visible' });
async function capture(name, checkState, fullPage = true) {
  // Page fades in with Framer Motion. Capture its settled pixels as well as DOM
  // evidence; visibility checks alone can precede the browser's final paint.
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForFunction(() => {
    let element = document.querySelector('main h1, main h2, main h3');
    while (element && element.tagName !== 'MAIN') {
      if (element instanceof HTMLElement && element.style.opacity !== '') {
        if (Number(getComputedStyle(element).opacity) < 0.999) return false;
      }
      element = element.parentElement;
    }
    return true;
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  if (checkState) await checkState();
  const before = await page.locator('main').innerText();
  await page.screenshot({ path: join(output, name + '.png'), fullPage, animations: 'disabled' });
  if (checkState) await checkState();
  const after = await page.locator('main').innerText();
  await writeFile(join(output, name + '.json'), JSON.stringify({ url: page.url(), viewport: page.viewportSize(), before, after }, null, 2));
}
async function checkExpandedLimiterEvent() {
  assert.equal(await page.getByRole('button', { name: /^114644/ }).getAttribute('aria-expanded'), 'true', 'The same event must stay expanded while capturing');
  assert(await page.getByText('198.51.100.10', { exact: true }).first().isVisible());
  assert.equal(await page.locator('main .mantine-Skeleton-root').count(), 0, 'A loaded event must not return to the initial skeleton');
}
async function noHorizontalOverflow() {
  const width = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: window.innerWidth }));
  assert(width.content <= width.viewport + 1, `Horizontal page overflow: ${width.content} > ${width.viewport}`);
}
const scenarios = [], failures = [];
async function scenario(name, run) {
  if (process.env.REMNADROP_UI_ONLY && !new RegExp(process.env.REMNADROP_UI_ONLY).test(name)) return;
  try {
    await run();
    scenarios.push({ name, status: 'passed' });
  } catch (error) {
    scenarios.push({ name, status: 'failed' });
    failures.push({ name, message: error.stack || String(error) });
    console.error('FAIL ' + name + ': ' + error.message);
    await capture(name + '-failure').catch(() => {});
    const controls = await page.locator('input').evaluateAll(elements => elements.map(element => ({
      type: element.type, role: element.getAttribute('role'), ariaLabel: element.getAttribute('aria-label'),
      labels: Array.from(element.labels || [], label => label.textContent), checked: element.checked,
    }))).catch(() => []);
    await writeFile(join(output, name + '-failure.json'), JSON.stringify({ message: error.stack, pageErrors, unexpected, controls, text: await page.locator('body').innerText().catch(() => '') }, null, 2));
  }
}

try {
  await scenario('torrent-report-columns', async () => {
    await page.goto(origin + '/dashboard/tools/torrent-blocker-reports');
    const raw = page.getByRole('button', { name: 'Raw Report', exact: true }).first();
    await visible(raw);
    const telegramId = page.getByText('9123456789', { exact: true });
    assert.equal(await telegramId.count(), 0);
    await page.getByRole('button', { name: 'Show/Hide columns' }).click();
    await page.getByRole('switch', { name: 'Telegram ID', exact: true }).click();
    await page.keyboard.press('Escape');
    await visible(telegramId);
    await page.reload();
    await visible(telegramId);
    const telegramIndex = await telegramId.evaluate(el => el.closest('td').cellIndex);
    for (const index of [1, 2]) {
      assert.equal(await page.locator('tbody tr').nth(index).locator('td').nth(telegramIndex).innerText(), '–');
    }
    assert(await raw.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      const cell = el.closest('td').getBoundingClientRect();
      return bounds.right <= cell.right && bounds.left >= cell.left;
    }), 'The JSON button must fit inside the Actions column');
    await raw.click();
    const dialog = page.getByRole('dialog', { name: 'Raw Report' });
    await visible(dialog.getByText('bittorrent', { exact: false }).first());
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  });
  await scenario('monitoring-traffic', async () => {
    await page.goto(origin + '/dashboard/management/monitoring');
    await page.getByRole('button', { name: 'Выбрать все', exact: true }).click();
    const metrics = page.getByRole('combobox', { name: 'Показатели на графике', exact: true });
    for (const name of ['Исходящий трафик', 'Входящий трафик']) {
      await metrics.fill(name);
      await page.getByRole('option', { name, exact: true }).click();
    }
    await page.keyboard.press('Escape');
    await page.locator('.recharts-line-curve').nth(2).waitFor({ state: 'attached' });
    assert.equal(await page.locator('.recharts-yAxis').count(), 2);
    await page.locator('.recharts-wrapper').hover();
    const tooltip = page.locator('.recharts-tooltip-wrapper');
    await visible(tooltip);
    const text = await tooltip.innerText();
    assert.match(text, /Онлайн, пользователей\s*325/);
    assert.match(text, /Входящий трафик\s*100\s*Мбит\/с/);
    assert.match(text, /Исходящий трафик\s*0,5\s*Мбит\/с/);
    await noHorizontalOverflow();
    await capture('monitoring-traffic');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'CSV', exact: true }).click(),
    ]);
    const [header, , row] = (await readFile(await download.path(), 'utf8')).split(/\r?\n/);
    const columns = header.split(',');
    assert.equal(row.split(',')[columns.indexOf('rx')], '12500000');
    assert.equal(row.split(',')[columns.indexOf('tx')], '62500');
  });
  await scenario('node-editor-layout', async () => {
    await page.goto(origin+'/dashboard/management/nodes');
    await page.getByText(panelFixtures.node.name,{exact:true}).first().click();
    await visible(page.getByRole('dialog'));
    const nodeGrid=page.locator('.mantine-Modal-body .mantine-SimpleGrid-root').first();
    assert.equal(await nodeGrid.evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length),2);
    await visible(page.getByText('Потребление',{exact:true}));
    await noHorizontalOverflow();
    await capture('node-editor-desktop');
  });
  await scenario('node-ipv6-create', async () => {
    profileTestNode = panelFixtures.node;
    try {
      await page.goto(origin + '/dashboard/management/nodes');
      await page.getByRole('button', { name: 'Создать новую ноду' }).click();
      const create = page.getByRole('dialog', { name: 'Создать ноду' });
      await create.getByLabel('Внутреннее имя').fill('Test IPv6');
      await create.getByLabel('Домен или IP').fill('192.0.2.3');
      const address = create.getByLabel('Резервный IPv6', { exact: true });
      const next = create.getByRole('button', { name: 'Далее' });
      const failover = create.getByRole('switch', { name: /Переключаться на IPv6/ });
      const autoReturn = create.getByRole('switch', { name: /Возвращаться на основной/ });
      assert.equal(await failover.count(), 0);
      for (const invalid of ['192.0.2.4', '[2001:db8::4]:2222', 'fe80::1']) {
        await address.fill(invalid);
        await next.click();
        await visible(create.getByText(/IPv6 без скобок и порта/));
      }
      await address.fill(' 2001:db8::4 ');
      assert(await failover.isChecked());
      assert(await autoReturn.isChecked());
      await failover.click();
      assert(await autoReturn.isDisabled());
      await failover.click();
      assert(await autoReturn.isChecked());
      await capture('node-ipv6-create');
      await next.click();
      await create.getByRole('button', { name: 'Выбрать', exact: true }).click();
      const drawer = page.getByRole('dialog', { name: 'Профили', exact: true });
      await drawer.getByRole('button', { name: /^Основной профиль/ }).click();
      await drawer.getByRole('checkbox', { name: /VLESS/ }).click();
      await drawer.getByRole('button', { name: 'Сохранить', exact: true }).click();
      await drawer.waitFor({ state: 'hidden' });
      const [created] = await Promise.all([
        page.waitForResponse(r => r.request().method() === 'POST' && /^\/api\/nodes\/?$/.test(new URL(r.url()).pathname)),
        create.getByRole('button', { name: 'Создать ноду', exact: true }).click()
      ]);
      const body = created.request().postDataJSON();
      assert.equal(body.address, '192.0.2.3');
      assert.equal(body.port, 2222);
      assert.equal(body.backupIpv6, '2001:db8::4');
      assert.equal(body.ipv6FailoverEnabled, true);
      assert.equal(body.ipv6AutoReturn, true);
      assert(!('isUsingBackupIpv6' in body));
      await visible(create.getByText('Основной', { exact: true }));
    } finally {
      profileTestNode = null;
    }
  });
  await scenario('node-profile-create', async () => {
    profileTestNode = panelFixtures.node;
    try {
      await page.goto(origin + '/dashboard/management/nodes');
      await page.getByRole('button', { name: 'Создать новую ноду' }).click();
      const create = page.getByRole('dialog', { name: 'Создать ноду' });
      await create.getByLabel('Внутреннее имя').fill('Test node');
      await create.getByLabel('Страна').fill('Finland');
      await page.getByRole('option', { name: /Finland/ }).click();
      await create.getByLabel('Домен или IP').fill('192.0.2.3');
      await create.getByRole('button', { name: 'Далее' }).click();
      await create.getByRole('button', { name: 'Выбрать', exact: true }).click();
      const drawer = page.getByRole('dialog', { name: 'Профили', exact: true });
      await drawer.getByRole('button', { name: /^Второй профиль/ }).click();
      await drawer.getByRole('checkbox', { name: /SECONDARY/ }).click();
      await drawer.getByRole('button', { name: 'Сохранить', exact: true }).click();
      await drawer.waitFor({ state: 'hidden' });
      await create.getByRole('button', { name: 'Изменить', exact: true }).click();
      await visible(drawer);
      await page.keyboard.press('Escape');
      await drawer.waitFor({ state: 'hidden' });
      await visible(create.getByText(alternativeProfile.name, { exact: true }));
      await create.getByRole('button', { name: 'Создать ноду', exact: true }).click({ trial: true });
    } finally {
      profileTestNode = null;
    }
  });
  for (const [layout, width] of [['desktop', 1440], ['mobile', 390]]) {
    await scenario('node-ipv6-' + layout, async () => {
      const initial = {
        ...panelFixtures.node, backupIpv6: '2001:db8:1234:5678:9abc:def0:1234:5678',
        port: 2222, isUsingBackupIpv6: true, xrayUptime: 600,
        proxyUrl: 'socks5://proxy.example.com:1080', backupProxyUrl: 'socks5://backup.example.com:1080',
        configProfile: { activeConfigProfileUuid: topologyProfileId, activeInbounds: [topologyInbound] }
      };
      profileTestNode = initial;
      try {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(origin + '/dashboard/management/nodes');
        const reserve = page.locator('main').getByText('Резерв IPv6', { exact: true });
        await visible(reserve);
        await noHorizontalOverflow();
        await capture('node-ipv6-list-' + layout);
        if (layout === 'desktop') {
          const toggleView = page.getByRole('button', { name: 'Переключить вид списка нод' });
          await toggleView.click();
          const route = page.getByRole('row').filter({ hasText: initial.name }).getByText('Резерв IPv6');
          await visible(route);
          assert(await route.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Truncated IPv6 status');
          await capture('node-ipv6-table');
          await toggleView.click();
          await page.getByRole('table').waitFor({ state: 'hidden' });
        }
        await page.getByText(initial.name, { exact: true }).first().click();
        const editor = page.getByRole('dialog', { name: 'Редактировать ноду' });
        const address = editor.getByLabel('Резервный IPv6', { exact: true });
        const save = async () => {
          const [update] = await Promise.all([
            page.waitForResponse(r => r.request().method() === 'PATCH' && /^\/api\/nodes\/?$/.test(new URL(r.url()).pathname)),
            editor.getByRole('button', { name: 'Сохранить', exact: true }).click()
          ]);
          const body = update.request().postDataJSON();
          assert.equal(body.proxyUrl, initial.proxyUrl);
          assert.equal(body.backupProxyUrl, initial.backupProxyUrl);
          assert.equal(body.address, initial.address);
          assert(!('isUsingBackupIpv6' in body));
          return body;
        };
        await visible(editor.getByText('Резерв IPv6', { exact: true }));
        await visible(editor.getByText(initial.backupIpv6, { exact: true }));
        assert.equal(await address.inputValue(), initial.backupIpv6);
        await capture('node-ipv6-status-' + layout);
        await address.evaluate(el => el.scrollIntoView({ block: 'center' }));
        await noHorizontalOverflow();
        await capture('node-ipv6-edit-' + layout);
        await editor.getByRole('switch', { name: /Возвращаться на основной/ }).click();
        const sticky = await save();
        assert.equal(sticky.backupIpv6, initial.backupIpv6);
        assert.equal(sticky.ipv6AutoReturn, false);
        assert.equal(sticky.ipv6FailoverEnabled, true);
        await editor.getByRole('switch', { name: /Переключаться на IPv6/ }).click();
        const disabled = await save();
        assert.equal(disabled.ipv6FailoverEnabled, false);
        assert.equal(disabled.backupIpv6, initial.backupIpv6);
        await visible(editor.getByText('Основной', { exact: true }));
        await editor.getByRole('button', { name: 'Очистить резервный IPv6' }).click();
        assert.equal(await address.inputValue(), '');
        assert.equal((await save()).backupIpv6, null);
        await editor.getByText('Основной', { exact: true }).waitFor({ state: 'hidden' });
        profileTestNode = { ...initial, isConnected: false };
        await page.reload();
        await visible(page.locator('main').getByText('Нет связи', { exact: true }));
        assert.equal(await reserve.count(), 0);
      } finally {
        profileTestNode = null;
        await page.setViewportSize({ width: 1440, height: 900 });
      }
    });
    await scenario('node-details-' + layout, async () => {
      profileTestNode = {
        ...panelFixtures.node,
        configProfile: { activeConfigProfileUuid: topologyProfileId, activeInbounds: [topologyInbound] }
      };
      try {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(origin + '/dashboard/management/nodes');
        await page.getByText(panelFixtures.node.name, { exact: true }).first().click();
        const editor = page.getByRole('dialog', { name: 'Редактировать ноду' });
        const draft = editor.getByLabel('Внутреннее имя');
        await draft.fill('Черновик');
        const open = async (label, title = label) => {
          await editor.getByRole('button', { name: label, exact: true }).click();
          const dialog = page.getByRole('dialog', { name: title, exact: true });
          // A visible drawer can still be underneath the node editor.
          await dialog.locator('.mantine-Modal-close, .mantine-Drawer-close').click({ trial: true });
          assert(await dialog.evaluate(element => {
            const { x, y, width, height } = element.getBoundingClientRect();
            return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
          }), `${title} must receive clicks over the editor`);
          return dialog;
        };
        const close = async dialog => {
          if (layout === 'desktop') await page.keyboard.press('Escape');
          else await dialog.locator('.mantine-Modal-close, .mantine-Drawer-close').click();
          await dialog.waitFor({ state: 'hidden' });
          await editor.getByRole('button', { name: 'Действия', exact: true }).click({ trial: true });
          assert.equal(await draft.inputValue(), 'Черновик');
        };
        const metadata = await open('Metadata');
        await visible(metadata.getByText(/demo_node/));
        await close(metadata);
        const hosts = await open('Связанные хосты');
        await visible(hosts.getByText('Финляндия', { exact: true }));
        await capture('node-details-hosts-' + layout);
        await close(hosts);
        const usage = await open('Статистика', 'Статистика трафика пользователя');
        await visible(usage.getByText('node_usage_demo', { exact: true }));
        await usage.getByLabel('Пользователи', { exact: true }).click();
        await page.getByRole('option', { name: 'Top 5', exact: true }).click();
        const period = usage.getByLabel('Использование по периоду');
        await period.click();
        const week = page.getByRole('button', { name: '7 дней', exact: true });
        await week.click({ trial: true });
        await page.keyboard.press('Escape');
        await week.waitFor({ state: 'hidden' });
        await period.click();
        await week.click();
        await week.waitFor({ state: 'hidden' });
        await usage.getByRole('button', { name: 'Обновить', exact: true }).click({ trial: true });
        await capture('node-details-usage-' + layout);
        await close(usage);
        const sessions = await open('Активные сеансы');
        await sessions.getByRole('button', { name: 'Получить данные' }).click();
        await visible(sessions.locator('a[href="https://ipinfo.io/192.0.2.10"]'));
        await capture('node-details-sessions-' + layout);
        await close(sessions);
      } finally {
        profileTestNode = null;
        await page.setViewportSize({ width: 1440, height: 900 });
      }
    });
    await scenario('node-profile-' + layout, async () => {
      profileTestNode = {
        ...panelFixtures.node,
        configProfile: { activeConfigProfileUuid: topologyProfileId, activeInbounds: [topologyInbound] }
      };
      try {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(origin + '/dashboard/management/nodes');
        await page.getByText(panelFixtures.node.name, { exact: true }).first().click();
        const editor = page.getByRole('dialog', { name: 'Редактировать ноду' });
        const edit = editor.getByRole('button', { name: 'Изменить', exact: true });
        const drawer = page.getByRole('dialog', { name: 'Профили', exact: true });
        await edit.click();
        await drawer.getByRole('textbox').fill('Второй');
        await drawer.getByRole('button', { name: /^Основной профиль/ }).waitFor({ state: 'hidden' });
        await drawer.getByRole('button', { name: 'JSON · Второй профиль' }).click();
        const preview = page.getByRole('dialog', { name: alternativeProfile.name, exact: true });
        await preview.locator('.mantine-Modal-close').click({ trial: true });
        await page.keyboard.press('Escape');
        await preview.waitFor({ state: 'hidden' });
        assert.equal(await drawer.getByRole('textbox').inputValue(), 'Второй');
        await drawer.getByRole('button', { name: /^Второй профиль/ }).click();
        await drawer.getByRole('checkbox', { name: /SECONDARY/ }).click();
        await page.keyboard.press('Escape');
        await drawer.waitFor({ state: 'hidden' });
        await visible(editor.getByText(primaryProfile.name, { exact: true }));
        await edit.click();
        await drawer.getByRole('button', { name: /^Второй профиль/ }).click();
        await drawer.getByRole('checkbox', { name: /SECONDARY/ }).click();
        await capture('node-profile-' + layout);
        await drawer.getByRole('button', { name: 'Сохранить', exact: true }).click();
        await drawer.waitFor({ state: 'hidden' });
        await visible(editor.getByText(alternativeProfile.name, { exact: true }));
        const [update] = await Promise.all([
          page.waitForResponse(r => r.request().method() === 'PATCH' && /^\/api\/nodes\/?$/.test(new URL(r.url()).pathname)),
          editor.getByRole('button', { name: 'Сохранить', exact: true }).click()
        ]);
        const body = update.request().postDataJSON();
        assert.equal(body.uuid, panelFixtures.node.uuid);
        assert.deepEqual(body.configProfile, { activeConfigProfileUuid: alternativeProfileId, activeInbounds: [alternativeInbound.uuid] });
        await page.reload();
        await page.getByText(panelFixtures.node.name, { exact: true }).first().click();
        await visible(editor.getByText(alternativeProfile.name, { exact: true }));
      } finally {
        profileTestNode = null;
        await page.setViewportSize({ width: 1440, height: 900 });
      }
    });
    await scenario('node-restart-dialog-' + layout, async () => {
      try {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(origin + '/dashboard/management/nodes');
        await page.getByText(panelFixtures.node.name, { exact: true }).first().click();
        const draft = page.getByLabel('Внутреннее имя');
        await draft.fill('Черновик');
        const actions = page.getByRole('button', { name: 'Действия', exact: true });
        await actions.click();
        await page.getByRole('menuitem', { name: 'Перезапустить', exact: true }).click();
        const restart = page.getByRole('dialog', { name: /Перезапустить/ });
        // Trial clicks verify the buttons are on top without sending a restart request.
        await restart.getByRole('button', { name: /Принудительный/ }).click({ trial: true });
        await restart.getByRole('button', { name: /Плавный/ }).click({ trial: true });
        if (layout === 'desktop') await page.keyboard.press('Escape');
        else await restart.locator('.mantine-Modal-close').click();
        await restart.waitFor({ state: 'hidden' });
        await actions.click({ trial: true });
        assert.equal(await draft.inputValue(), 'Черновик');
      } finally {
        await page.setViewportSize({ width: 1440, height: 900 });
      }
    });
    await scenario('node-ip-pool-' + layout, async () => {
      ipVerified = false;
      spareActive = false;
      try {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(origin + '/dashboard/management/nodes');
        await page.getByText(panelFixtures.node.name, { exact: true }).first().click();
        const draft = page.getByLabel('Внутреннее имя');
        await draft.fill('Черновик');
        const ips = page.getByRole('button', { name: 'IP адреса', exact: true });
        const actions = page.getByRole('button', { name: 'Действия', exact: true });
        await visible(ips);
        const [left, right] = await Promise.all([ips.boundingBox(), actions.boundingBox()]);
        assert(left.x + left.width <= right.x && Math.abs(left.y - right.y) < 2);
        if (layout === 'mobile') await capture('node-editor-mobile');
        await ips.click();
        const dialog = page.getByRole('dialog', { name: /IP адреса/ });
        await visible(dialog.getByText(/Панель не доверяет/));
        const choose = dialog.getByRole('button', { name: 'Выбрать ' + spareIp, exact: true });
        assert(await dialog.getByRole('button', { name: 'Выбрать ' + panelFixtures.node.address }).isDisabled());
        await choose.click();
        await visible(dialog.getByRole('alert').filter({ hasText: 'Сертификат не совпадает' }));
        assert(!spareActive);
        await dialog.getByRole('button', { name: 'Проверить ' + spareIp }).click();
        await page.mouse.move(1, 1);
        await page.getByRole('tooltip').waitFor({ state: 'hidden' });
        await visible(dialog.getByRole('button', { name: 'Выбрать ' + spareIp, disabled: false }));
        assert.equal(await dialog.getByText(/Панель не доверяет/).count(), 0);
        assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        await capture('node-ip-pool-' + layout);
        await choose.click();
        await visible(dialog.getByRole('status').filter({ hasText: 'Обновлено хостов — 2' }));
        await visible(dialog.getByRole('button', { name: 'Выбрать ' + panelFixtures.node.address, disabled: false }));
        assert(await choose.isDisabled());
        assert.equal(await dialog.getByRole('alert').count(), 0);
        assert(spareActive);
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
        await visible(ips);
        assert.equal(await draft.inputValue(), 'Черновик');
        await page.keyboard.press('Escape');
      } finally {
        await page.setViewportSize({ width: 1440, height: 900 });
      }
    });
  }
  await scenario('node-list-spacing', async () => {
    await page.keyboard.press('Escape');
    includeSecondNode = true;
    try {
      await page.setViewportSize({width:3000,height:900});
      await page.goto(origin+'/dashboard/management/nodes');
      await visible(page.getByText('Тестовая нода',{exact:true}));
      await page.evaluate(() => { document.documentElement.style.fontSize='20px'; });
      await page.evaluate(() => document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
      const positions = await page.locator('[data-index]').evaluateAll(elements => elements.slice(0,2).map(element => {
        const rect=element.getBoundingClientRect(); return {top:rect.top,bottom:rect.bottom};
      }));
      assert.equal(positions.length,2);
      assert(positions[0].bottom-positions[0].top>90, 'The test row must exceed the old fixed estimate');
      assert(positions[1].top>=positions[0].bottom-1, `Node cards overlap: ${JSON.stringify(positions)}`);
      await capture('node-list-wide');
    } finally {
      includeSecondNode = false;
      await page.setViewportSize({width:1440,height:900});
    }
  });
  topologyMode = true;
  await scenario('node-topology', async () => {
    await page.goto(origin+'/dashboard/management/topology');
    const board=page.locator('svg[aria-label^="Схема нод"]');
    const squad=board.locator(`[data-vertex="squad:${topologySquadId}"]`);
    const inbound=board.locator(`[data-vertex="inbound:${topologyInboundId}"]`);
    await visible(squad);
    const squadX = Number((await squad.getAttribute('transform')).match(/^translate\((\d+)/)?.[1]);
    const inboundX = Number((await inbound.getAttribute('transform')).match(/^translate\((\d+)/)?.[1]);
    assert(Number.isFinite(squadX) && Number.isFinite(inboundX) && inboundX > squadX);
    assert.equal(await board.evaluate(element=>getComputedStyle(element).userSelect),'none');
    await visible(page.getByText('Пользователей: 7',{exact:true}));
    await squad.click();
    await visible(page.getByText(/в цепочке: 3/));
    await capture('node-topology');
  });
  topologyMode = false;
  await scenario('cloudflare', async () => {
  await page.goto(origin + '/dashboard/tools/cloudflare-dns');
  await visible(page.getByRole('heading', { name: 'Cloudflare DNS', exact: true }));
  await page.getByRole('button', { name: /example\.com/ }).click();
  await visible(page.getByText('vpn.example.com', { exact: true }).first());
  await noHorizontalOverflow(); await capture('cloudflare-desktop');
  await page.getByRole('button', { name: 'Изменить IP', exact: true }).first().click();
  await page.getByLabel(/^Новый IP(?:\s*\*)?$/).fill('192.0.2.20');
  await page.getByRole('button', { name: 'Сохранить IP', exact: true }).click();
  await visible(page.getByText('IP записи vpn.example.com изменён', { exact: true }));
  const change = calls.find(call => call.pathname === '/api/cloudflare-dns/records/replace-ip');
  assert.deepEqual(change.body, { accountId: accountA, zoneId, recordId, expectedOldIp: '192.0.2.10', newIp: '192.0.2.20' });
  await page.locator('a[href="/dashboard/tools/cloudflare-dns/settings"]').click();
  await visible(page.getByRole('heading', { name: 'Настройки Cloudflare', exact: true }));
  await page.getByRole('button', { name: 'Добавить аккаунт', exact: true }).click();
  await page.getByLabel(/^Название аккаунта(?:\s*\*)?$/).fill('Третий аккаунт');
  await page.getByLabel(/^API-токен(?:\s*\*)?$/).fill('cfat_synthetic_ui_credential_never_sent_to_provider');
  await page.getByRole('button', { name: 'Проверить и подключить', exact: true }).click();
  await visible(page.getByText('Третий аккаунт', { exact: true }));
  await capture('cloudflare-settings-desktop');
  });

  await scenario('limiter', async () => {
  await page.goto(origin + '/dashboard/tools/limiter');
  await visible(page.getByRole('heading', { name: 'Limiter', exact: true }));
  await page.getByRole('button', { name: /^114644/ }).click();
  await visible(page.getByText('198.51.100.10', { exact: true }).first());
  await visible(page.getByText('Финляндия-2', { exact: true }).first());
  await visible(page.getByText('Уникальные IP', { exact: true }));
  assert.equal(await page.getByRole('combobox', { name: 'Режим', exact: true }).count(), 0, 'Settings must not replace the default event feed');
  assert(!/NestJS|Docker-контейнер|Go Limiter 5\.1\.0|Встроенный Limiter 5\.1\.0/.test(await page.locator('body').innerText()));
  await noHorizontalOverflow(); await capture('limiter-desktop', checkExpandedLimiterEvent);
  await page.getByRole('button', { name: 'Игнорировать 6 часов', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Подтвердить', exact: true }).click();
  await visible(page.getByText(/Действие выполнено:/));
  const ignore = calls.find(call => call.pathname === `/api/limiter/users/${userId}/actions`);
  assert.equal(ignore.body.action, 'ignore_temp');
  assert.equal(ignore.body.minutes, 360);
  assert.match(ignore.body.requestId, /^[a-f\d-]{36}$/i);
  await page.locator('a[href="/dashboard/tools/limiter/settings"]').click();
  await visible(page.getByRole('heading', { name: 'Настройки Limiter', exact: true }));
  await visible(page.getByRole('combobox', { name: 'Режим', exact: true }));
  await capture('limiter-settings-desktop');
  await page.getByRole('tab', { name: 'Уведомления', exact: true }).click();
  await visible(page.getByRole('textbox', { name: 'ID топика', exact: true }));
  assert.equal(await page.getByRole('heading', { name: 'Исходящие вебхуки Limiter', exact: true }).count(), 0);
  await page.getByRole('textbox', { name: 'ID топика', exact: true }).fill('123');
  await page.getByRole('button', { name: 'Сохранить подключения', exact: true }).click();
  assert(calls.some(call => call.pathname === '/api/limiter/credentials' && call.method === 'PUT' && call.body.telegramThreadId === '123'));
  const duplication = page.getByRole('switch', { name: /^Дублировать события в Telegram/ });
  await visible(duplication);
  assert.equal(await duplication.isChecked(), true);
  await duplication.uncheck();
  await page.getByRole('button', { name: 'Сохранить настройки', exact: true }).click();
  await visible(page.getByText('Настройки сохранены. Проверка применит изменения автоматически.', { exact: true }));
  assert(calls.some(call => call.pathname === '/api/limiter/settings' && call.method === 'PUT' && call.body.telegramNotifications === false));
  assert(!calls.some(call => call.pathname === '/api/limiter/credentials' && call.method === 'DELETE'), 'Turning off duplication must preserve credentials');
  await capture('limiter-telegram-duplication');
  });

  await scenario('limiter-auto', async () => {
    await page.goto(origin + '/dashboard/tools/limiter/settings');
    const mode = page.getByRole('combobox', { name: 'Режим', exact: true });
    await mode.click();
    await page.getByRole('option', { name: /^Автоматический/ }).click();
    await visible(page.getByText(/отключит подписку на 1440 мин/));
    await page.getByRole('button', { name: 'Сохранить настройки', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Включить', exact: true }).click();
    await visible(page.getByText(/^Настройки сохранены/));
    assert(calls.some(call => call.pathname === '/api/limiter/settings' && call.method === 'PUT' &&
      call.body.mode === 'auto' && call.body.enabled && call.body.autoRestoreMinutes === 1440));
    await page.reload();
    await visible(page.getByText(/отключит подписку на 1440 мин/));
    assert.match(await mode.inputValue(), /^Автоматический/);
  });

  await scenario('automations', async () => {
  await page.goto(origin + '/dashboard/management/automations');
  await visible(page.getByRole('heading', { name: 'Автоматизации', exact: true }));
  await visible(page.getByText('Резервный IP домена', { exact: true }));
  await noHorizontalOverflow(); await capture('automations-desktop');
  await page.getByRole('button', { name: 'Создать правило', exact: true }).click();
  await page.getByLabel(/^Название(?:\s*\*)?$/).fill('Проверка нового сценария');
  await page.getByRole('combobox', { name: 'Когда запускать', exact: true }).click();
  await page.getByRole('option', { name: 'Вручную', exact: true }).click();
  await page.getByRole('combobox', { name: 'Ноды (если нужны для действий)', exact: true }).click();
  await page.getByRole('option', { name: /Финляндия-2 · 198\.51\.100\.20/ }).click();
  await page.getByRole('button', { name: 'К действиям', exact: true }).click();
  await page.getByRole('combobox', { name: 'Добавить действие', exact: true }).click();
  await page.getByRole('option', { name: 'Скрыть хосты', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить', exact: true }).click();
  await page.getByRole('combobox', { name: 'Хосты', exact: true }).click();
  await page.getByRole('option', { name: 'Финляндия', exact: true }).click();
  await page.getByRole('heading', { name: 'Что выполнить', exact: true }).click();
  const actionsBeforePreview = calls.filter(call => call.pathname.endsWith('/run') || call.pathname.endsWith('/records/replace-ip')).length;
  await page.getByRole('button', { name: 'Проверить сценарий', exact: true }).click();
  await visible(page.getByRole('dialog').getByRole('button', { name: 'Создать правило', exact: true }));
  await visible(page.getByRole('dialog').getByText('Готов к запуску', {exact:true}));
  await capture('automation-builder-preview', undefined, false);
  assert.equal(calls.filter(call => call.pathname.endsWith('/run') || call.pathname.endsWith('/records/replace-ip')).length, actionsBeforePreview);
  await page.getByRole('dialog').getByRole('button', { name: 'Создать правило', exact: true }).click();
  await visible(page.getByText('Правило создано', { exact: true }));
  const created = calls.find(call => call.pathname === '/api/node-automations' && call.method === 'POST');
  assert.equal(created.body.trigger_type, 'manual');
  assert.deepEqual(created.body.actions, [{ type: 'hide_hosts', hosts: [hostId] }]);
  await page.getByRole('button', { name: 'Запустить', exact: true }).first().click();
  await visible(page.getByRole('dialog', { name: 'Запустить правило сейчас?' }));
  await page.getByRole('button', { name: 'Выполнить действия', exact: true }).click();
  await visible(page.getByText('Выполнение запущено. Результаты действий появятся в журнале.', { exact: true }));
  assert(calls.some(call => call.pathname === `/api/node-automations/${ruleId}/run` && call.body.confirmed === true));
  await capture('automation-execution-history');
  });

  for (const [layout, width] of [['desktop', 1440], ['mobile', 390]]) {
    await scenario('automation-ipv4-' + layout, async () => {
      const startCount = rules.length, executionCount = executions.length;
      const path = '/api/node-automations';
      const name = 'Смена IPv4 по результату DPI';
      try {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(origin + '/dashboard/management/automations');
        await page.getByRole('button', { name: /^Резерв IPv4 с повторной проверкой DPI/ }).click();
        const editor = page.getByRole('dialog');
        await editor.getByLabel(/^Название/).fill(name);
        assert.equal(await editor.getByRole('combobox', { name: 'Когда запускать' }).inputValue(), 'Активный IPv4 недоступен');
        await editor.getByRole('combobox', { name: /^Ноды/ }).click();
        await page.getByRole('option', { name: /Финляндия-2/ }).click();
        await editor.getByRole('button', { name: 'К действиям' }).click();
        await editor.getByRole('combobox', { name: 'Хосты', exact: true }).click();
        await page.getByRole('option', { name: 'Финляндия', exact: true }).click();
        await editor.getByRole('heading', { name: 'Что выполнить' }).click();
        await visible(editor.getByText(/Лимит на весь запуск — 1.5 USD/));
        const dns = editor.getByRole('switch', { name: /Обновлять DNS/ });
        assert(!await dns.isChecked());
        await dns.click();
        const max = editor.getByLabel('Максимум смен IPv4 за запуск');
        const wait = editor.getByLabel('Пауза перед проверкой, минут');
        await max.fill('4');
        await wait.fill('8');
        await wait.blur();
        await wait.evaluate(el => el.scrollIntoView({block:'center'}));
        assert(await editor.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        await capture('automation-ipv4-' + layout, undefined, false);
        automationFailure = path + '/preview';
        await editor.getByRole('button', {name:'Проверить сценарий'}).click();
        await visible(editor.getByRole('alert').filter({ hasText: 'Пул адресов изменился' }));
        const save = editor.getByRole('button', {name:'Создать правило'});
        assert(await save.isDisabled());
        await editor.getByRole('button', {name:'Повторить проверку'}).click();
        await visible(editor.getByText('Готов к запуску', {exact:true}));
        automationFailure = path;
        await save.click();
        await visible(editor.getByRole('alert').filter({hasText:'Повторите проверку'}));
        assert.equal(rules.length, startCount);
        await save.click();
        await editor.waitFor({state:'hidden'});
        assert.equal(rules.length, startCount + 1);
        const added = rules.at(-1);
        assert.equal(added.name, name);
        assert.equal(added.trigger_type, 'ip_unavailable');
        assert.equal(added.enabled, false);
        assert.equal(added.node_uuid, nodeId);
        assert.deepEqual(added.actions[0].hosts, [hostId]);
        assert.equal(added.actions[0].gate.minUnavailableRegions, 2);
        assert.deepEqual(added.actions[1], { type:'rotate_ip', when:'dpi_unavailable', updateCloudflare:true, rolling:{maxAttempts:4,waitMinutes:8} });
        await page.getByRole('button', { name: 'Редактировать ' + name }).click();
        await editor.getByRole('button', { name: 'К действиям' }).click();
        assert.equal(await max.inputValue(), '4');
        assert.equal(await wait.inputValue(), '8');
        assert(await dns.isChecked());
        await wait.fill('15');
        await editor.getByRole('button', { name: 'Проверить сценарий' }).click();
        await editor.getByRole('button', { name: 'Сохранить изменения' }).click();
        await editor.waitFor({state:'hidden'});
        const edit = calls.findLast(c => c.method === 'PUT' && c.pathname === path + '/' + added.id);
        assert.equal(edit.body.actions[1].rolling.waitMinutes, 15);
        assert(!('node_uuids' in edit.body));
        assert.equal(rules.length, startCount + 1);
        executions.push({ id: 'check-2', rule_id:added.id, name, source:'automatic', status:'waiting_dpi', started_at:now,
          details:[{type:'dpi_check',success:true,status:'completed',costUsd:0.1,attempt:1,message:'Проверка завершена',outcome:'unavailable'},
            {type:'rotate_ip',success:true,status:'completed',attempt:1,message:'Выбран резервный адрес'},
            {type:'dpi_check',success:false,status:'pending',attempt:2,nextCheckAt:now,message:'Ожидание повторной проверки нового IP'}] });
        await page.getByRole('tab', {name:'Журнал запусков'}).click();
        await page.getByRole('button', {name:'Обновить журнал'}).click();
        await page.getByRole('button', { name: new RegExp(name) }).click();
        await visible(page.getByText('Стоимость DPI — 0.1 USD'));
        await visible(page.getByText('Попытка 2'));
        await visible(page.getByText('Пауза перед проверкой'));
        await visible(page.getByText(/Повторная проверка —/));
        await page.evaluate(() => window.scrollTo({top:0,behavior:'instant'}));
        await noHorizontalOverflow();
        await capture('automation-ipv4-history-' + layout);
      } finally {
        automationFailure = '';
        rules.splice(startCount);
        executions.splice(executionCount);
        await page.setViewportSize({width:1440,height:900});
      }
    });
  }

  await scenario('automation-multiple-nodes', async () => {
    const startCount = rules.length;
    try {
      await page.goto(origin + '/dashboard/management/automations');
      await page.getByRole('button', { name: 'Создать правило', exact: true }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel(/^Название/).fill('Показать хосты при восстановлении');
      await dialog.getByRole('combobox', { name: 'Когда запускать' }).click();
      await page.getByRole('option', { name: 'Подключение восстановлено' }).click();
      await dialog.getByLabel('Пауза между запусками, минут').fill('12');
      await dialog.getByRole('combobox', { name: /^Ноды/ }).click();
      await page.getByRole('option', { name: /Финляндия-2/ }).click();
      await page.getByRole('option', { name: /Тестовая нода/ }).click();
      await dialog.getByRole('button', { name: 'К действиям' }).click();
      await dialog.getByRole('combobox', { name: 'Добавить действие' }).click();
      await page.getByRole('option', { name: 'Показать хосты' }).click();
      await dialog.getByRole('button', { name: 'Добавить', exact: true }).click();
      await dialog.getByRole('combobox', { name: 'Хосты', exact: true }).click();
      await page.getByRole('option', { name: /Финляндия · Финляндия-2/ }).click();
      await page.getByRole('option', { name: /Германия · Тестовая нода/ }).click();
      await dialog.getByRole('heading', { name: 'Что выполнить' }).click();
      await dialog.getByRole('button', { name: 'Проверить сценарий' }).click();
      await dialog.getByRole('button', { name: 'Создать правило' }).click();
      await visible(page.getByText('Создано правил — 2'));
      const payload = calls.findLast(c => c.method === 'POST' && c.pathname === '/api/node-automations').body;
      assert.equal(payload.trigger_type, 'node_recovered');
      assert.equal(payload.cooldown_minutes, 12);
      assert.deepEqual(payload.node_uuids, [nodeId, secondNodeUuid]);
      assert.deepEqual(payload.actions, [{ type: 'show_hosts', hosts: automationHosts.map(h => h.uuid) }]);
      assert.deepEqual(rules.slice(startCount).map(rule => rule.actions[0].hosts), automationHosts.map(h => [h.uuid]));
    } finally { rules.splice(startCount); }
  });

  await scenario('panel-events', async () => {
    await page.goto(origin + '/dashboard/management/ssl-certificates');
    await visible(page.getByRole('button',{name:'События, непрочитанных: 2'}));
    await page.getByRole('button',{name:'События, непрочитанных: 2'}).click();
    await visible(page.getByRole('heading',{name:'События',exact:true}));
    await visible(page.getByText('Истекает SSL-сертификат',{exact:true}));
    assert.equal(await page.getByText('Финляндия-2',{exact:true}).count(),0,'Node name should appear only in its flag/IP line');
    await visible(page.getByText(/198\.51\.100\.20/).first());
    await visible(page.getByRole('button',{name:'События, непрочитанных: 0'}));
    assert(calls.some(call=>call.pathname==='/api/panel-events/read' && call.body.through==='2'));
    await capture('events-desktop'); await noHorizontalOverflow();
    await page.getByRole('combobox',{name:'Тип события',exact:true}).click();
    await page.getByRole('option',{name:'Загрузка ЦП',exact:true}).click();
    await visible(page.getByText('Нет событий по выбранным фильтрам'));
  });
  await scenario('ssl-certificates', async () => {
    await page.goto(origin + '/dashboard/management/ssl-certificates');
    await page.getByRole('button',{name:'Добавить сертификат',exact:true}).click();
    await page.getByLabel('Название сертификата').fill('Edge TLS');
    await page.getByRole('textbox',{name:/^Домен/}).fill('https://vpn.example.com/path');
    await page.getByRole('combobox',{name:/Ноды с этим сертификатом/}).click();
    await page.getByRole('option',{name:/Финляндия-2/}).click();
    await page.getByRole('heading',{name:'Добавить SSL-сертификат'}).click();
    await page.getByLabel('Дата окончания действия').click();
    await page.locator('button.mantine-DatePickerInput-day').last().click();
    await capture('ssl-certificate-editor');
    await page.getByRole('button',{name:'Сохранить',exact:true}).click();
    await visible(page.getByRole('cell',{name:'Edge TLS vpn.example.com'}));
    assert.deepEqual(certificates[0].reminderDays,[3,2,1]);
    assert.equal(certificates[0].domain,'vpn.example.com');
    assert.deepEqual(certificates[0].nodeUuids,[panelFixtures.node.uuid]);
    await capture('ssl-certificates-desktop'); await noHorizontalOverflow();
    await page.getByRole('button',{name:'Редактировать Edge TLS'}).click();
    await page.getByLabel('Дата окончания действия').click();
    await page.locator('button.mantine-DatePickerInput-day').nth(28).click();
    await page.getByRole('button',{name:'Сохранить',exact:true}).click();
    assert(calls.some(call=>call.method==='PUT'&&call.pathname==='/api/ssl-certificates/cert-1'));
  });
  await scenario('notification-preferences', async () => {
    await page.goto(origin + '/dashboard/management/settings');
    await visible(page.getByText('События сохраняются в журнале.',{exact:false}));
    await page.getByRole('switch',{name:'Уведомления в браузере'}).click();
    await visible(page.getByText('Уведомления включены',{exact:true}));
    assert.equal(await page.evaluate(()=>window.permissionRequests),1);
    await page.getByRole('button',{name:/Типы уведомлений ·/}).click();
    await page.getByRole('checkbox',{name:'Оплата ноды',exact:true}).uncheck();
    assert.ok(await page.getByRole('checkbox',{name:'Переход на резервный IPv6',exact:true}).isChecked());
    await page.getByRole('checkbox',{name:'Возврат на основной адрес',exact:true}).uncheck();
    await page.getByTestId('notification-settings-card').getByRole('button',{name:'Сохранить',exact:true}).click();
    await visible(page.getByText('Настройки сохранены',{exact:true}));
    assert.equal(panelPreferences.eventTypes.includes('billing.reminder'),false);
    assert.equal(panelPreferences.eventTypes.includes('node.ipv6_failover'),true);
    assert.equal(panelPreferences.eventTypes.includes('node.ipv6_restored'),false);
    await capture('notification-settings-desktop');
    await page.reload();
    await page.getByRole('button',{name:/Типы уведомлений ·/}).click();
    await visible(page.getByRole('checkbox',{name:'Оплата ноды',exact:true}));
    assert.equal(await page.getByRole('checkbox',{name:'Оплата ноды',exact:true}).isChecked(),false);
    assert.equal(await page.getByRole('checkbox',{name:'Возврат на основной адрес',exact:true}).isChecked(),false);
  });
  await scenario('documentation-webhook-fields', async () => {
    await page.goto(origin + '/dashboard/documentation');
    await page.getByRole('tab', { name: 'Вебхуки' }).click();
    await page.getByText('torrent_blocker.report', { exact: true }).click();
    const details = await page.locator('.mantine-Accordion-item').filter({ hasText: 'torrent_blocker.report' }).first().locator('.mantine-Accordion-panel').innerText();
    assert.match(details, /deviceIdentification/);
    assert.match(details, /candidateCount/);
    assert.match(details, /device/);
    await page.getByText('node.ipv6_failover', { exact: true }).click();
    const ipv6Details = await page.locator('.mantine-Accordion-item').filter({ hasText: 'node.ipv6_failover' }).first().locator('.mantine-Accordion-panel').innerText();
    assert.match(ipv6Details, /isUsingBackupIpv6/);
    assert.doesNotMatch(ipv6Details, /proxyUrl/);
    await page.getByText('node_quota.exhausted',{exact:true}).click();
    const groupDetails=await page.locator('.mantine-Accordion-item').filter({hasText:'node_quota.exhausted'}).first().locator('.mantine-Accordion-panel').innerText();
    assert.match(groupDetails,/nodeUuids/);
    assert.match(groupDetails,/group/);
    await page.getByRole('tab', { name: 'API-запросы' }).click();
    await page.getByText('Создать пользователя, при необходимости с группами лимитов нод',{exact:true}).click();
    await visible(page.getByText('nodeQuotaGroups',{exact:false}).first());
    await visible(page.getByText('inboundUuid',{exact:false}).first());
    await page.getByRole('button', { name: 'Лимиты нод', exact: true }).click();
    await visible(page.getByText('/api/users/:userUuid/node-quotas/groups', { exact: true }).first());
    await page.getByText('/api/node-quotas/templates/assignments',{exact:true}).click();
    await visible(page.getByText(/Параметр search ищет/));
    await visible(page.getByText('remainingBytes',{exact:false}).first());
    await page.getByText('/api/node-quotas/templates/:templateUuid/changes/preview',{exact:true}).click();
    const changeDocs=page.locator('.mantine-Accordion-item').filter({hasText:'/api/node-quotas/templates/:templateUuid/changes/preview'});
    await visible(changeDocs.getByText(/Поле queuedCount показывает/));
    await visible(changeDocs.getByText('addedTargets',{exact:false}).first());
    await noHorizontalOverflow();
  });
  await scenario('host-remark-variables', async () => {
    await page.goto(origin+'/dashboard/management/hosts');
    await page.getByRole('button',{name:'Создать новый хост'}).click();
    await visible(page.getByRole('dialog'));
    const remark=page.getByRole('textbox',{name:/Примечание/});
    const oldRemark='🇺🇸 США {{LOCATION_TRAFFIC_USED}}/{{LOCATION_TRAFFIC_LIMIT}}';
    await remark.fill(oldRemark);
    await remark.blur();
    assert.equal(await remark.inputValue(),oldRemark);
    assert.notEqual(await remark.getAttribute('aria-invalid'),'true');
    await page.getByRole('button',{name:'Варианты переменных'}).click();
    await visible(page.getByText('{{N_USED}}',{exact:true}));
    await visible(page.getByText('{{N_LIMIT}}',{exact:true}));
    assert.equal(await page.getByText('{{LOCATION_TRAFFIC_LIMIT}}',{exact:true}).count(),0);
    await visible(page.getByText('{{USERNAME}}',{exact:true}));
    await capture('host-remark-variables');
  });
  await scenario('create-user-node-quotas', async () => {
    await page.goto(origin+'/dashboard/management/users');
    await page.getByRole('button',{name:/Создать польз\.|New user/i}).click();
    const dialog=page.getByRole('dialog');
    await visible(dialog.getByTestId('create-node-quotas'));
    await dialog.getByTestId('create-node-quotas').getByRole('button',{name:'+ Группа'}).click();
    await dialog.getByRole('textbox',{name:'Название группы'}).fill('США');
    await dialog.getByRole('combobox',{name:'Ноды группы'}).click();
    await page.getByRole('option',{name:/Финляндия-2/}).click();
    await dialog.getByRole('textbox',{name:'Общий лимит'}).fill('10');
    await dialog.getByRole('textbox',{name:/Имя пользователя|Username/}).fill('quota_user');
    await capture('create-user-node-quotas');
    await dialog.getByRole('button',{name:'Создать',exact:true}).click();
    const request=calls.findLast(call=>call.pathname==='/api/users'&&call.method==='POST');
    assert(request,'User creation request was not sent');
    assert.deepEqual(request.body.nodeQuotaGroups,[{name:'США',nodeUuids:[panelFixtures.node.uuid],limitBytes:'10737418240'}]);
  });
  await scenario('user-editor-tiles', async () => {
    await page.goto(origin + '/dashboard/management/users');
    await page.getByText('test_user',{exact:true}).click();
    await visible(page.getByRole('dialog'));
    await visible(page.getByText('Группы лимитов нод',{exact:true}));
    await visible(page.getByText('4,22 МиБ / 10 ГиБ',{exact:true}));
    const trafficCard=page.getByTestId('traffic-limits-card');
    assert.equal(await trafficCard.getByTestId('node-quotas').count(),1);
    const groupCard=trafficCard.getByTestId('node-quota-group').filter({hasText:'Финляндия'});
    await groupCard.getByRole('button',{name:'Изменить',exact:true}).click();
    await page.getByRole('textbox',{name:'Лимит группы'}).fill('9');
    await capture('node-quota-edit');
    await page.getByRole('button',{name:'Сохранить группу'}).click();
    await visible(page.getByText('4,22 МиБ / 9 ГиБ',{exact:true}));
    await groupCard.getByRole('button',{name:'Изменить',exact:true}).click();
    assert.equal(await page.getByRole('textbox',{name:'Лимит группы'}).inputValue(),'9');
    await page.getByRole('button',{name:'Отмена',exact:true}).click();
    const grid=page.locator('.mantine-Modal-body > div > .mantine-SimpleGrid-root');
    assert.equal(await grid.count(),1);
    assert.equal(await grid.evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length),2);
    await capture('user-editor-desktop');
    await page.keyboard.press('Escape');
    await page.setViewportSize({width:390,height:844});
    await page.reload();
    const mobileGuide = page.getByRole('button', { name: 'Все равно продолжить', exact: true });
    await visible(mobileGuide); await mobileGuide.click();
    await page.getByText('test_user',{exact:true}).click();
    await visible(page.getByRole('dialog'));
    await visible(page.getByText('Группы лимитов нод',{exact:true}));
    assert.equal(await page.getByTestId('traffic-limits-card').getByTestId('node-quotas').count(),1);
    assert.equal(await page.locator('.mantine-Modal-body > div > .mantine-SimpleGrid-root').count(),0);
    await page.getByTestId('node-quotas').scrollIntoViewIfNeeded();
    await noHorizontalOverflow(); await capture('user-editor-mobile');
    await page.keyboard.press('Escape');
  });
  await scenario('user-shared-node-quota', async () => {
    await page.setViewportSize({width:1440,height:1100});
    includeSecondNode=true;
    includeThirdNode=true;
    try {
      await page.goto(origin+'/dashboard/management/users');
      await page.getByText('test_user',{exact:true}).click();
      await visible(page.getByRole('dialog'));
      await visible(page.getByTestId('node-quota-group').getByText('Финляндия',{exact:true}));
      assert.equal(await page.getByTestId('node-quota-group').count(),1);
      await page.getByRole('button',{name:'+ Группа'}).click();
      await page.getByRole('textbox',{name:'Название группы'}).fill('Общий пул');
      const selector=page.getByRole('combobox',{name:'Ноды группы'});
      await selector.click();
      await page.getByRole('option',{name:/Тестовая нода/}).click();
      await selector.click();
      await page.getByRole('option',{name:/Резервная нода/}).click();
      await page.getByRole('textbox',{name:'Лимит группы'}).fill('12');
      await page.getByRole('button',{name:'Сохранить группу'}).click();
      await visible(page.getByTestId('node-quota-group').getByText('Общий пул'));
      assert.equal(await page.getByTestId('node-quota-group').count(),2);
      assert.equal(await page.getByTestId('node-quota').count(),0);
      const created=calls.findLast(call=>call.method==='POST'&&call.pathname.endsWith('/node-quotas/groups'));
      assert(!('inboundUuid' in created.body));
      assert.deepEqual(new Set(created.body.nodeUuids),new Set([secondNodeUuid,thirdNodeUuid]));
      assert.equal(created.body.limitBytes,'12884901888');
      const shared=page.getByTestId('node-quota-group').filter({hasText:'Общий пул'});
      await shared.getByRole('button',{name:'Изменить'}).click();
      await page.getByRole('textbox',{name:'Лимит группы'}).fill('14');
      await page.getByRole('button',{name:'Сохранить группу'}).click();
      await visible(shared.getByText('0 Б / 14 ГиБ'));
      assert.equal(await page.getByTestId('node-quota-group').count(),2);
      await capture('user-shared-node-quota');
    } finally {includeSecondNode=false;includeThirdNode=false;nodeQuotaGroups=[{...initialGroup,limit_bytes:'9663676416'}];}
  });
  await scenario('user-inbound-quota', async () => {
    await page.setViewportSize({width:1440,height:1100});
    const previousGroups = nodeQuotaGroups;
    nodeQuotaGroups = [{...initialGroup}];
    inboundQuotaMode = true;
    try {
      const users = origin+'/dashboard/management/users';
      const scoped = {name:'Только VLESS',inboundUuid:topologyInboundId,
        nodeUuids:[panelFixtures.node.uuid,secondNodeUuid],limitBytes:'5368709120'};
      const chooseInbound = async editor => {
        await editor.getByRole('combobox',{name:'Инбаунд'}).last().click();
        await page.getByRole('option',{name:/VLESS.*Основной профиль/}).click();
      };
      const fillScoped = async (editor, limitLabel) => {
        await editor.getByRole('textbox',{name:'Название группы'}).last().fill(scoped.name);
        const nodes = editor.getByRole('combobox',{name:'Ноды группы'}).last();
        await nodes.click();
        await page.getByRole('option',{name:/Резервная нода/}).click();
        await nodes.blur();
        await page.getByRole('option',{name:/Резервная нода/}).waitFor({state:'hidden'});
        await chooseInbound(editor);
        await nodes.click();
        const first = page.getByRole('option',{name:/Финляндия-2/});
        await visible(first);
        assert.equal(await page.getByRole('option',{name:/Резервная нода/}).count(),0);
        await first.click();
        await nodes.click();
        await page.getByRole('option',{name:/Тестовая нода/}).click();
        await editor.getByRole('textbox',{name:limitLabel}).last().fill('5');
      };

      await page.goto(users);
      await page.getByRole('button',{name:/Создать польз\.|New user/i}).click();
      const dialog=page.getByRole('dialog');
      const drafts=dialog.getByTestId('create-node-quotas');
      const add=drafts.getByRole('button',{name:'+ Группа'});
      await add.click();
      await drafts.getByRole('textbox',{name:'Название группы'}).fill('Общий');
      await drafts.getByRole('combobox',{name:'Ноды группы'}).click();
      await page.getByRole('option',{name:/Финляндия-2/}).click();
      await drafts.getByRole('textbox',{name:'Общий лимит'}).fill('10');
      await page.getByRole('option',{name:/Финляндия-2/}).waitFor({state:'hidden'});
      await add.click();
      await fillScoped(drafts,'Общий лимит');
      await dialog.getByRole('textbox',{name:/Имя пользователя|Username/}).fill('inbound_user');
      const [createdUser]=await Promise.all([
        page.waitForResponse(r=>r.request().method()==='POST'&&/^\/api\/users\/?$/.test(new URL(r.url()).pathname)),
        dialog.getByRole('button',{name:'Создать',exact:true}).click()
      ]);
      assert.deepEqual(createdUser.request().postDataJSON().nodeQuotaGroups,[
        {name:'Общий',nodeUuids:[panelFixtures.node.uuid],limitBytes:'10737418240'},scoped
      ]);

      await page.goto(users);
      await page.getByText('test_user',{exact:true}).click();
      const editor=page.getByTestId('node-quotas');
      await visible(editor.getByText('Все инбаунды',{exact:true}));
      await editor.getByRole('button',{name:'+ Группа'}).click();
      await fillScoped(editor,'Лимит группы');
      await editor.getByRole('button',{name:'Сохранить группу'}).click();
      const group=editor.getByTestId('node-quota-group').filter({hasText:scoped.name});
      await visible(group.getByText(/VLESS.*Основной профиль/));
      assert.deepEqual(calls.findLast(c=>c.method==='POST'&&c.pathname.endsWith('/node-quotas/groups')).body,scoped);
      await group.getByRole('button',{name:'Изменить'}).click();
      assert.equal(await editor.getByRole('combobox',{name:'Инбаунд'}).count(),0);
      await editor.getByRole('textbox',{name:'Лимит группы'}).fill('6');
      await editor.getByRole('button',{name:'Сохранить группу'}).click();
      await visible(group.getByText('0 Б / 6 ГиБ'));
      const updated=calls.findLast(c=>c.method==='PUT'&&c.pathname.endsWith('/groups/'+createdGroupId));
      assert.deepEqual(updated.body,{name:scoped.name,nodeUuids:scoped.nodeUuids,limitBytes:'6442450944'});
      await editor.getByRole('button',{name:'+ Группа'}).click();
      await chooseInbound(editor);
      await editor.getByRole('combobox',{name:'Ноды группы'}).click();
      await visible(page.getByText('Нет доступных нод',{exact:true}));
    } finally {inboundQuotaMode=false;nodeQuotaGroups=previousGroups;}
  });
  await scenario('inbound-quota-templates', async () => {
    await page.setViewportSize({width:1440,height:1100});
    const previousGroups = nodeQuotaGroups;
    nodeQuotaGroups = [{...initialGroup}];
    inboundQuotaMode = true;
    const name='Европа плюс';
    const targets=[
      {nodeUuid:panelFixtures.node.uuid,inboundUuid:topologyInboundId},
      {nodeUuid:thirdNodeUuid,inboundUuid:sameTagInbound.uuid}
    ];
    const users = origin+'/dashboard/management/users';
    try {
      await page.goto(origin+'/dashboard/management/quotas');
      await page.getByRole('button',{name:'Создать шаблон'}).click();
      const dialog=page.getByRole('dialog');
      await dialog.getByRole('textbox',{name:'Название шаблона'}).fill(name);
      const pairs=dialog.getByRole('combobox',{name:'Ноды и инбаунды'});
      for (const label of [/Финляндия-2/,/Резервная нода/]) {
        await pairs.click();
        await page.getByRole('option',{name:label}).click();
      }
      await pairs.blur();
      await dialog.getByRole('button',{name:'Сохранить шаблон'}).click();
      const card=page.getByTestId('quota-template');
      await visible(card.getByText(name,{exact:true}));
      const saved=calls.findLast(c=>c.method==='POST'&&c.pathname==='/api/node-quotas/templates');
      assert.deepEqual(saved.body,{name,targets});
      const preview=card.getByRole('button',{name:'Проверить перенос'});
      await preview.click();
      await visible(dialog.getByText('Подходящих групп — 503'));
      await visible(dialog.getByText('Будет перенесено сейчас — 500'));
      await visible(dialog.getByText(/пропущены из-за конфликтов — 1/));
      await dialog.getByRole('button',{name:'Отмена'}).click();
      assert(!calls.some(c=>c.pathname.endsWith('/'+quotaTemplateId+'/migrate')));
      await preview.click();
      await capture('quota-template-preview');
      await dialog.getByRole('button',{name:'Подтвердить перенос'}).click();
      await visible(page.getByText(/Перенесено групп — 500/));
      assert.deepEqual(calls.findLast(c=>c.pathname.endsWith('/'+quotaTemplateId+'/migrate')).body,{previewToken:quotaPreviewToken});
      await visible(card.getByText(/Назначений — 500/));
      assert(await card.getByRole('button',{name:'Удалить'}).isDisabled());
      await page.getByRole('button',{name:'Проверить следующую часть'}).click();
      await visible(dialog.getByText('Будет перенесено сейчас — 3'));
      await dialog.getByRole('button',{name:'Отмена'}).click();
      assert.equal(calls.filter(c=>c.pathname.endsWith('/'+quotaTemplateId+'/migrate')).length,1);

      const assign=async (editor,limitLabel) => {
        await editor.getByRole('button',{name:'+ Группа'}).click();
        await editor.getByRole('combobox',{name:'Шаблон квоты'}).click();
        await page.getByRole('option',{name,exact:true}).click();
        assert.equal(await editor.getByRole('combobox',{name:'Ноды группы'}).count(),0);
        await editor.getByRole('textbox',{name:limitLabel}).fill('7');
      };
      const expected={templateUuid:quotaTemplateId,limitBytes:'7516192768'};
      await page.goto(users);
      await page.getByRole('button',{name:/Создать польз\.|New user/i}).click();
      await assign(page.getByTestId('create-node-quotas'),'Общий лимит');
      await dialog.getByRole('textbox',{name:/Имя пользователя|Username/}).fill('template_user');
      const [createdUser]=await Promise.all([
        page.waitForResponse(r=>r.request().method()==='POST'&&/^\/api\/users\/?$/.test(new URL(r.url()).pathname)),
        dialog.getByRole('button',{name:'Создать',exact:true}).click()
      ]);
      assert.deepEqual(createdUser.request().postDataJSON().nodeQuotaGroups,[expected]);
      await page.goto(users);
      await page.getByText('test_user',{exact:true}).click();
      const editor=page.getByTestId('node-quotas');
      await assign(editor,'Лимит группы');
      await editor.getByRole('button',{name:'Сохранить группу'}).click();
      const group=editor.getByTestId('node-quota-group').filter({hasText:name});
      await visible(group.getByText('0 Б / 7 ГиБ'));
      assert.deepEqual(calls.findLast(c=>c.method==='POST'&&c.pathname.endsWith('/node-quotas/groups')).body,expected);
      await group.getByRole('button',{name:'Изменить'}).click();
      assert.equal(await editor.getByRole('combobox',{name:'Шаблон квоты'}).count(),0);
      await editor.getByRole('textbox',{name:'Лимит группы'}).fill('8');
      await editor.getByRole('button',{name:'Сохранить группу'}).click();
      await visible(group.getByText('0 Б / 8 ГиБ'));
      const updated=calls.findLast(c=>c.method==='PUT'&&c.pathname.endsWith('/groups/'+createdGroupId));
      assert.deepEqual(updated.body,{...expected,limitBytes:'8589934592'});
    } finally {inboundQuotaMode=false;quotaTemplates=[];nodeQuotaGroups=previousGroups;}
  });
  await scenario('inbound-quota-template-edit', async () => {
    const oldGroups = nodeQuotaGroups;
    const first = {nodeUuid:panelFixtures.node.uuid,inboundUuid:topologyInboundId};
    const unavailable = {nodeUuid:thirdNodeUuid,inboundUuid:topologyInboundId};
    const second = {nodeUuid:secondNodeUuid,inboundUuid:topologyInboundId};
    const targets = [first,unavailable];
    const path = '/api/node-quotas/templates/'+quotaTemplateId;
    const name = 'Обновлённый пакет';
    const draft = {name,targets:[first,second]};
    const updates = () => calls.filter(c=>c.method==='PUT'&&c.pathname===path);
    inboundQuotaMode = true;
    changePreviewVersion = 0;
    quotaTemplates = [{id:quotaTemplateId,name:'Пакет',assignedCount:3,targets}];
    nodeQuotaGroups = [{...initialGroup,template_uuid:quotaTemplateId,targets,node_uuids:[first.nodeUuid,unavailable.nodeUuid]}];
    try {
      await page.goto(origin+'/dashboard/management/quotas');
      const card=page.getByTestId('quota-template');
      const dialog=page.getByRole('dialog');
      const edit=card.getByRole('button',{name:'Редактировать'});
      const input=dialog.getByRole('textbox',{name:'Название шаблона'});
      await edit.click();
      await input.fill('Старое название');
      await dialog.getByRole('button',{name:'Сохранить шаблон'}).click();
      await visible(card.getByText('Старое название'));
      assert.equal(changePreviewVersion,0);
      assert.deepEqual(updates().at(-1).body,{name:'Старое название'});
      await edit.click();
      await visible(dialog.getByText(/Недоступных пар — 1/));
      await input.fill(name);
      await capture('quota-edit-form');
      await dialog.getByRole('button',{name:'Убрать недоступные'}).click();
      const selector=dialog.getByRole('combobox',{name:'Ноды и инбаунды'});
      await selector.click();
      await page.getByRole('option',{name:/Тестовая нода/}).click();
      await selector.blur();
      await dialog.getByRole('button',{name:'Проверить изменения'}).click();
      const confirm=dialog.getByRole('button',{name:'Подтвердить изменения'});
      const refresh=dialog.getByRole('button',{name:'Обновить просмотр'});
      await visible(dialog.getByText('Конфликтов — 1'));
      await visible(dialog.getByText('К добавлению — 1'));
      await visible(dialog.getByText('К удалению — 1'));
      assert.deepEqual(calls.findLast(c=>c.pathname===path+'/changes/preview').body,draft);
      await visible(dialog.getByText(/Тестовая нода/));
      await visible(dialog.getByText(/Резервная нода/));
      await visible(dialog.getByText(/расход и остаток/));
      assert.equal(await confirm.count(),0);
      assert.equal(updates().length,1);
      await capture('quota-edit-conflict');
      await refresh.click();
      await visible(dialog.getByText('Конфликтов — 0'));
      await visible(dialog.getByText('Заблокировано — 1'));
      await visible(dialog.getByText('Назначений — 3'));
      await confirm.click();
      await visible(dialog.getByText(/Просмотр устарел/));
      assert.deepEqual(updates().at(-1).body,{...draft,previewToken:'2'.repeat(64)});
      assert.equal(await confirm.count(),0);
      await refresh.click();
      await visible(confirm);
      await capture('quota-edit-preview');
      await confirm.click();
      await visible(page.getByText(/В очереди синхронизации — 3/));
      assert.deepEqual(updates().at(-1).body,{...draft,previewToken:'3'.repeat(64)});
      await visible(card.getByText(name,{exact:true}));
      await visible(card.getByText(/Тестовая нода/));
      assert.equal(await card.getByText(/Резервная нода|Недоступно/).count(),0);
      await capture('quota-edit-saved');

      await page.goto(origin+'/dashboard/management/users');
      await page.getByText('test_user',{exact:true}).click();
      const editor=page.getByTestId('node-quotas');
      await editor.getByRole('button',{name:'Изменить'}).click();
      await visible(editor.getByText('4,22 МиБ / 10 ГиБ'));
      await visible(editor.getByText(/Тестовая нода/).nth(1));
      assert.equal(await editor.getByText(/Резервная нода|Недоступно/).count(),0);
      // Another admin changes the template while the per-user amount editor is open.
      const revised=[first,{nodeUuid:thirdNodeUuid,inboundUuid:sameTagInbound.uuid}];
      quotaTemplates[0].targets=revised;
      nodeQuotaGroups[0].targets=revised;
      nodeQuotaGroups[0].node_uuids=[first.nodeUuid,thirdNodeUuid];
      await editor.getByRole('textbox',{name:'Лимит группы'}).fill('12');
      await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
      await visible(editor.getByText(/Резервная нода/).nth(1));
      assert.equal(await editor.getByText(/Тестовая нода/).count(),0);
      assert.equal(await editor.getByRole('textbox',{name:'Лимит группы'}).inputValue(),'12');
      await editor.getByRole('button',{name:'Сохранить группу'}).click();
      await visible(editor.getByText('4,22 МиБ / 12 ГиБ'));
      const saved=calls.findLast(c=>c.method==='PUT'&&c.pathname.endsWith('/groups/'+initialGroupId));
      assert.deepEqual(saved.body,{templateUuid:quotaTemplateId,limitBytes:'12884901888'});
      await page.setViewportSize({width:390,height:844});
      await page.goto(origin+'/dashboard/management/quotas');
      await edit.click();
      await selector.click();
      await page.getByRole('option',{name:/Тестовая нода/}).click();
      await selector.blur();
      await dialog.getByRole('button',{name:'Проверить изменения'}).click();
      await visible(confirm);
      await noHorizontalOverflow();
      await capture('quota-edit-preview-mobile');
      await dialog.getByRole('button',{name:'К редактированию'}).click();
      await visible(input);
      assert.equal(updates().length,3);
    } finally {
      inboundQuotaMode=false;quotaTemplates=[];nodeQuotaGroups=oldGroups;
      await page.setViewportSize({width:1440,height:1100});
    }
  });
  await scenario('inbound-quota-assignments', async () => {
    inboundQuotaMode = true;
    quotaTemplates = [{id:quotaTemplateId,name:'Европа плюс',assignedCount:1,
      targets:[{nodeUuid:panelFixtures.node.uuid,inboundUuid:topologyInboundId}]}];
    try {
      await page.goto(origin+'/dashboard/management/quotas');
      await page.getByRole('tab',{name:'Квоты пользователей'}).click();
      await visible(page.getByText('Найдено квот — 26'));
      const rows=page.getByTestId('quota-assignment');
      const first=rows.filter({hasText:'test_user'});
      const checkUsage=async (row,percent) => {
        const label=`Использовано ${percent}% квоты`;
        const progress=row.getByRole('progressbar',{name:label});
        await visible(progress);
        assert.equal(await progress.getAttribute('aria-valuenow'),String(percent));
        await visible(row.getByTitle(label));
      };
      assert.equal(await rows.count(),25);
      for (const text of ['10 ГиБ','3 ГиБ','7 ГиБ','Европа плюс','Активна']) {
        await visible(first.getByText(text,{exact:true}));
      }
      await visible(first.getByText(/05\.01\.2/));
      assert.equal(await first.getByText(/Европа плюс/).count(),1);
      await checkUsage(first,30);
      const migrated=rows.filter({hasText:'Архивная группа'});
      await visible(migrated.getByText('Шаблон «Европа плюс»',{exact:true}));
      await checkUsage(migrated,90);
      await page.locator('.mantine-Pagination-root').getByText('2',{exact:true}).click();
      await visible(rows.getByText('sample_25',{exact:true}));
      assert.equal(await rows.count(),1);
      const select=async (label,option) => {
        await page.getByRole('combobox',{name:label,exact:true}).click();
        await page.getByRole('option',{name:option}).click();
      };
      await select('Статус','Заблокированные');
      await visible(rows.getByText('0 Б',{exact:true}));
      await checkUsage(rows,100);
      await visible(page.getByText('Найдено квот — 1'));
      await page.getByRole('button',{name:'Сбросить фильтры'}).click();
      await visible(page.getByText('Найдено квот — 26'));
      await select('Нода',/Финляндия-2/);
      await select('Инбаунд',/VLESS.*Основной профиль/);
      await select('Шаблон квоты','Европа плюс');
      await select('Тип квоты','По шаблону');
      await select('Статус','Активные');
      const query=page.getByRole('textbox',{name:'Пользователь или группа'});
      await query.fill('unknown');
      await visible(page.getByText('Квоты не найдены.'));
      const result=page.waitForResponse(r => r.url().includes('/templates/assignments?')&&r.url().includes('search=114644'));
      await query.fill('114644');
      const params=Object.fromEntries(new URL((await result).url()).searchParams);
      assert.deepEqual(params,{scope:'template',templateUuid:quotaTemplateId,inboundUuid:topologyInboundId,
        nodeUuid:panelFixtures.node.uuid,status:'active',search:'114644',page:'1',pageSize:'25'});
      await visible(first.getByText('7 ГиБ',{exact:true}));
      const link=first.getByRole('link',{name:'test_user'});
      assert.equal(await link.getAttribute('href'),'/dashboard/management/users?user='+panelFixtures.user.uuid);
      await capture('quota-assignments');
      await page.setViewportSize({width:390,height:844});
      await page.reload();
      await page.getByRole('tab',{name:'Квоты пользователей'}).click();
      await query.fill('114644');
      await visible(page.getByText('Найдено квот — 1',{exact:true}));
      await visible(first.getByText('Остаток',{exact:true}));
      await checkUsage(first,30);
      await noHorizontalOverflow();
      await capture('quota-assignments-mobile');
    } finally {inboundQuotaMode=false;quotaTemplates=[];await page.setViewportSize({width:1440,height:1100});}
  });
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [path, title, name] of [
    ['/dashboard/tools/limiter', 'Limiter', 'limiter'],
    ['/dashboard/tools/limiter/settings', 'Настройки Limiter', 'limiter-settings'],
    ['/dashboard/tools/cloudflare-dns', 'Cloudflare DNS', 'cloudflare'],
    ['/dashboard/tools/cloudflare-dns/settings', 'Настройки Cloudflare', 'cloudflare-settings'],
    ['/dashboard/management/automations', 'Автоматизации', 'automations'],
    ['/dashboard/events', 'События', 'events'],
    ['/dashboard/management/ssl-certificates', 'SSL-сертификаты', 'ssl-certificates'],
  ]) {
    await scenario(name + '-mobile', async () => {
    await page.goto(origin + path);
    await visible(page.getByRole('heading', { name: title, exact: true }));
    if (name === 'limiter') {
      await page.getByRole('button', { name: /^114644/ }).click();
      await visible(page.getByText('198.51.100.10', { exact: true }).first());
    }
    if (name === 'cloudflare') {
      await page.getByRole('button', { name: /example\.com/ }).click();
      await visible(page.getByText('vpn.example.com', { exact: true }).filter({ visible: true }));
    }
    if (name === 'limiter-settings') await visible(page.getByRole('combobox', { name: 'Режим', exact: true }));
    if (name === 'cloudflare-settings') await visible(page.getByText('Основные домены', { exact: true }));
    if (name === 'automations') await visible(page.getByRole('tabpanel', { name: 'Правила' }).getByText('Резервный IP домена', { exact: true }));
    await noHorizontalOverflow(); await capture(name + '-mobile', name === 'limiter' ? checkExpandedLimiterEvent : undefined);
    });
  }
  const passed = failures.length === 0 && unexpected.length === 0 && pageErrors.length === 0;
  await writeFile(join(output, 'report.json'), JSON.stringify({ status: passed ? 'passed' : 'failed', scenarios, failures, syntheticApi: true, desktop: [1440, 1100], mobile: [390, 844], calls: calls.map(({ pathname, method }) => ({ pathname, method })), pageErrors, unexpected }, null, 2));
  assert.deepEqual(failures.map(failure => failure.name), [], 'UI scenarios failed; see per-scenario artifacts');
  assert.deepEqual(unexpected, [], 'Unexpected API/external requests');
  assert.deepEqual(pageErrors, [], 'Uncaught frontend errors');
  console.log('PASS production frontend: Limiter evidence/actions/settings, Cloudflare accounts/record IP, automation builder/preview/run/history, desktop/mobile');
} catch (error) {
  await capture('failure').catch(() => {});
  await writeFile(join(output, 'failure.json'), JSON.stringify({ message: error.stack, pageErrors, unexpected, text: await page.locator('body').innerText().catch(() => '') }, null, 2));
  throw error;
} finally {
  await browser.close();
  await new Promise(accept => server.close(accept));
}
