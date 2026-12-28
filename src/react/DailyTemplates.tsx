import { useEffect, useState, useRef } from 'react';
import { captureFinanceSpace, scopeFinanceTransport } from '../cloud/family-space.mjs';
import { parseRubMinor, formatRubMinor } from './accounts-view-model';
import type { SyncState } from './OfflineSyncAccounts';
export type Preset = {
  position?: number;
  id: string;
  name: string;
  version: number;
  kind: 'income' | 'expense';
  account_id: string;
  category_id: string | null;
  amount_minor: number | null;
  note: string;
  archived?: boolean;
};
export type Rule = {
  id: string;
  version: number;
  pattern: string;
  match_type: 'exact' | 'contains';
  category_id: string;
  archived?: boolean;
};
export type SavedScenario = {
  kind: 'scenario';
  id: string;
  name: string;
  edits: import('../domain/cashflow/scenarios').ScenarioEdit[];
  baseline_date: string;
  revision: number;
  version: number;
  archived: boolean;
  horizon: 1 | 3 | 6 | 12;
};
type Review = {
  historical_count?: number;
  balances?: Record<string, [number, number, number]>;
  month: string;
  revision: number;
  version: number;
  reviewed_at: string;
};
export type Ruleset = {
  cushion?: {
    assets?: string[];
    categories: string[];
    excluded: string[];
    credit: boolean;
    goal: number;
  };
  mutedServices?: string[];
  services?: import('../domain/cashflow/services').Selection;
  opening?: string | null;
  balances?: Record<string, number>;
  version: number;
  revision: number;
  floor: number;
  incomes: string[];
  accounts: Record<string, string>;
  liquid: string[];
  months: 3 | 6 | 12;
};
export type Position = {
  id: string;
  version: number;
  name: string;
  effective: string;
  position_type: string;
  amount_minor: number;
  liquid: boolean;
  archived: boolean;
  note: string;
};
type Directory = {
  signals?: { version: number; hidden: string[]; muted: boolean };
  positions?: Position[];
  positionsReady?: boolean;
  partsRevision?: number;
  obligations?: {
    id: string;
    title: string;
    starts_on: string;
    recurrence_unit: string;
    recurrence_every: number;
    amount_minor: number;
  }[];
  payments?: {
    obligation_id: string;
    paid_on?: string;
    occurrence_on: string;
    amount_minor: number;
    transaction_id: string;
    description: string | null;
    account_id: string | null;
  }[];
  parts?: import('../domain/portions').Parts;
  dismissed?: string[];
  ruleset?: Ruleset;
  corrections?: Record<string, string>;
  reviews?: Review[];
  scenarios?: SavedScenario[];
  rules?: Rule[];
  categories?: { id: string; name: string }[];
  templates: Preset[];
  authors: Record<string, string>;
};
export const RULES_SAVED = 'fh:planning-rules-saved';

