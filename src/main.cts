import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { join } from 'node:path';
import { ConnectionStore } from './connection-store.cjs';
import { ExportJobs } from './export-jobs.cjs';

async function openWindow() {
  const window = new BrowserWindow({
    width: 900,
    height: 600,
    minWidth: 560,
    autoHideMenuBar: true,
    icon: join(__dirname, 'renderer', 'app.ico'),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const store = new ConnectionStore(join(app.getPath('userData'), 'bitrix-webhook.bin'));
  const exports = new ExportJobs(store, window);
  let pending = false;
  let closing = false;
  function handle<T>(
    channel: string,
    action: (value: unknown) => T | Promise<T>,
    { exclusive = true, allowDuringExport = false } = {},
  ) {
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, value: unknown) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
        throw new Error('Недоступный источник запроса.');
      }
      if (!exclusive) return action(value);
      if (closing) throw new Error('Приложение закрывается.');
      if (exports.busy && !allowDuringExport) throw new Error('Дождитесь завершения выгрузок.');
      if (pending) throw new Error('Операция уже выполняется.');
      pending = true;
      try {
        return await action(value);
      } finally {
        pending = false;
      }
    });
    window.once('closed', () => ipcMain.removeHandler(channel));
  }
  handle('bitrix:save-connection', (value) => store.save(value));
  handle('bitrix:restore-connection', () => store.restore());
  handle('bitrix:forget-connection', () => store.forget());
  handle('bitrix:list-pipelines', () => store.listPipelines());
  handle('bitrix:list-fields', (source) => store.listFields(source));
  handle('bitrix:start-export', (config) => exports.start(config), { allowDuringExport: true });
  handle('bitrix:list-exports', () => exports.list(), { exclusive: false });
  handle('bitrix:cancel-export', (id) => exports.cancel(id), { exclusive: false });
  handle('bitrix:open-export', (id) => exports.open(id), { exclusive: false });

  window.on('close', (event) => {
    if (!exports.busy) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    void exports.shutdown().then(() => window.close());
  });

  await window.loadFile(join(__dirname, 'renderer', 'index.html'));
}

if (app.requestSingleInstanceLock()) {
  if (process.platform === 'win32') app.setAppUserModelId('GetBitrixLead.Desktop');
  app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.whenReady().then(openWindow).catch(() => {
    console.error('Не удалось открыть приложение.');
    app.exit(1);
  });
} else {
  app.quit();
}

app.on('window-all-closed', () => app.quit());
