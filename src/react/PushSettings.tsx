import { useEffect, useState } from 'react';
import { captureFinanceSpace, scopeFinanceTransport } from '../cloud/family-space.mjs';
const signals = {
  payment: 'Предстоящий платёж',
  late: 'Просроченный платёж',
  gap: 'Нехватка в бюджете',
  account: 'Нехватка на счёте',
  category: 'Приближение к лимиту',
  budget: 'Превышение бюджета',
  income: 'Доход ещё не отмечен',
  renewal: 'Продление подписки',
  goal: 'Достижение цели',
  weekly: 'Еженедельная сводка',
};
const defaults = {
  types: ['payment', 'late', 'gap', 'account'],
  quiet: true,
  start: 22,
  end: 8,
  lead: 1,
  percent: 80,
  amounts: false,
  weekday: 0,
  weeklyHour: 10,
};
type Status = {
  devices?: { id: string; zone: string; hour: number }[];
  options?: typeof defaults;
  publicKey: string | null;
  enabled: boolean;
  hour?: number;
  zone?: string;
};
export function PushSettings({
  actor,
  profile,
  reminders,
}: {
  actor: string;
  profile: string;
  reminders: boolean;
}) {
  const [status, set] = useState<Status | null>(null);
  const [busy, wait] = useState(false),
    [error, fail] = useState('');
  const [hour, choose] = useState(9);
  const supported =
    typeof Notification !== 'undefined' &&
    typeof PushManager !== 'undefined' &&
    'serviceWorker' in navigator;
  const [zone, setZone] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [options, tune] = useState(defaults);
  const [receipt, report] = useState('');
  function hours(key: 'start' | 'end' | 'weeklyHour', label: string) {
    return (
      <label>
        {label}
        <select
          value={options[key]}
          onChange={(e) => tune({ ...options, [key]: Number(e.target.value) })}
        >
          {Array.from({ length: 24 }, (_, i) => (
            <option key={i} value={i}>
              {i}:00
            </option>
          ))}
        </select>
      </label>
    );
  }
  async function change(
    action: 'test' | 'status' | 'on' | 'off' | 'disconnect',
    signal?: AbortSignal,
    device?: string,
  ) {
    wait(true);
    fail('');
    report('');
    try {
      const space = captureFinanceSpace();
      if (space && (space.profileId !== profile || space.actor !== actor)) throw Error();
      if (
        action === 'on' &&
        Notification.permission !== 'granted' &&
        (await Notification.requestPermission()) !== 'granted'
      ) {
        fail('Уведомления не разрешены. Проверьте настройки устройства.');
        return;
      }
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg?.active) throw Error();
      let sub = await reg.pushManager.getSubscription();
      if (action === 'on' && !sub && status?.publicKey) {
        const key = status.publicKey.replace(/-/g, '+').replace(/_/g, '/');
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: Uint8Array.from(atob(key), (c) => c.charCodeAt(0)),
        });
      }
      if (signal?.aborted || space?.signal.aborted) return;
      const res = await scopeFinanceTransport(fetch, space)('/api/finance/v2/reminders', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'X-FH-Expected-Actor': actor,
          'X-FH-Expected-Profile': profile,
        },
        body: JSON.stringify({
          action,
          device,
          endpoint: sub?.endpoint,
          zone,
          hour,
          ...(action === 'on' ? { options } : {}),
        }),
      });
      if (res.status === 409) {
        fail(
          'На устройстве активна другая подписка. Отключите её в прежнем бюджете или завершите прежний сеанс.',
        );
        return;
      }
      if (!res.ok) throw Error();
      const data: Status = await res.json();
      if (signal?.aborted || space?.signal.aborted) return;
      if (action === 'on' && !data.enabled) throw Error();
      set(data);
      if (action === 'test') report('Push-сервис принял запрос. Проверьте устройство.');
      if (data.zone) setZone(data.zone);
      tune(data.options ?? defaults);
      if (data.hour !== undefined) choose(data.hour);
    } catch {
      if (!signal?.aborted)
        fail('Не удалось подтвердить состояние уведомлений. Проверьте соединение и повторите.');
    } finally {
      if (!signal?.aborted) wait(false);
    }
  }
  useEffect(() => {
    const abort = new AbortController();
    if (supported) void change('status', abort.signal);
    return () => abort.abort();
  }, [actor, profile, supported]);
  return (
    <aside className="info-card">
      <strong>Системные уведомления</strong>
      <p role="status">
        {!supported
          ? 'На iPhone установите приложение на экран «Домой». В этом браузере Web Push недоступен.'
          : busy
            ? 'Проверяем подписку…'
            : error ||
              (!status?.publicKey
                ? 'Фоновая доставка не подключена.'
                : Notification.permission === 'denied'
                  ? 'Доступ запрещён в настройках устройства.'
                  : status.enabled
                    ? reminders
                      ? 'Включены · ' + status.hour + ':00 · ' + status.zone
                      : 'Приостановлены настройками бюджета'
                    : 'Выключены')}
      </p>
      {error && (
        <button type="button" className="button-secondary" onClick={() => void change('status')}>
          Проверить
        </button>
      )}
      {status?.publicKey && (
        <>
          <p>
            На этом устройстве для одного выбранного бюджета. По умолчанию суммы и названия скрыты.
            Для прогноза нужны сверенные остатки.
          </p>
          <label>
            Час отправки · {zone}{' '}
            <select value={hour} onChange={(e) => choose(Number(e.target.value))}>
              {Array.from({ length: 24 }, (_, i) => (
                <option key={i} value={i}>
                  {i}:00
                </option>
              ))}
            </select>
          </label>
          <details>
            <summary>Типы уведомлений и тихие часы</summary>
            <label>
              Часовой пояс IANA
              <input value={zone} onChange={(e) => setZone(e.target.value)} />
            </label>
            {Object.entries(signals).map(([id, title]) => (
              <label key={id}>
                <input
                  type="checkbox"
                  checked={options.types.includes(id)}
                  onChange={(e) =>
                    tune({
                      ...options,
                      types: e.target.checked
                        ? [...options.types, id]
                        : options.types.filter((t) => t !== id),
                    })
                  }
                />
                {title}
              </label>
            ))}
            <label>
              За сколько дней напомнить
              <select
                value={options.lead}
                onChange={(e) => tune({ ...options, lead: Number(e.target.value) })}
              >
                {[1, 3, 7].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
            <label>
              Порог категории, %
              <input
                type="number"
                min={1}
                max={100}
                value={options.percent}
                onChange={(e) => tune({ ...options, percent: Number(e.target.value) })}
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={options.quiet}
                onChange={(e) => tune({ ...options, quiet: e.target.checked })}
              />
              Тихие часы
            </label>
            {options.quiet && (
              <>
                {hours('start', 'Начало тишины')}
                {hours('end', 'Конец тишины')}
              </>
            )}
            {options.types.includes('weekly') && (
              <>
                <label>
                  День сводки
                  <select
                    value={options.weekday}
                    onChange={(e) => tune({ ...options, weekday: Number(e.target.value) })}
                  >
                    {['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map((l, i) => (
                      <option key={i} value={i}>
                        {l}
                      </option>
                    ))}
                  </select>
                </label>
                {hours('weeklyHour', 'Время сводки')}
              </>
            )}
            <label>
              <input
                type="checkbox"
                checked={options.amounts}
                onChange={(e) => tune({ ...options, amounts: e.target.checked })}
              />
              Показывать суммы при открытом приложении без режима приватности
            </label>
            {status.options && (
              <button
                type="button"
                className="button-secondary"
                disabled={busy}
                onClick={() => void change('test')}
              >
                Проверить это устройство
              </button>
            )}
            {receipt && <p role="status">{receipt}</p>}
          </details>
          <div className="header-tools">
            <button
              className="button-primary"
              type="button"
              disabled={busy || !reminders || Notification.permission === 'denied'}
              onClick={() => void change('on')}
            >
              {status.enabled ? 'Обновить время' : 'Включить уведомления'}
            </button>
            {status.enabled && (
              <button
                type="button"
                disabled={busy}
                className="button-secondary"
                onClick={() => void change('off')}
              >
                Выключить
              </button>
            )}
          </div>
          {status.devices?.length ? (
            <details>
              <summary>Другие подключения этого бюджета · {status.devices.length}</summary>
              {status.devices.map((d) => (
                <p key={d.id}>
                  {d.zone} · {d.hour}:00 · {d.id.slice(-6)}{' '}
                  <button
                    type="button"
                    className="button-secondary"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm('Отключить уведомления на этом устройстве?'))
                        void change('disconnect', undefined, d.id);
                    }}
                  >
                    Отключить
                  </button>
                </p>
              ))}
            </details>
          ) : null}
        </>
      )}
    </aside>
  );
}
