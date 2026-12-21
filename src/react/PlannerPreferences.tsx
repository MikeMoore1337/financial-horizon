import { useState, useRef, type FormEvent } from 'react';
import { getReminderMonthEvents } from '../../finance.js';
import {
  type PlannerPreferencesData,
  readPlannerPreferences,
  validatePlannerPreferences,
} from '../domain/planner/preferences.mjs';
import { buildInAppReminders, readReminderSettings } from '../domain/cashflow/in-app-reminders.ts';
import { readServerBudgetLoanInputs } from '../domain/budgets/server-loan-plan.mjs';
import { projectServerPaymentPlanner } from './reserves-finance-gateway';
import { formatRubMinor } from './accounts-view-model';

type Entity = { id: string; kind: string; entity_revision: number; data: unknown };
type Command = {
  schema_version: 2;
  client_mutation_id: string;
  base_revision: number;
  action: string;
  expected_entity_revisions: Record<string, number>;
  payload: Record<string, unknown>;
};
import type { ArchivedPaymentSource } from './PlannerPaymentMethods';

export type ArchivedPlannerPreferences = {
  actor: string;
  profileId: string;
  categories: unknown;
  paymentReminders: unknown;
  paymentSources?: readonly ArchivedPaymentSource[];
};

type Props = {
  actor: string;
  profileId: string;
  revision: number;
  entities: readonly Entity[];
  currentDate: string;
  archivedPreferences?: ArchivedPlannerPreferences;
  writable: boolean;
  accountOnly?: boolean;
  onCommand: (command: Command) => Promise<void>;
};
type Edit = {
  profileId: string;
  revision: number;
  id: string;
  version: number;
  categories: string;
  enabled: boolean;
  days: number[];
};

function prepareArchiveDraft(
  archive: ArchivedPlannerPreferences | undefined,
  actor: string,
  profileId: string,
  current: PlannerPreferencesData,
): PlannerPreferencesData | null {
  if (!archive || archive.actor !== actor || archive.profileId !== profileId) return null;
  try {
    const settings = readReminderSettings(archive.paymentReminders);
    const local = validatePlannerPreferences({
      categories: archive.categories,
      payment_reminders: { enabled: settings.enabled, daysBefore: [...settings.daysBefore] },
    });
    const categories = [...current.categories];
    const seen = new Set(categories.map((name) => name.toLowerCase()));
    for (const name of local.categories) {
      if (!seen.has(name.toLowerCase())) {
        categories.push(name);
        seen.add(name.toLowerCase());
      }
    }
    return { categories, payment_reminders: local.payment_reminders };
  } catch {
    return null;
  }
}

