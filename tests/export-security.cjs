const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter, once } = require('node:events');
const { spawn } = require('node:child_process');
const { mkdir, mkdtemp, lstat, readFile, readdir, rm, stat, symlink, open, unlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createRequire } = require('node:module');
const Module = require('node:module');
const unzipper = createRequire(require.resolve('exceljs'))('unzipper');
const { ExportRecovery, exportReceipt } = require('../dist/export-recovery.cjs');

const token = 'GetBitrixLeadSyntheticToken_Ab24';
const foreignToken = 'SyntheticOtherPortalCredential';
const attachment = 'SyntheticPrivateAttachmentTicket';
const webhook = 'https://portal.invalid/rest/12/' + token + '/';
const alternate = 'https://other.invalid/rest/43/' + foreignToken + '/crm.item.list';
const hex = [...token].map((character) => character.charCodeAt(0).toString(16));
const encoded = hex.map((byte) => '%' + byte).join('');
const nestedEncoding = hex.map((byte) => '%25' + byte).join('');
const unicode = hex.map((byte) => '\\u00' + byte).join('');
const entity = [...token].map((character) => '&#' + character.charCodeAt(0) + ';').join('');
const markers = [token, foreignToken, attachment, encoded, nestedEncoding, unicode, entity, '\\u00' + hex.slice(0, 4).join('\\u00')];
const crmDate = '2026-11-25T15:58:00+03:00';

function noMarkers(value, location) {
  for (const marker of markers) assert.equal(value.includes(marker), false, location + ' contains a synthetic secret');
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'getbitrixlead-security-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('exports and returns only masked CRM data through the normal main-process routes', { timeout: 20_000 }, async (t) => {
  const directory = await fixture(t);
  const destination = join(directory, token + '.xlsx');
  const handlers = new Map();
  const logs = [];
  const publicValues = [];
  let dialogs = 0;
  const destinationChosen = Promise.withResolvers();
  const ready = new EventEmitter();
  const frame = {};
  const contents = {
    mainFrame: frame, on() {}, setWindowOpenHandler() {}, isDestroyed: () => false,
    send(_channel, payload) { publicValues.push(structuredClone(payload)); },
  };
  const fakeElectron = {
    app: {
      isPackaged: true,
      whenReady: async () => {},
      requestSingleInstanceLock: () => true,
      getPath: () => directory,
      on() {},
      exit() { ready.emit('failed'); },
    },
    safeStorage: { isAsyncEncryptionAvailable: async () => false },
    BrowserWindow: class extends EventEmitter {
      webContents = contents;
      isDestroyed() { return false; }
      async loadFile() { ready.emit('ready'); }
    },
    dialog: { showSaveDialog: async () => { dialogs++; return destinationChosen.promise; } },
    ipcMain: { handle(channel, action) { handlers.set(channel, action); }, removeHandler() {} },
    shell: { openPath: async (path) => path === destination ? '' : 'bad path' },
  };
  const originalLoad = Module._load;
  t.mock.method(console, 'warn', (...args) => logs.push(String(args)));
  t.mock.method(console, 'error', (...args) => logs.push(String(args)));
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const method = new URL(url).pathname.split('/').at(-1);
    const { entityTypeId, filter, select, order } = JSON.parse(request.body);
    if (method === 'scope.json') return Response.json({ result: ['crm', token] });
    if (method === 'crm.category.list.json') {
      return Response.json({ result: { categories: [{ id: 0, name: 'Воронка ' + webhook }] } });
    }
    if (method === 'crm.item.fields.json') {
      return Response.json({ result: { fields: { title: {
        title: 'Заголовок ' + token, type: 'enumeration',
        items: [{ ID: token, VALUE: 'Приватно' }, { ID: '1', VALUE: unicode }],
      } } } });
    }
    if (method === 'crm.timeline.comment.list.json') {
      return Response.json({ total: 1, result: [{
        ID: 40, ENTITY_ID: 1, ENTITY_TYPE: 'deal', CREATED: crmDate, AUTHOR_ID: 9,
        COMMENT: [entity, alternate, 'читаемый комментарий'].join(' '),
        FILES: { 7: { id: '7', name: 'Договор.pdf', downloadUrl: 'https://portal.invalid/?auth=' + attachment } },
      }] });
    }
    assert.equal(method, 'crm.item.list.json');
    if (!filter && select?.length === 1 && select[0] === 'id') return Response.json({ result: { items: [] } });
    if (entityTypeId === 3) {
      return Response.json({ total: 1, result: { items: [{
        id: 20, name: 'Контакт', notes: { [token]: nestedEncoding, previewUrl: 'https://portal.invalid/' + attachment },
      }] } });
    }
    if (order?.id === 'DESC') return Response.json({ total: 1, result: { items: [{ id: 1 }] } });
    return Response.json({ total: 1, result: { items: [{
      id: 1, categoryId: 0, contactId: 20, contactIds: [20], title: token + ' ' + alternate,
      nested: { [token]: [encoded, unicode, 'https://public.invalid/example'] },
      longText: 'x'.repeat(32900) + nestedEncoding + '\u0003' + token,
      fileUpload: { 5: { id: 5, name: 'Акт.pdf', size: '20', fileId: '6',
        arbitrary: attachment, signedUrl: 'https://portal.invalid/?ticket=' + attachment } },
    }] } });
  });

  Module._load = function (name, ...args) {
    return name === 'electron' ? fakeElectron : originalLoad.call(this, name, ...args);
  };
  try {
    const registration = once(ready, 'ready');
    require('../dist/main.cjs');
    await registration;
  } finally {
    Module._load = originalLoad;
  }

  async function invoke(name, value) {
    const channel = 'bitrix:' + name;
    const response = await handlers.get(channel)({ sender: contents, senderFrame: frame }, value);
    publicValues.push(response);
    return response;
  }
  const connection = await invoke('save-connection', webhook);
  assert.deepEqual(connection.scopes.codes, ['crm']);
  await invoke('restore-connection');
  await invoke('list-pipelines');
  const fields = await invoke('list-fields', { kind: 'deals', categoryId: 0 });
  assert.deepEqual(Object.keys(fields.data.find((field) => field.code === 'title').format.options), ['1']);

  assert.equal((await invoke('start-export', 'я'.repeat(150_000))).kind, 'error');
  assert.equal(dialogs, 0);
  const config = JSON.stringify({
    datasets: [{
      source: { kind: 'deals', categoryId: 0 }, name: 'Воронка ' + token,
      columns: ['title', 'nested', 'longText', 'fileUpload', token], fileColumns: ['fileUpload'],
      columnTitles: { title: 'Имя ' + unicode },
    }], intervalMs: 0, comments: true, linkedContacts: true, linkedCompanies: false,
  });
  const started = invoke('start-export', config);
  try {
    await assert.rejects(invoke('start-export', config), /Операция уже выполняется/);
    assert.equal(dialogs, 1);
  } finally {
    destinationChosen.resolve({ filePath: destination, canceled: false });
  }
  const { id } = await started;
  assert.ok(id);
  let job;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    [job] = (await invoke('list-exports')).jobs;
    if (job.phase === 'done' || job.phase === 'failed') break;
    await delay(10);
  }
  assert.equal(job.phase, 'done', job.error);
  assert.equal(job.rest.attempts['crm.timeline.comment.list'], 1);
  assert.match(job.path, /скрыто/);
  assert.equal((await stat(destination)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(join(directory, 'export-recovery')), []);
  assert.equal(await invoke('open-export', id), true);
  await invoke('forget-connection');
  await invoke('list-exports');

  const workbook = await unzipper.Open.file(destination);
  let xml = '';
  for (const part of workbook.files) {
    const text = (await part.buffer()).toString('utf8');
    noMarkers(text, part.path);
    xml += text;
  }
  for (const expected of ['Договор.pdf', 'Акт.pdf', 'читаемый комментарий', 'https://public.invalid/example', 'Части значений']) {
    assert.ok(xml.includes(expected), expected);
  }
  noMarkers(JSON.stringify(publicValues), 'IPC response');
  noMarkers(logs.join('\n'), 'logs');
});

