import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import Database from 'better-sqlite3';
import * as orm from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import ts from 'typescript';

function loadTS(path, modules = {}) {
  const source = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  runInNewContext(compiled, {
    exports, Date, URL, Response, TextEncoder, crypto,
    require(name) {
      if (!(name in modules)) throw new Error('Unexpected import: ' + name);
      return modules[name];
    },
  });
  return exports;
}

const schema = loadTS('src/schema.ts', {
  'drizzle-orm': orm, 'drizzle-orm/sqlite-core': sqliteCore,
  '@paralleldrive/cuid2': { createId: () => crypto.randomUUID() },
});
const applePush = loadTS('src/utils/applePush.ts');
const userEmail = 'test@example.com';
const endpoint = 'https://web.push.apple.com/test';
const notification = { id: 'notification', userEmail, content: 'message' };

function fixture(t, overrides = {}) {
  const sqlite = new Database(':memory:');
  t.after(() => sqlite.close());
  const migrations = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  const db = drizzle(sqlite);
  db.insert(schema.pushNotifications).values(notification).run();
  db.insert(schema.subscriptions).values({
    id: 'subscription', userEmail, deviceFingerprint: 'a'.repeat(64), lastSeenAt: new Date(),
    subscription: JSON.stringify({ endpoint }), isSafari: false,
    barkFallbackEnabled: true, barkDeviceKey: 'sample', barkFallbackAlways: false,
    ...overrides,
  }).run();
  const sent = [];
  const modules = {
    'drizzle-orm': orm, '@/db': { getDb: () => db }, '@/schema': schema, '@/utils/applePush': applePush,
    '@/services/notificationService': { NotificationService: class { async getNotification() { return notification; } } },
    '@/services/barkFallbackService': {
      BarkFallbackService: class { async sendToTarget(_, message) { sent.push(message.id); return { sent: true }; } },
    },
  };
  const { DeliveryRetryService } = loadTS('src/services/deliveryRetryService.ts', modules);
  const service = new DeliveryRetryService(db);
  return {
    sqlite, service, modules, sent,
    subscription: () => db.select().from(schema.subscriptions).get(),
    attempt: () => db.select().from(schema.pushDeliveryAttempts).get(),
    async createDueAttempt() {
      const attempt = await service.createAttempt({ notificationId: notification.id, userEmail, subscriptionId: 'subscription' });
      sqlite.prepare('UPDATE push_delivery_attempts SET ack_deadline_at=unixepoch()-10 WHERE id=?').run(attempt.id);
      return attempt;
    },
  };
}

test('Apple timeout stays unconfirmed without Bark or a failure penalty and accepts late receipts', async t => {
  const { service, subscription, attempt, sent, createDueAttempt } = fixture(t, { noAckCount: 3 });
  assert.equal(await service.shouldSendImmediateFallback(subscription()), false);
  const { id, receiptToken } = await createDueAttempt();
  const result = await service.processDueFallbacks();
  assert.equal(result.skipped, 1);
  assert.equal(attempt().status, 'unconfirmed');
  assert.equal(attempt().fallbackSentAt, null);
  assert.equal(attempt().fallbackError, null);
  assert.equal(subscription().noAckCount, 3);
  assert.equal(subscription().lastNoAckAt, null);
  assert.equal((await service.processDueFallbacks()).processed, 0);
  assert.deepEqual(sent, []);
  assert.equal(await service.resolveReceiptUserEmail(notification.id, 'subscription', id, receiptToken), userEmail);
  assert.equal(await service.recordAck(notification.id, userEmail, 'opened', 'subscription', id), true);
  assert.equal(attempt().status, 'acked');
  assert.ok(attempt().openedAt);
  assert.equal(subscription().noAckCount, 0);
});

test('Safari keeps explicit Always delivery without a second scheduled fallback', async t => {
  const { service, subscription, createDueAttempt, sent } = fixture(t, { isSafari: true, barkFallbackAlways: true });
  const { id } = await createDueAttempt();
  assert.equal(await service.shouldSendImmediateFallback(subscription()), true);
  assert.equal(await service.sendFallbackForAttempt(id, notification, subscription(), 'always'), true);
  assert.equal((await service.processDueFallbacks()).processed, 0);
  assert.deepEqual(sent, [notification.id]);
});

test('an interrupted cron run respects the stored Safari flag on recovery', async t => {
  const { service, sqlite, subscription, attempt, createDueAttempt, sent } = fixture(t, {
    isSafari: true, subscription: JSON.stringify({ endpoint: 'https://push.example/test' }),
  });
  await createDueAttempt();
  sqlite.exec("UPDATE push_delivery_attempts SET status='processing', updated_at=0");
  assert.equal((await service.processDueFallbacks()).skipped, 1);
  assert.equal(attempt().status, 'unconfirmed');
  assert.equal(subscription().noAckCount, 0);
  assert.deepEqual(sent, []);
});

test('non-Apple endpoints keep the existing timeout and consecutive failure policy', async t => {
  const { service, subscription, createDueAttempt, sent } = fixture(t, {
    subscription: JSON.stringify({ endpoint: 'https://web.push.apple.com.example/test' }), noAckCount: 2,
  });
  await createDueAttempt();
  assert.equal(await service.shouldSendImmediateFallback(subscription()), false);
  assert.equal((await service.processDueFallbacks()).fallbackSent, 1);
  assert.equal(subscription().noAckCount, 3);
  assert.equal(await service.shouldSendImmediateFallback(subscription()), true);
  assert.deepEqual(sent, [notification.id]);
});

