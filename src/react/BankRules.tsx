import { useState } from 'react';
import type { useDaily, Rule } from './DailyTemplates';
type Daily = ReturnType<typeof useDaily>;
export function BankRules({ daily, blocked }: { daily: Daily; blocked: boolean }) {
  const [edit, set] = useState<Rule | null>(null);
  if (!daily.value?.rules || !daily.value.categories)
    return (
      <p role="status">
        {daily.error ? 'Правила недоступны. Проверьте категории вручную.' : 'Загружаем правила…'}
      </p>
    );
  const { rules, categories } = daily.value;
  async function save(rule: Rule) {
    if (await daily.load(rule)) set(null);
  }
  return (
    <details className="surface p3-panel">
      <summary>Правила категорий · {rules.length}</summary>
      <p>Только для выбранного бюджета. Применяйте подсказки при сверке. История не меняется.</p>
      {daily.error && <p role="alert">{daily.error}</p>}
      <fieldset disabled={blocked || daily.busy} style={{ minWidth: 0, border: 0, padding: 0 }}>
        {!categories.length && (
          <button type="button" className="button-secondary" data-view="budgets">
            Создать категорию бюджета
          </button>
        )}
        {rules.map((r) => (
          <div key={r.id}>
            <b>
              {r.match_type === 'exact' ? 'Совпадает с' : 'Содержит'} «{r.pattern}» →{' '}
              {categories.find((c) => c.id === r.category_id)?.name || 'Архивная категория'}
            </b>
            <button type="button" className="button-secondary" onClick={() => set(r)}>
              Изменить
            </button>
            <button
              type="button"
              className="button-secondary"
              onClick={() => {
                if (window.confirm('Отправить правило в архив?'))
                  void save({ ...r, archived: true });
              }}
            >
              В архив
            </button>
          </div>
        ))}
        {!edit ? (
          <button
            type="button"
            className="button-secondary"
            disabled={!categories.length}
            onClick={() =>
              set({
                id: crypto.randomUUID(),
                pattern: '',
                category_id: '',
                match_type: 'exact',
                version: 0,
              })
            }
          >
            Новое правило
          </button>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save(edit);
            }}
          >
            <label className="field">
              Описание
              <select
                value={edit.match_type}
                onChange={(e) =>
                  set({ ...edit, match_type: e.target.value === 'exact' ? 'exact' : 'contains' })
                }
              >
                <option value="exact">Совпадает</option>
                <option value="contains">Содержит</option>
              </select>
            </label>
            <label className="field">
              Текст
              <input
                required
                maxLength={100}
                value={edit.pattern}
                onChange={(e) => set({ ...edit, pattern: e.target.value })}
              />
            </label>
            <label className="field">
              Категория
              <select
                required
                value={edit.category_id}
                onChange={(e) => set({ ...edit, category_id: e.target.value })}
              >
                <option value="">Выберите</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <button
              className="button-primary"
              disabled={!edit.pattern.trim() || !categories.some((c) => c.id === edit.category_id)}
            >
              Сохранить правило
            </button>
            <button type="button" className="button-secondary" onClick={() => set(null)}>
              Отмена
            </button>
          </form>
        )}
      </fieldset>
    </details>
  );
}
