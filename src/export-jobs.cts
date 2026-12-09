import { app, dialog, shell, type BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { open, rename, rm, stat } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { ConnectionStore } from './connection-store.cjs';
import { ExportRestError } from './export-queue.cjs';
import { writeExportWorkbook } from './export-workbook.cjs';
import type { ExportConfig } from './export-config.js';
import type { ExportJob, StartExportResult } from './export-job.js';

const knownColumns = /^[a-z][a-z0-9_]*$/i;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isExportConfig(value: unknown): value is ExportConfig {
  if (!object(value) || !Array.isArray(value.datasets) || !value.datasets.length ||
      typeof value.intervalMs !== 'number' || !Number.isSafeInteger(value.intervalMs) || value.intervalMs < 0 ||
      [value.comments, value.linkedContacts, value.linkedCompanies].some((flag) => typeof flag !== 'boolean')) return false;

  const keys = new Set<string>();
  for (const dataset of value.datasets) {
    if (!object(dataset) || !object(dataset.source) || !Array.isArray(dataset.columns) ||
        !dataset.columns.length || dataset.columns.length > 16_384 ||
        dataset.columns.some((code) => typeof code !== 'string' || !knownColumns.test(code)) ||
        new Set(dataset.columns).size !== dataset.columns.length ||
        (dataset.name !== undefined && typeof dataset.name !== 'string')) return false;
    const { columns, fileColumns, columnTitles, columnFormats } = dataset;
    if (columnTitles !== undefined && (!object(columnTitles) ||
        Object.entries(columnTitles).some(([code, title]) => !columns.includes(code) || typeof title !== 'string'))) return false;
    if (columnFormats !== undefined && (!object(columnFormats) ||
        Object.entries(columnFormats).some(([code, format]) => !columns.includes(code) || !object(format) ||
          typeof format.type !== 'string' ||
          (format.directory !== undefined && (typeof format.directory !== 'string' || !knownColumns.test(format.directory))) ||
          (format.options !== undefined && (!object(format.options) ||
            Object.values(format.options).some((label) => typeof label !== 'string')))))) return false;
    if (fileColumns !== undefined && (!Array.isArray(fileColumns) ||
        fileColumns.some((field) => !columns.includes(field)))) return false;

    const { kind, categoryId } = dataset.source;
    if (kind === 'deals') {
      if (typeof categoryId !== 'number' || !Number.isSafeInteger(categoryId) || categoryId < 0) return false;
    } else if (kind !== 'leads' && kind !== 'contacts') return false;
    const key = kind === 'deals' ? 'deals:' + categoryId : kind;
    if (keys.has(key)) return false;
    keys.add(key);
  }
  return true;
}

async function chooseDestination(window: BrowserWindow) {
  const selection = await dialog.showSaveDialog(window, {
    title: 'Сохранить выгрузку Excel',
    defaultPath: join(app.getPath('documents'), 'Bitrix24.xlsx'),
    filters: [{ name: 'Книга Excel', extensions: ['xlsx'] }],
  });
  if (selection.canceled || !selection.filePath) return null;
  if (extname(selection.filePath).toLowerCase() === '.xlsx') return selection.filePath;

  // A name normalized after the native dialog may need its own overwrite confirmation.
  const path = selection.filePath + '.xlsx';
  const exists = await stat(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (!exists) return path;

  const { response } = await dialog.showMessageBox(window, {
    type: 'question',
    message: 'Заменить существующую книгу Excel?',
    detail: path,
    buttons: ['Отмена', 'Заменить'],
    defaultId: 0,
    cancelId: 0,
  });
  return response === 1 ? path : null;
}

export async function publishWorkbook(
  path: string,
  data: Parameters<typeof writeExportWorkbook>[0],
  signal: AbortSignal,
  onSaving: () => void,
) {
  signal.throwIfAborted();
  const temporary = join(dirname(path), '.bitrix-' + randomUUID() + '.tmp');
  const file = await open(temporary, 'wx');
  try {
    // Check before creating the stream so cancellation never leaves an unowned stream.
    signal.throwIfAborted();
    const output = file.createWriteStream();
    await writeExportWorkbook(data, output, { signal });
    await file.close();
    signal.throwIfAborted();
    onSaving();
    await rename(temporary, path);
  } finally {
    await file.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
  }
}

const restFailureMessages: Record<ExportRestError['reason'], string> = {
  network: 'Не удалось связаться с порталом Bitrix24.',
  server: 'Bitrix24 не ответил успешно после повторных попыток.',
  'rate-limit': 'Bitrix24 ограничил запросы; повторы исчерпаны.',
  'operation-time-limit': 'Bitrix24 не снял ограничение времени операции после повторов.',
  auth: 'Bitrix24 не принял вебхук. Проверьте подключение.',
  forbidden: 'У вебхука недостаточно прав для чтения части выбранных данных.',
  plan: 'Текущий тариф Bitrix24 не разрешает этот запрос.',
  blocked: 'REST API заблокирован вручную из-за нагрузки. Обратитесь в поддержку Bitrix24.',
  'invalid-response': 'Bitrix24 вернул неожиданный ответ.',
};

function failureMessage(error: unknown, phase: ExportJob['phase']) {
  if (error instanceof ExportRestError) {
    const details = [error.method, error.httpStatus && 'HTTP ' + error.httpStatus].filter(Boolean).join(', ');
    return restFailureMessages[error.reason] + ' (' + details + ')';
  }
  if (error instanceof Error && error.message.startsWith('Не удалось подтвердить полноту выгрузки:')) {
    return error.message;
  }
  if (phase === 'saving') return 'Не удалось заменить файл. Проверьте, не открыт ли он в Excel, и доступна ли папка для записи.';
  if (phase === 'writing') return 'Не удалось сформировать Excel в выбранной папке.';
  return 'Не удалось завершить выгрузку.';
}

interface ManagedJob {
  status: ExportJob;
  cancel: () => void;
  completion: Promise<void>;
}

export class ExportJobs {
  private readonly jobs = new Map<string, ManagedJob>();
  private shuttingDown = false;

  constructor(private readonly store: ConnectionStore, private readonly window: BrowserWindow) {}

  get busy() {
    return [...this.jobs.values()].some(({ status }) =>
      ['queued', 'loading', 'writing', 'saving'].includes(status.phase));
  }

  list() {
    return [...this.jobs.values()].map(({ status }) => status);
  }

  async open(id: unknown) {
    const job = typeof id === 'string' ? this.jobs.get(id) : undefined;
    if (job?.status.phase !== 'done') return false;
    return await shell.openPath(job.status.path) === '';
  }

  cancel(id: unknown) {
    const job = typeof id === 'string' ? this.jobs.get(id) : undefined;
    if (!job || !['queued', 'loading', 'writing'].includes(job.status.phase)) return false;
    job.cancel();
    if (job.status.phase === 'queued') job.status.phase = 'cancelled';
    delete job.status.retry;
    return true;
  }

  async shutdown() {
    this.shuttingDown = true;
    for (const id of this.jobs.keys()) this.cancel(id);
    await Promise.all([...this.jobs.values()].map(({ completion }) => completion));
  }

  async start(value: unknown): Promise<StartExportResult> {
    if (!isExportConfig(value)) return { kind: 'error', message: 'Проверьте наборы данных, колонки и интервал.' };

    try {
      const path = await chooseDestination(this.window);
      if (!path || this.shuttingDown || this.window.isDestroyed()) return { kind: 'cancelled' };
      const status: ExportJob = {
        id: randomUUID(), path, createdAt: Date.now(), datasetCount: value.datasets.length,
        phase: 'queued', progress: [],
      };
      const handle = this.store.enqueueExport(value, async (data, { signal }) => {
        status.phase = 'writing';
        delete status.retry;
        await publishWorkbook(path, data, signal, () => { status.phase = 'saving'; });
        status.warnings = [
          ...data.datasets.flatMap(({ missingFields }) => Object.values(missingFields)),
          data.contacts.unavailableIds.length, data.contacts.unverifiedDealIds.length,
          data.companies.unavailableIds.length, data.companies.unverifiedDealIds.length,
        ].reduce((sum, count) => sum + count, 0);
        status.unresolvedAssignees = data.unresolvedAssignees;
        status.unresolvedLabels = data.unresolvedLabels;
        status.phase = 'done';
      }, {
        onStart: () => { status.phase = 'loading'; },
        onProgress: (update) => {
          const index = status.progress.findIndex(({ key }) => key === update.key);
          if (index === -1) status.progress.push({ ...update });
          else status.progress[index] = { ...update };
          status.currentKey = update.key;
          delete status.retry;
        },
        onRetry: ({ reason, retry, delayMs }) => {
          status.retry = { reason, retry, until: Date.now() + delayMs };
        },
      });
      const completion = handle.result.catch((error: unknown) => {
        if (error instanceof Error && error.name === 'AbortError') {
          status.phase = 'cancelled';
        } else {
          status.error = failureMessage(error, status.phase);
          status.phase = 'failed';
        }
        delete status.retry;
      });
      this.jobs.set(status.id, { status, completion, cancel: handle.cancel });
      return { kind: 'queued', id: status.id };
    } catch {
      return { kind: 'error', message: 'Не удалось начать выгрузку. Проверьте подключение и выбранную папку.' };
    }
  }
}
