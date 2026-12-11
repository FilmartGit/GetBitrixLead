const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { resolve, join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const Module = require('node:module');
const dist = resolve(process.argv[2] ?? 'dist');
const originalLoad = Module._load;
Module._load = function (name, ...args) {
  return name === 'electron'
    ? { safeStorage: { isAsyncEncryptionAvailable: async () => false } }
    : originalLoad.call(this, name, ...args);
};
const { ConnectionStore } = require(join(dist, 'connection-store.cjs'));
Module._load = originalLoad;
const { loadExportData } = require(join(dist, 'export-data.cjs'));

const calls = {};
const deals = Array.from({ length: 12 }, (_, i) => ({
  id: i + 1, categoryId: 0, title: 'Сделка ' + (i + 1), contactId: 8, contactIds: [8], companyId: 9,
}));
globalThis.fetch = async (url, options) => {
  const method = new URL(url).pathname.split('/').at(-1).replace(/\.json$/, '');
  const params = JSON.parse(options.body);
  calls[method] = (calls[method] ?? 0) + 1;
  await delay(10, undefined, { signal: options.signal });
  if (method === 'scope') return Response.json({ result: ['crm'] });
  if (method === 'crm.category.list') return Response.json({ result: { categories: [{ id: 0, name: 'Воронка' }] } });
  if (method === 'crm.item.fields') return Response.json({ result: { fields: { title: { title: 'Название', type: 'string' } } } });
  if (method === 'crm.timeline.comment.list') {
    return Response.json({ total: 1, result: [{
      ID: 1, ENTITY_ID: params.filter.ENTITY_ID, ENTITY_TYPE: 'deal', COMMENT: 'Фикстура',
    }] });
  }
  assert.equal(method, 'crm.item.list');
  if (params.entityTypeId === 3) return Response.json({ total: 1, result: { items: [{ id: 8, name: 'Контакт' }] } });
  if (params.entityTypeId === 4) return Response.json({ total: 1, result: { items: [{ id: 9, title: 'Компания' }] } });
  const items = params.order?.id === 'DESC' ? [...deals].reverse() : deals;
  return Response.json({ total: items.length, result: { items } });
};

(async () => {
  const store = new ConnectionStore('/fixture-never-written');
  const start = performance.now();
  await store.save('https://fixture.example/rest/1/BenchmarkCredentialFixture/');
  for (let index = 0; index < 3; index++) {
    assert.equal((await store.listPipelines()).ok, true);
    assert.equal((await store.listFields({ kind: 'deals', categoryId: 0 })).ok, true);
  }
  const config = {
    datasets: [{ source: { kind: 'deals', categoryId: 0 }, columns: ['id', 'title', 'contactId', 'companyId'] }],
    comments: true, linkedContacts: true, linkedCompanies: true, intervalMs: 0,
  };
  const output = [];
  for (let index = 0; index < 2; index++) {
    const handle = store.enqueueExport(config, (context) => loadExportData(context), () => {});
    const data = await handle.result;
    assert.equal(data.datasets[0].rows.length, deals.length);
    output.push({
      rows: [...data.datasets[0].rows],
      comments: deals.map(({ id }) => [...(data.timelineComments.get(String(id)) ?? [])]),
      contacts: [...data.contacts.links],
      companies: [...data.companies.links],
    });
  }
  console.log(JSON.stringify({
    elapsedMs: Math.round(performance.now() - start),
    calls,
    total: Object.values(calls).reduce((sum, count) => sum + count, 0),
    dataHash: createHash('sha256').update(JSON.stringify(output)).digest('hex'),
  }));
})().catch((error) => { console.error(error.message); process.exitCode = 1; });
