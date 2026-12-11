import type { ExportField, ExportSource, MetadataResult, Pipeline } from './export-config.js';
import type { ExportChange, ExportSnapshot, StartExportResult } from './export-job.js';

export type ReadStatus = 'ok' | 'auth' | 'forbidden' | 'plan' | 'blocked' | 'network' | 'service' | 'invalid-response';

export type WebhookScopes = { status: 'ok'; codes: string[] } | { status: Exclude<ReadStatus, 'ok'> };

export type ConnectionResult =
  | { kind: 'invalid-url' }
  | { kind: 'checked'; portal: string; access: Record<'leads' | 'deals' | 'contacts', ReadStatus>; scopes: WebhookScopes };

export type CheckedConnection = Extract<ConnectionResult, { kind: 'checked' }>;

export type SaveResult = ConnectionResult & { storage: 'saved' | 'session' | 'unchanged' };

export type RestoreResult =
  | { kind: 'missing' }
  | { kind: 'unavailable' }
  | (CheckedConnection & { storage: 'saved' | 'session' });

export interface BitrixBridge {
  saveConnection(url: string): Promise<SaveResult>;
  restoreConnection(): Promise<RestoreResult>;
  forgetConnection(): Promise<boolean>;
  listPipelines(): Promise<MetadataResult<Pipeline[]>>;
  listFields(source: ExportSource): Promise<MetadataResult<ExportField[]>>;
  startExport(payload: string): Promise<StartExportResult>;
  listExports(): Promise<ExportSnapshot>;
  onExportChange(callback: (change: ExportChange) => void): () => void;
  cancelExport(id: string): Promise<boolean>;
  openExport(id: string): Promise<boolean>;
}

