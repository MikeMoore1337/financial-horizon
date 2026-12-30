import { loanLedger } from '../../finance.js';
import { readServerBudgetLoanInputs } from '../domain/budgets/server-loan-plan.mjs';

import { useMemo, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { AddIntent } from './Toolbar';
import { formatRubMinor, parseRubMinor } from './accounts-view-model';
import { parseSchedule } from '../../schedule.js';
import { readPlannerPreferences } from '../domain/planner/preferences.mjs';
import { readPayPeriod, withoutPayPeriod, withPayPeriod } from '../domain/planner/pay-periods.mjs';
import { PlannerPaymentMethods, type ArchivedPaymentSource } from './PlannerPaymentMethods';

type Entity = { id: string; kind: string; entity_revision: number; data: unknown };
type Command = {
  schema_version: 2;
  client_mutation_id: string;
  base_revision: number;
  action: string;
  expected_entity_revisions: Record<string, number>;
  payload: Record<string, unknown>;
};
type Kind = 'obligation' | 'loan';
type Editor = {
  kind: Kind;
  operation: 'create' | 'update' | 'archive' | 'restore' | 'schedule';
  profileId: string;
  revision: number;
  id: string;
  entityRevision: number;
  data: Record<string, unknown>;
};
type Props = {
  profileId: string;
  revision: number;
  entities: readonly Entity[];
  currentDate: string;
  onlyKind?: Kind;
  archivedPaymentSources?: readonly ArchivedPaymentSource[];
  writable: boolean;
  accountOnly?: boolean;
  recoveredMutation?: string;
  addIntent?: AddIntent | null;
  onCommand: (command: Command) => Promise<void>;
};

function record(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Запись недоступна');
  return raw as Record<string, unknown>;
}
const str = (value: unknown) => (typeof value === 'string' ? value : '');
const amount = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) ? (value / 100).toFixed(2) : '';
const integer = (value: unknown, fallback: number) =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : fallback;
const hasHistory = (entities: readonly Entity[], kind: Kind, id: string) =>
  entities.some((e) => {
    const d = record(e.data);
    return kind === 'loan'
      ? e.kind === 'loan_payment' && d.loan_id === id
      : (e.kind === 'settlement' && d.obligation_id === id) ||
          (e.kind === 'reserve' && d.obligation_id === id && d.archived_at === null);
  });

