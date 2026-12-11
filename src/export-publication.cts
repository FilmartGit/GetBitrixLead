import { randomUUID } from 'node:crypto';
import { open, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { ExportData } from './export-data.cjs';
import { exportReceipt, ownsTemporary, removeOwnedTemporary, type ExportRecovery } from './export-recovery.cjs';
import type { RedactText } from './export-secrets.cjs';

export async function publishWorkbook(
  path: string,
  data: ExportData,
  signal: AbortSignal,
  onSaving: () => void | Promise<void>,
  { recovery, redact }: { recovery?: ExportRecovery; redact?: RedactText } = {},
) {
  signal.throwIfAborted();
  const { writeExportWorkbook } = await import('./export-workbook.cjs');
  signal.throwIfAborted();
  const folder = await realpath(dirname(path));
  const temporary = join(folder, '.bitrix-' + randomUUID() + '.tmp');
  const file = await open(temporary, 'wx', 0o600);
  let receipt: ReturnType<typeof exportReceipt> | undefined;
  let record: string | undefined;
  try {
    receipt = exportReceipt(temporary, await file.stat({ bigint: true }));
    if (recovery) record = await recovery.record(receipt);
    // Check before creating the stream so cancellation never leaves an unowned stream.
    signal.throwIfAborted();
    const output = file.createWriteStream();
    await writeExportWorkbook(data, output, { signal, redact });
    await file.close();
    signal.throwIfAborted();
    if (!await ownsTemporary(receipt)) throw new Error('Изменился временный файл выгрузки.');
    signal.throwIfAborted();
    await onSaving();
    signal.throwIfAborted();
    await rename(temporary, join(folder, basename(path)));
  } finally {
    await file.close().catch(() => {});
    try {
      if (receipt) await removeOwnedTemporary(receipt);
      if (record) await unlink(record);
    } catch {
      console.warn('Не удалось убрать временный файл выгрузки. Запись сохранена для повторной очистки.');
    }
  }
}
