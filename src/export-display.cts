import type { ExportData } from './export-data.cjs';
import type { ExportSource, FieldFormat } from './export-config.js';
import type { ExportContext } from './export-queue.cjs';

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
  request: Request, method: string, params: object, extract: (result: unknown) => unknown,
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

function relationName(entity: number, row: FieldValues) {
  const components = entity === 3 ? [row.name, row.secondName, row.lastName, row.honorific] : [row.title];
  return components.filter((part): part is string => typeof part === 'string' && !!part.trim()).join(' ').trim();
}

export async function resolveDisplayValues(data: ExportData, request: Request, signal: AbortSignal) {
  const directories = new Map<string, Lookup>();
  const relationIds = new Map<number, Set<string>>();
  const relationNames = new Map<number, Lookup>();
  let unresolved = 0;

  function labelValue(value: unknown, lookup: Lookup, keepZero = false): unknown {
    if (Array.isArray(value)) return value.map((part) => labelValue(part, lookup, keepZero));
    if (value == null || value === '' || (!keepZero && (value === 0 || value === '0'))) return value;
    if (typeof value !== 'number' && typeof value !== 'string') return value;
    const label = lookup.get(String(value));
    if (label !== undefined) return label;
    unresolved++;
    return 'Название недоступно (код ' + value + ')';
  }

  for (const dataset of data.datasets) {
    for (const code of dataset.columns) {
      const entity = relationType(code, dataset.columnFormats?.[code]);
      if (entity === undefined) continue;
      const ids = relationIds.get(entity) ?? new Set<string>();
      for (const { values } of dataset.rows) for (const id of references(values[code])) ids.add(id);
      if (ids.size) relationIds.set(entity, ids);
    }
  }
  for (const [entity, ids] of relationIds) {
    const existing = entity === 3 ? data.contacts.rows : entity === 4 ? data.companies.rows : [];
    const lookup: Lookup = new Map(existing.flatMap(({ id, values }) => {
      const name = relationName(entity, values);
      return ids.has(id) && name ? [[id, name]] : [];
    }));
    const missing = [...ids].filter((id) => !lookup.has(id));
    for (let offset = 0; offset < missing.length; offset += 50) {
      const group = new Set(missing.slice(offset, offset + 50));
      await entries(request, 'crm.item.list', {
        entityTypeId: entity, filter: { '@id': [...group] }, order: { id: 'ASC' },
        select: entity === 3 ? ['id', 'name', 'secondName', 'lastName'] : ['id', 'title'],
      }, (result) => (result as { items?: unknown } | null)?.items, (row) => {
        const id = String(row.id);
        const label = relationName(entity, row);
        if (group.has(id) && label) lookup.set(id, label);
      });
    }
    relationNames.set(entity, lookup);
  }

  for (const dataset of data.datasets) {
    for (const code of dataset.columns) {
      signal.throwIfAborted();
      const format = dataset.columnFormats?.[code];
      const directory = directoryFor(dataset.source, code, format);
      const currency = code === 'currencyId' || format?.type === 'crm_currency';
      const entity = relationType(code, format);
      let lookup: Lookup | undefined;
      if (directory || currency) {
        const key = currency ? ':currency' : directory!;
        if (!dataset.rows.some(({ values }) => values[code] != null && values[code] !== '')) continue;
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
        lookup = relationNames.get(entity);
      }
      for (const { values } of dataset.rows) {
        if (!Object.hasOwn(values, code)) continue;
        const value = values[code];
        if (lookup) values[code] = labelValue(value, lookup, code === 'categoryId' || format?.type === 'enumeration');
        else if (format?.type === 'boolean' || format?.type === 'char') {
          if (value === true || value === 'Y' || value === 1 || value === '1') values[code] = 'Да';
          if (value === false || value === 'N' || value === 0 || value === '0') values[code] = 'Нет';
        }
      }
    }
  }
  data.unresolvedLabels = unresolved;
}