export function useDaily(
  actor: string,
  profile: string,
  revision: number,
  positions = false,
  overviewSnapshot?: object | null,
) {
  const [state, set] = useState<{ key: string; value?: Directory; error?: string; busy?: boolean }>(
    { key: '' },
  );
  const key = [actor, profile, revision, positions].join(':');
  const active = useRef<AbortController | null>(null);
  async function load(
    edit?:
      | (Omit<Review, 'reviewed_at'> & { kind: 'review' })
      | { kind: 'signals'; revision: number; version: number; hidden: string[]; muted: boolean }
      | SavedScenario
      | (Position & { kind: 'position'; revision: number; independent: true })
      | Preset
      | Rule
      | (Ruleset & { kind: 'rules' }),
  ) {
    if (!profile || (active.current && edit)) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    set((prev) => ({
      key,
      busy: true,
      value: (edit || positions || overviewSnapshot) && prev.key === key ? prev.value : undefined,
    }));
    try {
      const space = captureFinanceSpace();
      if (space && (space.profileId !== profile || space.actor !== actor)) throw Error();
      const response = await scopeFinanceTransport(fetch, space)('/api/finance/v2/daily', {
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          'X-FH-Expected-Actor': actor,
          ...(positions ? { 'X-FH-Positions': '1' } : {}),
          'X-FH-Expected-Profile': profile,
          ...(edit ? { 'Content-Type': 'application/json' } : {}),
        },
        method: edit ? 'POST' : 'GET',
        body: edit ? JSON.stringify(edit) : undefined,
      });
      if (!response.ok) {
        if (
          positions &&
          edit &&
          [409, 412, 422].includes(response.status) &&
          !controller.signal.aborted
        ) {
          const error =
            response.status === 422
              ? 'Проверьте дату, сумму и тип объекта.'
              : response.status === 412
                ? 'Бюджет изменился. Обновите снимок.'
                : 'Проверьте версию, дату и совпадение названия со счётом, долгом или имуществом.';
          set((prev) => ({ ...prev, busy: false, error }));
          return false;
        }
        throw Error();
      }
      const value = await response.json();
      if (!Array.isArray(value.templates) || !value.authors) throw Error();
      if (!controller.signal.aborted && !space?.signal.aborted) {
        set({ key, value });
        if (edit && 'kind' in edit && edit.kind === 'rules') {
          window.dispatchEvent(new CustomEvent(RULES_SAVED, { detail: { actor, profile } }));
        }
        return true;
      }
    } catch {
      if (!controller.signal.aborted)
        set({
          key,
          error: edit
            ? 'Сохранение не подтверждено. Обновите данные перед повтором.'
            : 'Шаблоны и авторство недоступны.',
        });
    } finally {
      if (active.current === controller) active.current = null;
    }
  }
  // Daily rules can change without a new ledger revision. Revalidate them
  // with the refreshed overview, retaining only an exact same-key result.
  useEffect(() => {
    if (profile) void load();
    const reload = () => {
      if (profile && positions && !active.current) void load();
    };
    window.addEventListener('focus', reload);
    return () => {
      window.removeEventListener('focus', reload);
      active.current?.abort();
      active.current = null;
    };
  }, [key, overviewSnapshot]);
  return { ...(state.key === key ? state : {}), load };
}
type Draft = {
  account: string;
  category: string;
  kind: Preset['kind'];
  amount: string;
  note: string;
};
export function DailyTemplates({
  daily,
  draft,
  apply,
  entities,
  blocked,
}: {
  daily: ReturnType<typeof useDaily>;
  draft: Draft;
  apply: (v: Draft) => void;
  entities: SyncState['cloud']['entities'];
  blocked: boolean;
}) {
  const [name, setName] = useState(''),
    [editing, edit] = useState<Preset>(),
    [error, warn] = useState('');
  const pendingId = useRef('');
  useEffect(() => {
    if (!daily.value || daily.busy) return;
    if (pendingId.current && daily.value.templates.some((t) => t.id === pendingId.current)) {
      pendingId.current = '';
      setName('');
      warn('Шаблон уже сохранён.');
    }
    if (
      editing &&
      !daily.value.templates.some((t) => t.id === editing.id && t.version === editing.version)
    ) {
      edit(undefined);
      setName('');
      warn('Список обновился. Для редактирования выберите актуальный шаблон.');
    }
  }, [daily.value, daily.busy, editing]);
  const valid = (account: string, category: string | null) =>
    entities.some(
      (e) =>
        e.id === account &&
        e.kind === 'account' &&
        (e.data as { archived_at: unknown }).archived_at === null,
    ) &&
    (!category ||
      entities.some(
        (e) =>
          e.id === category &&
          e.kind === 'budget_category' &&
          !(e.data as { archived: boolean }).archived,
      ));
  async function save() {
    try {
      const amount = draft.amount ? parseRubMinor(draft.amount) : null;
      if (!name.trim() || !valid(draft.account, draft.category) || (amount !== null && amount <= 0))
        throw Error();
      if (
        await daily.load({
          id: editing?.id || (pendingId.current ||= crypto.randomUUID()),
          version: editing?.version || 0,
          name: name.trim(),
          position: editing?.position ?? 0,
          account_id: draft.account,
          category_id: draft.category || null,
          amount_minor: amount,
          kind: draft.kind,
          note: draft.note,
        })
      ) {
        edit(undefined);
        setName('');
        pendingId.current = '';
        warn('Шаблон сохранён. Операция не создана.');
      }
    } catch {
      warn('Проверьте название, счёт и сумму шаблона.');
    }
  }
  return (
    <details className="daily">
      <summary>Шаблоны операций</summary>
      <p>Применение заполнит форму на сегодня. Подтвердите операцию отдельно.</p>
      {daily.busy && <p role="status">Загрузка шаблонов…</p>}
      {daily.error && (
        <p role="alert">
          {daily.error}
          <button type="button" onClick={() => void daily.load()}>
            Обновить шаблоны
          </button>
        </p>
      )}
      {daily.value && (
        <fieldset disabled={blocked || daily.busy}>
          {daily.value.templates.map((t) => (
            <div key={t.id} className="daily-row">
              <span>
                {document.body.dataset.privateMoney === 'true' ? 'Шаблон' : t.name} ·{' '}
                {t.kind === 'expense' ? 'Расход' : 'Доход'} ·{' '}
                {t.amount_minor ? formatRubMinor(t.amount_minor) : 'Без суммы'}
              </span>
              {valid(t.account_id, t.category_id) ? (
                <button
                  type="button"
                  className="button-secondary"
                  onClick={() => {
                    if (document.body.dataset.privateMoney === 'true') {
                      warn('Для применения шаблона покажите суммы');
                      return;
                    }
                    apply({
                      account: t.account_id,
                      category: t.category_id || '',
                      amount: t.amount_minor ? (t.amount_minor / 100).toFixed(2) : '',
                      note: t.note,
                      kind: t.kind,
                    });
                    edit(t);
                    setName(t.name);
                    warn('Форма заполнена. Проверьте сумму и счёт.');
                  }}
                >
                  Применить
                </button>
              ) : (
                <span>Счёт или категория недоступны</span>
              )}
              <button
                type="button"
                className="button-secondary"
                onClick={async () => {
                  if (
                    window.confirm('Архивировать шаблон «' + t.name + '»?') &&
                    (await daily.load({ ...t, archived: true })) &&
                    editing?.id === t.id
                  ) {
                    edit(undefined);
                    setName('');
                  }
                }}
              >
                Архивировать
              </button>
            </div>
          ))}
          <label>
            Название шаблона
            <input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
          </label>
          <button type="button" className="button-secondary" onClick={() => void save()}>
            {editing ? 'Обновить шаблон из формы' : 'Создать шаблон из формы'}
          </button>
          {editing && (
            <button
              type="button"
              onClick={() => {
                edit(undefined);
                setName('');
              }}
            >
              Новый шаблон
            </button>
          )}
        </fieldset>
      )}
      <p role="status">{error}</p>
    </details>
  );
}
