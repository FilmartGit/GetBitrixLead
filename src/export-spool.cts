import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { serialize, deserialize } from 'node:v8';
import { setImmediate } from 'node:timers/promises';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

const batchSize = 128;
const compression = { params: { [constants.ZSTD_c_compressionLevel]: 1 } };

export type ExportList<T> = T[] | DiskList<T>;

function encode(value: unknown): [buffer: Buffer, compressed: number] {
  const buffer = serialize(value);
  if (buffer.length >= 1024) {
    const compact = zstdCompressSync(buffer, compression);
    if (compact.length < buffer.length) return [compact, 1];
  }
  return [buffer, 0];
}

function decode<T>(record: Record<string, unknown>): T {
  const value = record.value as Uint8Array;
  return deserialize(record.compressed ? zstdDecompressSync(value) : value) as T;
}

export class DiskList<T> implements Iterable<T> {
  private readonly insert: StatementSync;
  private readonly select: StatementSync;
  private readonly update: StatementSync;
  length = 0;

  constructor(database: DatabaseSync, table: string) {
    database.exec(`CREATE TABLE ${table} (position INTEGER PRIMARY KEY, value BLOB NOT NULL, compressed INTEGER NOT NULL)`);
    this.insert = database.prepare(`INSERT INTO ${table} (position, value, compressed) VALUES (?, ?, ?)`);
    this.select = database.prepare(`SELECT value, compressed FROM ${table} WHERE position >= ? ORDER BY position LIMIT ${batchSize}`);
    this.update = database.prepare(`UPDATE ${table} SET value = ?, compressed = ? WHERE position = ?`);
  }

  push(value: T) {
    this.insert.run(this.length, ...encode(value));
    this.length++;
  }

  replace(index: number, value: T) {
    this.update.run(...encode(value), index);
  }

  *[Symbol.iterator](): IterableIterator<T> {
    for (let start = 0; start < this.length; start += batchSize) {
      // Finish each read before the consumer updates any of those rows.
      for (const record of this.select.all(start)) yield decode<T>(record);
    }
  }
}

export interface ExportGroups<T> {
  append(key: string, value: T): void;
  get(key: string): Iterable<T> | undefined;
}

export class ExportSpool {
  // An empty filename lets SQLite manage a private, automatically deleted temporary database.
  private readonly database = new DatabaseSync('');
  private serial = 0;

  constructor() {
    this.database.exec('PRAGMA temp_store = FILE; PRAGMA cache_size = -2048; PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; BEGIN');
  }

  list<T>(): DiskList<T> {
    return new DiskList<T>(this.database, 'list' + this.serial++);
  }

  groups<T>(): ExportGroups<T> {
    const table = 'grouped' + this.serial++;
    this.database.exec(`CREATE TABLE ${table} (id TEXT NOT NULL, position INTEGER PRIMARY KEY, value BLOB NOT NULL, compressed INTEGER NOT NULL);
      CREATE INDEX ${table}_id ON ${table} (id, position)`);
    const insert = this.database.prepare(`INSERT INTO ${table} (id, value, compressed) VALUES (?, ?, ?)`);
    const select = this.database.prepare(`SELECT value, compressed FROM ${table} WHERE id = ? ORDER BY position`);
    return {
      append(key, value) { insert.run(key, ...encode(value)); },
      *get(key) {
        for (const record of select.iterate(key)) yield decode<T>(record);
      },
    };
  }

  close() {
    this.database.close();
  }
}

export async function visitRows<T>(rows: ExportList<T>, signal: AbortSignal, visit: (row: T) => boolean | void) {
  let index = 0;
  for (const row of rows) {
    signal.throwIfAborted();
    if (visit(row) && rows instanceof DiskList) rows.replace(index, row);
    if (++index % batchSize === 0) await setImmediate(undefined, { signal });
  }
}
