import { useEffect, useRef, useState } from 'react';
import { CircleAlert, CircleCheck, CircleX, Clock3, Download, ExternalLink, FileSpreadsheet, LoaderCircle, Save } from 'lucide-react';
import type { ExportChange, ExportJob, ExportProgress } from '../export-job.js';

const phaseInfo = {
  queued: { label: 'В очереди', icon: Clock3, color: 'bg-[#fef3c7] text-[#92400e]' },
  loading: { label: 'Загрузка из Bitrix24', icon: Download, color: 'bg-[#eff6ff] text-[#1d4ed8]' },
  writing: { label: 'Формирование книги Excel', icon: FileSpreadsheet, color: 'bg-[#eff6ff] text-[#1d4ed8]' },
  saving: { label: 'Сохранение итогового файла', icon: Save, color: 'bg-[#eff6ff] text-[#1d4ed8]' },
  done: { label: 'Готово', icon: CircleCheck, color: 'bg-[#d1fae5] text-[#065f46]' },
  failed: { label: 'Ошибка', icon: CircleAlert, color: 'bg-[#fce7f3] text-[#9d174d]' },
  cancelled: { label: 'Отменено', icon: CircleX, color: 'bg-[#f1f5f9] text-[#475569]' },
};

const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short' });

const retryReasons = {
  network: 'Сбой сети',
  server: 'Временный сбой Bitrix24',
  'rate-limit': 'Ограничение частоты запросов',
  'operation-time-limit': 'Ограничение времени операции Bitrix24',
};

function countdown(until: number) {
  const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

function RetryCountdown({ until }: { until: number }) {
  const [text, setText] = useState(() => countdown(until));
  const label = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const element = label.current;
    if (!element) return;
    let timer: ReturnType<typeof setTimeout>;
    let visible = false;
    function update() {
      clearTimeout(timer);
      setText(countdown(until));
      const remaining = until - Date.now();
      if (visible && !document.hidden && remaining > 0) timer = setTimeout(update, ((remaining - 1) % 1000) + 1);
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      update();
    });
    observer.observe(element);
    document.addEventListener('visibilitychange', update);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
    };
  }, [until]);

  return <span ref={label}>{text}</span>;
}

function readingPercent(job: ExportJob) {
  if (job.phase === 'done') return 100;
  if (job.phase !== 'loading') return undefined;
  const sets = job.progress.filter(({ stage }) => stage === 'records');
  if (sets.length !== job.datasetCount || sets.some(({ total }) => total === undefined) ||
      sets.every(({ complete }) => complete)) return undefined;
  const total = sets.reduce((sum, dataset) => sum + (dataset.total ?? 0), 0);
  const records = sets.reduce((sum, dataset) => sum + dataset.records, 0);
  return total > 0 && records < total ? Math.floor(100 * records / total) : undefined;
}

function datasetStatus(job: ExportJob, dataset: ExportProgress) {
  if (dataset.accessDenied || (job.phase === 'failed' && job.currentKey === dataset.key && !dataset.complete)) {
    return { icon: CircleX, label: 'Ошибка', color: 'text-[#be123c]' };
  }
  if (dataset.records === 0 && (dataset.complete || job.phase === 'done' || job.phase === 'cancelled' || job.phase === 'failed')) {
    return { icon: CircleX, label: 'Нет выгруженных записей', color: 'text-[#be123c]' };
  }
  if (dataset.complete && !dataset.partial && job.phase !== 'failed' && job.phase !== 'cancelled') {
    return { icon: CircleCheck, label: 'Все записи загружены', color: 'text-[#047857]' };
  }
  if (dataset.records > 0) {
    return { icon: CircleCheck, label: 'Загружено частично или не сохранено', color: 'text-[#a16207]' };
  }
  return { icon: Clock3, label: 'Загрузка ещё не завершена', color: 'text-[#64748b]' };
}

