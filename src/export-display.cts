import type { ExportData } from './export-data.cjs';
import type { ExportSource, FieldFormat } from './export-config.js';
import type { ExportContext, ExportRestMethod } from './export-queue.cjs';
import { visitRows } from './export-spool.cjs';

type Request = ExportContext['request'];
type Lookup = Map<string, string>;
type FieldValues = Record<string, unknown>;

function directoryFor(source: ExportSource, code: string, format?: FieldFormat) {
  if (source.kind === 'deals') {
    if (code === 'typeId') return 'DEAL_TYPE';
    if (code === 'stageId' || code === 'previousStageId') {
      return source.categoryId ? 'DEAL_STAGE_' + source.categoryId : 'DEAL_STAGE';
    }
  }
  if (source.kind === 'leads' && (code === 'statusId' || code === 'stageId')) return 'STATUS';
  if (code === 'sourceId') return 'SOURCE';
  return format?.directory;
}

async function entries(
  request: Request, method: ExportRestMethod, params: object, extract: (result: unknown) => unknown,
  add: (row: FieldValues) => void,
) {
  let start = 0;
  const seenPages = new Set<string>();
  for (;;) {
    const page = await request(method, { ...params, start }, { allowForbidden: true });
    if (page.result === null) return;
    const rows = extract(page.result);
    if (!Array.isArray(rows)) throw new Error('Справочник Bitrix24 вернул неожиданный ответ.');
    const signature = JSON.stringify(rows.map((row) => row?.STATUS_ID ?? row?.CURRENCY ?? row?.id));
    if (seenPages.has(signature)) throw new Error('Справочник Bitrix24 повторил страницу.');
    seenPages.add(signature);
    for (const row of rows) {
      if (row && typeof row === 'object' && !Array.isArray(row)) add(row);
    }
    const next = page.next == null
      ? (rows.length === 50 && (page.total == null || Number(page.total) > start + rows.length) ? start + 50 : undefined)
      : Number(page.next);
    if (next === undefined) return;
    if (!Number.isSafeInteger(next) || next !== start + rows.length || !rows.length) {
      throw new Error('Справочник Bitrix24 вернул неверную страницу.');
    }
    start = next;
  }
}

function references(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(references);
  if ((typeof value === 'string' || typeof value === 'number') && /^[1-9]\d*$/.test(String(value))) return [String(value)];
  return [];
}

function relationType(code: string, format?: FieldFormat) {
  if (code === 'contactId' || code === 'contactIds' || format?.type === 'crm_contact') return 3;
  if (code === 'companyId' || code === 'companyIds' || format?.type === 'crm_company') return 4;
  if (code === 'leadId' || format?.type === 'crm_lead') return 1;
  if (code === 'dealId' || format?.type === 'crm_deal') return 2;
  return undefined;
}

function textValue(value: unknown) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text === '0' ? '' : text;
}

function relationLabel(entity: number, row: FieldValues) {
  if (entity !== 3) return textValue(row.title);

  const name = [row.name, row.lastName, row.secondName].map(textValue).filter(Boolean).join(' ');
  const phones = new Set<string>();
  const emails = new Set<string>();
  if (Array.isArray(row.fm)) {
    for (const field of row.fm) {
      const value = textValue(field?.value);
      if (!value) continue;
      if (field.typeId === 'PHONE') phones.add(value);
      if (field.typeId === 'EMAIL') emails.add(value);
    }
  }
  const phone = [...phones].join(', ') || textValue(row.phone);
  const email = [...emails].join(', ') || textValue(row.email);
  return [name, phone && 'Телефон: ' + phone, email && 'Email: ' + email].filter(Boolean).join('\n');
}

