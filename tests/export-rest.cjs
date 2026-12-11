const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const Module = require('node:module');
const { Workbook } = require('exceljs');
const { ExportQueue } = require('../dist/export-queue.cjs');
const { decodeExportConfig, encodeExportConfig } = require('../dist/export-input.js');
const { runExportWorker } = require('../dist/export-worker-client.cjs');

const webhook = new URL('https://fixture.invalid/rest/7/RestFixtureCredential/');
const config = {
  datasets: [{ source: { kind: 'leads' }, columns: ['title'] }],
  comments: false, linkedContacts: false, linkedCompanies: false, intervalMs: 500,
};
const fixtures = { onProgress() {}, onWriting() {}, onSaving() {} };
const methodOf = (url) => new URL(url).pathname.split('/').at(-1).replace(/\.json$/, '');
const limited = (retryAfter) => new Response(null, { status: 429, headers: { 'Retry-After': retryAfter } });

function virtualClock() {
  let now = Date.UTC(2026, 11, 11);
  const waits = [];
  return {
    waits,
    now: () => now,
    async sleep(ms, signal) { signal.throwIfAborted(); waits.push(ms); now += ms; },
  };
}

test('honors both Retry-After forms, counts attempts by method and keeps calls serial', async (t) => {
  const clock = virtualClock();
  const calls = [];
  const retries = [];
  let inFlight = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(++inFlight, 1);
    const index = calls.push(methodOf(url));
    await delay(2);
    --inFlight;
    if (index === 1) return limited('2');
    if (index === 2) return limited(new Date(clock.now() + 4_000).toUTCString());
    return Response.json({ result: [] });
  });
  const job = new ExportQueue(clock).enqueue(webhook, config, ({ request }) => Promise.all([
    request('crm.item.list', {}), request('user.get', {}),
  ]), (notice) => retries.push(notice));
  await job.result;
  assert.deepEqual(calls, ['crm.item.list', 'crm.item.list', 'crm.item.list', 'user.get']);
  assert.deepEqual(clock.waits, [2_000, 4_000, 500]);
  assert.deepEqual(retries.map(({ reason, delayMs }) => [reason, delayMs]), [['rate-limit', 2_000], ['rate-limit', 4_000]]);
  assert.deepEqual(job.metrics(), { attempts: { 'crm.item.list': 3, 'user.get': 1 }, elapsedMs: 6_500 });
});

