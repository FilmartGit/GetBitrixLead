import ExcelJS from 'exceljs';
import { PassThrough, type Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import type { ExportData } from './export-data.cjs';
import { redactWebhookPaths, type RedactText } from './export-secrets.cjs';
import type { ExportList, ExportSpool } from './export-spool.cjs';

const excelRows = 1_048_576;
const excelColumns = 16_384;
const cellLimit = 32_767;
const newlineLimit = 253;
const timelineHeader = 'Комментарии из ленты';
const unsafeText = /[\u0000-\u0008\u000b-\u001f\u007f\ufffe\uffff\ud800-\udfff]|_x[\da-f]{4}_/iu;

type Scalar = string | number | boolean | null;
type DateKind = 'date' | 'datetime';
type Position = { sheet: string; row: number };
type CellPosition = Position & { field: string };
type CellNote = CellPosition & { reason: string };
type LongValue = CellPosition & { text: string; encoding: 'Текст' | 'JSON' };

interface WorkbookOptions {
  signal?: AbortSignal;
  rowsPerSheet?: number;
  redact?: RedactText;
}

class WorksheetStream extends PassThrough {
  write(
    chunk: string | Buffer | { toBuffer(): Buffer },
    encoding?: BufferEncoding | ((error: Error | null | undefined) => void),
    callback?: (error: Error | null | undefined) => void,
  ) {
    // ExcelJS reuses its XML buffer after write(), so copy its contents before queuing the chunk.
    const value = typeof chunk === 'string' || Buffer.isBuffer(chunk) ? chunk : chunk.toBuffer();
    if (typeof encoding === 'function') return super.write(value, encoding);
    return super.write(value, encoding ?? 'utf8', callback);
  }
}

class StreamingWorkbook extends ExcelJS.stream.xlsx.WorkbookWriter {
  declare readonly zip: { append(stream: PassThrough, entry: { name: string }): void };

  // ExcelJS 4.4's sheet stream does not return its destination from pipe(), which Archiver 7 requires.
  _openStream(path: string) {
    const stream = new WorksheetStream({ highWaterMark: 256 * 1024 });
    stream.once('finish', () => stream.emit('zipped'));
    // ExcelJS pauses the worksheet stream as soon as it receives it.
    queueMicrotask(() => this.zip.append(stream, { name: path }));
    return stream;
  }
}

function fileMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fileMetadata);
  if (isBlank(value)) return null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  if (typeof value === 'string') return /^\d+$/.test(value) ? value : '[ссылка на файл не экспортируется]';
  if (!value || typeof value !== 'object') return undefined;

  const metadata: Record<string, string | number> = {};
  const files: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (/^\d+$/.test(key)) files[key] = fileMetadata(field);
    const canonical = key.toLowerCase();
    if (['id', 'fileid', 'size'].includes(canonical)) {
      if ((typeof field === 'number' && Number.isSafeInteger(field) && field >= 0) ||
          (typeof field === 'string' && /^\d+$/.test(field))) metadata[key] = field;
    } else if (typeof field === 'string') {
      const name = /^(?:name|filename)$/.test(canonical) && !/[/:\\\r\n]|%2f/i.test(field);
      const date = canonical === 'date' && /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-][\d:]+)?)?$/.test(field);
      const type = canonical === 'type' && /^[a-z\d][\w.+-]*(?:\/[\w.+-]+)?$/i.test(field);
      if (name || date || type) metadata[key] = field;
    }
  }
  return Object.keys(metadata).length ? metadata : files;
}

