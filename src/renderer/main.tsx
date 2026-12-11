import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { ChevronDown, ClipboardCheck, Download, KeyRound, Link2, Link2Off, LoaderCircle, PencilLine, RefreshCw, ShieldCheck } from 'lucide-react';
import type { BitrixBridge, CheckedConnection, ReadStatus } from '../connection.js';
import { ExportSettings } from './export-settings.js';
import { ExportProgressPanel } from './export-progress.js';
import './styles.css';

declare global {
  interface Window {
    bitrix: BitrixBridge;
  }
}

const sections = { leads: 'Лиды', deals: 'Сделки', contacts: 'Контакты' } as const;
const scopeLabels = new Map([
  ['crm', 'CRM'],
  ['user_brief', 'Пользователи (минимум)'],
  ['user_basic', 'Пользователи (базовый)'],
  ['user', 'Пользователи'],
]);
const statusLabels: Record<ReadStatus, string> = {
  ok: 'Чтение доступно',
  auth: 'Вебхук не прошёл авторизацию',
  forbidden: 'Нет прав на чтение',
  plan: 'Метод недоступен на текущем тарифе',
  blocked: 'REST API заблокирован из-за нагрузки',
  network: 'Не удалось связаться с порталом',
  service: 'Сервис временно недоступен',
  'invalid-response': 'Не удалось проверить этот раздел',
};

