import type { ExportConfig } from './export-config.js';

export const exportRequestBytes = 256 * 1024;
const maxRequestNodes = 32_768;
const maxDatasets = 100;
const knownColumns = /^[a-z][a-z0-9_]*$/i;
const encoder = new TextEncoder();

export function isBoundedExportConfig(value: unknown) {
  let nodes = 0;
  let characters = 0;
  function visit(part: unknown, depth: number): boolean {
    if (++nodes > maxRequestNodes || depth > 8) return false;
    if (typeof part === 'string') {
      characters += part.length;
      return characters <= exportRequestBytes;
    }
    if (part == null || typeof part === 'boolean') return true;
    if (typeof part === 'number') return Number.isFinite(part);
    if (Array.isArray(part)) {
      if (part.length > maxRequestNodes - nodes) return false;
      for (const item of part) if (!visit(item, depth + 1)) return false;
      return true;
    }
    if (typeof part !== 'object') return false;
    const prototype = Object.getPrototypeOf(part);
    if (prototype !== Object.prototype && prototype !== null) return false;
    for (const key in part) {
      if (!Object.hasOwn(part, key)) continue;
      characters += key.length;
      if (characters > exportRequestBytes || !visit((part as Record<string, unknown>)[key], depth + 1)) return false;
    }
    return true;
  }
  return visit(value, 0);
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isExportConfig(value: unknown): value is ExportConfig {
  if (!object(value) || !Array.isArray(value.datasets) || !value.datasets.length || value.datasets.length > maxDatasets ||
      typeof value.intervalMs !== 'number' || !Number.isSafeInteger(value.intervalMs) || value.intervalMs < 0 ||
      [value.comments, value.linkedContacts, value.linkedCompanies].some((flag) => typeof flag !== 'boolean')) return false;

  const keys = new Set<string>();
  for (const dataset of value.datasets) {
    if (!object(dataset) || !object(dataset.source) || !Array.isArray(dataset.columns) ||
        !dataset.columns.length || dataset.columns.length > 16_384 ||
        dataset.columns.some((code) => typeof code !== 'string' || !knownColumns.test(code)) ||
        (dataset.name !== undefined && typeof dataset.name !== 'string')) return false;
    const { columns, fileColumns, columnTitles, columnFormats } = dataset;
    const selected = new Set(columns);
    if (selected.size !== columns.length) return false;
    if (columnTitles !== undefined && (!object(columnTitles) ||
        Object.entries(columnTitles).some(([code, title]) => !selected.has(code) || typeof title !== 'string'))) return false;
    if (columnFormats !== undefined && (!object(columnFormats) ||
        Object.entries(columnFormats).some(([code, format]) => !selected.has(code) || !object(format) ||
          typeof format.type !== 'string' ||
          (format.directory !== undefined && (typeof format.directory !== 'string' || !knownColumns.test(format.directory))) ||
          (format.options !== undefined && (!object(format.options) ||
            Object.values(format.options).some((label) => typeof label !== 'string')))))) return false;
    if (fileColumns !== undefined && (!Array.isArray(fileColumns) ||
        fileColumns.some((field) => !selected.has(field)))) return false;

    const { kind, categoryId } = dataset.source;
    if (kind === 'deals') {
      if (typeof categoryId !== 'number' || !Number.isSafeInteger(categoryId) || categoryId < 0) return false;
    } else if (kind !== 'leads' && kind !== 'contacts') return false;
    const key = kind === 'deals' ? 'deals:' + categoryId : kind;
    if (keys.has(key)) return false;
    keys.add(key);
  }
  return true;
}

function isWireSize(payload: string) {
  return payload.length <= exportRequestBytes && encoder.encode(payload).byteLength <= exportRequestBytes;
}

export function encodeExportConfig(config: ExportConfig) {
  if (!isBoundedExportConfig(config) || !isExportConfig(config)) return null;
  const payload = JSON.stringify(config);
  return isWireSize(payload) ? payload : null;
}

export function decodeExportConfig(payload: unknown): ExportConfig | null {
  if (typeof payload !== 'string' || !isWireSize(payload)) return null;
  try {
    const config: unknown = JSON.parse(payload);
    return isBoundedExportConfig(config) && isExportConfig(config) ? config : null;
  } catch {
    return null;
  }
}
