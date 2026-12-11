import { safeStorage } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { checkConnection, parseWebhook } from './bitrix.cjs';
import { listFields, listPipelines, metadataCache } from './export-metadata.cjs';
import { ExportQueue, type ExportContext, type RetryNotice } from './export-queue.cjs';
import type { ExportConfig } from './export-config.js';
import type { RestoreResult, SaveResult } from './connection.js';
import { redactResponse, redactWebhookPaths, webhookRedactor, type RedactText } from './export-secrets.cjs';

export class ConnectionStore {
  private current: { webhook: URL; storage: 'saved' | 'session'; redact: RedactText; metadata: ReturnType<typeof metadataCache> } | null = null;
  private readonly exports = new ExportQueue();

  constructor(private readonly path: string) {}

  get exportQueueFull() {
    return this.exports.full;
  }

  enqueueExport<T>(
    config: ExportConfig,
    run: (context: ExportContext, webhook: URL) => Promise<T>,
    onRetry: (notice: RetryNotice) => void,
  ) {
    if (!this.current) throw new Error('Нет подключения к Bitrix24.');
    const { webhook } = this.current;
    return this.exports.enqueue(webhook, config, (context) => run(context, webhook), onRetry);
  }

  publicResponse(value: unknown) {
    return redactResponse(value, this.captureRedactor());
  }

  captureRedactor() {
    return this.current?.redact ?? redactWebhookPaths;
  }

  async listPipelines() {
    return this.current ? listPipelines(this.current.webhook, this.current.metadata) : { ok: false } as const;
  }

  async listFields(source: unknown) {
    return this.current ? listFields(this.current.webhook, source, this.current.metadata) : { ok: false } as const;
  }

  async save(value: unknown): Promise<SaveResult> {
    const webhook = parseWebhook(value);
    if (!webhook) return { kind: 'invalid-url', storage: 'unchanged' };
    const previous = this.current?.webhook.href === webhook.href ? this.current : null;
    if (previous) previous.metadata = metadataCache();

    const result = await checkConnection(webhook);
    if (previous) previous.metadata = metadataCache();
    if (!Object.values(result.access).includes('ok')) {
      return { ...result, storage: 'unchanged' };
    }

    const saved = await this.persist(webhook);
    const storage = saved ? 'saved' : 'session';
    this.current = { webhook, storage, redact: webhookRedactor(webhook), metadata: metadataCache() };
    return { ...result, storage };
  }

  async restore(): Promise<RestoreResult> {
    if (this.current) {
      const connection = this.current;
      connection.metadata = metadataCache();
      const result = await checkConnection(connection.webhook);
      connection.metadata = metadataCache();
      return { ...result, storage: connection.storage };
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

      this.current = { webhook, storage: 'saved', redact: webhookRedactor(webhook), metadata: metadataCache() };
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
      await writeFile(temporaryPath, encrypted, { flag: 'wx', mode: 0o600 });
      await rename(temporaryPath, this.path);
      return true;
    } catch {
      await rm(temporaryPath, { force: true }).catch(() => {});
      return false;
    }
  }
}
