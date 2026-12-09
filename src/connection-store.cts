import { safeStorage } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { checkConnection, parseWebhook } from './bitrix.cjs';
import { listFields, listPipelines, type FieldCache } from './export-metadata.cjs';
import { ExportQueue, type ExportContext, type RetryNotice } from './export-queue.cjs';
import { loadExportData, type ExportData } from './export-data.cjs';
import type { ExportConfig } from './export-config.js';
import type { ExportProgress } from './export-job.js';
import type { RestoreResult, SaveResult } from './connection.js';

export class ConnectionStore {
  private current: { webhook: URL; storage: 'saved' | 'session' } | null = null;
  private readonly exports = new ExportQueue();
  private readonly fields: FieldCache = new Map();

  constructor(private readonly path: string) {}

  enqueueExport<T>(
    config: ExportConfig,
    finish: (data: ExportData, context: ExportContext) => Promise<T>,
    events: { onStart(): void; onProgress(progress: ExportProgress): void; onRetry(notice: RetryNotice): void },
  ) {
    if (!this.current) throw new Error('Нет подключения к Bitrix24.');
    return this.exports.enqueue(this.current.webhook, config, async (context) => {
      events.onStart();
      const data = await loadExportData(context, events.onProgress);
      return finish(data, context);
    }, events.onRetry);
  }

  async listPipelines() {
    return this.current ? listPipelines(this.current.webhook) : { ok: false } as const;
  }

  async listFields(source: unknown) {
    return this.current ? listFields(this.current.webhook, source, this.fields) : { ok: false } as const;
  }

  async save(value: unknown): Promise<SaveResult> {
    const webhook = parseWebhook(value);
    if (!webhook) return { kind: 'invalid-url', storage: 'unchanged' };

    const result = await checkConnection(webhook);
    if (!Object.values(result.access).includes('ok')) {
      return { ...result, storage: 'unchanged' };
    }

    const saved = await this.persist(webhook);
    const storage = saved ? 'saved' : 'session';
    this.current = { webhook, storage };
    this.fields.clear();
    return { ...result, storage };
  }

  async restore(): Promise<RestoreResult> {
    if (this.current) {
      const { webhook, storage } = this.current;
      return { ...await checkConnection(webhook), storage };
    }

    let encrypted: Buffer;
    try {
      encrypted = await readFile(this.path);
    } catch (error) {
      return { kind: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable' };
    }

    try {
      const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(encrypted);
      const webhook = parseWebhook(result);
      if (!webhook) return { kind: 'unavailable' };

      this.current = { webhook, storage: 'saved' };
      if (shouldReEncrypt) await this.persist(webhook);
      return { ...await checkConnection(webhook), storage: 'saved' };
    } catch {
      return { kind: 'unavailable' };
    }
  }

  async forget() {
    try {
      await rm(this.path, { force: true });
      this.current = null;
      this.fields.clear();
      return true;
    } catch {
      return false;
    }
  }

  private async persist(webhook: URL) {
    const temporaryPath = this.path + '.' + randomUUID() + '.tmp';
    try {
      if (!await safeStorage.isAsyncEncryptionAvailable()) return false;

      const encrypted = await safeStorage.encryptStringAsync(webhook.href);
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(temporaryPath, encrypted, { flag: 'wx' });
      await rename(temporaryPath, this.path);
      return true;
    } catch {
      await rm(temporaryPath, { force: true }).catch(() => {});
      return false;
    }
  }
}
