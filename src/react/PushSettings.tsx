import { useEffect, useState } from 'react';
import { captureFinanceSpace, scopeFinanceTransport } from '../cloud/family-space.mjs';
type Status = { publicKey: string | null; enabled: boolean; hour?: number; zone?: string };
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
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  async function change(action: 'status' | 'on' | 'off', signal?: AbortSignal) {
    wait(true);
    fail('');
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
        body: JSON.stringify({ action, endpoint: sub?.endpoint, zone, hour }),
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
            На этом устройстве для одного выбранного бюджета. Сводка без сумм и названий по обычным
            обязательствам в выбранные дни, в срок и на следующий день при просрочке. Кредиты
            проверяйте в центре платежей.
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
        </>
      )}
    </aside>
  );
}
