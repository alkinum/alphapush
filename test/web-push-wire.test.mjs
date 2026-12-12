import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync, randomBytes, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import * as webPush from '@block65/webcrypto-web-push';
import ts from 'typescript';

function compile(path) {
  const source = readFileSync(new URL('../src/' + path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  return outputText;
}

const serviceSource = compile('services/webPushService.ts');
const applePush = {};
runInNewContext(compile('utils/applePush.ts'), { exports: applePush, URL });

// Isolate each worker instance so the service can only contact the local fetch stub.
function loadService(requests) {
  const exports = {};
  runInNewContext(serviceSource, {
    exports, AbortSignal, URL, Headers, Response, setTimeout, TextEncoder, crypto, atob, btoa,
    require(name) {
      if (name === '@/utils/applePush') return applePush;
      assert.equal(name, '@block65/webcrypto-web-push');
      return webPush;
    },
    async fetch(url, init) {
      requests.push(new Request(url, init));
      return new Response(null, { status: 201 });
    },
  });
  return exports.WebPushService;
}

function createVapidKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y, d } = privateKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.of(4), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]);
  return { publicKey, vapidKey: point.toString('base64url'), d };
}

function createSubscription() {
  const subscriber = createECDH('prime256v1');
  const auth = randomBytes(16);
  const subscription = {
    endpoint: 'https://web.push.apple.com/test-only',
    expirationTime: null,
    keys: { p256dh: subscriber.generateKeys().toString('base64url'), auth: auth.toString('base64url') },
  };
  return { subscription, subscriber, auth };
}

function verifyVapid(request, publicKey, expectedKey, subject) {
  const authorization = request.headers.get('authorization');
  const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+),\s*k=([\w-]+)$/.exec(authorization);
  assert.ok(match, 'Expected an RFC 8292 vapid authorization header');
  const [, header, claims, signature, key] = match;
  assert.equal(key, expectedKey);
  assert.equal(JSON.parse(Buffer.from(header, 'base64url')).alg, 'ES256');
  assert.ok(verify('sha256', Buffer.from(header + '.' + claims),
    { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
  const { aud, sub, exp } = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.equal(aud, new URL(request.url).origin);
  assert.equal(sub, subject);
  const now = Math.floor(Date.now() / 1000);
  assert.ok(Number.isInteger(exp) && exp > now && exp <= now + 86400);
}

// Independently recover the RFC 8291 plaintext as the subscriber would.
function decrypt(body, subscriber, auth) {
  const salt = body.subarray(0, 16);
  assert.equal(body.readUInt32BE(16), 4096);
  assert.equal(body[20], 65);
  const senderKey = body.subarray(21, 86);
  assert.equal(senderKey[0], 4);
  const sharedSecret = subscriber.computeSecret(senderKey);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), subscriber.getPublicKey(), senderKey]);
  const ikm = hkdfSync('sha256', sharedSecret, auth, info, 32);
  const key = hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16);
  const nonce = hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12);
  const decipher = createDecipheriv('aes-128-gcm', key, nonce);
  decipher.setAuthTag(body.subarray(-16));
  const padded = Buffer.concat([decipher.update(body.subarray(86, -16)), decipher.final()]);
  let delimiter = padded.length - 1;
  while (padded[delimiter] === 0) delimiter--;
  assert.equal(padded[delimiter], 2, 'Expected the RFC 8188 final record delimiter');
  return padded.subarray(0, delimiter);
}

test('Web Push signs and encrypts a Unicode notification and a 3800-byte payload for Apple', async () => {
  const requests = [];
  const WebPushService = loadService(requests);
  const { publicKey, vapidKey, d } = createVapidKeys();
  const subject = 'mailto:push@example.invalid';
  const service = new WebPushService(vapidKey, d, subject);
  const { subscription, subscriber, auth } = createSubscription();
  const notification = { title: '消息 👋', navigate: 'https://example.invalid/inbox', body: '' };
  const message = JSON.stringify({ web_push: 8030, notification });
  notification.body = 'x'.repeat(3800 - Buffer.byteLength(message));
  const maximum = JSON.stringify({ web_push: 8030, notification });
  assert.equal(Buffer.byteLength(maximum), 3800);

  for (const data of [message, maximum]) {
    const options = { topic: 'inbox_1-new', urgency: 'high' };
    assert.equal(await service.sendNotification(subscription, data, options), true);
    assert.equal(requests.length, 1);
    const request = requests.shift();
    assert.equal(request.url, subscription.endpoint);
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.get('ttl'), '2419200');
    assert.equal(request.headers.get('topic'), options.topic);
    assert.equal(request.headers.get('urgency'), options.urgency);
    assert.equal(request.headers.get('content-type'), 'application/octet-stream');
    assert.equal(request.headers.get('content-encoding'), 'aes128gcm');
    assert.equal(request.headers.has('crypto-key'), false);
    assert.equal(request.headers.has('encryption'), false);
    verifyVapid(request, publicKey, vapidKey, subject);
    const body = Buffer.from(await request.arrayBuffer());
    assert.equal(body.byteLength, 4096);
    assert.equal(request.headers.get('content-length'), String(body.byteLength));
    assert.deepEqual(decrypt(body, subscriber, auth), Buffer.from(data));
  }
});

test('Apple requests reuse VAPID across workers without sharing ciphertext, origins or signing keys', async () => {
  const entries = new Map();
  const writes = [];
  const cache = {
    async get(key) { return entries.get(key) ?? null; },
    async put(key, value, options) {
      writes.push(options.expirationTtl);
      entries.set(key, value);
    },
  };
  const subject = 'mailto:push@example.invalid';
  const { subscription } = createSubscription();
  const keys = createVapidKeys();
  async function send(endpoint, sender = keys, store = cache) {
    const requests = [];
    const WebPushService = loadService(requests);
    const service = new WebPushService(sender.vapidKey, sender.d, subject, store);
    await service.sendNotification({ ...subscription, endpoint }, 'same payload');
    assert.equal(requests.length, 1);
    verifyVapid(requests[0], sender.publicKey, sender.vapidKey, subject);
    return requests[0];
  }

  const first = await send(subscription.endpoint);
  const second = await send(subscription.endpoint + '-other');
  assert.equal(first.headers.get('authorization'), second.headers.get('authorization'));
  assert.notDeepEqual(await first.arrayBuffer(), await second.arrayBuffer());
  assert.equal(writes.length, 1);
  assert.ok(writes[0] >= 3600 && writes[0] < 12 * 3600);
  await send('https://other.push.apple.com/test-only');
  await send(subscription.endpoint, createVapidKeys());
  assert.equal(entries.size, 3);
  await send('https://web.push.apple.com.example.invalid/test-only');
  assert.equal(writes.length, 3);
  await send(subscription.endpoint, keys, { async get() { throw new Error('KV unavailable'); } });
});
