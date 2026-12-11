import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ExportContext } from './export-queue.cjs';
import type { ExportProgress } from './export-job.js';
import { describeFailure, restoreFailure, type ExportSummary, type FromWorker, type ToWorker, type WorkerOptions } from './export-worker-protocol.cjs';

interface WorkerEvents {
  onProgress(update: ExportProgress): void;
  onWriting(): void;
  onSaving(): void;
}

export async function runExportWorker(context: ExportContext, path: string, events: WorkerEvents, options: WorkerOptions = {}) {
  const { config, request, signal } = context;
  signal.throwIfAborted();
  const worker = new Worker(join(__dirname, 'export-worker.cjs'), { workerData: { path, config, ...options } });
  const send = (message: ToWorker) => worker.postMessage(message);
  const abort = () => send({ type: 'abort' });
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await new Promise<ExportSummary>((resolve, reject) => {
      let summary: ExportSummary | undefined;
      let failure: Error | undefined;
      worker.on('message', (message: FromWorker) => {
        switch (message.type) {
          case 'request':
            void request(message.method, message.params, { allowForbidden: message.allowForbidden }).then(
              (payload) => send({ type: 'response', payload }),
              (error) => send({ type: 'rejected', error: describeFailure(error) }),
            );
            break;
          case 'progress': events.onProgress(message.progress); break;
          case 'writing': events.onWriting(); break;
          case 'saving':
            if (!signal.aborted) {
              events.onSaving();
              send({ type: 'ready' });
            }
            break;
          case 'done': summary = message.summary; break;
          case 'failed': failure = restoreFailure(message.error); break;
        }
      });
      worker.once('error', () => { failure ??= new Error('Рабочий поток выгрузки завершился с ошибкой.'); });
      worker.once('exit', (code) => {
        if (signal.aborted) reject(signal.reason);
        else if (code === 0 && summary) resolve(summary);
        else reject(failure ?? new Error('Рабочий поток выгрузки завершился без результата.'));
      });
    });
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
