import { performance } from 'node:perf_hooks';
import { parentPort, workerData } from 'node:worker_threads';
import { loadExportData } from './export-data.cjs';
import { publishWorkbook } from './export-publication.cjs';
import { ExportRecovery } from './export-recovery.cjs';
import { webhookRedactor } from './export-secrets.cjs';
import { ExportSpool } from './export-spool.cjs';
import { describeFailure, restoreFailure, type FromWorker, type RestPayload, type ToWorker, type WorkerExport } from './export-worker-protocol.cjs';

const parent = parentPort!;
const { config, path, recoveryFolder, webhook } = workerData as WorkerExport;
const controller = new AbortController();
const { signal } = controller;
const send = (message: FromWorker) => parent.postMessage(message);

let pending: { resolve(response: RestPayload | undefined): void; reject(error: unknown): void } | undefined;
parent.on('message', (message: ToWorker) => {
  if (message.type === 'abort') {
    controller.abort();
    pending?.reject(signal.reason);
  } else if (message.type === 'rejected') {
    pending?.reject(restoreFailure(message.error));
  } else {
    pending?.resolve(message.type === 'response' ? message.payload : undefined);
  }
  pending = undefined;
});

function exchange(message: FromWorker) {
  signal.throwIfAborted();
  return new Promise<RestPayload | undefined>((resolve, reject) => {
    pending = { resolve, reject };
    send(message);
  });
}

async function run() {
  const spool = new ExportSpool();
  const lastProgress = new Map<string, number>();
  try {
    // Load the writer in the background thread before receiving pages, so writing starts ready to cancel.
    await import('./export-workbook.cjs');
    signal.throwIfAborted();
    const data = await loadExportData({
      config, signal, async request(method, params, options) {
        const response = await exchange({ type: 'request', method, params, allowForbidden: options?.allowForbidden });
        if (!response) throw new Error('Не получен ответ для выгрузки.');
        return response;
      },
    }, (progress) => {
      const now = performance.now();
      if (progress.complete || progress.accessDenied || now - (lastProgress.get(progress.key) ?? -Infinity) >= 50) {
        lastProgress.set(progress.key, now);
        send({ type: 'progress', progress });
      }
    }, spool);
    send({ type: 'writing' });
    await publishWorkbook(path, data, signal, async () => { await exchange({ type: 'saving' }); }, {
      recovery: recoveryFolder ? new ExportRecovery(recoveryFolder) : undefined,
      redact: webhook ? webhookRedactor(new URL(webhook)) : undefined,
    });
    return {
      warnings: data.datasets.flatMap(({ missingFields }) => Object.values(missingFields)).reduce((sum, n) => sum + n, 0) +
        data.contacts.unavailableIds.length + data.contacts.unverifiedDealIds.length +
        data.companies.unavailableIds.length + data.companies.unverifiedDealIds.length,
      unresolvedAssignees: data.unresolvedAssignees,
      unresolvedLabels: data.unresolvedLabels,
    };
  } finally {
    spool.close();
  }
}

void run().then(
  (summary) => send({ type: 'done', summary }),
  (error) => send({ type: 'failed', error: describeFailure(error) }),
).finally(() => parent.close());