test('health and renewal recognize legacy Apple subscriptions while preserving real failures and Bark settings', async t => {
  const { modules, sqlite, subscription } = fixture(t, { noAckCount: 8 });
  const { GET, PUT } = loadTS('src/pages/api/subscription.ts', {
    ...modules, 'cloudflare:workers': { env: {} }, '@/services/userPreferenceService': {},
    '@/lib/auth': { getSessionFromContext: async () => ({ user: { email: userEmail } }) },
    '@/utils/logger': { logger: { debug() {}, info() {}, warn() {}, error() {} } },
  });
  const health = async () => (await GET({ url: new URL('https://app.example/api/subscription') })).json();
  const before = await health();
  assert.equal(before.safariCount, 1);
  assert.equal(before.needsRepair, false);
  assert.equal('barkDeviceKey' in before.subscriptions[0], false);
  sqlite.exec('UPDATE subscriptions SET failure_count=3');
  assert.equal((await health()).needsRepair, true);
  const heartbeat = await PUT({ request: { json: async () => ({
    subscription: { endpoint }, oldEndpoint: endpoint, isSafari: false,
  }) } });
  assert.equal(heartbeat.status, 200);
  assert.equal((await health()).needsRepair, true);
  const response = await PUT({ request: { json: async () => ({
    subscription: { endpoint: endpoint + '-new' }, oldEndpoint: endpoint, isSafari: false,
  }) } });
  assert.equal(response.status, 200);
  assert.equal(subscription().isSafari, true);
  assert.equal(subscription().deviceFingerprint, 'a'.repeat(64));
  assert.equal(subscription().barkDeviceKey, 'sample');
  assert.equal(JSON.parse(subscription().subscription).endpoint, endpoint + '-new');
  assert.equal((await health()).needsRepair, false);
});

test('a retired endpoint must be replaced, which reactivates the device and clears its duplicates', async t => {
  const { modules, sqlite, subscription } = fixture(t, { disabledAt: new Date(), lastStatusCode: 410 });
  sqlite.prepare(`INSERT INTO subscriptions (id, user_email, device_fingerprint, subscription, disabled_at)
    VALUES ('duplicate', ?, ?, ?, unixepoch()), ('other-device', ?, ?, ?, unixepoch())`).run(
    userEmail, 'b'.repeat(64), JSON.stringify({ endpoint }),
    userEmail, 'c'.repeat(64), JSON.stringify({ endpoint: endpoint + '-other' }));
  const { GET, PUT } = loadTS('src/pages/api/subscription.ts', {
    ...modules, 'cloudflare:workers': { env: {} }, '@/services/userPreferenceService': {},
    '@/lib/auth': { getSessionFromContext: async () => ({ user: { email: userEmail } }) },
    '@/utils/logger': { logger: { debug() {}, info() {}, warn() {}, error() {} } },
  });
  const url = new URL('https://app.example/api/subscription?fingerprint=' + 'a'.repeat(64));
  const needsRepair = async () => (await (await GET({ url })).json()).needsRepair;
  const put = body => PUT({ request: { json: async () => ({ deviceFingerprint: 'a'.repeat(64), oldEndpoint: endpoint, ...body }) } });
  assert.equal(await needsRepair(), true);
  const refused = await put({ subscription: { endpoint } });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, 'ENDPOINT_INACTIVE');
  assert.ok(subscription().disabledAt);
  assert.equal((await put({ subscription: { endpoint: endpoint + '-new' }, resubscribed: true })).status, 200);
  assert.equal(await needsRepair(), false);
  assert.equal(subscription().disabledAt, null);
  assert.equal(subscription().lastStatusCode, null);
  assert.equal(subscription().barkDeviceKey, 'sample');
  assert.deepEqual(sqlite.prepare('SELECT id FROM subscriptions ORDER BY id').all().map(row => row.id), ['other-device', 'subscription']);
});

test('cron recovery skips old alerts in bounded batches while prioritizing current deliveries', async t => {
  const { service, sqlite, sent, subscription, createDueAttempt } = fixture(t, {
    subscription: JSON.stringify({ endpoint: 'https://push.example/device' }),
  });
  const old = await createDueAttempt();
  const other = await createDueAttempt();
  const fresh = await createDueAttempt();
  sqlite.prepare('UPDATE push_delivery_attempts SET ack_deadline_at=unixepoch()-7200 WHERE id <> ?').run(fresh.id);
  const status = id => sqlite.prepare('SELECT status FROM push_delivery_attempts WHERE id=?').get(id).status;
  assert.equal((await service.processDueFallbacks(1)).fallbackSent, 1);
  assert.equal(status(fresh.id), 'fallback_sent');
  assert.equal(status(old.id), 'pending');
  assert.equal((await service.processDueFallbacks(1)).skipped, 1);
  assert.equal((await service.processDueFallbacks(1)).skipped, 1);
  assert.equal(status(old.id), 'unconfirmed');
  assert.equal(status(other.id), 'unconfirmed');
  assert.equal(subscription().noAckCount, 1);
  assert.deepEqual(sent, [notification.id]);
  assert.equal(await service.recordAck(notification.id, userEmail, 'opened', 'subscription', old.id), true);
  assert.equal(status(old.id), 'acked');
  assert.equal((await service.processDueFallbacks()).processed, 0);
});
