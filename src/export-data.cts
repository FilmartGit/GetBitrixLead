import type { ExportConfig, ExportSource } from './export-config.js';
import type { ExportContext } from './export-queue.cjs';
import type { ExportProgress } from './export-job.js';
import { resolveDisplayValues } from './export-display.cjs';
import { visitRows, type ExportGroups, type ExportList, type ExportSpool } from './export-spool.cjs';
import { setImmediate } from 'node:timers/promises';

type Values = Record<string, unknown>;
type Page = Awaited<ReturnType<ExportContext['request']>>;
type Request = ExportContext['request'];
type DatasetConfig = ExportConfig['datasets'][number];
type Row = { id: string; values: Values };
type Link = { dealId: string; relatedId: string };
type DealBoundary = { maximumId: string; total?: number };
type PageProgress = (rows: number, total?: number) => void;

interface ExportDataset extends DatasetConfig {
  rows: ExportList<Row>;
  missingFields: Record<string, number>;
}

interface RelatedRecords {
  links: ExportList<Link>;
  rows: ExportList<Row>;
  unavailableIds: string[];
  unverifiedDealIds: ExportList<string>;
}

export interface ExportData {
  datasets: ExportDataset[];
  timelineComments?: ExportGroups<Row>;
  contacts: RelatedRecords;
  companies: RelatedRecords;
  unresolvedAssignees?: number;
  unresolvedLabels?: number;
  spool?: ExportSpool;
}

function inconsistent(description: string): never {
  throw new Error('Не удалось подтвердить полноту выгрузки: ' + description);
}

function integer(value: unknown, minimum: number) {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < minimum) {
    inconsistent('некорректный счётчик или смещение REST.');
  }
  return number;
}

function crmId(value: unknown): string {
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return inconsistent('запись не содержит корректного ID.');
}

function records(result: unknown): Values[] {
  if (!Array.isArray(result) || result.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) {
    inconsistent('API не вернул массив записей.');
  }
  return result;
}

function itemRecords(page: Page) {
  return records((page.result as { items?: unknown } | null)?.items);
}

function declaredTotal(page: Page) {
  return page.total == null ? undefined : integer(page.total, 0);
}

function nextOffset(page: Page, offset: number, size: number, total?: number) {
  if (total !== undefined && offset + size > total) inconsistent('получено больше строк, чем заявлено API.');
  if (page.next != null) {
    const next = integer(page.next, 1);
    if (size === 0 || next !== offset + size || (total !== undefined && next >= total)) {
      inconsistent('API вернул повторное или несовместимое смещение.');
    }
    return next;
  }
  if (total !== undefined) {
    if (offset + size !== total) inconsistent('страницы закончились раньше заявленного количества строк.');
    return undefined;
  }
  return size === 50 ? offset + size : undefined;
}

async function* offsetRows(read: (start: number) => Promise<Page>, extract: (page: Page) => Values[], idKey: string, onPage: PageProgress) {
  let offset = 0;
  let total: number | undefined;
  let previousId = 0n;
  for (;;) {
    const page = await read(offset);
    const rows = extract(page);
    const count = declaredTotal(page);
    if (total !== undefined && count !== undefined && total !== count) inconsistent('счётчик изменился между страницами.');
    total ??= count;
    const next = nextOffset(page, offset, rows.length, total);
    for (const values of rows) {
      const id = crmId(values[idKey]);
      const current = BigInt(id);
      if (current <= previousId) inconsistent('повторяющийся ID или нарушен порядок записей.');
      previousId = current;
      yield { id, values };
    }
    onPage(rows.length, total);
    if (next === undefined) return;
    offset = next;
  }
}

function listItems(request: Request, entityTypeId: number, params: object) {
  return request('crm.item.list', { entityTypeId, ...params });
}

function categoryFilter(source: ExportSource) {
  return source.kind === 'deals' ? { categoryId: source.categoryId } : {};
}

