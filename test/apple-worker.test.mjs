import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import ts from 'typescript';

const quiet = { debug() {}, log() {}, warn() {}, error() {} };
const origin = 'https://app.example';
const identity = { subscriptionId: 'sub', attemptId: 'attempt', receiptToken: 'receipt' };
const proposed = {
  title: 'Review request', body: 'A new request', navigate: origin + '/?notificationId=msg',
  data: { id: 'msg', ...identity, badgeCount: 3, category: 'alpha', notification_group: 'group' },
};

function loadTS(path, globals = {}) {
  const source = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const context = createContext({ console: quiet, exports: {}, ...globals });
  runInContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
  return context.exports;
}

function startWorker() {
  const handlers = {};
  const requests = [], shown = [], badges = [], opened = [], messages = [];
  const entries = new Map(), sessionEntries = new Map(), renewals = [];
  const createCache = entries => ({
    keys: async () => Array.from(entries.keys(), key => new Request(key)),
    put: async (key, value) => entries.set(key, value),
    delete: async key => entries.delete(key.url || key),
    match: async key => entries.get(key.url || key)?.clone(),
  });
  const session = { status: 200 };
  const registration = { showNotification: async (title, options) => shown.push({ title, ...options }) };
  const context = createContext({
    URL, Response, AbortSignal, atob, TextEncoder, TextDecoder, crypto, console: quiet,
    self: { location: { origin }, registration, addEventListener: (name, cb) => { handlers[name] = cb; } },
    navigator: { setAppBadge: async count => badges.push(count), clearAppBadge: async () => badges.push(0) },
    caches: { open: async name => createCache(name === 'alphapush-session-v1' ? sessionEntries : entries) },
    clients: { matchAll: async () => [{ postMessage: data => messages.push(data) }], openWindow: async url => opened.push(url) },
    fetch: async (url, init) => {
      if (url === '/api/session/keepalive') {
        renewals.push(init);
        if (session.status === 0) throw new TypeError('offline');
        return new Response('{}', { status: session.status });
      }
      const body = init.body && JSON.parse(init.body);
      requests.push({ url, body, headers: init.headers });
      if (body?.notificationId === 'stale') return new Response('', { status: 401 });
      return Response.json({ unreadCount: 0, publicKey: 'AQID' });
    },
  });
  runInContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), context);
  const dispatch = (name, event) => {
    const work = [];
    handlers[name]({ ...event, waitUntil: task => work.push(task) });
    return Promise.all(work);
  };
  const click = (action = '') => dispatch('notificationclick', { action, notification: { ...shown[0], close() {} } });
  return { dispatch, click, context, registration, requests, shown, badges, opened, messages, entries, sessionEntries, renewals, session };
}

test('classic, declarative JSON and mutable PushEvent all display once with a single identified receipt', async () => {
  const envelope = { web_push: 8030, mutable: true, notification: proposed };
  for (const event of [
    { data: { json: () => ({ ...proposed.data, title: proposed.title, content: proposed.body }) } },
    { data: { json: () => envelope } },
    { notification: proposed, data: null },
    { notification: proposed, data: { json: () => envelope } },
  ]) {
    const w = startWorker();
    await w.dispatch('push', event);
    assert.equal(w.shown.length, 1);
    const notification = w.shown[0];
    assert.equal(notification.title, proposed.title);
    assert.equal(notification.body, proposed.body);
    assert.equal(notification.tag, 'msg');
    if (event.notification) {
      const target = new URL(notification.navigate);
      assert.equal(target.origin, origin);
      assert.equal(target.searchParams.get('notificationId'), 'msg');
      for (const [key, value] of Object.entries(identity)) assert.deepEqual(target.searchParams.getAll(key), [value]);
    } else {
      assert.equal(notification.navigate, undefined);
    }
    assert.equal(notification.data.category, 'alpha');
    assert.equal(notification.data.notification_group, 'group');
    assert.deepEqual(w.badges, [3]);
    assert.deepEqual(w.requests.map(r => r.body), [{ notificationId: 'msg', ...identity, event: 'displayed' }]);
    assert.equal(w.entries.size, 0);
    assert.deepEqual(Object.keys(w.messages[0].notification), ['id']);
    await w.click();
    const link = new URL(w.opened[0]);
    assert.equal(link.origin, origin);
    for (const [key, value] of Object.entries({ notificationId: 'msg', ...identity })) {
      assert.deepEqual(link.searchParams.getAll(key), [value]);
    }
    assert.deepEqual(w.requests.filter(r => r.url === '/api/push-delivery').map(r => r.body), [
      { notificationId: 'msg', ...identity, event: 'displayed' },
      { notificationId: 'msg', ...identity, event: 'opened' },
    ]);
  }
});

test('WebKit replacements require a valid URL and keep the receipt on the app origin', async () => {
  for (const navigate of [undefined, 'data:,opaque', 'https://app.example.evil.invalid/phish']) {
    const w = startWorker();
    const data = { ...proposed.data, badgeCount: undefined };
    await w.dispatch('push', { notification: { ...proposed, navigate, data }, appBadge: 5 });
    const url = new URL(w.shown[0].navigate);
    assert.equal(url.origin, origin);
    assert.equal(url.searchParams.get('receiptToken'), identity.receiptToken);
    assert.deepEqual(w.badges, [5]);
  }
});

