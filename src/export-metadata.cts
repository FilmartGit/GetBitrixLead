import { requestCrm } from './bitrix.cjs';
import { webhookRedactor } from './export-secrets.cjs';
import type { ExportField, MetadataResult, Pipeline } from './export-config.js';

type FieldMap = Record<string, {
  title?: unknown; isDynamic?: boolean; type?: string; statusType?: unknown; items?: unknown;
}>;
interface Cached<T> { value: T; expiresAt: number }
interface MetadataCache {
  fields: Map<number, Cached<FieldMap>>;
  observed: Map<number, Cached<string[]>>;
  pipelines?: Cached<Pipeline[]>;
}

const catalogueTtlMs = 30_000;

export function metadataCache(): MetadataCache {
  return { fields: new Map(), observed: new Map() };
}

function current<T>(entry: Cached<T> | undefined) {
  return entry && entry.expiresAt > Date.now() ? entry.value : undefined;
}

function remember<T>(value: T, ttl = catalogueTtlMs): Cached<T> {
  return { value, expiresAt: Date.now() + ttl };
}

function invalidate(cache: MetadataCache) {
  delete cache.pipelines;
  cache.fields.clear();
  cache.observed.clear();
  return { ok: false } as const;
}

export async function listPipelines(webhook: URL, cache: MetadataCache): Promise<MetadataResult<Pipeline[]>> {
  const cached = current(cache.pipelines);
  if (cached) return { ok: true, data: cached };
  const pipelines = new Map<number, Pipeline>();
  let start = 0;
  for (;;) {
    const response = await requestCrm(webhook, 'crm.category.list', { entityTypeId: 2, start });
    if (response.status !== 'ok') return invalidate(cache);

    const { result, next, total } = response.payload;
    const categories = (result as { categories?: Array<{ id?: unknown; name?: unknown }> } | null)?.categories;
    if (!Array.isArray(categories)) return { ok: false };
    for (const category of categories) {
      if (!category || typeof category.name !== 'string') return { ok: false };
      const id = typeof category.id === 'string' && /^\d+$/.test(category.id) ? Number(category.id) : category.id;
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0 || pipelines.has(id)) return { ok: false };
      pipelines.set(id, { id, name: category.name });
    }

    const offset = next ?? (
      typeof total === 'number' ? (start + categories.length < total ? start + categories.length : null)
        : categories.length === 50 ? start + 50 : null
    );
    if (offset === null) {
      const data = [...pipelines.values()];
      cache.pipelines = remember(data);
      return { ok: true, data };
    }
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset <= start || !categories.length) {
      return { ok: false };
    }
    start = offset;
  }
}

export async function listFields(webhook: URL, value: unknown, cache: MetadataCache): Promise<MetadataResult<ExportField[]>> {
  if (!value || typeof value !== 'object' || !('kind' in value)) return { ok: false };
  let entityTypeId: number;
  let categoryId: number | undefined;
  switch (value.kind) {
    case 'leads': entityTypeId = 1; break;
    case 'contacts': entityTypeId = 3; break;
    case 'deals':
      if (!('categoryId' in value) || typeof value.categoryId !== 'number' ||
          !Number.isSafeInteger(value.categoryId) || value.categoryId < 0) return { ok: false };
      entityTypeId = 2;
      categoryId = value.categoryId;
      break;
    default: return { ok: false };
  }

  let fields = current(cache.fields.get(entityTypeId));
  if (!fields) {
    const metadata = await requestCrm(webhook, 'crm.item.fields', { entityTypeId });
    if (metadata.status !== 'ok') return invalidate(cache);
    const result = (metadata.payload.result as { fields?: FieldMap } | null)?.fields;
    if (!result || typeof result !== 'object' || Array.isArray(result)) return { ok: false };
    fields = result;
    cache.fields.set(entityTypeId, remember(fields, 60_000));
  }

  let observed: Set<string> | undefined;
  if (categoryId !== undefined) {
    const cached = current(cache.observed.get(categoryId));
    observed = new Set(cached);
    if (!cached) {
      const sample = await requestCrm(webhook, 'crm.item.list', {
        entityTypeId, filter: { categoryId }, select: ['*'], start: 0,
      });
      if (sample.status !== 'ok') return invalidate(cache);
      const items = (sample.payload.result as { items?: unknown[] } | null)?.items;
      if (!Array.isArray(items)) return { ok: false };
      for (const item of items) {
        if (item && typeof item === 'object') for (const code of Object.keys(item)) observed.add(code);
      }
      // Cache only field codes, with a bounded number of saved pipeline samples.
      cache.observed.delete(categoryId);
      if (cache.observed.size >= 32) cache.observed.delete(cache.observed.keys().next().value!);
      cache.observed.set(categoryId, remember([...observed]));
    }
  }

  // The common metadata can omit fields hidden in another pipeline.
  const codes = new Set([...Object.keys(fields), ...(observed ?? [])]);
  codes.delete('contacts');
  codes.delete('companies');
  const redact = webhookRedactor(webhook);
  return {
    ok: true,
    data: [...codes].map((code) => {
      const field = Object.hasOwn(fields, code) ? fields[code] : undefined;
      const options = Array.isArray(field?.items) ? Object.fromEntries(
        field.items.flatMap((item: { ID?: unknown; VALUE?: unknown; id?: unknown; value?: unknown } | null) => {
          const id = item?.ID ?? item?.id;
          const label = item?.VALUE ?? item?.value;
          return (typeof id === 'string' || typeof id === 'number') && typeof label === 'string' &&
            redact(String(id)) === String(id)
            ? [[String(id), label]] : [];
        }),
      ) : undefined;
      return {
        code,
        title: typeof field?.title === 'string' && field.title ? field.title : code,
        custom: field?.isDynamic === true || /^uf_?crm/i.test(code),
        file: field?.type === 'file',
        format: typeof field?.type === 'string' ? {
          type: field.type,
          directory: typeof field.statusType === 'string' ? field.statusType : undefined,
          options,
        } : undefined,
        observed: observed?.has(code),
      };
    }),
  };
}
