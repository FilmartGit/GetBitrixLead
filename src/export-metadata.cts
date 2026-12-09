import { requestCrm } from './bitrix.cjs';
import type { ExportField, MetadataResult, Pipeline } from './export-config.js';

type FieldMap = Record<string, {
  title?: unknown; isDynamic?: boolean; type?: string; statusType?: unknown; items?: unknown;
}>;
export type FieldCache = Map<number, { fields: FieldMap; expiresAt: number }>;

export async function listPipelines(webhook: URL): Promise<MetadataResult<Pipeline[]>> {
  const pipelines = new Map<number, Pipeline>();
  let start = 0;
  for (;;) {
    const response = await requestCrm(webhook, 'crm.category.list', { entityTypeId: 2, start });
    if (response.status !== 'ok') return { ok: false };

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
    if (offset === null) return { ok: true, data: [...pipelines.values()] };
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset <= start || !categories.length) {
      return { ok: false };
    }
    start = offset;
  }
}

export async function listFields(webhook: URL, value: unknown, cache: FieldCache): Promise<MetadataResult<ExportField[]>> {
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

  const cached = cache.get(entityTypeId);
  let fields: FieldMap;
  if (cached && cached.expiresAt > Date.now()) {
    fields = cached.fields;
  } else {
    const metadata = await requestCrm(webhook, 'crm.item.fields', { entityTypeId });
    if (metadata.status !== 'ok') return { ok: false };
    const result = (metadata.payload.result as { fields?: FieldMap } | null)?.fields;
    if (!result || typeof result !== 'object' || Array.isArray(result)) return { ok: false };
    fields = result;
    cache.set(entityTypeId, { fields, expiresAt: Date.now() + 60_000 });
  }

  const observed = new Set<string>();
  if (categoryId !== undefined) {
    const sample = await requestCrm(webhook, 'crm.item.list', {
      entityTypeId, filter: { categoryId }, select: ['*'], start: 0,
    });
    if (sample.status !== 'ok') return { ok: false };
    const items = (sample.payload.result as { items?: unknown[] } | null)?.items;
    if (!Array.isArray(items)) return { ok: false };
    for (const item of items) {
      if (item && typeof item === 'object') Object.keys(item).forEach((code) => observed.add(code));
    }
  }

  // The common metadata can omit fields hidden in another pipeline.
  const codes = new Set([...Object.keys(fields), ...observed]);
  codes.delete('contacts');
  codes.delete('companies');
  return {
    ok: true,
    data: [...codes].map((code) => {
      const field = Object.hasOwn(fields, code) ? fields[code] : undefined;
      const options = Array.isArray(field?.items) ? Object.fromEntries(
        field.items.flatMap((item: { ID?: unknown; VALUE?: unknown; id?: unknown; value?: unknown } | null) => {
          const id = item?.ID ?? item?.id;
          const label = item?.VALUE ?? item?.value;
          return (typeof id === 'string' || typeof id === 'number') && typeof label === 'string'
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
        observed: categoryId === undefined ? undefined : observed.has(code),
      };
    }),
  };
}