test('a rejected mutable replacement leaves display to the system and never acknowledges it', async () => {
  const w = startWorker();
  let calls = 0;
  w.registration.showNotification = async () => { calls++; throw new Error('Unavailable'); };
  await w.dispatch('push', { notification: proposed });
  assert.equal(calls, 1);
  assert.equal(w.requests.length, 0);
});

test('declarative approval actions use a fresh credential only in the approval request', async () => {
  const w = startWorker();
  const data = { ...proposed.data, type: 'approval-process', approvalId: 'review', createdAt: Date.now(), tempAccessToken: 'demo' };
  await w.dispatch('push', { notification: { ...proposed, data } });
  assert.deepEqual(Array.from(w.shown[0].actions, item => item.action), ['reject', 'approve']);
  await w.click('approve');
  const approval = w.requests.find(r => r.url === '/api/approval');
  assert.equal(approval.headers.Authorization, 'Bearer demo');
  assert.deepEqual(approval.body, { approvalId: 'review', state: 'approved' });
  assert.equal(w.opened.length, 0);
  assert.ok(!JSON.stringify(w.messages).includes('demo'));
});

test('pushes renew the session at most once per interval and retry after temporary failures', async () => {
  const w = startWorker();
  const push = () => w.dispatch('push', { notification: proposed });
  for (const status of [0, 503]) {
    w.session.status = status;
    await push();
    assert.equal(w.sessionEntries.size, 0);
  }
  assert.equal(w.shown.length, 2);
  w.session.status = 200;
  await Promise.all([push(), push()]);
  await push();
  assert.equal(w.renewals.length, 3);
  assert.equal(w.renewals[2].method, 'POST');
  assert.equal(w.renewals[2].credentials, 'include');
  const [key] = w.sessionEntries.keys();
  w.sessionEntries.set(key, new Response(String(Date.now() - 7 * 60 * 60 * 1000)));
  w.session.status = 401;
  await push();
  await push();
  assert.equal(w.renewals.length, 4);
  assert.equal(w.shown.length, 7);
});

test('external targets preserve the requested URL without forwarding receipt or approval credentials', async () => {
  const w = startWorker();
  const navigate_url = 'https://other.example/item?keep=yes&tempAccessToken=demo&receiptToken=receipt&attemptId=attempt&subscriptionId=sub#part';
  await w.dispatch('push', { notification: { ...proposed, data: { ...proposed.data, navigate_url } } });
  await w.click();
  assert.deepEqual(w.opened, ['https://other.example/item?keep=yes#part']);
  assert.deepEqual(w.requests.find(r => r.body?.event === 'opened')?.body, { notificationId: 'msg', ...identity, event: 'opened' });
});

test('encrypted declarative messages never expose ciphertext and support zero app badges', async () => {
  const w = startWorker();
  const notification = { body: 'encrypted-data', data: { id: 'private', type: 'encrypted', content: 'encrypted-data' } };
  await w.dispatch('push', { data: { json: () => ({ web_push: 8030, app_badge: '0', notification }) } });
  assert.match(w.shown[0].body, /encrypted message/);
  assert.ok(!JSON.stringify(w.shown[0]).includes('encrypted-data'));
  assert.deepEqual(w.badges, [0]);
});

test('mutable push decrypts workspace encryption payloads without broadcasting the plaintext', async () => {
  const { encrypt } = loadTS('packages/encryption/src/helpers/encryption.ts', { crypto, TextEncoder, btoa });
  const key = crypto.randomUUID();
  const { encryptedContent, nonce } = await encrypt('Confidential message', key);
  const w = startWorker();
  w.context.getMasterKey = async () => key;
  const data = { ...proposed.data, type: 'encrypted', content: encryptedContent, extraInfo: JSON.stringify({ nonce }) };
  await w.dispatch('push', { notification: { ...proposed, body: 'Encrypted message', data } });
  assert.equal(w.shown[0].body, 'Confidential message');
  assert.ok(!JSON.stringify(w.messages).includes('Confidential message'));
});

test('a stale cached receipt cannot prevent replay of a later authenticated receipt', async () => {
  const w = startWorker();
  for (const notificationId of ['stale', 'recent']) {
    const receipt = { ...identity, notificationId, event: 'displayed' };
    w.entries.set(origin + '/' + notificationId, Response.json({ receipt, queuedAt: Date.now() }));
  }
  await assert.rejects(w.context.flushDeliveryReceipts(), /pending/);
  assert.deepEqual(w.requests.map(r => r.body.notificationId), ['stale', 'recent']);
  assert.deepEqual([...w.entries.keys()], [origin + '/stale']);
});

