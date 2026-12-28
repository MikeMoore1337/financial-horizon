import { useRef, useEffect, useState } from 'react';
import { captureFinanceSpace, scopeFinanceTransport } from '../cloud/family-space.mjs';
const labels = {
  loans: 'Кредиты',
  goals: 'Финансовые цели',
  reserves: 'Детали резервов',
  distribution: 'Распределение платежей',
  forecast: 'Подробный прогноз',
};
type Block = keyof typeof labels;
export type Setup = 'done' | 'skip' | 'start';
export function preferenceKey(actor?: string | null, profile?: string | null) {
  return actor && profile
    ? 'fh:display:v1:' + encodeURIComponent(actor) + ':' + encodeURIComponent(profile)
    : '';
}
export function displayPrefs(key: string) {
  const defaults = { hidden: [] as Block[], setup: 'start' as Setup };
  if (!key) return defaults;
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? '{}');
    return {
      hidden: (Object.keys(labels) as Block[]).filter(
        (k) => Array.isArray(raw.hidden) && raw.hidden.includes(k),
      ),
      setup: (raw.setup === 'skip' || raw.setup === 'done' ? raw.setup : 'start') as Setup,
    };
  } catch {
    return defaults;
  }
}
export function saveDisplay(key: string, patch: Partial<ReturnType<typeof displayPrefs>>) {
  if (!key) return false;
  try {
    localStorage.setItem(key, JSON.stringify({ ...displayPrefs(key), ...patch }));
    return true;
  } catch {
    return false;
  }
}

