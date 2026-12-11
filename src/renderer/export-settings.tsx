import { useState, type FormEvent } from 'react';
import { Check, ChevronDown, ChevronUp, Columns3, Database, Download, ListChecks, ListOrdered, LoaderCircle, Search, SlidersHorizontal, Workflow, X } from 'lucide-react';
import type { CheckedConnection } from '../connection.js';
import type { ExportConfig, ExportField, ExportSource, Pipeline } from '../export-config.js';
import { encodeExportConfig } from '../export-input.js';

interface Dataset {
  key: string;
  title: string;
  source: ExportSource;
}

const secondary = 'rounded-md border border-[#e2e8f0] px-3 py-2 text-[#2563eb] disabled:opacity-50';
const input = 'rounded-md border border-[#e2e8f0] px-3 py-2 focus:outline-[#2563eb]';
const iconButton = 'grid size-7 place-items-center rounded-md text-[#2563eb] hover:bg-[#eff6ff] disabled:opacity-30';

export function ExportSettings({ access, onQueued }: { access: CheckedConnection['access']; onQueued: (id: string) => void }) {
  const [pipelines, setPipelines] = useState<Pipeline[] | null>(null);
  const [fields, setFields] = useState<Record<string, ExportField[]>>({});
  const [selections, setSelections] = useState<Record<string, string[]>>({});
  const [active, setActive] = useState<string>();
  const [query, setQuery] = useState('');
  const [showFieldDetails, setShowFieldDetails] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [interval, setInterval] = useState('500');
  const [options, setOptions] = useState({ comments: false, linkedContacts: false, linkedCompanies: false });
  const [config, setConfig] = useState<ExportConfig | null>(null);
  const [hasApplied, setHasApplied] = useState(false);
  const [choosingPath, setChoosingPath] = useState(false);
  const [startError, setStartError] = useState('');

  const datasets: Dataset[] = [];
  if (access.leads === 'ok') datasets.push({ key: 'leads', title: 'Лиды', source: { kind: 'leads' } });
  if (access.contacts === 'ok') datasets.push({ key: 'contacts', title: 'Контакты', source: { kind: 'contacts' } });
  for (const { id, name } of pipelines ?? []) {
    datasets.push({ key: 'deals:' + id, title: name, source: { kind: 'deals', categoryId: id } });
  }
  const selected = datasets.filter(({ key }) => Object.hasOwn(selections, key));
  const hasDeals = selected.some(({ source }) => source.kind === 'deals');
  const current = selected.find(({ key }) => key === active) ?? selected[0];
  const currentFields = current ? fields[current.key] : undefined;
  const columns = current ? selections[current.key] : [];
  const normalizedQuery = query.trim().toLocaleLowerCase('ru');
  const visibleFields = currentFields?.filter(({ code, title }) =>
    (code + ' ' + title).toLocaleLowerCase('ru').includes(normalizedQuery));
  const repeatedTitles = new Set<string>();
  const seenTitles = new Set<string>();
  for (const { title } of currentFields ?? []) {
    if (seenTitles.has(title)) repeatedTitles.add(title);
    seenTitles.add(title);
  }
  const activeOptionCount = hasDeals ? Object.values(options).filter(Boolean).length : 0;

  async function loadPipelines() {
    setBusy(true);
    setError('');
    try {
      const response = await window.bitrix.listPipelines();
      if (!response.ok) throw new Error();
      setPipelines(response.data);
    } catch {
      setError('Не удалось загрузить воронки сделок. Попробуйте ещё раз.');
    } finally {
      setBusy(false);
    }
  }

  async function openDataset(dataset: Dataset) {
    setActive(dataset.key);
    setQuery('');
    if (fields[dataset.key]) return;
    setBusy(true);
    setError('');
    try {
      const response = await window.bitrix.listFields(dataset.source);
      if (!response.ok) throw new Error();
      setFields((previous) => ({ ...previous, [dataset.key]: response.data }));
    } catch {
      setError('Не удалось проверить поля набора «' + dataset.title + '». Попробуйте ещё раз.');
    } finally {
      setBusy(false);
    }
  }

  function toggleDataset(dataset: Dataset, checked: boolean) {
    setConfig(null);
    if (checked) {
      setSelections((previous) => ({ ...previous, [dataset.key]: [] }));
      void openDataset(dataset);
      return;
    }
    const next = { ...selections };
    delete next[dataset.key];
    setSelections(next);
    if (current?.key === dataset.key) setQuery('');
  }

  function updateColumns(next: string[]) {
    if (!current) return;
    setSelections((previous) => ({ ...previous, [current.key]: next }));
    setConfig(null);
  }

  function moveColumn(index: number, direction: -1 | 1) {
    const reordered = [...columns];
    const neighbor = index + direction;
    [reordered[index], reordered[neighbor]] = [reordered[neighbor], reordered[index]];
    updateColumns(reordered);
  }

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const intervalMs = Number(interval);
    if (!selected.length || selected.some(({ key }) => !selections[key].length) ||
        !interval.trim() || !Number.isSafeInteger(intervalMs) || intervalMs < 0) return;
    setConfig({
      datasets: selected.map(({ key, title, source }) => ({
        source,
        name: title,
        columns: [...selections[key]],
        columnTitles: Object.fromEntries((fields[key] ?? [])
          .filter(({ code }) => selections[key].includes(code))
          .map(({ code, title: fieldTitle }) => [code, fieldTitle])),
        columnFormats: Object.fromEntries((fields[key] ?? [])
          .flatMap(({ code, format }) => format && selections[key].includes(code) ? [[code, format]] : [])),
        fileColumns: fields[key]?.filter(({ file, code }) => file && selections[key].includes(code)).map(({ code }) => code),
      })),
      comments: hasDeals && options.comments,
      linkedContacts: hasDeals && options.linkedContacts,
      linkedCompanies: hasDeals && options.linkedCompanies,
      intervalMs,
    });
    setHasApplied(true);
    setStartError('');
  }

  async function startExport(settings: ExportConfig) {
    const payload = encodeExportConfig(settings);
    if (payload === null) {
      setStartError('Настройки выгрузки слишком велики. Уменьшите число наборов или колонок.');
      return;
    }
    setChoosingPath(true);
    setStartError('');
    try {
      const outcome = await window.bitrix.startExport(payload);
      if (outcome.kind === 'error') setStartError(outcome.message);
      if (outcome.kind === 'queued') onQueued(outcome.id);
    } catch {
      setStartError('Не удалось открыть диалог сохранения или запустить выгрузку.');
    } finally {
      setChoosingPath(false);
    }
  }

  return (
    <form onSubmit={prepare} className="space-y-4">
      <h1>Настройки выгрузки</h1>
      <section className="work-panel">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="panel-heading"><Database aria-hidden="true" />Наборы данных</h2>
          {access.deals === 'ok' && pipelines === null && (
            <button type="button" disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#e2e8f0] bg-white px-2.5 py-1 text-[13px] text-[#2563eb] disabled:opacity-60"
              onClick={loadPipelines}>
              {busy ? <LoaderCircle size={15} className="motion-safe:animate-spin" aria-hidden="true" />
                : <Workflow size={15} aria-hidden="true" />}
              {busy ? 'Загрузка данных' : 'Загрузить воронки сделок'}
            </button>
          )}
        </div>
        {pipelines?.length === 0 && <p className="mt-2 supporting-text">Нет доступных воронок сделок.</p>}
        <div className="mt-2 divide-y divide-[#e2e8f0] rounded-md border border-[#e2e8f0] bg-white empty:hidden">
          {datasets.map((dataset) => (
            <label key={dataset.key} className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-[13px] hover:bg-[#eff6ff]">
              <input type="checkbox" className="size-5 shrink-0 accent-[#2563eb]" disabled={busy}
                checked={Object.hasOwn(selections, dataset.key)}
                onChange={(event) => toggleDataset(dataset, event.target.checked)} />
              <span className="min-w-0 break-words">{dataset.source.kind === 'deals' ? 'Воронка: ' : ''}{dataset.title}</span>
            </label>
          ))}
        </div>
        {error && <p role="alert" className="mt-3">{error}</p>}
      </section>

      {current && (
        <section className="work-panel">
          <h2 className="panel-heading"><Columns3 aria-hidden="true" />Колонки</h2>
          <label className="mt-2 block text-[13px]">
            Набор для настройки
            <select className={input + ' mt-1 block w-full bg-white'} value={current.key} disabled={busy}
              onChange={(event) => {
                const dataset = selected.find(({ key }) => key === event.target.value);
                if (dataset) void openDataset(dataset);
              }}>
              {selected.map(({ key, title }) => <option key={key} value={key}>{title} · {selections[key].length} кол.</option>)}
            </select>
          </label>
          {busy && !currentFields && <p role="status" className="mt-3">Проверяем поля…</p>}
          {!busy && !currentFields && (
            <button type="button" onClick={() => void openDataset(current)} className={secondary + ' mt-3'}>Повторить загрузку полей</button>
          )}
          {currentFields && (
            <>
              <label className="mt-2 block text-[13px]">
                Поиск по названию или коду
                <span className="relative mt-1 block">
                  <Search size={18} aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-[#64748b]" />
                  <input type="search" className="block w-full rounded-md border border-[#e2e8f0] bg-white py-2 pr-3 pl-10 focus:outline-[#2563eb]"
                    value={query} onChange={(event) => setQuery(event.target.value)} />
                </span>
              </label>
              {visibleFields?.length === 0 && <p className="mt-3 supporting-text">Поля не найдены.</p>}
              <ul className="mt-2 max-h-64 overflow-auto rounded-md border border-[#e2e8f0] bg-white empty:hidden">
                {visibleFields?.map((field) => (
                  <li key={field.code} className="border-b border-[#e2e8f0] last:border-b-0 even:bg-[#f8fafc]">
                    <label className="flex cursor-pointer items-center gap-2.5 px-3 py-1.5 text-[13px] leading-tight">
                      <input type="checkbox" className="size-5 shrink-0 accent-[#2563eb]" checked={columns.includes(field.code)}
                        onChange={(event) => updateColumns(event.target.checked
                          ? [...columns, field.code] : columns.filter((code) => code !== field.code))} />
                      <span className="min-w-0 break-words">
                        {field.title}
                        {(showFieldDetails || (field.code !== field.title && (repeatedTitles.has(field.title) ||
                          (normalizedQuery && field.code.toLocaleLowerCase('ru').includes(normalizedQuery))))) && (
                          <small className="block supporting-text">
                            {field.code}{field.custom ? ' · Пользовательское' : ''}
                            {field.observed === false ? ' · Не найдено в выборке' : ''}
                          </small>
                        )}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
              {columns.length > 0 && (
                <details className="panel-disclosure mt-2 border-t border-[#e2e8f0] pt-2">
                  <summary>
                    <span className="panel-heading"><ListOrdered aria-hidden="true" />Порядок колонок</span>
                    <span className="ml-auto supporting-text">{columns.length}</span>
                    <ChevronDown size={16} aria-hidden="true" className="disclosure-chevron text-[#64748b]" />
                  </summary>
                  <ol className="mt-1 divide-y divide-[#e2e8f0]">
                    {columns.map((code, index) => {
                      const title = currentFields.find((field) => field.code === code)?.title ?? code;
                      return (
                        <li key={code} className="flex items-center justify-between gap-2 py-0.5 text-[13px]">
                          <span className="min-w-0 break-words">{title}
                            {title !== code && (showFieldDetails || repeatedTitles.has(title)) && <small className="supporting-text"> ({code})</small>}
                          </span>
                          <span className="flex shrink-0 gap-1">
                            <button type="button" className={iconButton} disabled={index === 0}
                              aria-label={'Поднять: ' + title} title="Выше" onClick={() => moveColumn(index, -1)}>
                              <ChevronUp size={16} aria-hidden="true" />
                            </button>
                            <button type="button" className={iconButton} disabled={index === columns.length - 1}
                              aria-label={'Опустить: ' + title} title="Ниже" onClick={() => moveColumn(index, 1)}>
                              <ChevronDown size={16} aria-hidden="true" />
                            </button>
                            <button type="button" className={iconButton + ' hover:bg-[#fce7f3] hover:text-[#9d174d]'}
                              aria-label={'Убрать из выгрузки: ' + title} title="Убрать из выгрузки"
                              onClick={() => updateColumns(columns.filter((selectedCode) => selectedCode !== code))}>
                              <X size={16} aria-hidden="true" />
                            </button>
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                </details>
              )}
              <details className="panel-disclosure mt-2 border-t border-[#e2e8f0] pt-2"
                onToggle={(event) => setShowFieldDetails(event.currentTarget.open)}>
                <summary className="supporting-text">
                  Технические сведения о полях
                  <ChevronDown size={14} aria-hidden="true" className="disclosure-chevron ml-auto" />
                </summary>
                {current.source.kind === 'deals' ? (
                  <p className="mt-1 supporting-text">Доступность проверяется по первой странице сделок. Отсутствие поля в выборке не исключает его из экспорта.</p>
                ) : <p className="mt-1 supporting-text">Коды и типы полей показаны под их названиями в списке.</p>}
              </details>
            </>
          )}
        </section>
      )}

      <details className="work-panel panel-disclosure">
        <summary>
          <span className="panel-heading"><SlidersHorizontal aria-hidden="true" />Параметры запросов</span>
          <span className="ml-auto supporting-text">{interval || '—'} мс{activeOptionCount ? ' · доп. опций: ' + activeOptionCount : ''}</span>
          <ChevronDown size={16} aria-hidden="true" className="disclosure-chevron text-[#64748b]" />
        </summary>
        <fieldset disabled={!hasDeals} className="mt-3 space-y-2 disabled:opacity-60">
          <legend className="supporting-text">Дополнительно для сделок</legend>
          {([
            ['comments', 'Комментарии из ленты сделок'],
            ['linkedContacts', 'Связанные контакты'],
            ['linkedCompanies', 'Связанные компании'],
          ] as const).map(([key, label]) => (
            <label key={key} className="flex items-center gap-2">
              <input type="checkbox" className="accent-[#2563eb]" checked={hasDeals && options[key]} onChange={(event) => {
                setOptions({ ...options, [key]: event.target.checked });
                setConfig(null);
              }} />
              {label}
            </label>
          ))}
        </fieldset>
        <label className="mt-4 block">
          Интервал между запросами, мс
          <input type="number" className={input + ' mt-1 block w-full max-w-48 bg-white'} min="0" max={Number.MAX_SAFE_INTEGER}
            step="1" required value={interval}
            onInvalid={(event) => event.currentTarget.closest('details')?.setAttribute('open', '')}
            onChange={(event) => {
              setInterval(event.target.value);
              setConfig(null);
            }} />
        </label>
      </details>
      {selected.some(({ key }) => !selections[key].length) && <p className="supporting-text">Выберите хотя бы одну колонку в каждом наборе.</p>}
      <button type="submit" disabled={!!config || busy || !selected.length || selected.some(({ key }) => !selections[key].length)}
        className={config
          ? 'inline-flex items-center gap-1.5 rounded-md bg-[#d1fae5] px-4 py-2 font-medium text-[#065f46]'
          : 'rounded-md bg-[#2563eb] px-4 py-2 font-medium text-white disabled:opacity-60'}>
        {config && <Check size={16} aria-hidden="true" />}
        {config ? 'Настройки применены' : hasApplied ? 'Применить изменения' : 'Применить настройки'}
      </button>
      {config && (
        <section aria-labelledby="export-ready-title" className="work-panel">
          <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
            <div className="min-w-0">
              <h2 id="export-ready-title" className="panel-heading">
                <ListChecks aria-hidden="true" />
                Настройки готовы
              </h2>
              <ul className="mt-1 text-[13px]">
                {config.datasets.map(({ columns: codes, columnTitles }, index) => {
                  const { key, title } = selected[index];
                  return <li key={key}>{title}: {codes.map((code) => columnTitles?.[code] ?? code).join(', ')}</li>;
                })}
              </ul>
              <p className="mt-1 supporting-text">
                {[
                  'Интервал: ' + config.intervalMs + ' мс',
                  config.comments && 'Комментарии из ленты сделок',
                  config.linkedContacts && 'Связанные контакты',
                  config.linkedCompanies && 'Связанные компании',
                ].filter(Boolean).join(' · ')}
              </p>
            </div>
            <button type="button" disabled={choosingPath} aria-busy={choosingPath} onClick={() => void startExport(config)}
              className="inline-flex shrink-0 items-center gap-2 rounded-md bg-[#2563eb] px-3 py-1.5 font-medium text-white disabled:opacity-60">
              {choosingPath
                ? <LoaderCircle size={16} aria-hidden="true" className="motion-safe:animate-spin" />
                : <Download size={16} aria-hidden="true" />}
              {choosingPath ? 'Выбор файла' : 'Выгрузить в Excel'}
            </button>
          </div>
          {startError && <p role="alert" className="mt-2">{startError}</p>}
        </section>
      )}
    </form>
  );
}