async function dealBoundary(request: Request, source: ExportSource) {
  const page = await listItems(request, 2, {
    filter: categoryFilter(source), select: ['id'], order: { id: 'DESC' }, start: 0,
  });
  const items = itemRecords(page);
  const total = declaredTotal(page);
  nextOffset(page, 0, items.length, total);
  return items.length ? { maximumId: crmId(items[0].id), total } : null;
}

async function* dealRows(request: Request, source: ExportSource, select: string[], boundary: DealBoundary, onPage: PageProgress) {
  const { maximumId } = boundary;
  let cursor = '0';
  let remaining = boundary.total;
  let processed = 0;
  for (;;) {
    const page = await listItems(request, 2, {
      filter: { ...categoryFilter(source), '>id': cursor, '<=id': maximumId },
      select, order: { id: 'ASC' }, start: 0,
    });
    const rows = itemRecords(page);
    const count = declaredTotal(page);
    if (remaining !== undefined && count !== undefined && remaining !== count) {
      inconsistent('количество оставшихся сделок изменилось между страницами.');
    }
    remaining ??= count;
    const next = nextOffset(page, 0, rows.length, remaining);
    if (remaining !== undefined) remaining -= rows.length;
    for (const values of rows) {
      const id = crmId(values.id);
      if (BigInt(id) <= BigInt(cursor) || BigInt(id) > BigInt(maximumId)) {
        inconsistent('повторяющаяся сделка или ID вышел за границы выгрузки.');
      }
      cursor = id;
      yield { id, values };
    }
    processed += rows.length;
    onPage(rows.length, remaining === undefined ? undefined : processed + remaining);
    if (next === undefined || cursor === maximumId) {
      if (next !== undefined && (remaining !== undefined || page.next != null)) {
        inconsistent('объявлены дополнительные сделки за верхней границей.');
      }
      if (cursor !== maximumId) inconsistent('верхняя граничная сделка исчезла из выборки.');
      return;
    }
  }
}

function relatedIds(value: unknown): string[] {
  if (value == null || value === '' || value === false || value === 0 || value === '0') return [];
  return Array.isArray(value) ? value.flatMap(relatedIds) : [crmId(value)];
}

function appendLinks(target: RelatedRecords, dealId: string, values: Values, primary: string, fallback?: string) {
  const fields = fallback ? [primary, fallback] : [primary];
  if (!Object.hasOwn(values, primary)) target.unverifiedDealIds.push(dealId);
  const ids = new Set(fields.flatMap((field) => relatedIds(values[field])));
  for (const relatedId of ids) target.links.push({ dealId, relatedId });
}

async function fillRelated(request: Request, target: RelatedRecords, entityTypeId: number, signal: AbortSignal, progress: ExportProgress,
  report: (progress: ExportProgress) => void) {
  const linkedIds = new Set<string>();
  await visitRows(target.links, signal, ({ relatedId }) => { linkedIds.add(relatedId); });
  const ids = [...linkedIds];
  for (let offset = 0; offset < ids.length; offset += 50) {
    const group = ids.slice(offset, offset + 50);
    const missing = new Set(group);
    const rows = offsetRows((start) => listItems(request, entityTypeId, {
      filter: { '@id': group }, select: ['*'], order: { id: 'ASC' }, start,
    }), itemRecords, 'id', (count) => {
      progress.pages++;
      progress.records += count;
      report(progress);
    });
    for await (const row of rows) {
      if (!missing.delete(row.id)) inconsistent('получена незапрошенная связанная запись.');
      target.rows.push(row);
    }
    target.unavailableIds.push(...missing);
    progress.groups = (progress.groups ?? 0) + 1;
    report(progress);
  }
}

function emptyRelated(spool?: ExportSpool): RelatedRecords {
  return { links: spool?.list<Link>() ?? [], rows: spool?.list<Row>() ?? [],
    unavailableIds: [], unverifiedDealIds: spool?.list<string>() ?? [] };
}

