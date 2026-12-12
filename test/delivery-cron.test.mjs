import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

function load(path, modules = {}, globals = {}) {
  const source = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  runInNewContext(outputText, {
    exports, URL, AbortSignal, Response, TextEncoder,
    console: { log() {}, error() {} },
    crypto: { subtle: { digest: crypto.subtle.digest.bind(crypto.subtle), timingSafeEqual } },
    require(name) { assert.ok(name in modules, name); return modules[name]; },
    ...globals,
  });
  return exports;
}

const env = { APP_ORIGIN: 'https://app.example', DELIVERY_RETRY_SECRET: 'local-test-only' };
const schedule = { scheduledTime: 0, cron: '*/5 * * * *' };

test('the scheduled Worker reaches the protected Pages handler with a bounded JSON POST', async () => {
  const limits = [];
  const { POST } = load('src/pages/api/delivery-retries/process.ts', {
    'cloudflare:workers': { env }, '@/db': { getDb() {} }, '@/utils/logger': { logger: { error() {} } },
    '@/services/deliveryRetryService': { DeliveryRetryService: class {
      async processDueFallbacks(limit) { limits.push(limit); return { processed: 0 }; }
    } },
  });
  const worker = load('workers/delivery-retries.ts', {}, {
    fetch(url, init) {
      const request = new Request(url, init);
      assert.equal(new URL(request.url).origin, env.APP_ORIGIN);
      assert.equal(new URL(request.url).pathname, '/api/delivery-retries/process');
      assert.equal(request.method, 'POST');
      assert.equal(request.redirect, 'manual');
      assert.equal(request.headers.get('content-type'), 'application/json');
      return POST({ request });
    },
  }).default;
  await worker.scheduled(schedule, { ...env, DELIVERY_RETRY_LIMIT: '500' });
  await assert.rejects(worker.scheduled(schedule, { ...env, DELIVERY_RETRY_SECRET: 'wrong' }), /Unauthorized/);
  assert.deepEqual(limits, [200]);
});

test('the retry Worker treats HTML, redirects and incomplete responses as failures', async () => {
  for (const response of [new Response('<html>Sign in</html>'), new Response(null, { status: 307 }), Response.json({})]) {
    const worker = load('workers/delivery-retries.ts', {}, { fetch: async () => response }).default;
    await assert.rejects(worker.scheduled(schedule, env), /invalid/);
  }
});
