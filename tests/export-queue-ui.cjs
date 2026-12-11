const assert = require('node:assert/strict');
const { access, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const Module = require('node:module');
const electron = require('electron');
const { Workbook } = require('exceljs');

const config = {
  datasets: [{ source: { kind: 'leads' }, columns: ['title'] }],
  comments: false, linkedContacts: false, linkedCompanies: false, intervalMs: 0,
};

async function test() {
  const profile = await mkdtemp(join(tmpdir(), 'getbitrixlead-queue-ui-'));
  electron.app.setPath('userData', profile);
  process.env.XDG_DATA_HOME = profile;
  await writeFile(join(profile, 'bitrix-webhook.bin'), 'test fixture');

  let snapshotCalls = 0;
  let notifications = 0;
  let destinationCount = 0;
  let exportCalls = 0;
  const opened = [];
  const delayedSnapshot = Promise.withResolvers();
  const releaseQueued = Promise.withResolvers();
  const openDialog = async () => ({ canceled: false, filePath: join(profile, 'book-' + (++destinationCount) + '.xlsx') });
  const openFile = async (path) => { await access(path); opened.push(path); return ''; };

  const originalHandle = electron.ipcMain.handle.bind(electron.ipcMain);
  electron.ipcMain.handle = (channel, callback) => originalHandle(channel, async (...args) => {
    if (channel === 'bitrix:start-export') exportCalls++;
    const result = await callback(...args);
    if (channel === 'bitrix:list-exports' && ++snapshotCalls === 1) await delayedSnapshot.promise;
    return result;
  });
  electron.app.on('browser-window-created', (_event, window) => {
    const contents = window.webContents;
    const send = contents.send.bind(contents);
    contents.send = (channel, ...args) => {
      if (channel === 'bitrix:export-change') notifications++;
      send(channel, ...args);
    };
  });

  globalThis.fetch = async (url, options) => {
    const method = new URL(url).pathname.split('/').at(-1);
    if (method === 'scope.json') return Response.json({ result: ['crm'] });
    if (method === 'crm.item.fields.json') {
      return Response.json({ result: { fields: { title: { title: 'Название', type: 'string' } } } });
    }
    assert.equal(method, 'crm.item.list.json');
    const { entityTypeId, filter, order } = JSON.parse(options.body);
    if (filter?.fixture) return new Response('{}', { status: 429, headers: { 'Retry-After': '120' } });
    if (entityTypeId === 1 && order?.id === 'ASC') {
      return Response.json({ total: 1, result: { items: [{ id: 1, title: 'Контрольный лид' }] } });
    }
    return Response.json({ result: { items: [] } });
  };

  const originalLoad = Module._load;
  Module._load = function (name, parent, ...rest) {
    if (name === 'electron' && parent?.filename.endsWith('/dist/export-jobs.cjs')) {
      return { app: electron.app, dialog: { showSaveDialog: openDialog }, shell: { openPath: openFile } };
    }
    if (name === 'electron' && parent?.filename.endsWith('/dist/connection-store.cjs')) {
      return { safeStorage: { decryptStringAsync: async () => ({
        result: 'https://fixture.invalid/rest/1/SyntheticQueueCredential123/', shouldReEncrypt: false,
      }) } };
    }
    if (name === './export-worker-client.cjs' && parent?.filename.endsWith('/dist/export-jobs.cjs')) {
      const { runExportWorker } = originalLoad.call(this, name, parent, ...rest);
      return {
        async runExportWorker(context, path, events, options) {
          const { request, signal } = context;
          if (basename(path) === 'book-1.xlsx') await request('crm.item.list', { filter: { fixture: true } });
          await releaseQueued.promise;
          signal.throwIfAborted();
          if (basename(path) === 'book-100.xlsx') return runExportWorker(context, path, events, options);
          events.onProgress({ key: 'leads', title: 'Лиды', stage: 'records', pages: 1, records: 1, complete: true });
          events.onWriting();
          await writeFile(path, 'test workbook');
          events.onSaving();
          return { warnings: 0 };
        },
      };
    }
    return originalLoad.call(this, name, parent, ...rest);
  };
  try {
    require(process.argv[2] ? join(resolve(process.argv[2]), 'dist/main.cjs') : '../dist/main.cjs');
  } finally {
    Module._load = originalLoad;
  }

  async function until(check, label) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await delay(25);
    }
    throw new Error('Timed out: ' + label);
  }

  try {
    await until(() => electron.BrowserWindow.getAllWindows().length, 'main window');
    const [window] = electron.BrowserWindow.getAllWindows();
    const js = async (script) => {
      try {
        return await window.webContents.executeJavaScript(script);
      } catch (error) {
        throw new Error('Renderer action failed: ' + script.slice(0, 140), { cause: error });
      }
    };
    window.webContents.on('console-message', (details) => {
      if (details.level === 'error') console.error(details.message);
    });
    const cssQueue = 'section[aria-label="Очередь выгрузок"]';
    const nav = (text) => js(`[...document.querySelectorAll('nav button')].find(b=>b.textContent.trim()===${JSON.stringify(text)})?.click()`);
    const button = (text) => `[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)})`;
    const click = (text) => js(`${button(text)}.click()`);
    const visibleCards = () => js(`document.querySelectorAll(${JSON.stringify(cssQueue+' > ol > li')}).length`);
    const isFocused = () => js(`document.activeElement === document.querySelector(${JSON.stringify(cssQueue)})`);
    const item = (n) => `[...document.querySelectorAll(${JSON.stringify(cssQueue+' > ol > li')})].find(card=>card.textContent.includes('/book-${n}.xlsx'))`;
    const cancel = (n) => js(`${item(n)}.querySelector('button').click()`);

    await until(() => js(`!!${button('Выгрузка')}`), 'connection restored');
    await nav('Выгрузка');
    await until(() => snapshotCalls === 1, 'initial snapshot request');
    await js("[...document.querySelectorAll('label')].find(l=>l.textContent.trim()==='Лиды').querySelector('input').click()");
    await until(() => js("[...document.querySelectorAll('label')].some(l=>l.textContent.trim()==='Название')"), 'fields loaded');
    await js("[...document.querySelectorAll('label')].find(l=>l.textContent.trim()==='Название').querySelector('input').click()");
    await click('Применить настройки');
    await until(() => js(`!!${button('Выгрузить в Excel')}`), 'export button');
    assert.equal((await js("window.bitrix.startExport('я'.repeat(150000))")).kind, 'error');
    assert.equal(exportCalls, 0, 'preload rejects oversized UTF-8 before invoking IPC');
    await click('Выгрузить в Excel');
    await until(() => notifications >= 3, 'queued/loading/retry notifications before stale snapshot');
    delayedSnapshot.resolve();
    await until(async () => await visibleCards() === 1 && await isFocused(), 'first job and focus after stale snapshot');
    const retryText = () => js(`${item(1)}.textContent.match(/через (\\d+:\\d+)/)?.[1]`);
    const firstText = await retryText();
    assert.ok(firstText);
    await until(async () => (await retryText()) !== firstText, 'local countdown tick');
    assert.equal(snapshotCalls, 1, 'countdown sends no snapshot requests');

    await nav('Подключение');
    await until(() => js(`!document.querySelector(${JSON.stringify(cssQueue)})`), 'queue unmounted');
    await delay(1100);
    assert.equal(snapshotCalls, 1, 'hidden tab sends no requests');
    await nav('Выгрузка');
    await until(async () => snapshotCalls === 2 && await visibleCards() === 1, 'queue restored after reopening tab');

    const queued = await js(`(async () => {
      const results = [];
      for (let i=0; i<98; i++) results.push(await window.bitrix.startExport(${JSON.stringify(JSON.stringify(config))}));
      return results;
    })()`);
    assert.equal(queued.length, 98);
    queued.forEach((result) => assert.equal(result.kind, 'queued'));
    await js(`${button('Выгрузить в Excel')}.focus(); ${button('Выгрузить в Excel')}.click()`);
    await until(async () => await visibleCards() === 100 && await isFocused(), '100 cards and focus for the last queued job');
    assert.equal(snapshotCalls, 2);

    await js('window.scrollTo(0, document.documentElement.scrollHeight)');
    await delay(200);
    const offscreenText = await retryText();
    await delay(1100);
    assert.equal(await retryText(), offscreenText, 'offscreen countdown stops ticking');
    await js(`document.querySelector(${JSON.stringify(cssQueue)}).scrollIntoView()`);
    await until(async () => (await retryText()) !== offscreenText, 'countdown resumes when visible');

    const start = () => js(`window.bitrix.startExport(${JSON.stringify(JSON.stringify(config))})`);
    assert.equal((await start()).kind, 'queued');
    const rejected = await start();
    assert.equal(rejected.kind, 'error');
    assert.match(rejected.message, /Очередь выгрузок заполнена/);
    assert.equal(destinationCount, 101, 'a full queue does not open a save dialog');
    await cancel(2);
    await until(() => js(`${item(2)}.textContent.includes('Отменено')`), 'queued job cancelled');
    assert.equal((await start()).kind, 'queued');
    assert.equal(destinationCount, 102);
    await cancel(1);
    await until(() => js(`${item(1)}.textContent.includes('Отменено')`), 'active job cancelled');
    assert.equal(snapshotCalls, 2, 'cancel sends no snapshot requests');

    releaseQueued.resolve();
    await until(async () => await visibleCards() === 50 && await js(`${item(102)}?.textContent.includes('Готово')`), '50 newest completed jobs');
    assert.equal(await js(`!!${item(2)}`), false);
    assert.equal(await js(`!!${item(100)}`), true);
    await js(`[...${item(100)}.querySelectorAll('button')].find(b=>b.textContent.trim()==='Открыть').click()`);
    await until(() => opened.length === 1, 'open completed file');
    assert.equal(opened[0], join(profile, 'book-100.xlsx'));
    const workbook = new Workbook();
    await workbook.xlsx.readFile(opened[0]);
    assert.equal(workbook.worksheets[0].getCell('A1').value, 'Название');
    assert.equal(workbook.worksheets[0].getCell('A2').value, 'Контрольный лид');
    assert.equal(await js(`window.bitrix.openExport(${JSON.stringify(queued[1].id)})`), false);
    assert.equal(snapshotCalls, 2);

    const idleNotifications = notifications;
    await delay(1200);
    assert.equal(snapshotCalls, 2, 'idle visible tab sends no snapshot requests');
    assert.equal(notifications, idleNotifications, 'idle receives no change notifications');
    await nav('Подключение');
    await until(() => js(`!document.querySelector(${JSON.stringify(cssQueue)})`), 'queue unmounted after completion');
    await nav('Выгрузка');
    await until(async () => snapshotCalls === 3 && await visibleCards() === 50, 'history restored after reopening');
    console.log(JSON.stringify({
      packaged: Boolean(process.argv[2]), queuedJobs: 102, capacityRefusal: true, finishedCards: 50,
      snapshotCalls, notifications, idleRequests: 0, workbookRead: basename(opened[0]),
    }));
    window.destroy();
  } finally {
    delayedSnapshot.resolve();
    releaseQueued.resolve();
    await rm(profile, { recursive: true, force: true });
  }
}

test().then(() => electron.app.exit(0), (error) => {
  console.error(error);
  electron.app.exit(1);
});
