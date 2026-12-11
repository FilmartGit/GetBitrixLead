import { ExportRestError, type ExportContext, type ExportRestMethod } from './export-queue.cjs';
import type { ExportConfig } from './export-config.js';
import type { ExportJob, ExportProgress } from './export-job.js';

export type ExportSummary = Pick<ExportJob, 'warnings' | 'unresolvedAssignees' | 'unresolvedLabels'>;
export type RestPayload = Awaited<ReturnType<ExportContext['request']>>;
export interface WorkerOptions { recoveryFolder?: string; webhook?: string }
export interface WorkerExport extends WorkerOptions { config: ExportConfig; path: string }

type Failure =
  | { name: 'rest'; reason: ExportRestError['reason']; attempts: number; method: string; httpStatus?: number }
  | { name: 'other'; message: string; errorName: string };

export type ToWorker =
  | { type: 'abort' }
  | { type: 'ready' }
  | { type: 'response'; payload: RestPayload }
  | { type: 'rejected'; error: Failure };

export type FromWorker =
  | { type: 'request'; method: ExportRestMethod; params: object; allowForbidden?: boolean }
  | { type: 'progress'; progress: ExportProgress }
  | { type: 'writing' }
  | { type: 'saving' }
  | { type: 'done'; summary: ExportSummary }
  | { type: 'failed'; error: Failure };

export function describeFailure(error: unknown): Failure {
  if (error instanceof ExportRestError) {
    return { name: 'rest', reason: error.reason, attempts: error.attempts, method: error.method, httpStatus: error.httpStatus };
  }
  return error instanceof Error
    ? { name: 'other', message: error.message, errorName: error.name }
    : { name: 'other', message: 'Не удалось завершить выгрузку.', errorName: 'Error' };
}

export function restoreFailure(failure: Failure): Error {
  if (failure.name === 'rest') return new ExportRestError(failure.reason, failure.attempts, failure.method, failure.httpStatus);
  const error = new Error(failure.message);
  error.name = failure.errorName;
  return error;
}
