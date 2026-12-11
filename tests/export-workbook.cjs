const assert = require('node:assert/strict');
const { watch } = require('node:fs');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { PassThrough, Writable } = require('node:stream');
const ExcelJS = require('exceljs');
const { loadExportData } = require('../dist/export-data.cjs');
const { publishWorkbook } = require('../dist/export-jobs.cjs');
const { writeExportWorkbook } = require('../dist/export-workbook.cjs');
const { runExportWorker } = require('../dist/export-worker-client.cjs');

const signal = new AbortController().signal;
const long = 'Д'.repeat(33000) + '\n' + 'строка\n'.repeat(260) + 'конец';
const sampleDeal = { id: 1, categoryId: 0, title: long, contactId: 10, contactIds: [10, 20], companyId: 30 };
const sampleContact = { id: 10, name: 'Иван', lastName: 'Иванов', secondName: 'Иванович', fm: [
  { typeId: 'PHONE', value: '+7 900 123-45-67' }, { typeId: 'EMAIL', value: 'ivan@example.com' },
] };
const sampleCompany = { id: 30, title: 'Компания' };
const config = {
  datasets: [{
    source: { kind: 'deals', categoryId: 0 }, columns: ['title', 'contactId', 'companyId', 'emptyField'],
    name: 'Сделки', columnTitles: { title: 'Название', contactId: 'Контакт', companyId: 'Компания' },
  }], comments: true, linkedContacts: true, linkedCompanies: true, intervalMs: 0,
};
const lookupIds = [];
async function request(method, options) {
  if (method === 'crm.timeline.comment.list') {
    return { total: 1, result: [{
      ID: 400, ENTITY_ID: 1, ENTITY_TYPE: 'deal', CREATED: '2026-11-25T15:58:00+03:00',
      AUTHOR_ID: '7', COMMENT: 'Получено', FILES: { 2: { id: '2', name: 'Документ.pdf' } },
    }] };
  }
  assert.equal(method, 'crm.item.list');
  if (options.entityTypeId === 3) lookupIds.push(options.filter['@id']);
  const items = { 2: [sampleDeal], 3: options.filter['@id']?.includes('10') ? [sampleContact] : [], 4: [sampleCompany] };
  return { total: items[options.entityTypeId].length, result: { items: items[options.entityTypeId] } };
}

async function verifyWorkbook(file) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(file);
  const sheet = workbook.getWorksheet('Сделки');
  assert.equal(sheet.getCell('A2').value, 'См. лист «Части значений»');
  assert.equal(sheet.getCell('B2').value, 'Иван Иванов Иванович\nТелефон: +7 900 123-45-67\nEmail: ivan@example.com');
  assert.equal(sheet.getCell('B2').alignment.wrapText, true);
  assert.equal(sheet.getCell('C2').value, 'Компания');
  assert.equal(sheet.getCell('D2').value, null);
  assert.match(sheet.getCell('E2').value, /^25\.11\.2026 15:58 · Комментарий №400 · ID автора 7\nПолучено\nФайлы: .*Документ\.pdf$/);
  assert.deepEqual(workbook.getWorksheet('Связи с контактами').getRow(2).values.slice(1), ['1', '10', 'Получена']);
  assert.deepEqual(workbook.getWorksheet('Связи с контактами').getRow(3).values.slice(1), ['1', '20', 'Запись недоступна']);
  assert.deepEqual(workbook.getWorksheet('Связи с компаниями').getRow(2).values.slice(1), ['1', '30', 'Получена']);
  assert.deepEqual(workbook.getWorksheet('Указатель сделок').getRow(2).values.slice(1), ['1', 'Сделки', 2]);
  const pieces = workbook.getWorksheet('Части значений').getColumn(6).values.slice(2);
  assert.equal(pieces.join(''), long);
  assert.ok(pieces.length >= 3);

  const streaming = new ExcelJS.stream.xlsx.WorkbookReader(file, { styles: 'cache' });
  const worksheets = [];
  for await (const worksheet of streaming) {
    worksheets.push(worksheet.name);
    for await (const row of worksheet) {
      if (worksheet.name === 'Сделки' && row.number === 2) assert.equal(row.getCell(2).text, sheet.getCell('B2').text);
    }
  }
  assert.deepEqual(worksheets, workbook.worksheets.map(worksheet => worksheet.name));
}

