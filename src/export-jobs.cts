import { app, dialog, shell, type BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { ConnectionStore } from './connection-store.cjs';
import { ExportRestError } from './export-queue.cjs';
import { decodeExportConfig } from './export-input.js';
import type { ExportChange, ExportJob, ExportSnapshot, StartExportResult } from './export-job.js';
import { runExportWorker } from './export-worker-client.cjs';

const finishedHistoryLimit = 50;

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

export { publishWorkbook } from './export-publication.cjs';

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
  path: string;
  cancel?: () => void;
  completion: Promise<void>;
}

export class ExportJobs {
  private readonly jobs = new Map<string, ManagedJob>();
  private readonly finished = new Set<string>();
  private revision = 0;
  private shuttingDown = false;

  constructor(
    private readonly store: ConnectionStore,
    private readonly window: BrowserWindow,
    private readonly recoveryFolder: string,
    private readonly notify: (change: ExportChange) => void,
  ) {}

  get busy() {
    return this.jobs.size > this.finished.size;
  }

  list(): ExportSnapshot {
    return { revision: this.revision, jobs: [...this.jobs.values()].map(({ status }) => status) };
  }

  private changed(job: ExportJob, removedId?: string) {
    this.notify({ revision: ++this.revision, job, removedId });
  }

  private finish(job: ExportJob, phase: 'done' | 'cancelled' | 'failed') {
    job.phase = phase;
    const managed = this.jobs.get(job.id);
    if (managed) managed.cancel = undefined;
    delete job.cancelling;
    delete job.retry;
    this.finished.add(job.id);
    let removedId: string | undefined;
    if (this.finished.size > finishedHistoryLimit) {
      removedId = this.finished.values().next().value!;
      this.finished.delete(removedId);
      this.jobs.delete(removedId);
    }
    this.changed(job, removedId);
  }

  async open(id: unknown) {
    const job = typeof id === 'string' ? this.jobs.get(id) : undefined;
    if (job?.status.phase !== 'done') return false;
    return await shell.openPath(job.path) === '';
  }

  cancel(id: unknown) {
    const job = typeof id === 'string' ? this.jobs.get(id) : undefined;
    if (!job?.cancel || job.status.cancelling || !['queued', 'loading', 'writing'].includes(job.status.phase)) return false;
    job.cancel();
    if (job.status.phase === 'queued') {
      this.finish(job.status, 'cancelled');
    } else {
      job.status.cancelling = true;
      delete job.status.retry;
      this.changed(job.status);
    }
    return true;
  }

  async shutdown() {
    this.shuttingDown = true;
    for (const id of this.jobs.keys()) this.cancel(id);
    await Promise.all([...this.jobs.values()].map(({ completion }) => completion));
  }

  async start(value: unknown): Promise<StartExportResult> {
    if (this.shuttingDown || this.window.isDestroyed()) return { kind: 'cancelled' };
    if (this.store.exportQueueFull) return { kind: 'error', message: 'Очередь выгрузок заполнена. Дождитесь завершения одного из заданий.' };
    const config = decodeExportConfig(value);
    if (!config) return { kind: 'error', message: 'Настройки выгрузки недопустимы или слишком велики. Уменьшите число наборов или колонок.' };

    try {
      const path = await chooseDestination(this.window);
      if (!path || this.shuttingDown || this.window.isDestroyed()) return { kind: 'cancelled' };
      if (this.store.exportQueueFull) return { kind: 'error', message: 'Очередь выгрузок заполнена. Дождитесь завершения одного из заданий.' };
      const redact = this.store.captureRedactor();
      const status: ExportJob = {
        id: randomUUID(), path: redact(path), createdAt: Date.now(), datasetCount: config.datasets.length,
        phase: 'queued', progress: [],
      };
      const handle = this.store.enqueueExport(config, async (context, webhook) => {
        status.phase = 'loading';
        this.changed(status);
        return runExportWorker(context, path, {
          onWriting: () => {
            status.phase = 'writing';
            delete status.retry;
            this.changed(status);
          },
          onSaving: () => {
            status.phase = 'saving';
            this.changed(status);
          },
          onProgress: (update) => {
            const index = status.progress.findIndex(({ key }) => key === update.key);
            const publicUpdate = { ...update, title: redact(update.title) };
            if (index === -1) status.progress.push(publicUpdate);
            else status.progress[index] = publicUpdate;
            status.currentKey = update.key;
            delete status.retry;
            this.changed(status);
          },
        }, { recoveryFolder: this.recoveryFolder, webhook: webhook.href });
      }, ({ reason, retry, delayMs }) => {
        status.retry = { reason, retry, until: Date.now() + delayMs };
        this.changed(status);
      });
      const completion = handle.result.then(
        (result) => {
          Object.assign(status, result);
          status.rest = handle.metrics();
          this.finish(status, 'done');
        },
        (error: unknown) => {
          // A queued cancellation already published its terminal state.
          if (status.phase === 'cancelled') return;
          status.rest = handle.metrics();
          if (error instanceof Error && error.name === 'AbortError') this.finish(status, 'cancelled');
          else {
            status.error = redact(failureMessage(error, status.phase));
            this.finish(status, 'failed');
          }
        },
      );
      this.jobs.set(status.id, { status, path, completion, cancel: handle.cancel });
      this.changed(status);
      return { kind: 'queued', id: status.id };
    } catch {
      return { kind: 'error', message: 'Не удалось начать выгрузку. Проверьте подключение и выбранную папку.' };
    }
  }
}