export type Layout = { mode: 'simple' | 'standard' | 'advanced'; hidden: Block[]; order: Block[] };
const blocks = Object.keys(labels) as Block[];
function preset(mode: Layout['mode']): Layout {
  return {
    mode,
    order: ['goals', 'forecast', 'distribution', 'loans', 'reserves'],
    hidden:
      mode === 'simple' ? blocks : mode === 'advanced' ? [] : ['distribution', 'reserves', 'loans'],
  };
}
export function DisplayOptions({
  scope,
  onUpdate,
  writable = true,
}: {
  scope: string;
  onUpdate?: (layout: Layout) => void;
  writable?: boolean;
}) {
  const [device, setDevice] = useState(() =>
    typeof matchMedia === 'function' && matchMedia('(max-width:760px)').matches
      ? 'mobile'
      : 'desktop',
  );
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const query = matchMedia('(max-width:760px)');
    const resize = () => setDevice(query.matches ? 'mobile' : 'desktop');
    query.addEventListener('change', resize);
    return () => query.removeEventListener('change', resize);
  }, []);
  return (
    <LayoutEditor
      key={scope + device}
      scope={scope}
      device={device}
      writable={writable}
      onUpdate={onUpdate}
    />
  );
}
function LayoutEditor({
  scope,
  device,
  onUpdate,
  writable,
}: {
  scope: string;
  device: string;
  onUpdate?: (layout: Layout) => void;
  writable: boolean;
}) {
  const [, , , user, spaceId] = scope.split(':');
  const actor = decodeURIComponent(user || ''),
    profile = decodeURIComponent(spaceId || '');
  const active = useRef<AbortController | null>(null);
  const [backup, keep] = useState<Layout | null>(null);
  const remote = !!actor && /^[a-f0-9-]{36}$/i.test(profile);
  const [draft, setDraft] = useState<Layout>(() => ({
    ...preset('standard'),
    hidden: displayPrefs(scope).hidden,
  }));
  const [revision, setRevision] = useState<number | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(remote);
  const [retry, reload] = useState(0);
  async function request(signal: AbortSignal, save = false) {
    const space = captureFinanceSpace();
    if (space && (space.actor !== actor || space.profileId !== profile)) throw Error();
    const headers: Record<string, string> = {
      'X-FH-Expected-Actor': actor,
      'X-FH-Expected-Profile': profile,
    };
    if (save) {
      if (revision === null) return;
      headers['Content-Type'] = 'application/json';
      if (revision) headers['If-Match'] = '"' + revision + '"';
      else headers['If-None-Match'] = '*';
    }
    setBusy(true);
    try {
      const response = await scopeFinanceTransport(fetch, space)(
        '/api/finance/v2/display/' + device,
        {
          method: save ? 'PUT' : 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          headers,
          signal,
          body: save ? JSON.stringify(draft) : undefined,
        },
      );
      if (response.status === 412) {
        keep(draft);
        setRevision(null);
        setMessage('Настройки изменились. Загрузите актуальную версию.');
        return;
      }
      if (!response.ok) throw Error();
      const data = await response.json();
      if (signal.aborted) return;
      let layout: Layout = data.payload ?? preset('standard');
      if (!data.payload && localStorage.getItem(scope) !== null)
        layout = { ...layout, hidden: displayPrefs(scope).hidden };
      setDraft(layout);
      setRevision(data.revision);
      onUpdate?.(layout);
      setMessage(save ? 'Сохранено' : data.payload ? '' : 'Сохраните выбранный вид в аккаунте.');
    } catch {
      if (!signal.aborted) setMessage('Не сохранено. Проверьте соединение.');
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    if (!remote) return;
    const controller = new AbortController();
    active.current = controller;
    void request(controller.signal).catch(() => {
      setBusy(false);
      setMessage('Бюджет изменился.');
    });
    return () => controller.abort();
  }, [retry]);
  function update(next: Layout) {
    setDraft(next);
    setMessage('');
    if (!remote) {
      saveDisplay(scope, { hidden: next.hidden });
      onUpdate?.(next);
    }
  }
  function move(i: number, d: number) {
    const order = [...draft.order];
    const item = order.splice(i, 1)[0];
    if (!item) return;
    order.splice(i + d, 0, item);
    update({ ...draft, order });
  }
  return (
    <>
      <details className="p5-options">
        <summary>Вид обзора</summary>
        <div className="layout-editor">
          <p className="small-hint">
            Настройки для этого бюджета и устройства. Предупреждения видны всегда.
          </p>
          <div className="layout-presets" role="group" aria-label="Режим обзора">
            {(['simple', 'standard', 'advanced'] as const).map((m, i) => (
              <button
                key={m}
                type="button"
                className="button-secondary"
                aria-pressed={draft.mode === m}
                disabled={busy}
                onClick={() => update(preset(m))}
              >
                {['Простой', 'Стандартный', 'Расширенный'][i]}
              </button>
            ))}
          </div>
          {draft.order.map((k, i) => (
            <div key={k} className="layout-row">
              <label>
                <input
                  disabled={busy}
                  type="checkbox"
                  checked={!draft.hidden.includes(k)}
                  onChange={(e) =>
                    update({
                      ...draft,
                      hidden: e.target.checked
                        ? draft.hidden.filter((x) => x !== k)
                        : [...draft.hidden, k],
                    })
                  }
                />
                {labels[k]}
              </label>
              <button
                type="button"
                className="tool-icon"
                aria-label={'Выше · ' + labels[k]}
                disabled={busy || !i}
                onClick={() => move(i, -1)}
              >
                <svg aria-hidden="true">
                  <use href="#ico-chevron" />
                </svg>
              </button>
              <button
                type="button"
                className="tool-icon"
                aria-label={'Ниже · ' + labels[k]}
                disabled={busy || i === blocks.length - 1}
                onClick={() => move(i, 1)}
              >
                <svg aria-hidden="true">
                  <use href="#ico-chevron" />
                </svg>
              </button>
            </div>
          ))}
          <div className="layout-actions">
            <button
              className="button-text"
              type="button"
              disabled={busy}
              onClick={() => update(remote ? preset('standard') : preset('advanced'))}
            >
              Вернуть стандартный вид
            </button>
            {remote && (
              <>
                {onUpdate && (
                  <button
                    type="button"
                    className="button-secondary"
                    disabled={busy}
                    onClick={() => onUpdate(draft)}
                  >
                    Предпросмотр
                  </button>
                )}
                <button
                  type="button"
                  className="button-primary"
                  disabled={busy || revision === null}
                  onClick={() =>
                    void request(active.current!.signal, true).catch(() =>
                      setMessage('Бюджет изменился.'),
                    )
                  }
                >
                  Сохранить
                </button>
                {message && <p role="status">{message}</p>}
                {backup && (
                  <button
                    type="button"
                    className="button-text"
                    disabled={busy || revision === null}
                    onClick={() => {
                      update(backup);
                      keep(null);
                    }}
                  >
                    Вернуть мой черновик
                  </button>
                )}
                {(message || revision === null) && (
                  <button
                    type="button"
                    className="button-text"
                    disabled={busy}
                    onClick={() => reload(retry + 1)}
                  >
                    Загрузить с сервера
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </details>
      {writable && (
        <button type="button" className="button-text" data-action="p5-setup">
          Первоначальная настройка
        </button>
      )}
    </>
  );
}