function App() {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(true);
  const [editing, setEditing] = useState(false);
  const [connection, setConnection] = useState<{ portal: string; storage: 'saved' | 'session' } | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [result, setResult] = useState<CheckedConnection | null>(null);
  const [error, setError] = useState('');
  const [page, setPage] = useState<'connection' | 'export'>('connection');
  const [exportSession, setExportSession] = useState<CheckedConnection | null>(null);
  const [connectionVersion, setConnectionVersion] = useState(0);
  const [focusedExport, setFocusedExport] = useState<string>();

  const refreshConnection = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const response = await window.bitrix.restoreConnection();
      if (response.kind === 'checked') {
        setConnection({ portal: response.portal, storage: response.storage });
        setResult(response);
        setExportSession(response);
      } else if (response.kind === 'unavailable') {
        setUnavailable(true);
        setError('Не удалось прочитать сохранённое подключение.');
      }
    } catch {
      setError('Не удалось проверить подключение. Если идёт выгрузка, дождитесь её завершения.');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => { void refreshConnection(); }, [refreshConnection]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');

    try {
      const response = await window.bitrix.saveConnection(url);
      if (response.kind === 'invalid-url') {
        setError('Введите HTTPS-ссылку входящего вебхука Bitrix24.');
        return;
      }

      setResult(response);
      if (response.storage === 'unchanged') {
        if (connection || unavailable) setError('Подключение не заменено.');
        return;
      }
      setConnection({ portal: response.portal, storage: response.storage });
      setExportSession(response);
      setConnectionVersion((version) => version + 1);
      setUnavailable(false);
      setEditing(false);
      setUrl('');
    } catch {
      setError('Не удалось запустить проверку подключения.');
    } finally {
      setBusy(false);
    }
  }

  async function forget() {
    setBusy(true);
    setError('');
    try {
      if (!await window.bitrix.forgetConnection()) {
        setError('Не удалось удалить сохранённое подключение.');
        return;
      }
      setConnection(null);
      setExportSession(null);
      setUnavailable(false);
      setResult(null);
      setEditing(false);
      setUrl('');
    } catch {
      setError('Не удалось удалить сохранённое подключение.');
    } finally {
      setBusy(false);
    }
  }

  const hasConnection = Boolean(connection || unavailable);
  const canConfigure = exportSession && Object.values(exportSession.access).includes('ok');
  const revoked = !editing && result && Object.values(result.access).every((status) => status === 'auth');

  return (
    <div className="min-h-screen bg-white font-sans text-sm leading-normal text-[#1e293b]">
      <header className="flex items-center gap-2.5 bg-[#2563eb] px-6 py-3 font-medium text-white">
        <img src={import.meta.env.BASE_URL + 'logo.svg'} alt="" width="29" height="29" />
        GetBitrixLead
      </header>
      <div className="grid min-h-[calc(100vh-53px)] md:grid-cols-[200px_1fr]">
        <aside className="border-b border-[#e2e8f0] bg-[#f8fafc] p-4 md:border-r md:border-b-0">
          <nav aria-label="Разделы приложения" className="space-y-1">
            <button type="button" onClick={() => setPage('connection')} aria-current={page === 'connection' ? 'page' : undefined}
              className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-[#64748b] hover:bg-[#eff6ff] aria-[current=page]:bg-[#eff6ff] aria-[current=page]:font-medium aria-[current=page]:text-[#2563eb]">
              <Link2 size={20} className="shrink-0" aria-hidden="true" />
              Подключение
            </button>
            {canConfigure && (
              <button type="button" onClick={() => setPage('export')} aria-current={page === 'export' ? 'page' : undefined}
                className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-[#64748b] hover:bg-[#eff6ff] aria-[current=page]:bg-[#eff6ff] aria-[current=page]:font-medium aria-[current=page]:text-[#2563eb]">
                <Download size={20} className="shrink-0" aria-hidden="true" />
                Выгрузка
              </button>
            )}
          </nav>
        </aside>
        <main id="connection" hidden={page !== 'connection'} className="w-full max-w-3xl p-6 md:p-8">
          <h1>Подключение к Bitrix24</h1>
          <section aria-labelledby="webhook-heading" className="work-panel mt-4">
            <h2 id="webhook-heading" className="panel-heading"><KeyRound aria-hidden="true" />Входящий вебхук</h2>
            {connection && (
              <div>
                <p className="mt-2 break-all font-medium">{connection.portal}</p>
                <p className="mt-1 supporting-text">
                  {connection.storage === 'saved'
                    ? 'Подключение сохранено на этом устройстве.'
                    : 'Не удалось сохранить ссылку. Подключение действует до закрытия приложения.'}
                </p>
                {revoked && <p className="mt-2">Вебхук не прошёл авторизацию. Замените ссылку подключения.</p>}
              </div>
            )}
            {hasConnection && (
              <div className="mt-3 flex flex-wrap gap-2">
                {!editing && (
                  <button type="button" disabled={busy} onClick={() => setEditing(true)}
                    className="webhook-action border-[#bfdbfe] bg-[#eff6ff] text-[#1d4ed8] enabled:hover:bg-[#dbeafe]">
                    <PencilLine aria-hidden="true" />
                    Заменить подключение
                  </button>
                )}
                <button type="button" disabled={busy} onClick={forget}
                  className="webhook-action border-[#fbcfe8] bg-[#fce7f3] text-[#9d174d] enabled:hover:bg-[#fbcfe8]">
                  <Link2Off aria-hidden="true" />
                  Забыть подключение
                </button>
              </div>
            )}
            {(!hasConnection || editing) && <form onSubmit={submit} className="mt-2">
              <label htmlFor="webhook" className="block">URL входящего вебхука</label>
              <input
                id="webhook"
                className="mt-1 block w-full rounded-md border border-[#e2e8f0] bg-white px-3 py-2 focus:border-[#2563eb] focus:outline-[#2563eb]"
                type="password"
                autoComplete="off"
                spellCheck={false}
                required
                disabled={busy}
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://portal.bitrix24.ru/rest/1/…/"
              />
              <button type="submit" disabled={busy}
                className="webhook-action mt-3 border-transparent bg-[#2563eb] text-white enabled:hover:bg-[#1d4ed8]">
                {busy ? <LoaderCircle aria-hidden="true" className="motion-safe:animate-spin" /> : <ShieldCheck aria-hidden="true" />}
                {busy ? 'Проверяем подключение…' : 'Проверить и сохранить'}
              </button>
            </form>}
            {error && <p role="alert" className="mt-3 text-[#1e293b]">{error}</p>}
          </section>

          <div role="status" aria-live="polite">
            {result && (
              <>
              <section className="work-panel mt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="panel-heading"><ShieldCheck aria-hidden="true" />Права вебхука</h2>
                  {connection && !editing && (
                    <button type="button" disabled={busy} onClick={() => void refreshConnection()}
                      className="webhook-action border-[#bfdbfe] bg-[#eff6ff] text-[#1d4ed8] enabled:hover:bg-[#dbeafe]">
                      <RefreshCw aria-hidden="true" className={busy ? 'motion-safe:animate-spin' : ''} />
                      {busy ? 'Проверяем…' : 'Обновить права'}
                    </button>
                  )}
                </div>
                <p className="mt-1 break-all supporting-text">{result.portal}</p>
                {result.scopes.status === 'ok' ? (
                  result.scopes.codes.length ? (
                    <details open className="panel-disclosure mt-2">
                    <summary className="supporting-text">
                      Разрешения <span>{result.scopes.codes.length}</span>
                      <ChevronDown size={14} aria-hidden="true" className="disclosure-chevron ml-auto" />
                    </summary>
                    <ul className="mt-1.5 flex flex-wrap gap-1.5">
                      {result.scopes.codes.map((code) => {
                        const label = scopeLabels.get(code);
                        return <li key={code} className="rounded-md border border-[#e2e8f0] bg-white px-2 py-1 text-[13px]">
                          {label && <>{label} <code className="supporting-text">({code})</code></>}
                          {!label && <code>{code}</code>}
                        </li>;
                      })}
                    </ul>
                    </details>
                  ) : <p className="mt-2 text-[#64748b]">Bitrix24 не вернул ни одного права для этого вебхука.</p>
                ) : (
                  <p className="mt-2 text-[#64748b]">Не удалось получить список прав: {statusLabels[result.scopes.status]}.</p>
                )}
              </section>
              <section className="work-panel mt-3">
                <h2 className="panel-heading"><ClipboardCheck aria-hidden="true" />Доступ к CRM</h2>
                <table className="mt-2 w-full border-collapse border border-[#e2e8f0] bg-white text-left">
                  <thead className="sticky top-0 bg-[#eff6ff]">
                    <tr>
                      <th scope="col" className="px-4 py-3 font-medium">Раздел</th>
                      <th scope="col" className="px-4 py-3 font-medium">Результат проверки</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(result.access).map(([section, status]) => (
                      <tr key={section} className="border-t border-[#e2e8f0] even:bg-[#f8fafc] hover:bg-[#f8fafc]">
                        <th scope="row" className="px-4 py-3 font-normal">{sections[section as keyof typeof sections]}</th>
                        <td className="px-4 py-3">{statusLabels[status]}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
              </>
            )}
          </div>
        </main>
        {canConfigure && exportSession && (
          <main hidden={page !== 'export'} className="w-full max-w-3xl p-6 md:p-8">
            <ExportSettings key={connectionVersion} access={exportSession.access} onQueued={setFocusedExport} />
            {page === 'export' && <ExportProgressPanel focusJob={focusedExport} />}
          </main>
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
