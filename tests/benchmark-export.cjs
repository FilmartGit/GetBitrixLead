const { createHash } = require('node:crypto');
const { mkdtemp, rm } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { performance } = require('node:perf_hooks');
const { createRequire } = require('node:module');
const fs = require('node:fs');
const [compiledDir, countArg, scenario = 'complete'] = process.argv.slice(2);
const size = Number(countArg);
if (!compiledDir || !Number.isSafeInteger(size) || size < 1 || !['complete', 'cancel'].includes(scenario)) {
  throw new Error('Usage: node tests/benchmark-export.cjs <compiled dist folder> <row count> [complete|cancel]');
}
const modules = resolve(compiledDir);
const unzipper = createRequire(require.resolve('exceljs'))('unzipper');
const columns = ['id', 'title', 'comments', 'contactId', 'contactIds', 'companyId', 'emptyField', 'assignedById', 'stageId'];
const config = { datasets: [{ source: {kind: 'deals', categoryId: 0}, columns }], intervalMs: 0,
  comments: true, linkedContacts: true, linkedCompanies: true };
const entity = (id, kind) => kind === 3 ? {id, name: 'Контакт ' + id, fm: [{typeId:'PHONE',value:'+7 900 000-01-00'}]} : {id,title:'Компания '+id};
function deal(id) {
  const title = 'Сделка ' + id;
  const comments = Buffer.from((title + ' Проверка данных. ').repeat(52)).toString();
  return { id, title, comments, categoryId: 0, emptyField: null,
    contactId: 10 + id % 50, contactIds: [10 + id % 50, 10 + (id+1)%50],
    companyId: 101 + id % 20, assignedById: 31 + id % 4, stageId: 'NEW' };
}
async function request(method, params) {
  if (method === 'crm.status.list') return { result: [{STATUS_ID:'NEW',NAME:'Новая'}] };
  if (method === 'user.get') return { result: params.filter.ID.map(id=>({ID:id,NAME:'Пользователь '+id})), total: params.filter.ID.length };
  if (method === 'crm.timeline.comment.list') {
    const dealId = params.filter.ENTITY_ID;
    return { result: [{ID:1,ENTITY_ID:dealId,ENTITY_TYPE:'deal',CREATED:'2026-12-11T10:30:00+03:00',COMMENT:'Запись к сделке '+dealId}], total: 1 };
  }
  if (params.entityTypeId !== 2) {
    const items = params.filter['@id'].map(Number).sort((a,b)=>a-b).map(id=>entity(id,params.entityTypeId));
    return { result: {items}, total:items.length };
  }
  const descending = params.order.id === 'DESC';
  const base = descending ? size : Number(params.filter['>id']) + 1;
  const total = descending ? size : size - base + 1;
  const length = Math.min(50, total);
  const items = Array.from({length}, (_,i)=>descending ? {id:base-i} : deal(base+i));
  return {result:{items},total,next:total>50?50:undefined};
}
(async () => {
  const directory = await mkdtemp(join(tmpdir(), 'getbitrixlead-perf-'));
  const file = join(directory, 'fixture.xlsx');
  const controller = new AbortController();
  const initialRss = process.memoryUsage().rss;
  let maxRss = initialRss;
  let maxLagMs = 0;
  let last = performance.now();
  let cancelAt, desiredCancel, timer;
  const started = last;
  const probe = () => {
    const now = performance.now();
    maxLagMs = Math.max(maxLagMs, now - last - 10);
    last = now;
    maxRss = Math.max(maxRss, process.memoryUsage().rss);
  };
  const measurement = setInterval(probe, 10);
  function writing() {
    probe();
    if (scenario === 'cancel') {
      desiredCancel = performance.now() + 100;
      timer = setTimeout(() => { cancelAt = performance.now(); controller.abort(); }, 100);
    }
  }
  let cancelled = false;
  try {
    if (fs.existsSync(join(modules, 'export-worker-client.cjs'))) {
      const { runExportWorker } = require(join(modules, 'export-worker-client.cjs'));
      await runExportWorker({ config, request, signal: controller.signal }, file,
        { onProgress() {}, onWriting: writing, onSaving() {} });
    } else {
      const { loadExportData } = require(join(modules, 'export-data.cjs'));
      const { publishWorkbook } = require(join(modules, 'export-jobs.cjs'));
      const data = await loadExportData({config, request, signal: controller.signal});
      writing();
      await publishWorkbook(file, data, controller.signal, () => {});
    }
  } catch (error) {
    if (!controller.signal.aborted || error.name !== 'AbortError') throw error;
    cancelled = true;
  } finally {
    clearTimeout(timer);
    clearInterval(measurement);
    probe();
  }
  const ended = performance.now();
  const highWaterRss = Number(/^VmHWM:\s+(\d+)/m.exec(fs.readFileSync('/proc/self/status', 'utf8'))?.[1]) * 1024;
  const hashes = {};
  if (!cancelled) {
    const directory = await unzipper.Open.file(file);
    for (const item of directory.files.filter(x=>/^xl\/worksheets\/sheet[0-9]+\.xml$/.test(x.path))) {
      const hash = createHash('sha256');
      for await (const chunk of item.stream()) hash.update(chunk);
      hashes[item.path] = hash.digest('hex');
    }
  }
  await rm(directory, { recursive: true, force: true });
  console.log(JSON.stringify({ size, scenario, cancelled, elapsedMs: Math.round(ended-started), initialRss,
    peakRss: Math.max(maxRss, highWaterRss || 0), maxLagMs: Math.round(maxLagMs),
    cancelDispatchMs: cancelAt == null ? null : Math.round(cancelAt-desiredCancel),
    cancelCompleteMs: cancelAt == null ? null : Math.round(ended-cancelAt), hashes }));
})().catch(error=>{console.error(error);process.exitCode=1;});