export function ExportProgressPanel({ focusJob }: { focusJob?: string }) {
  const [jobs, setJobs] = useState<ExportJob[]>([]);
  const [statusError, setStatusError] = useState('');
  const [openError, setOpenError] = useState<string>();
  const [cancelling, setCancelling] = useState<string[]>([]);
  const section = useRef<HTMLElement>(null);
  const lastFocused = useRef<string>(undefined);

  useEffect(() => {
    let stopped = false;
    let revision: number | undefined;
    let buffered: ExportChange[] | undefined = [];
    let current = new Map<string, ExportJob>();

    function apply(change: ExportChange) {
      if (revision !== undefined && change.revision <= revision) return;
      revision = change.revision;
      if (change.removedId) current.delete(change.removedId);
      current.set(change.job.id, change.job);
    }

    async function loadSnapshot() {
      try {
        const snapshot = await window.bitrix.listExports();
        if (stopped) return;
        revision = snapshot.revision;
        current = new Map(snapshot.jobs.map((job) => [job.id, job]));
        for (const change of buffered ?? []) apply(change);
        setJobs([...current.values()]);
        setStatusError('');
      } catch {
        revision = undefined;
        if (!stopped) setStatusError('Не удалось обновить состояние выгрузок.');
      } finally {
        buffered = undefined;
      }
    }

    const unsubscribe = window.bitrix.onExportChange((change) => {
      if (stopped) return;
      if (buffered) {
        buffered.push(change);
        return;
      }
      if (revision === undefined || change.revision > revision + 1) {
        buffered = [change];
        void loadSnapshot();
        return;
      }
      if (change.revision <= revision) return;
      apply(change);
      setJobs([...current.values()]);
    });
    void loadSnapshot();
    return () => {
      stopped = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!focusJob || lastFocused.current === focusJob || !jobs.some(({ id }) => id === focusJob)) return;
    lastFocused.current = focusJob;
    section.current?.focus({ preventScroll: true });
    section.current?.scrollIntoView({ block: 'start' });
  }, [focusJob, jobs]);

  async function cancel(id: string) {
    setCancelling((pending) => [...pending, id]);
    try {
      await window.bitrix.cancelExport(id);
    } catch {
      setStatusError('Не удалось отменить выгрузку.');
    } finally {
      setCancelling((pending) => pending.filter((item) => item !== id));
    }
  }

  async function open(id: string) {
    setOpenError(undefined);
    try {
      if (!await window.bitrix.openExport(id)) setOpenError(id);
    } catch {
      setOpenError(id);
    }
  }

  if (!jobs.length && !statusError) return null;

  return (
    <section ref={section} tabIndex={-1} aria-label="Очередь выгрузок"
      className="mt-6 scroll-mt-4 rounded-lg border border-[#bfdbfe] bg-[#f8fafc] p-5 outline-[#2563eb] focus:outline-2">
      <h2>Очередь выгрузок</h2>
      {statusError && <p role="alert" className="mt-3">{statusError}</p>}
      <ol className="mt-4 space-y-3">
        {jobs.map((job) => {
          const canCancel = job.phase === 'queued' || job.phase === 'loading' || job.phase === 'writing';
          const isCancelling = canCancel && (job.cancelling || cancelling.includes(job.id));
          const current = job.progress.find(({ key }) => key === job.currentKey);
          const { label, icon: StatusIcon, color } = phaseInfo[job.phase];
          const progress = readingPercent(job);
          const showBar = job.phase === 'loading' || job.phase === 'writing' || job.phase === 'saving' || job.phase === 'done';
          return (
            <li key={job.id} className="rounded-lg border border-[#e2e8f0] bg-white p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span role="status" className={'inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-xs font-medium ' + color}>
                    {isCancelling ? <LoaderCircle size={14} aria-hidden="true" /> : <StatusIcon size={14} aria-hidden="true" />}
                    {isCancelling ? 'Отменяем…' : label}
                  </span>
                  <time dateTime={new Date(job.createdAt).toISOString()} className="supporting-text">
                    {dateFormat.format(job.createdAt)}
                  </time>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {canCancel && (
                    <button type="button" disabled={isCancelling} onClick={() => void cancel(job.id)}
                      className="rounded-md border border-[#e2e8f0] px-3 py-1.5 text-[#2563eb] disabled:opacity-60">
                      Отменить
                    </button>
                  )}
                  {job.phase === 'done' && (
                    <button type="button" onClick={() => void open(job.id)}
                      className="inline-flex h-6 items-center gap-1.5 rounded-md border border-[#e2e8f0] px-2 text-xs text-[#2563eb] hover:bg-[#eff6ff]">
                      <ExternalLink size={14} aria-hidden="true" />
                      Открыть
                    </button>
                  )}
                </div>
              </div>
              <p className="mt-1 break-all supporting-text">{job.path}</p>
              {openError === job.id && <p role="alert" className="mt-2 text-[#9d174d]">Не удалось открыть файл. Проверьте, что он находится по указанному пути.</p>}
              {showBar && (
                <div className="mt-3">
                  {job.phase === 'loading' && (current || progress !== undefined) && (
                    <p className="mb-1 flex flex-wrap justify-between gap-1 supporting-text">
                      <span>{current?.title}</span>
                      {progress !== undefined && <span>{progress}% записей</span>}
                    </p>
                  )}
                  <progress max={100} value={progress} aria-label={progress !== undefined && job.phase === 'loading' ? 'Чтение записей' : label}
                    className={'export-progress-bar ' + (job.phase === 'done' ? 'export-progress-bar-done' : '')} />
                </div>
              )}
              {job.retry && !isCancelling && (
                <p className="mt-2 supporting-text">
                  {retryReasons[job.retry.reason]} · повтор {job.retry.retry} из 3 через <RetryCountdown until={job.retry.until} />
                </p>
              )}
              {job.progress.length > 0 && (
                <ul className="mt-2 space-y-1 supporting-text">
                  {job.progress.map((dataset) => {
                    const { key, title, records, pages, groups, total, accessDenied } = dataset;
                    const { icon: DatasetIcon, label, color } = datasetStatus(job, dataset);
                    return (
                    <li key={key} className="flex items-start gap-1.5">
                      <DatasetIcon size={15} role="img" aria-label={label} className={'mt-px shrink-0 ' + color} />
                      <span>
                      {title}: {accessDenied
                        ? 'нет доступа к справочнику сотрудников. Проверьте право вебхука «Пользователи (минимум)» (user_brief).'
                        : <>
                            {records}{total === undefined ? '' : ' из ' + total} записей · {pages} стр.
                            {groups === undefined ? '' : ' · ' + groups + ' групп'}
                            {total !== undefined && total > 0 && total >= records ? ' · ' + Math.floor(100 * records / total) + '%' : ''}
                          </>}
                      </span>
                    </li>
                    );
                  })}
                </ul>
              )}
              {job.error && <p role="alert" className="mt-2">{job.error} Предыдущий файл не заменён.</p>}
              {!!job.warnings && job.phase === 'done' && (
                <p className="mt-2 supporting-text">Проверьте книгу: не получено полей или связей — {job.warnings}.</p>
              )}
              {!!job.unresolvedAssignees && job.phase === 'done' && (
                <p className="mt-2 supporting-text">В {job.unresolvedAssignees} ячейках вместо имени ответственного сохранён ID.</p>
              )}
              {!!job.unresolvedLabels && job.phase === 'done' && (
                <p className="mt-2 supporting-text">В {job.unresolvedLabels} ячейках Bitrix24 не вернул подписи. Исходные коды сохранены.</p>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