async function verifyCancellation(data, file, original) {
  const reason = Error('Контрольная отмена');
  const controller = new AbortController();
  let pending = false;
  let chunks = 0;
  const output = new Writable({
    write(_chunk, _encoding, callback) {
      chunks++;
      if (!pending) {
        pending = true;
        queueMicrotask(() => controller.abort(reason));
      }
      callback();
    },
  });
  await assert.rejects(writeExportWorkbook(data, output, { signal: controller.signal }), error => error === reason);
  assert.ok(chunks > 0 && output.destroyed);

  const publication = new AbortController();
  const watcher = watch(dirname(file), (_event, name) => {
    if (name?.startsWith('.bitrix-')) publication.abort(reason);
  });
  try {
    await assert.rejects(publishWorkbook(file, data, publication.signal, () => assert.fail('Cancelled publication')), error => error === reason);
  } finally {
    watcher.close();
  }
  assert.deepEqual(await readFile(file), original);
  assert.ok(!(await readdir(dirname(file))).some(name => name.startsWith('.bitrix-')));
}

async function verifyGlob(directory) {
  const fromExcel = createRequire(require.resolve('exceljs'));
  const archiver = fromExcel('archiver')('zip');
  const output = new PassThrough();
  const finished = once(output, 'end');
  const names = [];
  archiver.once('entry', entry => names.push(entry.name));
  archiver.pipe(output);
  output.resume();
  await writeFile(join(directory, 'report.txt'), 'fixture');
  const fromArchiver = createRequire(fromExcel.resolve('archiver'));
  assert.deepEqual(fromArchiver('archiver-utils').file.expand({ cwd: directory }, ['*.txt']), ['report.txt']);
  archiver.glob('*.txt', { cwd: directory });
  await archiver.finalize();
  await finished;
  assert.deepEqual(names, ['report.txt']);
}


test('exports and reads XLSX, preserving long values and links and honoring cancellation', { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'getbitrixlead-xlsx-audit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const destination = join(directory, 'sample.xlsx');
  const data = await loadExportData({ config, request, signal });
  assert.deepEqual(lookupIds, [['10', '20']]);
  await publishWorkbook(destination, data, signal, () => {});
  await verifyWorkbook(destination);
  const original = await readFile(destination);
  await verifyCancellation(data, destination, original);
  await verifyGlob(directory);
});

test('cancels a worker waiting for a REST response without publishing a file', { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'getbitrixlead-worker-cancel-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const controller = new AbortController();
  const result = runExportWorker({
    config,
    signal: controller.signal,
    request: async () => {
      controller.abort();
      return new Promise(() => {});
    },
  }, join(directory, 'cancelled.xlsx'), {
    onProgress() {},
    onWriting() { assert.fail('Cancelled export started writing'); },
    onSaving() { assert.fail('Cancelled export started saving'); },
  });
  await assert.rejects(result, { name: 'AbortError' });
  assert.deepEqual(await readdir(directory), []);
});

test('rejects duplicate deal IDs in a worker before publishing the workbook', { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'getbitrixlead-worker-duplicate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const result = runExportWorker({
    config,
    signal,
    request: async (_method, { order }) => ({
      total: 2,
      result: { items: order.id === 'DESC' ? [{ id: 1 }, { id: 1 }] : [sampleDeal, sampleDeal] },
    }),
  }, join(directory, 'duplicate.xlsx'), {
    onProgress() {},
    onWriting() { assert.fail('Invalid export started writing'); },
    onSaving() { assert.fail('Invalid export started saving'); },
  });
  await assert.rejects(result, /повторяющаяся сделка/);
  assert.deepEqual(await readdir(directory), []);
});
