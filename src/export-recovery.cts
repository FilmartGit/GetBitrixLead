import { lstat, mkdir, open, readdir, readFile, realpath, unlink } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const temporaryName = new RegExp('^\\.bitrix-(' + uuid + ')\\.tmp$');
const receiptName = new RegExp('^(' + uuid + ')\\.json$');

interface Receipt {
  path: string;
  device: string;
  inode: string;
  birth: string;
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export function exportReceipt(path: string, stat: BigIntStats): Receipt {
  return { path, device: stat.dev.toString(), inode: stat.ino.toString(), birth: stat.birthtimeNs.toString() };
}

export async function ownsTemporary(receipt: Receipt) {
  const folder = dirname(receipt.path);
  if (await realpath(folder) !== folder) return false;
  const actual = await lstat(receipt.path, { bigint: true }).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return null;
  });
  return actual?.isFile() && actual.nlink === 1n && actual.dev.toString() === receipt.device &&
    actual.ino.toString() === receipt.inode && actual.birthtimeNs.toString() === receipt.birth;
}

export async function removeOwnedTemporary(receipt: Receipt) {
  if (await ownsTemporary(receipt)) {
    await unlink(receipt.path).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
  }
}

function readReceipt(value: unknown, id: string): Receipt | undefined {
  if (!value || typeof value !== 'object') return;
  const { path, device, inode, birth } = value as Partial<Receipt>;
  if (typeof path === 'string' && isAbsolute(path) && path === join(dirname(path), basename(path)) &&
      temporaryName.exec(basename(path))?.[1] === id &&
      typeof device === 'string' && /^\d+$/.test(device) &&
      typeof inode === 'string' && /^\d+$/.test(inode) &&
      typeof birth === 'string' && /^-?\d+$/.test(birth)) return { path, device, inode, birth };
}

export class ExportRecovery {
  constructor(private readonly folder: string) {}

  private async directory() {
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
    const stat = await lstat(this.folder);
    if (!stat.isDirectory() || (process.platform !== 'win32' &&
        ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) {
      throw new Error('Журнал временных выгрузок недоступен.');
    }
  }

  async record(receipt: Receipt) {
    const id = temporaryName.exec(basename(receipt.path))?.[1];
    if (!id) throw new Error('Некорректное имя временной выгрузки.');
    await this.directory();
    const name = join(this.folder, id + '.json');
    const file = await open(name, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(receipt), 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    return name;
  }

  async recover() {
    await this.directory();
    const entries = await readdir(this.folder, { withFileTypes: true });
    let pending = 0;
    for (const entry of entries) {
      const id = receiptName.exec(entry.name)?.[1];
      if (!id || !entry.isFile()) continue;
      const name = join(this.folder, entry.name);
      try {
        const receipt = readReceipt(JSON.parse(await readFile(name, 'utf8')), id);
        if (!receipt) {
          pending++;
          continue;
        }
        await removeOwnedTemporary(receipt);
        await unlink(name);
      } catch {
        pending++;
      }
    }
    return pending;
  }
}