test('cancels an active Retry-After delay before issuing another request', async (t) => {
  const entered = Promise.withResolvers();
  const fetch = t.mock.method(globalThis, 'fetch', async () => limited('60'));
  const job = new ExportQueue().enqueue(webhook, config, ({ request }) => request('crm.item.list', {}), entered.resolve);
  assert.equal((await entered.promise).delayMs, 60_000);
  job.cancel();
  await assert.rejects(job.result, { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(job.metrics().attempts, { 'crm.item.list': 1 });
});

test('retry exhaustion preserves an existing XLSX path and proceeds with the next job', { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'getbitrixlead-rest-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const existing = join(directory, 'existing.xlsx');
  const nextFile = join(directory, 'next.xlsx');
  const workbook = new Workbook();
  workbook.addWorksheet('Existing').getCell('A1').value = 'Previous result';
  const original = await workbook.xlsx.writeBuffer();
  await writeFile(existing, original);
  t.mock.method(globalThis, 'fetch', async (url) => new URL(url).host === webhook.host
    ? limited('1')
    : Response.json({ total: 1, result: { items: [{ id: 1, title: 'Фикстура' }] } }));
  const retries = [];
  const queue = new ExportQueue(virtualClock());
  const failed = queue.enqueue(webhook, config, (context) => runExportWorker(context, existing, fixtures),
    (notice) => retries.push(notice));
  const next = queue.enqueue(new URL('https://next.invalid/rest/7/OtherFixtureCredential/'), config,
    (context) => runExportWorker(context, nextFile, fixtures));
  await assert.rejects(failed.result, { reason: 'rate-limit', attempts: 4, httpStatus: 429 });
  assert.equal(retries.length, 3);
  assert.deepEqual(failed.metrics().attempts, { 'crm.item.list': 4 });
  await next.result;
  assert.deepEqual(await readFile(existing), original);
  assert.equal((await readFile(nextFile)).subarray(0, 2).toString(), 'PK');
});

test('keeps accepted jobs in order and releases a cancelled slot before the active job finishes', async (t) => {
  const clone = t.mock.method(globalThis, 'structuredClone', globalThis.structuredClone);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const order = [];
  const queue = new ExportQueue();
  const active = queue.enqueue(webhook, config, async () => {
    entered.resolve();
    await release.promise;
  });
  try {
    await entered.promise;
    const pending = Array.from({ length: 100 }, (_, i) => queue.enqueue(webhook, config, async () => order.push(i)));
    assert.equal(queue.full, true);
    assert.throws(() => queue.enqueue(webhook, config, async () => {}), /заполнена/);
    assert.equal(clone.mock.callCount(), 101);
    const [cancelled] = pending.splice(12, 1);
    cancelled.cancel();
    await assert.rejects(cancelled.result, { name: 'AbortError' });
    assert.equal(queue.full, false);
    pending.push(queue.enqueue(webhook, config, async () => order.push(100)));
    release.resolve();
    await Promise.all(pending.map(({ result }) => result));
    assert.deepEqual(order, Array.from({ length: 101 }, (_, i) => i).filter((i) => i !== 12));
  } finally {
    release.resolve();
    await active.result;
  }
});

test('bounds UTF-8, the dataset count and traversal before export IPC and snapshot cloning', (t) => {
  assert.deepEqual(decodeExportConfig(encodeExportConfig(config)), config);
  const large = { ...config, datasets: [{ ...config.datasets[0], name: 'я'.repeat(150_000) }] };
  assert.equal(encodeExportConfig(large), null);
  assert.equal(decodeExportConfig(JSON.stringify(large)), null);
  const tooMany = { ...config, datasets: Array.from({ length: 101 }, (_, categoryId) => ({
    source: { kind: 'deals', categoryId }, columns: ['title'],
  })) };
  assert.equal(encodeExportConfig(tooMany), null);
  assert.equal(decodeExportConfig(JSON.stringify(tooMany)), null);
  let extra = {};
  for (let i = 0; i < 9; i++) extra = { extra };
  assert.equal(encodeExportConfig({ ...config, extra }), null);
  const clone = t.mock.method(globalThis, 'structuredClone', globalThis.structuredClone);
  assert.throws(() => new ExportQueue().enqueue(webhook, { ...config, extra: 'x'.repeat(300_000) }, async () => {}), /размер/);
  assert.equal(clone.mock.callCount(), 0);
});

test('caches metadata by connection and refreshes it on TTL, rights recheck and portal changes', async (t) => {
  const originalLoad = Module._load;
  let ConnectionStore;
  Module._load = function (name, ...args) {
    return name === 'electron'
      ? { safeStorage: { isAsyncEncryptionAvailable: async () => false } }
      : originalLoad.call(this, name, ...args);
  };
  try {
    ({ ConnectionStore } = require('../dist/connection-store.cjs'));
  } finally {
    Module._load = originalLoad;
  }
  let now = Date.now();
  let version = 'initial';
  t.mock.method(Date, 'now', () => now);
  const calls = { catalogue: 0, fields: 0, sample: 0 };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const origin = new URL(url).hostname.split('.')[0];
    const method = methodOf(url);
    if (method === 'scope') return Response.json({ result: ['crm'] });
    if (method === 'crm.category.list') {
      calls.catalogue++;
      return Response.json({ result: { categories: [{ id: 0, name: origin + '_' + version }] } });
    }
    if (method === 'crm.item.fields') {
      calls.fields++;
      return Response.json({ result: { fields: { title: { title: 'Name', type: 'string' } } } });
    }
    assert.equal(method, 'crm.item.list');
    const { filter } = JSON.parse(options.body);
    if (!filter) return Response.json({ result: { items: [] } });
    calls.sample++;
    return Response.json({ result: { items: [{ [origin + '_' + version]: 'Fixture record' }] } });
  });
  const store = new ConnectionStore('/fixture-never-written');
  const read = async (expected) => {
    const { data: pipelines } = await store.listPipelines();
    const { data: fields } = await store.listFields({ kind: 'deals', categoryId: 0 });
    assert.equal(pipelines[0].name, expected);
    assert.deepEqual(fields.filter((field) => field.observed).map((field) => field.code), [expected]);
  };
  await store.save(webhook.href);
  await read('fixture_initial');
  version = 'updated';
  await read('fixture_initial');
  assert.deepEqual(calls, { catalogue: 1, fields: 1, sample: 1 });
  now += 31_000;
  await read('fixture_updated');
  assert.deepEqual(calls, { catalogue: 2, fields: 1, sample: 2 });
  version = 'rechecked';
  await store.restore();
  await read('fixture_rechecked');
  version = 'other_rights';
  await store.save('https://fixture.invalid/rest/8/OtherRightsFixtureCredential/');
  await read('fixture_other_rights');
  await store.save('https://another.invalid/rest/7/OtherFixtureCredential/');
  await read('another_other_rights');
  assert.deepEqual(calls, { catalogue: 5, fields: 4, sample: 5 });
});
