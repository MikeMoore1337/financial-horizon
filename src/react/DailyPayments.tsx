import { useMemo, useState } from 'react';
import { getReminderMonthEvents } from '../../finance.js';
import { readServerBudgetLoanInputs } from '../domain/budgets/server-loan-plan.mjs';
import { projectServerPaymentPlanner } from './reserves-finance-gateway';
import { formatRubMinor } from './accounts-view-model';
import type { SyncState } from './OfflineSyncAccounts';
type Event = {
  id: string;
  title: string;
  date: string;
  plannedCents: number;
  paidCents: number;
  source: string;
};
export function DailyPayments({
  entities,
  today,
  disabled,
  canPlan,
  pay,
}: {
  entities: SyncState['cloud']['entities'];
  today: string;
  disabled: boolean;
  canPlan: boolean;
  pay: (id: string, date: string, amount: string) => void;
}) {
  const [repeat, toggle] = useState(false);
  const result = useMemo(() => {
    try {
      const planner = projectServerPaymentPlanner(entities),
        loans = readServerBudgetLoanInputs(entities);
      const events: Event[] = getReminderMonthEvents(
        { ...planner, ...loans },
        today.slice(0, 7),
        true,
      );
      return {
        missing: loans.missing,
        events: events.filter((e) => e.plannedCents > e.paidCents),
        entries: planner.entries.filter((e) => !e.deletedAt && e.recurrence !== 'once'),
      };
    } catch {
      return null;
    }
  }, [entities, today]);
  return (
    <section className="daily surface" aria-label="Платежи">
      <div className="setting-actions">
        <button className="button-secondary" aria-pressed={!repeat} onClick={() => toggle(false)}>
          К оплате
        </button>
        <button className="button-secondary" data-view="calendar">
          Календарь
        </button>
        <button className="button-secondary" aria-pressed={repeat} onClick={() => toggle(true)}>
          Регулярные
        </button>
      </div>
      {!result ? (
        <p role="alert">Не удалось сверить график. Обновите данные.</p>
      ) : repeat ? (
        <>
          <h3>Регулярные поступления и расходы</h3>
          {!result.entries.length && <p>Регулярных записей пока нет.</p>}
          {result.entries.map((e) => (
            <div key={e.id} className="daily-row">
              <span>
                {e.title}
                <small>
                  {e.kind === 'income' ? 'Доход' : 'Расход'} ·{' '}
                  {e.recurrence === 'monthly' ? 'Месяцы' : 'Годы'} · шаг {e.recurrenceEvery}
                </small>
              </span>
              <strong>{formatRubMinor(e.amountCents)}</strong>
              {canPlan && <a href={'#plan-' + e.id}>К записи</a>}
            </div>
          ))}
        </>
      ) : (
        <>
          <h3>Ближайшие платежи</h3>
          <p>До конца следующего месяца</p>
          {result.missing && <p>По части кредитов нет полного графика.</p>}
          {!result.missing && !result.events.length && (
            <p>В этом периоде нет неоплаченных платежей.</p>
          )}
          {!!result.events.length && (
            <div className="payment-head" aria-hidden="true">
              <span>Платёж</span>
              <span>Срок</span>
              <span>Статус</span>
              <span>К оплате</span>
            </div>
          )}
          {result.events.map((e) => (
            <div className="daily-row payment-line" key={e.source + e.id + e.date}>
              <span>
                {e.title}
                {e.paidCents > 0 && <small>Внесено {formatRubMinor(e.paidCents)}</small>}
              </span>
              <time dateTime={e.date}>{e.date.split('-').reverse().join('.')}</time>
              <span className={e.date < today ? 'neg' : 'muted'}>
                {e.date < today ? 'Просрочено' : e.date === today ? 'Сегодня' : 'Скоро'}
              </span>
              <strong>{formatRubMinor(e.plannedCents - e.paidCents)}</strong>
              {e.source === 'loan' ? (
                <button className="button-secondary" data-view="loans">
                  К кредитам
                </button>
              ) : (
                !disabled && (
                  <button
                    className="button-secondary"
                    onClick={() =>
                      pay(e.id, e.date, ((e.plannedCents - e.paidCents) / 100).toFixed(2))
                    }
                  >
                    Внести оплату
                  </button>
                )
              )}
            </div>
          ))}
        </>
      )}
    </section>
  );
}