test('rotation uploads the browser replacement directly and preserves server-side declarative capability', async () => {
  const w = startWorker();
  const oldSubscription = { endpoint: 'https://push.example/old' };
  const newSubscription = { endpoint: 'https://push.example/new' };
  await w.dispatch('pushsubscriptionchange', { oldSubscription, newSubscription });
  assert.deepEqual(w.requests.map(r => r.url), ['/api/subscription']);
  assert.deepEqual(w.requests[0].body, { oldEndpoint: oldSubscription.endpoint, subscription: newSubscription });
  w.context.self.Notification = { permission: 'denied' };
  await w.dispatch('pushsubscriptionchange', { oldSubscription });
  assert.equal(w.requests.length, 1);
});

test('a Home Screen app without a Safari UA re-registers a valid near-expiry subscription after a lost server record', async () => {
  const email = 'user@example.com';
  const old = { endpoint: 'https://push.example/current', expirationTime: Date.now() + 3600000 };
  const manager = { getSubscription: async () => old, subscribe: async () => assert.fail('unexpected rotation') };
  const storage = new Map([['userFingerprints', JSON.stringify({ [email]: 'stable' })]]);
  const events = [], uploads = [];
  const modules = {
    '@/lib/auth/client': {}, '@/components/ui/sonner/use-toast': { toast() {} },
    '@/utils/fingerprint': { getCombinedFingerprint: async () => 'stable' },
    '@/types/stream': { StreamErrorCode: { INVALID_FINGERPRINT: 'invalid' } },
  };
  const { handleSSEConnectionError } = loadTS('src/modules/pushSubscription.ts', {
    require: name => modules[name],
    window: { pushManager: manager, Notification: {} }, Notification: { permission: 'granted' }, navigator: { userAgent: 'Mobile' },
    document: { body: { getAttribute: () => email, dataset: { userEmail: email, userLoggedIn: 'true' } }, dispatchEvent: e => events.push(e.type) },
    CustomEvent: class { constructor(type) { this.type = type; } },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    fetch: async (url, init) => {
      if (url === '/api/subscription') uploads.push(JSON.parse(init.body));
      return Response.json({ publicKey: 'AQID' });
    },
  });
  await handleSSEConnectionError('missing subscription', 'invalid');
  assert.deepEqual(uploads, [{ deviceFingerprint: 'stable', oldEndpoint: old.endpoint, subscription: old, isSafari: true }]);
  assert.deepEqual(events, ['subscriptionSuccess', 'reconnectSSE']);
});

test('an endpoint retired by the provider is replaced once and registered as a new subscription', async () => {
  const email = 'user@example.com';
  const uploads = [];
  let unsubscribed = 0;
  const old = { endpoint: 'https://web.push.apple.com/old', unsubscribe: async () => { unsubscribed++; } };
  const manager = { getSubscription: async () => old, subscribe: async () => ({ endpoint: 'https://web.push.apple.com/new' }) };
  const modules = {
    '@/lib/auth/client': {}, '@/components/ui/sonner/use-toast': { toast() {} }, '@/types/stream': {},
    '@/utils/fingerprint': { getCombinedFingerprint: async () => 'stable' },
  };
  const { subscribeWebPush } = loadTS('src/modules/pushSubscription.ts', {
    require: name => modules[name], atob,
    window: { pushManager: manager, atob }, navigator: {},
    document: { body: { getAttribute: () => email }, dispatchEvent() {} },
    CustomEvent: class {}, localStorage: { getItem: () => null, setItem() {} },
    fetch: async (_url, init) => {
      uploads.push(JSON.parse(init.body));
      return new Response('{}', { status: uploads.length === 1 ? 409 : 200 });
    },
  });
  assert.equal(await subscribeWebPush('AQID', { silent: true }), true);
  assert.equal(unsubscribed, 1);
  assert.equal(uploads.length, 2);
  assert.equal(uploads[0].resubscribed, undefined);
  assert.deepEqual(uploads[1], { subscription: { endpoint: 'https://web.push.apple.com/new' },
    deviceFingerprint: 'stable', oldEndpoint: old.endpoint, isSafari: true, resubscribed: true });
});

test('the active user receives a complete inbox item and another account receives nothing', async () => {
  const userEmail = 'user@example.com';
  const dataset = { userLoggedIn: 'true', userEmail };
  const events = [];
  const notification = { id: 'msg', userEmail, title: 'Title', content: 'Full message' };
  let onMessage;
  const { registerServiceWorker } = loadTS('src/modules/pushSubscription.ts', {
    require: () => ({}),
    document: { body: { dataset }, dispatchEvent: e => events.push(e), addEventListener() {} },
    window: { addEventListener() {} },
    navigator: { serviceWorker: { addEventListener: (_, listener) => { onMessage = listener; } } },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
    fetch: async url => url === '/api/notifications?id=msg' && Response.json({ notification }),
  });
  registerServiceWorker();
  const event = { data: { type: 'alphapush:push-received', notification: { id: 'msg' } } };
  await onMessage(event);
  dataset.userEmail = 'another@example.com';
  await onMessage(event);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'alphapush:new-notification');
  assert.equal(events[0].detail.source, 'service-worker');
  assert.deepEqual(events[0].detail.notification, notification);
});
