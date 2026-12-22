import { useState } from 'react';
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
export function DisplayOptions({
  scope,
  onUpdate,
  writable = true,
}: {
  scope: string;
  onUpdate?: () => void;
  writable?: boolean;
}) {
  const [failed, fail] = useState(false);
  const [, render] = useState(0);
  const { hidden } = displayPrefs(scope);
  function update(patch: Partial<ReturnType<typeof displayPrefs>>) {
    const success = saveDisplay(scope, patch);
    fail(!success);
    if (success) {
      render((x) => x + 1);
      onUpdate?.();
    }
    return success;
  }
  return (
    <>
      <details className="p5-options">
        <summary>Вид обзора</summary>
        <p>
          Только для выбранного бюджета на этом устройстве. Суммы и предупреждения останутся видны.
        </p>
        {(Object.keys(labels) as Block[]).map((k) => (
          <label key={k}>
            <input
              type="checkbox"
              checked={!hidden.includes(k)}
              onChange={(e) =>
                update({
                  hidden: e.target.checked ? hidden.filter((x) => x !== k) : [...hidden, k],
                })
              }
            />
            {labels[k]}
          </label>
        ))}
        <button className="button-secondary" type="button" onClick={() => update({ hidden: [] })}>
          Вернуть стандартный вид
        </button>
      </details>
      {writable && (
        <button type="button" className="button-text" data-action="p5-setup">
          Первоначальная настройка
        </button>
      )}
      {failed && (
        <p role="alert">Браузер не разрешил сохранить настройки. Проверьте доступ к хранилищу.</p>
      )}
    </>
  );
}