export function PlannerRecords(props: Props) {
  const { entities, profileId, revision, currentDate, writable, onCommand, onlyKind } = props;
  const balances = useMemo(() => {
    const result = new Map<string, number>();
    if (onlyKind === 'loan') {
      try {
        const input = readServerBudgetLoanInputs(entities);
        for (const loan of input.loans) {
          const value = loanLedger(loan, input.loanPayments).outstandingCents;
          if (Number.isSafeInteger(value)) result.set(loan.id, value);
        }
      } catch {
        // Missing schedules must never be shown as zero debt.
        return new Map<string, number>();
      }
    }
    return result;
  }, [entities, onlyKind]);
  const categoryListId = useId();
  const preferences = readPlannerPreferences(entities);
  const categories = [
    ...new Set<string>([
      ...preferences.data.categories,
      ...entities.filter((e) => e.kind === 'obligation').map((e) => str(record(e.data).category)),
    ]),
  ].filter(Boolean);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const active = useRef(true);
  const latest = useRef({ profileId, revision, writable });
  latest.current = { profileId, revision, writable };
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const changedProfile =
    editor?.profileId !== profileId || Boolean(onlyKind && editor?.kind !== onlyKind);
  const changedRevision = editor?.revision !== revision;
  const stale = Boolean(editor && (changedProfile || changedRevision));

  function open(
    kind: Kind,
    operation: Editor['operation'],
    entity?: Entity,
    defaults?: Record<string, unknown>,
  ) {
    if (!writable || busy) return;
    setError('');
    submitted.current = null;
    setEditor({
      kind,
      operation,
      profileId,
      revision,
      id: entity?.id ?? crypto.randomUUID(),
      entityRevision: entity?.entity_revision ?? 0,
      data: entity ? record(entity.data) : (defaults ?? {}),
    });
  }

  const submitted = useRef<string | null>(null);
  useEffect(() => {
    if (props.recoveredMutation && submitted.current === props.recoveredMutation) {
      submitted.current = null;
      setError('');
      setEditor(null);
    }
  }, [props.recoveredMutation]);
  const consumedAdd = useRef<number | null>(null);
  useEffect(() => {
    const intent = props.addIntent;
    if (
      !props.accountOnly ||
      !intent ||
      consumedAdd.current === intent.token ||
      !writable ||
      busy ||
      (editor && intent.kind !== 'edit-obligation')
    )
      return;
    if (intent.kind === 'edit-obligation') {
      consumedAdd.current = intent.token;
      const entity = entities.find(
        (e) =>
          e.id === intent.recordId && e.kind === 'obligation' && record(e.data).deleted_at === null,
      );
      if (entity && onlyKind === 'obligation') {
        if (editor) {
          if (editor.id === entity.id && editor.operation === 'update') return;
          if (
            !window.confirm(
              'Открыть другую запись? Несохранённые изменения текущей формы будут потеряны.',
            )
          ) {
            setError('Переход отменён. Открыта прежняя запись.');
            formRef.current?.querySelector('input')?.focus();
            return;
          }
        }
        open('obligation', 'update', entity);
      } else setError('Запись недоступна. Обновите данные.');
      return;
    }
    if (
      intent.kind !== 'loan' &&
      intent.kind !== 'planned' &&
      intent.kind !== 'recurring' &&
      intent.kind !== 'monthly-expense'
    )
      return;
    const kind = intent.kind === 'loan' ? 'loan' : 'obligation';
    if (onlyKind && onlyKind !== kind) return;
    consumedAdd.current = intent.token;
    open(
      kind,
      'create',
      undefined,
      intent.kind === 'recurring'
        ? { direction: 'income', recurrence_unit: 'month' }
        : {
            direction: 'expense',
            recurrence_unit: intent.kind === 'monthly-expense' ? 'month' : 'none',
          },
    );
  }, [props.accountOnly, props.addIntent, writable, busy, editor, onlyKind]);

  const contextual = props.addIntent?.kind === 'edit-obligation' ? props.addIntent : null;
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (editor && contextual && editor.id === contextual.recordId) {
      formRef.current?.querySelector('input')?.focus();
    }
  }, [editor, contextual?.token]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor || !writable || stale || inFlight.current) return;
    const captured = editor;
    const form = new FormData(event.currentTarget);
    const field = (name: string) => String(form.get(name) ?? '').trim();
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const payload: Record<string, unknown> = { id: captured.id };
      const d = captured.data;
      if (captured.operation === 'create' || captured.operation === 'update') {
        payload.title = field('title');
        const note =
          typeof d.note === 'string' &&
          field('payPeriod') === readPayPeriod(d.note) &&
          field('note') === withoutPayPeriod(d.note).replace(/\r\n?/g, '\n').trim()
            ? d.note
            : withPayPeriod(field('note'), field('payPeriod'));
        if (note || Object.hasOwn(d, 'note')) payload.note = note || null;
        if (captured.kind === 'obligation') {
          Object.assign(payload, {
            direction: field('direction'),
            amount_minor: parseRubMinor(field('amount')),
            starts_on: field('starts'),
            timezone: str(d.timezone) || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
            recurrence_unit: field('recurrence'),
            recurrence_every: Number(field('every')),
            category: field('category') || null,
          });
        } else {
          Object.assign(payload, {
            opening_minor: parseRubMinor(field('opening')),
            payment_minor: parseRubMinor(field('payment')),
            apr_basis_points: parseRubMinor(field('apr')),
            term_months: Number(field('term')),
            due_day: Number(field('due')),
            as_of_date: field('starts'),
          });
        }
        // Paid terms are read-only. Preserve their exact wire values rather
        // than converting legacy nulls or dates through form strings.
        if (captured.operation === 'update' && hasHistory(entities, captured.kind, captured.id)) {
          for (const key of Object.keys(payload)) {
            if (!['id', 'title', 'category', 'note'].includes(key)) payload[key] = d[key];
          }
        }
      } else if (captured.operation === 'schedule') {
        const file = form.get('schedule');
        if (form.get('clear') === 'on') {
          if (file instanceof File && file.size) throw Error('Выберите файл или очистку графика');
          payload.imported_schedule = null;
        } else {
          if (!(file instanceof File) || !file.size || file.size > 1_000_000)
            throw Error('Выберите CSV до 1 МБ');
          payload.imported_schedule = parseSchedule(await file.text());
        }
      }
      if (
        !active.current ||
        !latest.current.writable ||
        latest.current.profileId !== captured.profileId ||
        latest.current.revision !== captured.revision
      )
        throw Error('Данные изменились. Откройте запись повторно.');
      submitted.current = crypto.randomUUID();
      await onCommand({
        schema_version: 2,
        client_mutation_id: submitted.current,
        base_revision: captured.revision,
        action: 'planner.' + captured.kind + '.' + captured.operation,
        expected_entity_revisions:
          captured.operation === 'create' ? {} : { [captured.id]: captured.entityRevision },
        payload,
      });
      if (active.current) setEditor(null);
    } catch (failure) {
      if (active.current)
        setError(failure instanceof Error ? failure.message : 'Операция не сохранена');
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  }

  const d = editor?.data ?? {};
  const history = Boolean(
    editor && editor.operation === 'update' && hasHistory(entities, editor.kind, editor.id),
  );
  const editing = editor?.operation === 'create' || editor?.operation === 'update';
  const startDate = str(editor?.kind === 'loan' ? d.as_of_date : d.starts_on) || currentDate;
  return (
    <section className="surface plan-section" aria-label="Планировщик аккаунта">
      <h2>{onlyKind === 'loan' ? 'Кредиты' : 'Планировщик аккаунта'}</h2>
      <p className="small-hint">
        {props.accountOnly
          ? 'Сохраняется в аккаунте.'
          : 'Изменения попадут в очередь без повторной оплаты.'}
      </p>
      <div className="setting-actions">
        <button
          type="button"
          className="button-secondary"
          disabled={!writable || busy || Boolean(editor)}
          hidden={onlyKind === 'loan'}
          onClick={() => open('obligation', 'create')}
        >
          Новое обязательство
        </button>
        <button
          type="button"
          className="button-secondary"
          disabled={!writable || busy || Boolean(editor)}
          hidden={onlyKind === 'obligation'}
          onClick={() => open('loan', 'create')}
        >
          Новый кредит
        </button>
      </div>
      {contextual && !editor && (
        <button
          type="button"
          disabled={busy}
          className="button-secondary"
          data-view={contextual.fromCalendar ? 'calendar' : 'obligations'}
        >
          {contextual.fromCalendar ? 'Вернуться в календарь' : 'К платежам'}
        </button>
      )}
      <div className={onlyKind === 'loan' ? 'plan-list credit-list' : 'plan-list'}>
        {onlyKind === 'loan' && !entities.some((e) => e.kind === 'loan') && (
          <p className="empty-panel">
            Кредитов пока нет. Добавьте кредит, чтобы отслеживать долг и платежи.
          </p>
        )}
        {entities
          .filter(
            (e) =>
              (e.kind === 'obligation' || e.kind === 'loan') && (!onlyKind || onlyKind === e.kind),
          )
          .map((entity) => {
            const kind = entity.kind as Kind;
            const data = record(entity.data);
            const archived = data.deleted_at !== null;
            const debt = balances.get(entity.id);
            const minor = kind === 'loan' ? data.opening_minor : data.amount_minor;
            const direction = data.direction === 'income' ? 'Доход' : 'Расход';
            const reference =
              kind === 'obligation' && data.category === 'Кредитные лимиты' && minor === 0;
            const label = kind === 'loan' ? 'Кредит' : direction;
            const formatted =
              typeof minor === 'number' && Number.isSafeInteger(minor)
                ? formatRubMinor(minor)
                : 'Сумма недоступна';
            return (
              <article
                tabIndex={-1}
                id={'plan-' + entity.id}
                key={entity.id}
                className="surface fh-account-card"
              >
                <h3>{str(data.title)}</h3>
                {onlyKind === 'loan' && !archived && (
                  <div className="credit-balance">
                    <small>Остаток долга</small>
                    <strong>{debt === undefined ? 'Нет расчёта' : formatRubMinor(debt)}</strong>
                    {debt !== undefined && typeof minor === 'number' && minor > 0 && (
                      <progress
                        aria-label="Погашено от начальной суммы"
                        max={minor}
                        value={Math.max(0, minor - debt)}
                      />
                    )}
                  </div>
                )}
                <p>
                  {reference
                    ? 'Кредитный лимит (справочно)'
                    : (onlyKind === 'loan' ? 'Начальная сумма' : label) + ' · ' + formatted}
                  {archived && ' · Архив'}
                </p>
                {str(data.note) && <p className="small-hint">{str(data.note)}</p>}
                <div className="setting-actions">
                  {!archived && (
                    <button
                      type="button"
                      className="button-secondary"
                      disabled={!writable || busy || Boolean(editor)}
                      onClick={() => open(kind, 'update', entity)}
                    >
                      Изменить запись
                    </button>
                  )}
                  {!archived && kind === 'loan' && (
                    <button
                      type="button"
                      className="button-secondary"
                      disabled={!writable || busy || Boolean(editor)}
                      onClick={() => open(kind, 'schedule', entity)}
                    >
                      График кредита
                    </button>
                  )}
                  <button
                    type="button"
                    className="button-secondary"
                    disabled={!writable || busy || Boolean(editor)}
                    onClick={() => open(kind, archived ? 'restore' : 'archive', entity)}
                  >
                    {archived ? 'Восстановить запись' : 'Архивировать запись'}
                  </button>
                </div>
                {kind === 'obligation' &&
                  !archived &&
                  data.direction === 'expense' &&
                  ['month', 'year'].includes(str(data.recurrence_unit)) && (
                    <PlannerPaymentMethods
                      profileId={profileId}
                      revision={revision}
                      id={entity.id}
                      entityRevision={entity.entity_revision}
                      data={data}
                      writable={writable && !busy && !editor}
                      archivedSources={props.archivedPaymentSources}
                      accountOnly={props.accountOnly}
                      onCommand={onCommand}
                    />
                  )}
              </article>
            );
          })}
      </div>
      {editor && (
        <form
          key={editor.id}
          ref={formRef}
          className="fh-accounts-form"
          aria-label="Редактор планировщика"
          onSubmit={submit}
        >
          {contextual && editor.id === contextual.recordId && (
            <p>
              Выбрано событие {contextual.date}. Изменения относятся к записи целиком. Проведённые
              оплаты сохраняются.
            </p>
          )}
          {editing && (
            <>
              <label className="field">
                Название записи
                <input name="title" maxLength={160} required defaultValue={str(d.title)} />
              </label>
              <label className="field">
                Расчётный период
                <select name="payPeriod" defaultValue={readPayPeriod(d.note)}>
                  <option value="">Без распределения</option>
                  <option value="Зарплата">Зарплата</option>
                  <option value="Аванс">Аванс</option>
                </select>
              </label>
              <label className="field">
                Примечание
                <textarea
                  name="note"
                  rows={3}
                  maxLength={2000}
                  defaultValue={withoutPayPeriod(d.note)}
                />
              </label>
              {editor.kind === 'obligation' ? (
                <>
                  <label className="field">
                    Категория
                    <input
                      name="category"
                      list={categoryListId}
                      maxLength={100}
                      defaultValue={str(d.category)}
                    />
                    <datalist id={categoryListId}>
                      {categories.map((name) => (
                        <option key={name} value={name} />
                      ))}
                    </datalist>
                  </label>
                  <label className="field">
                    Направление
                    <select
                      name="direction"
                      disabled={history}
                      defaultValue={str(d.direction) || 'expense'}
                    >
                      <option value="expense">Расход</option>
                      <option value="income">Доход</option>
                    </select>
                  </label>
                  <label className="field">
                    Сумма, ₽
                    <input
                      name="amount"
                      inputMode="decimal"
                      required
                      defaultValue={amount(d.amount_minor)}
                      readOnly={history}
                    />
                  </label>
                  <label className="field">
                    Повторение
                    <select
                      name="recurrence"
                      disabled={history}
                      defaultValue={str(d.recurrence_unit) || 'month'}
                    >
                      <option value="none">Один раз</option>
                      <option value="week">Еженедельно</option>
                      <option value="month">Ежемесячно</option>
                      <option value="year">Ежегодно</option>
                    </select>
                  </label>
                  <label className="field">
                    Интервал
                    <input
                      name="every"
                      type="number"
                      min={1}
                      max={120}
                      required
                      readOnly={history}
                      defaultValue={integer(d.recurrence_every, 1)}
                    />
                  </label>
                </>
              ) : (
                <>
                  <label className="field">
                    Остаток долга, ₽
                    <input
                      name="opening"
                      inputMode="decimal"
                      required
                      readOnly={history}
                      defaultValue={amount(d.opening_minor)}
                    />
                  </label>
                  <label className="field">
                    Ежемесячный платёж, ₽
                    <input
                      name="payment"
                      inputMode="decimal"
                      required
                      readOnly={history}
                      defaultValue={amount(d.payment_minor)}
                    />
                  </label>
                  <label className="field">
                    Годовая ставка, %
                    <input
                      name="apr"
                      inputMode="decimal"
                      required
                      readOnly={history}
                      defaultValue={amount(d.apr_basis_points)}
                    />
                  </label>
                  <label className="field">
                    Срок, месяцев
                    <input
                      name="term"
                      type="number"
                      min={1}
                      max={1200}
                      required
                      readOnly={history}
                      defaultValue={integer(d.term_months, 12)}
                    />
                  </label>
                  <label className="field">
                    День платежа
                    <input
                      name="due"
                      type="number"
                      min={1}
                      max={31}
                      required
                      readOnly={history}
                      defaultValue={integer(d.due_day, 1)}
                    />
                  </label>
                </>
              )}
              <label className="field">
                Дата начала
                <input
                  name="starts"
                  type="date"
                  required
                  readOnly={history}
                  defaultValue={startDate}
                />
              </label>
              {history && <p className="small-hint">Условия оплаченных записей не меняются.</p>}
            </>
          )}
          {editor.operation === 'schedule' && (
            <>
              <p>График является справочным. История фактических платежей сохраняется.</p>
              <label className="field">
                CSV график
                <input name="schedule" type="file" accept=".csv,text/csv" />
              </label>
              <label>
                <input name="clear" type="checkbox" /> Очистить справочный график
              </label>
            </>
          )}
          {(editor.operation === 'archive' || editor.operation === 'restore') && (
            <p>
              {editor.operation === 'archive' ? 'Архивировать' : 'Восстановить'} «{str(d.title)}»?{' '}
              История платежей сохраняется.
            </p>
          )}
          {stale && <p role="alert">Данные изменились. Откройте редактор повторно.</p>}
          {error && <p role="alert">{error}</p>}
          <div className="setting-actions">
            <button
              type="button"
              className="button-secondary"
              disabled={busy}
              onClick={() => {
                submitted.current = null;
                setError('');
                setEditor(null);
              }}
            >
              Отмена
            </button>
            <button type="submit" className="button-primary" disabled={busy || stale || !writable}>
              {props.accountOnly ? 'Сохранить' : 'Сохранить в очередь'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