async function resolveAssignees(data: ExportData, request: Request, signal: AbortSignal, report: (progress: ExportProgress) => void) {
  const datasets = data.datasets.map(({ columns, rows }) => ({
    codes: columns.filter((code) => /^(assignedById|assigned_by_id)$/i.test(code)), rows,
  })).filter(({ codes }) => codes.length);
  function assignee(value: unknown) {
    return value == null || value === '' || value === 0 || value === '0' ? undefined : crmId(value);
  }
  const ids = new Set<string>();
  for (const { codes, rows } of datasets) {
    await visitRows(rows, signal, ({ values }) => {
      for (const code of codes) {
        const id = assignee(values[code]);
        if (id) ids.add(id);
      }
    });
  }
  if (!ids.size) return;

  const progress: ExportProgress = {
    key: 'assignees', title: 'Имена ответственных', stage: 'assignees', pages: 0, records: 0, groups: 0,
  };
  report(progress);
  const names = new Map<string, string>();
  const uniqueIds = [...ids];
  for (let offset = 0; offset < uniqueIds.length; offset += 50) {
    const group = uniqueIds.slice(offset, offset + 50);
    const unmatched = new Set(group);
    let start = 0;
    let denied = false;
    for (;;) {
      const page = await request('user.get', {
        filter: { ID: group }, select: ['ID', 'NAME', 'LAST_NAME', 'SECOND_NAME'], sort: 'ID', order: 'ASC', start,
      }, { allowForbidden: true });
      if (page.result === null) {
        progress.accessDenied = true;
        report(progress);
        denied = true;
        break;
      }
      const users = records(page.result);
      for (const user of users) {
        const id = crmId(user.ID);
        if (!unmatched.delete(id)) inconsistent('справочник пользователей вернул повторный или незапрошенный ID.');
        const name = [user.NAME, user.SECOND_NAME, user.LAST_NAME]
          .flatMap((part) => typeof part === 'string' && part.trim() ? [part.trim()] : []).join(' ');
        if (name) names.set(id, name);
      }
      progress.pages++;
      progress.records = names.size;
      report(progress);
      const next = nextOffset(page, start, users.length, declaredTotal(page));
      if (next === undefined) break;
      start = next;
    }
    if (denied) break;
    progress.groups = (progress.groups ?? 0) + 1;
    report(progress);
  }

  let unresolved = 0;
  for (const { codes, rows } of datasets) {
    await visitRows(rows, signal, ({ values }) => {
      let changed = false;
      for (const code of codes) {
        const id = assignee(values[code]);
        if (!id) continue;
        const name = names.get(id);
        values[code] = name ?? 'ID ' + id + ' (имя недоступно)';
        if (!name) unresolved++;
        changed = true;
      }
      return changed;
    });
  }
  data.unresolvedAssignees = unresolved;
  report({ ...progress, complete: true, partial: unresolved > 0 });
}