export function PlannerPreferences({
  actor,
  profileId,
  revision,
  entities,
  currentDate,
  archivedPreferences,
  accountOnly = false,
  writable,
  onCommand,
}: Props) {
  const confirmed = readPlannerPreferences(entities);
  const archiveDraft = prepareArchiveDraft(archivedPreferences, actor, profileId, confirmed.data);
  const archiveDiffers =
    archiveDraft &&
    (archiveDraft.categories.length !== confirmed.data.categories.length ||
      archiveDraft.payment_reminders.enabled !== confirmed.data.payment_reminders.enabled ||
      archiveDraft.payment_reminders.daysBefore.join(',') !==
        confirmed.data.payment_reminders.daysBefore.join(','));
  const [edit, setEdit] = useState<Edit | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sending = useRef(false);
  const stale = Boolean(edit && (edit.revision !== revision || edit.profileId !== profileId));

  function open(data = confirmed.data) {
    setError('');
    setEdit({
      profileId,
      revision,
      id: confirmed.entity?.id ?? crypto.randomUUID(),
      version: confirmed.entity?.entity_revision ?? 0,
      categories: data.categories.join('\n'),
      enabled: data.payment_reminders.enabled,
      days: [...data.payment_reminders.daysBefore],
    });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!edit || stale || !writable || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      const data = validatePlannerPreferences({
        categories: edit.categories
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
        payment_reminders: {
          enabled: edit.enabled,
          daysBefore: [...edit.days].sort((a, b) => a - b),
        },
      });
      await onCommand({
        schema_version: 2,
        client_mutation_id: crypto.randomUUID(),
        base_revision: edit.revision,
        action: edit.version ? 'planner.preferences.update' : 'planner.preferences.create',
        expected_entity_revisions: edit.version ? { [edit.id]: edit.version } : {},
        payload: { id: edit.id, ...data },
      });
      setEdit(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Настройки не сохранены');
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  let alerts: ReturnType<typeof buildInAppReminders> | null = null;
  let incompleteLoans = false;
  try {
    const loans = readServerBudgetLoanInputs(entities);
    incompleteLoans = loans.missing;
    alerts = buildInAppReminders({
      scopeKey: 'account:' + actor,
      currentDate,
      settings: readReminderSettings(confirmed.data.payment_reminders),
      payments: getReminderMonthEvents(
        { ...projectServerPaymentPlanner(entities), ...loans },
        currentDate.slice(0, 7),
      ),
      includeOneTime: true,
      maxAlerts: 10,
    });
  } catch {
    // Never show a guessed zero reminder count from an invalid snapshot.
  }

  return (
    <section className="surface" aria-label="Настройки бюджета аккаунта">
      <h2>Категории и напоминания</h2>
      <aside className="info-card">
        <strong>Системные уведомления</strong>
        <p>
          {typeof Notification === 'undefined' ||
          typeof PushManager === 'undefined' ||
          !('serviceWorker' in navigator)
            ? 'Браузер не предоставляет Web Push. На iPhone откройте приложение с экрана «Домой».'
            : Notification.permission === 'denied'
              ? 'Уведомления запрещены в настройках устройства.'
              : 'Фоновая доставка пока не подключена.'}
        </p>
        <p>
          Эти настройки действуют внутри приложения. При закрытом приложении напоминание не
          появится.
        </p>
      </aside>
      <p className="small-hint">
        Подтверждённые категории и настройки напоминаний общие для подключённых устройств.
      </p>
      <p>{confirmed.data.categories.join(', ') || 'Нет сохранённых категорий'}</p>
      <p>
        Напоминания: {confirmed.data.payment_reminders.enabled ? 'включены' : 'выключены'}.
        {confirmed.data.payment_reminders.enabled &&
          ' За ' + confirmed.data.payment_reminders.daysBefore.join(', ') + ' дн.'}
      </p>
      {alerts ? (
        <div>
          <p>Напоминаний: {alerts.totalAlerts}</p>
          <ul>
            {alerts.alerts.map((item) => (
              <li key={item.id}>
                {item.title} · {item.dueDate} · {formatRubMinor(item.remainingCents)}
              </li>
            ))}
          </ul>
          {incompleteLoans && <p>Не все кредитные условия подтверждены для расчёта.</p>}
        </div>
      ) : (
        <p role="status">Не удалось рассчитать напоминания.</p>
      )}
      {!edit ? (
        <>
          <div className="setting-actions">
            <button
              type="button"
              className="button-secondary"
              disabled={!writable}
              onClick={() => open()}
            >
              Изменить настройки бюджета
            </button>
            {archiveDraft && archiveDiffers && (
              <button
                type="button"
                className="button-secondary"
                disabled={!writable}
                onClick={() => open(archiveDraft)}
              >
                {accountOnly ? 'Перенести прежние настройки' : 'Подготовить настройки из архива'}
              </button>
            )}
          </div>
          {archiveDraft && archiveDiffers && (
            <p className="small-hint">
              Категории аккаунта сохранятся, к ним будут добавлены прежние категории. Настройки
              напоминаний можно проверить и изменить в редакторе. До сохранения ничего не
              отправляется.
            </p>
          )}
        </>
      ) : (
        <form aria-label="Редактор настроек бюджета" onSubmit={(event) => void save(event)}>
          <label className="field">
            Категории (по одной на строку)
            <textarea
              value={edit.categories}
              maxLength={10100}
              rows={5}
              onChange={(event) => setEdit({ ...edit, categories: event.target.value })}
            />
          </label>
          <p>Чтобы удалить используемую категорию, сначала замените её в записях.</p>
          <label>
            <input
              type="checkbox"
              checked={edit.enabled}
              onChange={(event) => setEdit({ ...edit, enabled: event.target.checked })}
            />{' '}
            Включить напоминания об оплате
          </label>
          {[1, 3, 7].map((day) => (
            <label key={day}>
              <input
                type="checkbox"
                checked={edit.days.includes(day)}
                onChange={(event) =>
                  setEdit({
                    ...edit,
                    days: event.target.checked
                      ? [...edit.days, day]
                      : edit.days.filter((value) => value !== day),
                  })
                }
              />{' '}
              За {day} дн.
            </label>
          ))}
          {stale && <p role="alert">Настройки изменились. Откройте редактор повторно.</p>}
          {error && <p role="alert">{error}</p>}
          <div className="setting-actions">
            <button
              type="button"
              className="button-secondary"
              disabled={busy}
              onClick={() => setEdit(null)}
            >
              Отмена
            </button>
            <button type="submit" className="button-primary" disabled={busy || stale || !writable}>
              {accountOnly ? 'Сохранить настройки' : 'Сохранить настройки в очередь'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