test('recovers a staged XLSX after SIGKILL and preserves unrelated files', { timeout: 20_000 }, async (t) => {
  const directory = await fixture(t);
  const output = join(directory, 'books');
  const receipts = join(directory, 'recovery');
  const destination = join(output, 'existing.xlsx');
  await mkdir(output);
  await writeFile(destination, 'existing workbook');
  const foreign = join(output, '.bitrix-d6e91228-93f7-4b50-a0d0-e56224d442c1.tmp');
  await writeFile(foreign, 'unregistered file');
  const replaced = join(output, '.bitrix-10e52aca-9306-40a2-9f6e-37d8612f3a6c.tmp');

  const recovery = new ExportRecovery(receipts);
  const original = await open(replaced, 'wx', 0o600);
  await recovery.record(exportReceipt(replaced, await original.stat({ bigint: true })));
  await original.close();
  await unlink(replaced);
  await symlink(destination, replaced);

  const jobs = require.resolve('../dist/export-jobs.cjs');
  const recoveryModule = require.resolve('../dist/export-recovery.cjs');
  const childCode = `
    const { publishWorkbook } = require(process.argv[1]);
    const { ExportRecovery } = require(process.argv[2]);
    const related = { links: [], rows: [], unavailableIds: [], unverifiedDealIds: [] };
    const data = { datasets: [{ source: { kind: 'leads' }, columns: ['title'],
      rows: [{ id: '1', values: { title: 'Interrupted fixture' } }] }], contacts: related, companies: related };
    const signal = new AbortController().signal;
    publishWorkbook(process.argv[3], data, signal, () => process.kill(process.pid, 'SIGKILL'),
      { recovery: new ExportRecovery(process.argv[4]) }).catch(() => { process.exitCode = 2; });
  `;
  const child = spawn(process.execPath, ['-e', childCode, jobs, recoveryModule, destination, receipts], { stdio: 'ignore' });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);

  const names = await readdir(output);
  const staged = names.filter((name) => name.startsWith('.bitrix-') && ![foreign, replaced].includes(join(output, name)));
  assert.equal(staged.length, 1);
  const stagedPath = join(output, staged[0]);
  const stats = await stat(stagedPath);
  assert.ok(stats.size > 0);
  assert.equal(stats.mode & 0o777, 0o600);
  assert.equal((await stat(receipts)).mode & 0o777, 0o700);

  assert.equal(await new ExportRecovery(receipts).recover(), 0);
  await assert.rejects(lstat(stagedPath), { code: 'ENOENT' });
  assert.equal(await readFile(destination, 'utf8'), 'existing workbook');
  assert.equal(await readFile(foreign, 'utf8'), 'unregistered file');
  assert.ok((await lstat(replaced)).isSymbolicLink());
  assert.deepEqual(await readdir(receipts), []);
});
