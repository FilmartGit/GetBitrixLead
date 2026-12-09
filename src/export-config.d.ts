export type ExportSource =
  | { kind: 'leads' | 'contacts' }
  | { kind: 'deals'; categoryId: number };

export interface Pipeline {
  id: number;
  name: string;
}

export interface ExportField {
  code: string;
  title: string;
  custom: boolean;
  file?: boolean;
  observed?: boolean;
  format?: FieldFormat;
}

export interface FieldFormat {
  type: string;
  directory?: string;
  options?: Record<string, string>;
}

export interface ExportConfig {
  datasets: Array<{
    source: ExportSource;
    columns: string[];
    columnTitles?: Record<string, string>;
    columnFormats?: Record<string, FieldFormat>;
    name?: string;
    fileColumns?: string[];
  }>;
  comments: boolean;
  linkedContacts: boolean;
  linkedCompanies: boolean;
  intervalMs: number;
}

export type MetadataResult<T> = { ok: true; data: T } | { ok: false };
