import ExcelJS from 'exceljs';
import type { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';
import type { ExportData } from './export-data.cjs';

const excelRows = 1_048_576;
const excelColumns = 16_384;
const cellLimit = 32_767;
const newlineLimit = 253;
const unsafeText = /[\u0000-\u0008\u000b-\u001f\u007f\ufffe\uffff\ud800-\udfff]|_x[\da-f]{4}_/iu;
const webhookPath = /(\/rest\/\d+\/)[\w-]+(?=[/?#\s"']|$)/gi;

type Scalar = string | number | boolean | null;
type Position = { sheet: string; row: number };
type CellPosition = Position & { field: string };
type CellNote = CellPosition & { reason: string };
type LongValue = CellPosition & { text: string; encoding: 'Текст' | 'JSON' };

interface WorkbookOptions {
  signal?: AbortSignal;
  rowsPerSheet?: number;
}

function safeText(text: string) {
  return text.replace(webhookPath, '$1[скрыто]');
}

function fileMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fileMetadata);
  if (value === null || typeof value === 'number') return value;
  if (typeof value === 'string') return /^\d+$/.test(value) ? value : '[ссылка на файл не экспортируется]';
  if (!value || typeof value !== 'object') return value;

  const entries = Object.entries(value);
  if (entries.some(([key]) => /^(id|fileId|name|fileName|size|date|type|url(?:Machine)?|downloadUrl|showUrl)$/i.test(key))) {
    return Object.fromEntries(entries.filter(([key, field]) =>
      /^(id|fileId|name|fileName|size|date|type)$/i.test(key) &&
      (field === null || ['string', 'number', 'boolean'].includes(typeof field))));
  }
  return Object.fromEntries(entries.map(([key, field]) => [key, fileMetadata(field)]));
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

function readableValue(value: unknown, separator = '\n'): string {
  if (value === null) return 'Не указано';
  if (value === true) return 'Да';
  if (value === false) return 'Нет';
  if (Array.isArray(value)) return value.map((part) => readableValue(part, separator)).join(separator);
  if (!value || typeof value !== 'object') return safeText(String(value ?? ''));

  const fields = Object.entries(value).filter(([key]) => !/^(urlMachine|downloadUrl)$/i.test(key));
  const multifield = value as { typeId?: unknown; valueType?: unknown; value?: unknown };
  if (typeof multifield.typeId === 'string' && typeof multifield.value === 'string' &&
      fields.every(([key]) => ['typeId', 'valueType', 'value', 'id'].includes(key))) {
    const type = contactTypes.get(multifield.typeId) ?? multifield.typeId;
    const kind = typeof multifield.valueType === 'string'
      ? contactTypes.get(multifield.valueType) ?? multifield.valueType : '';
    return type + (kind ? ' (' + kind + ')' : '') + ': ' + safeText(multifield.value);
  }
  return fields.map(([key, part]) =>
    (fieldLabels.get(key) ?? safeText(key)) + ': ' + readableValue(part, '; '),
  ).join(separator);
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
  return Array.from(safeText(name), (character) => /[\[\]:*?/\\\u0000-\u001f\u007f\ufffe\uffff\ud800-\udfff]/u.test(character)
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
  private readonly notes: CellNote[] = [];
  private readonly parts: LongValue[] = [];

  constructor(
    private readonly workbook: ExcelJS.stream.xlsx.WorkbookWriter,
    private readonly rowsPerSheet: number,
    private readonly signal?: AbortSignal,
  ) {}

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
  ) {
    if (!headers.length || headers.length > excelColumns ||
        headers.some((header) => header.length > cellLimit || unsafeText.test(header))) {
      throw new Error('Невозможно записать заголовки в пределах формата Excel.');
    }
    const openSheet = () => {
      const sheet = this.workbook.addWorksheet(this.uniqueName(name), { views: [{ state: 'frozen', ySplit: 1 }] });
      const header = sheet.addRow(headers);
      header.font = { bold: true, color: { argb: 'FF1E293B' } };
      header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF6FF' } };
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
      const record = sheet.addRow(values(entry, { sheet: sheet.name, row }));
      if (record.number !== row) throw new Error('Нарушена последовательность строк Excel.');
      record.eachCell((cell) => {
        if (typeof cell.value === 'string' && cell.value.includes('\n')) cell.alignment = { wrapText: true };
      });
      record.commit();
      row++;
      count++;
      if (count % 256 === 0) await setImmediate(undefined, { signal: this.signal });
    }
    sheet.commit();
    return count;
  }

  cell(value: unknown, at: CellPosition, file = false): Scalar {
    if (value === undefined || value === null || value === '') {
      const reason = value === undefined ? 'Поле отсутствует в ответе' : value === null ? 'Null' : 'Пустая строка';
      this.notes.push({ ...at, reason });
      return value === '' ? '' : null;
    }
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number(value.toPrecision(15)) === value &&
        (!Number.isInteger(value) || Number.isSafeInteger(value)) &&
        (value === 0 || (Math.abs(value) >= 2.2251e-308 && Math.abs(value) <= 9.99999999999999e307))) return value;

    const exportValue = file ? fileMetadata(value) : value;
    const readable = readableValue(exportValue);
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
  const { signal: cancellation, rowsPerSheet = excelRows } = options;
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
    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
      stream: output, useStyles: true, useSharedStrings: false, zip: { forceZip64: true },
    });
    const tables = new WorkbookTables(workbook, rowsPerSheet, signal);
    const dealLocations = new Map<string, Position>();

    for (const dataset of data.datasets) {
      const { source, columns, columnTitles, rows } = dataset;
      const name = dataset.name ?? (source.kind === 'deals'
        ? 'Воронка ' + source.categoryId : source.kind === 'leads' ? 'Лиды' : 'Контакты');
      const ids = new Set<string>();
      const fileColumns = new Set(dataset.fileColumns);
      const headers = columns.map((code) =>
        safeText(columnTitles && Object.hasOwn(columnTitles, code) ? columnTitles[code] : code));
      const count = await tables.write(name, headers, rows, (row, at) => {
        ids.add(row.id);
        if (source.kind === 'deals') {
          if (dealLocations.has(row.id)) throw new Error('Повторный ID сделки в книге.');
          dealLocations.set(row.id, at);
        }
        return columns.map((field) => tables.cell(
          Object.hasOwn(row.values, field) ? row.values[field] : undefined, { ...at, field }, fileColumns.has(field)));
      });
      verifyCount(count, ids, rows.length);
    }

    const hasRelations = [data.contacts, data.companies].some((related) =>
      related.links.length || related.unverifiedDealIds.length);
    if (data.comments.length || hasRelations) {
      await tables.write('Указатель сделок', ['ID сделки', 'Лист', 'Строка'], dealLocations,
        ([id, position]) => [id, position.sheet, position.row]);
    }
    if (data.comments.length) {
      const keys = ['CREATED', 'AUTHOR_ID', 'COMMENT', 'FILES'];
      const ids = new Set<string>();
      const count = await tables.write('Комментарии', ['ID сделки', 'ID комментария', ...keys], data.comments, (comment, at) => {
        ids.add(comment.dealId + ':' + comment.id);
        return [comment.dealId, comment.id, ...keys.map((field) =>
          tables.cell(comment.values[field], { ...at, field }, field === 'FILES'))];
      });
      verifyCount(count, ids, data.comments.length);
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
