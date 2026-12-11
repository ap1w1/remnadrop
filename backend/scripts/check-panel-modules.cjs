// Each role needs a fresh process: Nest decides which modules to include at import time.
// Check the compiled providers before the updater stops the existing panel. Do not
// call app.init() or listen(), which would start queues, migrations or scheduled work.
const { randomBytes } = require('node:crypto');
const { NestFactory } = require('@nestjs/core');

const role = process.argv[2];
const roots = {
    api: () => require('../dist/src/app.module').AppModule,
    scheduler: () => require('../dist/src/bin/scheduler/scheduler.root.module').SchedulerRootModule,
    processor: () => require('../dist/src/bin/processors/processors.root.module').ProcessorsRootModule,
};
if (!Object.hasOwn(roots, role)) throw new Error('Expected api, scheduler or processor');

Object.assign(process.env, {
    NODE_ENV: 'production',
    INSTANCE_TYPE: role,
    INSTANCE_ID: '0',
    DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/test',
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: '1',
    REDIS_SOCKET: '',
    APP_SECRET: randomBytes(48).toString('hex'),
    METRICS_USER: 'test',
    METRICS_PASS: randomBytes(24).toString('hex'),
    FRONT_END_DOMAIN: 'localhost',
    SUB_PUBLIC_DOMAIN: 'localhost',
    IS_TELEGRAM_NOTIFICATIONS_ENABLED: 'false',
    WEBHOOK_ENABLED: 'false',
});

async function check() {
    const app = await NestFactory.create(roots[role](), { abortOnError: false, logger: false });
    const { NodeIpService } = require('../dist/src/modules/node-operations/node-ip.service');
    app.get(NodeIpService);
    console.log(`Nest providers resolved for ${role}`);
}

// Redis clients created by providers may otherwise keep the build process alive.
setTimeout(() => {
    console.error(`Timed out resolving providers for ${role}`);
    process.exit(1);
}, 60000);
check().then(() => process.exit(0), error => {
    console.error(`Nest provider check failed for ${role}`, error);
    process.exit(1);
});