export async function loadExportData(
  { config, request, signal }: ExportContext,
  report: (progress: ExportProgress) => void = () => {},
  spool?: ExportSpool,
): Promise<ExportData> {
  const data: ExportData = { datasets: [], contacts: emptyRelated(spool), companies: emptyRelated(spool), spool };
  const boundaries = new Map<number, DealBoundary | null>();
  const dealIds = new Set<string>();

  // Capture every selected pipeline boundary before scanning any of their rows.
  for (const { source } of config.datasets) {
    if (source.kind === 'deals') boundaries.set(source.categoryId, await dealBoundary(request, source));
  }

  for (const settings of config.datasets) {
    const { source, columns } = settings;
    const progress: ExportProgress = {
      key: source.kind === 'deals' ? 'deals:' + source.categoryId : source.kind,
      title: settings.name ?? (source.kind === 'deals' ? 'Воронка ' + source.categoryId : source.kind === 'leads' ? 'Лиды' : 'Контакты'),
      stage: 'records', pages: 0, records: 0,
    };
    const onPage: PageProgress = (count, total) => {
      progress.pages++;
      progress.records += count;
      progress.total = total;
      report(progress);
    };
    report(progress);
    signal.throwIfAborted();
    const dataset: ExportDataset = { ...settings, rows: spool?.list<Row>() ?? [], missingFields: Object.create(null) };
    data.datasets.push(dataset);
    const select = new Set(['id', ...columns]);
    let rows: AsyncGenerator<Row>;
    if (source.kind === 'deals') {
      const boundary = boundaries.get(source.categoryId);
      if (!boundary) {
        report({ ...progress, total: 0, complete: true });
        continue;
      }
      select.add('categoryId');
      if (config.linkedContacts) {
        select.add('contactIds');
        select.add('contactId');
      }
      if (config.linkedCompanies) select.add('companyId');
      rows = dealRows(request, source, [...select], boundary, onPage);
    } else {
      const entityTypeId = source.kind === 'leads' ? 1 : 3;
      rows = offsetRows((start) => listItems(request, entityTypeId, {
        select: [...select], order: { id: 'ASC' }, start,
      }), itemRecords, 'id', onPage);
    }

    for await (const { id, values } of rows) {
      signal.throwIfAborted();
      const selected: Values = Object.create(null);
      for (const code of columns) {
        if (Object.hasOwn(values, code)) selected[code] = values[code];
        else dataset.missingFields[code] = (dataset.missingFields[code] ?? 0) + 1;
      }
      dataset.rows.push({ id, values: selected });
      if (source.kind !== 'deals') continue;
      if (dealIds.has(id) || (Object.hasOwn(values, 'categoryId') && String(values.categoryId) !== String(source.categoryId))) {
        inconsistent('сделка повторилась в нескольких воронках или не относится к выбранной воронке.');
      }
      dealIds.add(id);
      if (config.linkedContacts) appendLinks(data.contacts, id, values, 'contactIds', 'contactId');
      if (config.linkedCompanies) appendLinks(data.companies, id, values, 'companyId');
    }
    report({ ...progress, complete: true });
  }

  if (config.comments) {
    const memory = new Map<string, Row[]>();
    const timelineComments = spool?.groups<Row>() ?? {
      get: (id: string) => memory.get(id),
      append(id: string, row: Row) {
        const rows = memory.get(id);
        if (rows) rows.push(row);
        else memory.set(id, [row]);
      },
    };
    data.timelineComments = timelineComments;
    const progress: ExportProgress = { key: 'comments', title: 'Комментарии к сделкам', stage: 'comments', pages: 0, records: 0 };
    report(progress);
    let processed = 0;
    for (const dealId of dealIds) {
      signal.throwIfAborted();
      const comments = offsetRows((start) => request('crm.timeline.comment.list', {
        filter: { ENTITY_TYPE: 'deal', ENTITY_ID: dealId },
        select: ['ID', 'ENTITY_ID', 'ENTITY_TYPE', 'AUTHOR_ID', 'CREATED', 'COMMENT'],
        order: { ID: 'ASC' }, start,
      }), (page) => records(page.result), 'ID', (count) => {
        progress.pages++;
        progress.records += count;
        report(progress);
      });
      for await (const comment of comments) {
        if (crmId(comment.values.ENTITY_ID) !== dealId || comment.values.ENTITY_TYPE !== 'deal') {
          inconsistent('комментарий не принадлежит выбранной сделке.');
        }
        timelineComments.append(dealId, comment);
      }
      if (++processed % 128 === 0) await setImmediate(undefined, { signal });
    }
    report({ ...progress, complete: true });
  }
  if (config.linkedContacts) {
    const progress: ExportProgress = { key: 'related-contacts', title: 'Связанные контакты', stage: 'contacts', pages: 0, records: 0, groups: 0 };
    report(progress);
    await fillRelated(request, data.contacts, 3, signal, progress, report);
    report({ ...progress, complete: true, partial: !!(data.contacts.unavailableIds.length || data.contacts.unverifiedDealIds.length) });
  }
  if (config.linkedCompanies) {
    const progress: ExportProgress = { key: 'related-companies', title: 'Связанные компании', stage: 'companies', pages: 0, records: 0, groups: 0 };
    report(progress);
    await fillRelated(request, data.companies, 4, signal, progress, report);
    report({ ...progress, complete: true, partial: !!(data.companies.unavailableIds.length || data.companies.unverifiedDealIds.length) });
  }
  await resolveAssignees(data, request, signal, report);
  await resolveDisplayValues(data, request, signal);
  signal.throwIfAborted();
  return data;
}
