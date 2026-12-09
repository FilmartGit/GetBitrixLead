export interface ExportProgress {
  key: string;
  title: string;
  stage: 'records' | 'comments' | 'contacts' | 'companies' | 'assignees';
  pages: number;
  records: number;
  groups?: number;
  total?: number;
  accessDenied?: boolean;
  complete?: boolean;
  partial?: boolean;
}

export interface ExportJob {
  id: string;
  path: string;
  createdAt: number;
  datasetCount: number;
  phase: 'queued' | 'loading' | 'writing' | 'saving' | 'done' | 'failed' | 'cancelled';
  progress: ExportProgress[];
  currentKey?: string;
  retry?: {
    reason: 'network' | 'server' | 'rate-limit' | 'operation-time-limit';
    retry: number;
    until: number;
  };
  error?: string;
  warnings?: number;
  unresolvedAssignees?: number;
  unresolvedLabels?: number;
}

export type StartExportResult = { kind: 'queued'; id: string } | { kind: 'cancelled' } | { kind: 'error'; message: string };