export async function resolveDisplayValues(data: ExportData, request: Request, signal: AbortSignal) {
  const directories = new Map<string, Lookup>();
  const relationIds = new Map<number, Set<string>>();
  const relationLabels = new Map<number, Lookup>();
  let unresolved = 0;

  function labelValue(value: unknown, lookup: Lookup, keepZero = false): unknown {
    if (Array.isArray(value)) return value.map((part) => labelValue(part, lookup, keepZero));
    const zero = value === 0 || (typeof value === 'string' && value.trim() === '0');
    if (value == null || (typeof value === 'string' && !value.trim()) || (!keepZero && zero)) return value;
    if (typeof value !== 'number' && typeof value !== 'string') return value;
    const label = lookup.get(String(value));
    if (label !== undefined) return label;
    if (zero) return value;
    unresolved++;
    return 'Название недоступно (код ' + value + ')';
  }

  const descriptors = data.datasets.map((dataset) => {
    const columns = dataset.columns.map((code) => {
      const format = dataset.columnFormats?.[code];
      const directory = directoryFor(dataset.source, code, format);
      const currency = code === 'currencyId' || format?.type === 'crm_currency';
      return { code, format, directory, currency, entity: relationType(code, format), hasValue: false };
    });
    return { dataset, columns };
  });
  for (const { dataset, columns } of descriptors) {
    const inspect = columns.filter(({ entity, directory, currency }) => entity !== undefined || directory || currency);
    if (!inspect.length) continue;
    await visitRows(dataset.rows, signal, ({ values }) => {
      for (const column of inspect) {
        const value = values[column.code];
        if (value != null && value !== '') column.hasValue = true;
        if (column.entity === undefined) continue;
        const ids = references(value);
        if (!ids.length) continue;
        let collected = relationIds.get(column.entity);
        if (!collected) relationIds.set(column.entity, collected = new Set());
        for (const id of ids) collected.add(id);
      }
    });
  }
  for (const [entity, ids] of relationIds) {
    const existing = entity === 3 ? data.contacts.rows : entity === 4 ? data.companies.rows : [];
    const lookup: Lookup = new Map();
    await visitRows(existing, signal, ({ id, values }) => {
      if (!ids.has(id)) return;
      const label = relationLabel(entity, values);
      if (label) lookup.set(id, label);
    });
    const missing = [...ids].filter((id) => !lookup.has(id));
    for (let offset = 0; offset < missing.length; offset += 50) {
      const group = new Set(missing.slice(offset, offset + 50));
      await entries(request, 'crm.item.list', {
        entityTypeId: entity, filter: { '@id': [...group] }, order: { id: 'ASC' },
        select: entity === 3 ? ['*'] : ['id', 'title'],
      }, (result) => (result as { items?: unknown } | null)?.items, (row) => {
        const id = String(row.id);
        const label = relationLabel(entity, row);
        if (group.has(id) && label) lookup.set(id, label);
      });
    }
    relationLabels.set(entity, lookup);
  }

  for (const { dataset, columns } of descriptors) {
    const converters: Array<{ code: string; convert(value: unknown): unknown }> = [];
    for (const { code, format, directory, currency, entity, hasValue } of columns) {
      signal.throwIfAborted();
      let lookup: Lookup | undefined;
      if (directory || currency) {
        const key = currency ? ':currency' : directory!;
        if (!hasValue) continue;
        lookup = directories.get(key);
        if (!lookup) {
          const values: Lookup = new Map();
          await entries(request, currency ? 'crm.currency.list' : 'crm.status.list',
            currency ? {} : { filter: { ENTITY_ID: directory } }, (result) => result, (row) => {
              const id = currency ? row.CURRENCY : row.STATUS_ID;
              const name = currency ? row.FULL_NAME : row.NAME;
              if (typeof id === 'string' && typeof name === 'string' && name.trim()) values.set(id, name);
            });
          lookup = values;
          directories.set(key, lookup);
        }
      } else if (format?.type === 'enumeration') {
        lookup = new Map(Object.entries(format.options ?? {}));
      } else if (code === 'categoryId' && dataset.source.kind === 'deals' && dataset.name) {
        lookup = new Map([[String(dataset.source.categoryId), dataset.name]]);
      } else if (entity !== undefined) {
        lookup = relationLabels.get(entity);
      }
      if (lookup) {
        const labels = lookup;
        converters.push({ code, convert: (value) => labelValue(value, labels, code === 'categoryId' || format?.type === 'enumeration') });
      } else if (format?.type === 'boolean' || format?.type === 'char') {
        converters.push({ code, convert: (value) => {
          if (value === true || value === 'Y' || value === 1 || value === '1') return 'Да';
          if (value === false || value === 'N' || value === 0 || value === '0') return 'Нет';
          return value;
        } });
      }
    }
    if (!converters.length) continue;
    await visitRows(dataset.rows, signal, ({ values }) => {
      let changed = false;
      for (const { code, convert } of converters) {
        if (!Object.hasOwn(values, code)) continue;
        const value = convert(values[code]);
        if (value !== values[code]) {
          values[code] = value;
          changed = true;
        }
      }
      return changed;
    });
  }
  data.unresolvedLabels = unresolved;
}