function jsonText(value: string) {
  return JSON.stringify(value).replace(/[\u007f\ufffe\uffff]|_(?=x[\da-f]{4}_)/gi, (character) =>
    '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
}

const fieldLabels = new Map(Object.entries({
  id: 'ID', name: 'Имя', secondName: 'Отчество', lastName: 'Фамилия', title: 'Название',
  phone: 'Телефон', email: 'Email', web: 'Сайт', fm: 'Контактные данные', address: 'Адрес',
  value: 'Значение', type: 'Тип', typeId: 'Тип', valueType: 'Вид',
  fileId: 'ID файла', fileName: 'Имя файла', size: 'Размер (байт)', date: 'Дата', authorId: 'ID автора',
}));
const contactTypes = new Map(Object.entries({
  PHONE: 'Телефон', EMAIL: 'Email', WEB: 'Сайт', IM: 'Мессенджер',
  WORK: 'Рабочий', MOBILE: 'Мобильный', HOME: 'Домашний', OTHER: 'Другой',
  PERSONAL: 'Личный', FAX: 'Факс',
}));

function isBlank(value: unknown) {
  if (typeof value !== 'string') return value == null || value === 0;
  const text = value.trim();
  return text === '' || text === '0';
}

function dateKind(field: string, type?: string): DateKind | undefined {
  if (type === 'date' || type === 'datetime') return type;
  if (/^(birthday|birthdate|begindate|closedate)$/i.test(field)) return 'date';
  if (/^(created|updated|date_?(create|modify)(short)?)$|(?:date|time)(?:short)?$/i.test(field)) return 'datetime';
  return undefined;
}

function readableDate(value: string, kind: DateKind) {
  const match = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:[T ]((?:[01]\d|2[0-3]):[0-5]\d)(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.exec(value.trim());
  if (!match) return value;
  const [, year, month, day, time] = match;
  const date = day + '.' + month + '.' + year;
  return kind === 'datetime' && time ? date + ' ' + time : date;
}

function readableValue(value: unknown, separator = '\n', kind?: DateKind): string {
  if (isBlank(value)) return '';
  if (value === true) return 'Да';
  if (value === false) return 'Нет';
  if (typeof value === 'string') return kind ? readableDate(value, kind) : value;
  if (Array.isArray(value)) return value.map((part) => readableValue(part, separator, kind)).filter(Boolean).join(separator);
  if (!value || typeof value !== 'object') return String(value ?? '');

  const fields = Object.entries(value).filter(([key]) => !/^(urlMachine|(?:download|show|preview|signed)Url)$/i.test(key));
  const multifield = value as { typeId?: unknown; valueType?: unknown; value?: unknown };
  if (typeof multifield.typeId === 'string' && typeof multifield.value === 'string' &&
      fields.every(([key]) => ['typeId', 'valueType', 'value', 'id'].includes(key))) {
    const type = contactTypes.get(multifield.typeId) ?? multifield.typeId;
    const kind = typeof multifield.valueType === 'string'
      ? contactTypes.get(multifield.valueType) ?? multifield.valueType : '';
    return isBlank(multifield.value) ? '' : type + (kind ? ' (' + kind + ')' : '') + ': ' + multifield.value;
  }
  return fields.flatMap(([key, part]) => {
    const text = readableValue(part, '; ', dateKind(key));
    return text ? [(fieldLabels.get(key) ?? key) + ': ' + text] : [];
  }).join(separator);
}

function timelineText(comments: Iterable<{ id: string; values: Record<string, unknown> }>) {
  return Array.from(comments, ({ id, values }) => {
    const date = readableValue(values.CREATED, '\n', 'datetime');
    const author = readableValue(values.AUTHOR_ID ?? '');
    const metadata = [date, 'Комментарий №' + id, author && 'ID автора ' + author].filter(Boolean).join(' · ');
    const text = readableValue(values.COMMENT ?? '');
    const files = values.FILES ? readableValue(fileMetadata(values.FILES)) : '';
    return [metadata, text, files && 'Файлы: ' + files].filter(Boolean).join('\n');
  }).join('\n\n');
}

function* splitText(text: string) {
  let start = 0;
  let lines = 0;
  for (let index = 0; index < text.length;) {
    const character = text.codePointAt(index)!;
    const width = character > 0xffff ? 2 : 1;
    if (index + width - start > cellLimit || (character === 10 && lines === newlineLimit)) {
      yield text.slice(start, index);
      start = index;
      lines = 0;
    }
    if (character === 10) lines++;
    index += width;
  }
  yield text.slice(start);
}

function sheetBase(name: string) {
  return Array.from(name, (character) => /[\[\]:*?/\\\u0000-\u001f\u007f\ufffe\uffff\ud800-\udfff]/u.test(character)
    ? ' ' : character).join('').trim().replace(/^'+|'+$/g, '').trim() || 'Лист';
}

function shortName(value: string, max: number) {
  let size = 0;
  let name = '';
  for (const character of value) {
    size += character.length;
    if (size > max) break;
    name += character;
  }
  return name.trimEnd().replace(/'+$/g, '') || 'Лист';
}

class WorkbookTables {
  private readonly names = new Set(['history']);
  private readonly notes: ExportList<CellNote>;
  private readonly parts: ExportList<LongValue>;

  constructor(
    private readonly workbook: ExcelJS.stream.xlsx.WorkbookWriter,
    private readonly rowsPerSheet: number,
    private readonly redact: RedactText,
    private readonly signal?: AbortSignal,
    spool?: ExportSpool,
  ) {
    this.notes = spool?.list<CellNote>() ?? [];
    this.parts = spool?.list<LongValue>() ?? [];
  }

  private uniqueName(base: string) {
    for (let index = 1; ; index++) {
      const suffix = index === 1 ? '' : ' (' + index + ')';
      const candidate = shortName(sheetBase(base), 31 - suffix.length) + suffix;
      const key = candidate.toLowerCase();
      if (!this.names.has(key)) {
        this.names.add(key);
        return candidate;
      }
    }
  }

  async write<T>(
    name: string,
    headers: string[],
    entries: Iterable<T>,
    values: (entry: T, at: Position) => Scalar[],
    lastColumnWidth?: number,
  ) {
    if (!headers.length || headers.length > excelColumns ||
        headers.some((header) => header.length > cellLimit || unsafeText.test(header))) {
      throw new Error('Невозможно записать заголовки в пределах формата Excel.');
    }
    const openSheet = () => {
      const sheet = this.workbook.addWorksheet(this.uniqueName(this.redact(name)), {
        views: [{ state: 'frozen', ySplit: 1 }], properties: { defaultColWidth: 24 },
      });
      if (lastColumnWidth !== undefined) sheet.getColumn(headers.length).width = lastColumnWidth;
      const header = sheet.addRow(headers);
      header.font = { bold: true, color: { argb: 'FF1E293B' } };
      header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF6FF' } };
      header.alignment = { wrapText: true, vertical: 'top' };
      header.commit();
      return sheet;
    };

    this.signal?.throwIfAborted();
    let sheet = openSheet();
    let row = 2;
    let count = 0;
    for (const entry of entries) {
      this.signal?.throwIfAborted();
      if (row > this.rowsPerSheet) {
        sheet.commit();
        sheet = openSheet();
        row = 2;
      }
      const record = sheet.addRow(values(entry, { sheet: sheet.name, row }).map((value) => {
        if (typeof value !== 'number' && typeof value !== 'string') return value;
        const text = String(value);
        const redacted = this.redact(text);
        return text === redacted ? value : redacted;
      }));
      if (record.number !== row) throw new Error('Нарушена последовательность строк Excel.');
      if (!record.hasValues) record.height = sheet.properties.defaultRowHeight;
      record.eachCell((cell) => {
        if (typeof cell.value === 'string') cell.alignment = { wrapText: true, vertical: 'top' };
      });
      record.commit();
      row++;
      count++;
      const stream = (sheet as typeof sheet & { stream: WorksheetStream }).stream;
      if (stream.writableNeedDrain) await once(stream, 'drain', { signal: this.signal });
      if (count % 256 === 0) await setImmediate(undefined, { signal: this.signal });
    }
    sheet.commit();
    return count;
  }

  cell(value: unknown, at: CellPosition, { file = false, date }: { file?: boolean; date?: DateKind } = {}): Scalar {
    if (value === undefined || value === null || value === '') {
      const reason = value === undefined ? 'Поле отсутствует в ответе' : value === null ? 'Null' : 'Пустая строка';
      this.notes.push({ ...at, reason });
      return null;
    }
    if (isBlank(value)) return null;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number(value.toPrecision(15)) === value &&
        (!Number.isInteger(value) || Number.isSafeInteger(value)) &&
        Math.abs(value) >= 2.2251e-308 && Math.abs(value) <= 9.99999999999999e307) return value;

    const exportValue = file ? fileMetadata(value) : value;
    const readable = this.redact(readableValue(exportValue, '\n', date));
    if (!readable) return null;
    const encode = unsafeText.test(readable);
    const text = encode ? jsonText(readable) : readable;
    // Use JSON parts for text Excel would otherwise reinterpret or strip.
    const needsEncoding = encode;
    const long = text.length > cellLimit || (text.match(/\n/g)?.length ?? 0) > newlineLimit;
    if (!long && !needsEncoding) return text;

    this.parts.push({ ...at, text, encoding: encode ? 'JSON' : 'Текст' });
    return 'См. лист «Части значений»';
  }

  async writeDetails() {
    if (this.notes.length) {
      await this.write('Состояния ячеек', ['Лист', 'Строка', 'Поле', 'Состояние'], this.notes,
        ({ sheet, row, field, reason }) => [sheet, row, field, reason]);
    }
    if (this.parts.length) {
      const parts = this.parts;
      function* entries() {
        for (const part of parts) {
          let index = 0;
          for (const text of splitText(part.text)) yield { part, index: ++index, text };
        }
      }
      await this.write('Части значений', ['Лист', 'Строка', 'Поле', 'Формат', 'Часть', 'Значение'], entries(),
        ({ part, index, text }) => [part.sheet, part.row, part.field, part.encoding, index, text]);
    }
  }
}

function verifyCount(count: number, ids: Set<string>, expected: number) {
  if (count !== expected || ids.size !== expected) {
    throw new Error('Число уникальных записей не совпадает с числом строк Excel.');
  }
}

export async function writeExportWorkbook(data: ExportData, output: Writable, options: WorkbookOptions = {}) {
  const { signal: cancellation, rowsPerSheet = excelRows, redact = redactWebhookPaths } = options;
  if (!Number.isInteger(rowsPerSheet) || rowsPerSheet < 2 || rowsPerSheet > excelRows || !data.datasets.length) {
    throw new Error('Некорректные параметры книги Excel.');
  }
  cancellation?.throwIfAborted();
  const failure = new AbortController();
  const signal = cancellation ? AbortSignal.any([cancellation, failure.signal]) : failure.signal;
  const outputFinished = finished(output, { cleanup: true });
  const abort = () => output.destroy();
  cancellation?.addEventListener('abort', abort, { once: true });

  async function write() {
    const workbook = new StreamingWorkbook({
      stream: output, useStyles: true, useSharedStrings: false, zip: { forceZip64: true },
    });
    const tables = new WorkbookTables(workbook, rowsPerSheet, redact, signal, data.spool);
    const hasRelations = [data.contacts, data.companies].some((related) =>
      related.links.length || related.unverifiedDealIds.length);
    const dealLocations: ExportList<[string, Position]> = data.spool?.list<[string, Position]>() ?? [];
    const seenDeals = new Set<string>();

    for (const dataset of data.datasets) {
      const { source, columns, columnTitles, columnFormats, rows } = dataset;
      const name = dataset.name ?? (source.kind === 'deals'
        ? 'Воронка ' + source.categoryId : source.kind === 'leads' ? 'Лиды' : 'Контакты');
      const ids = new Set<string>();
      const fileColumns = new Set(dataset.fileColumns);
      const headers = columns.map((code) =>
        redact(columnTitles && Object.hasOwn(columnTitles, code) ? columnTitles[code] : code));
      const timeline = source.kind === 'deals' ? data.timelineComments : undefined;
      if (timeline) headers.push(timelineHeader);
      const count = await tables.write(name, headers, rows, (row, at) => {
        ids.add(row.id);
        if (source.kind === 'deals') {
          if (seenDeals.has(row.id)) throw new Error('Повторный ID сделки в книге.');
          seenDeals.add(row.id);
          if (hasRelations) dealLocations.push([row.id, at]);
        }
        const cells = columns.map((field) => tables.cell(
          Object.hasOwn(row.values, field) ? row.values[field] : undefined, { ...at, field },
          { file: fileColumns.has(field), date: dateKind(field, columnFormats?.[field]?.type) }));
        if (timeline) {
          const comments = timeline.get(row.id);
          const text = comments ? timelineText(comments) : '';
          cells.push(text ? tables.cell(text, { ...at, field: timelineHeader }) : null);
        }
        return cells;
      }, timeline ? 64 : undefined);
      verifyCount(count, ids, rows.length);
    }

    if (hasRelations) {
      await tables.write('Указатель сделок', ['ID сделки', 'Лист', 'Строка'], dealLocations,
        ([id, position]) => [id, position.sheet, position.row]);
    }
    for (const [related, fullName, linkName] of [
      [data.contacts, 'Связанные контакты', 'Связи с контактами'],
      [data.companies, 'Связанные компании', 'Связи с компаниями'],
    ] as const) {
      if (!related.links.length && !related.unverifiedDealIds.length) continue;
      const ids = new Set<string>();
      const unavailable = new Set(related.unavailableIds);
      const count = await tables.write(fullName, ['ID', 'Данные'], related.rows, (row, at) => {
        ids.add(row.id);
        return [row.id, tables.cell(row.values, { ...at, field: 'Данные' })];
      });
      verifyCount(count, ids, related.rows.length);

      function* links() {
        for (const link of related.links) yield [link.dealId, link.relatedId,
          unavailable.has(link.relatedId) ? 'Запись недоступна' : 'Получена'];
        for (const dealId of related.unverifiedDealIds) yield [dealId, null, 'Поле связи отсутствует в ответе'];
      }
      await tables.write(linkName, ['ID сделки', 'ID связанной записи', 'Состояние'], links(), (row) => row);
    }

    await tables.writeDetails();
    signal.throwIfAborted();
    await workbook.commit();
  }

  try {
    await Promise.all([write(), outputFinished]);
    signal.throwIfAborted();
  } catch (error) {
    failure.abort();
    output.destroy();
    await outputFinished.catch(() => {});
    cancellation?.throwIfAborted();
    throw error;
  } finally {
    cancellation?.removeEventListener('abort', abort);
  }
}
