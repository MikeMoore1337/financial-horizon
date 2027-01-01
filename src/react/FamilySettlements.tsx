import { Children } from 'react';
import { Icon } from './Calendar';
import { Comparisons } from './Visuals';
import { formatSummaryMinor as money } from './accounts-view-model';
import type { Entry, Report, LegacyReport } from './family-report';

const problems = {
  unassigned: 'Не указаны доли и плательщик',
  linked: 'Расход связан с платежом или распределением выплаты. Сначала проверьте связь.',
  payer: 'Плательщик не подтверждён',
  refund: 'Не удалось сверить возврат с покупкой',
  invalid: 'Не удалось подтвердить доли расхода',
};

const outcomes = {
  balanced: 'Компенсация не нужна',
  returned: 'После полного возврата разницы нет',
  empty: 'В этом месяце нет общих расходов',
  reversed: 'Все расходы отменены',
};

export function dayLabel(day: string) {
  return new Date(day + 'T12:00:00').toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
}

export function FamilySettlements({
  report,
  inspect,
}: {
  report: Report;
  inspect: (item: Entry) => void;
}) {
  const {
    settlement: { state, pairs },
    totals,
    items,
    writable,
  } = report;
  const labels = new Map(totals.map((t) => [t.id, t.name]));
  const issues = items.filter((t) => t.issue);
  const partial = state === 'incomplete';
  const refunds = items.some((t) => t.kind === 'refund' && !t.reversed && !t.issue);
  return (
    <section className="family-settlements" aria-label="Взаиморасчёты">
      <div className="family-heading">
        <h3>Взаиморасчёты</h3>
        {!writable && <span>Только чтение</span>}
        {!partial && totals.length > 0 && (
          <span className="family-complete">
            <Icon name="check" />
            Все расходы распределены
          </span>
        )}
      </div>
      {partial ? (
        <>
          <div className="family-warning">
            <b>
              {issues.every((t) => t.issue === 'payer')
                ? 'Уточните, кто оплатил расход'
                : 'Не все расходы распределены'}
            </b>
            <p>
              Проверьте записи, чтобы увидеть расчёт. Для общего счёта нужно подтвердить, кто
              платил.
            </p>
          </div>
          {issues.map((t) => {
            const canAllocate = writable && t.issue === 'unassigned';
            return (
              <div key={t.id} className="family-issue">
                <div>
                  <b>
                    {dayLabel(t.day)} · {t.note || (t.kind === 'refund' ? 'Возврат' : 'Расход')}
                  </b>
                  <p>{problems[t.issue!]}</p>
                </div>
                <b>{money(t.amount!)}</b>
                <button
                  type="button"
                  className={canAllocate ? 'fh-primary' : ''}
                  onClick={() => inspect(t)}
                >
                  {canAllocate ? 'Проверить расходы' : 'Показать в истории'} <Icon name="chevron" />
                </button>
              </div>
            );
          })}
          {report.pending > 0 && <p>Не распределено · {money(report.pending)}</p>}
        </>
      ) : state === 'ready' ? (
        <ul className="family-pairs">
          {pairs.map(({ payer, recipient, amount }) => (
            <li key={payer + ':' + recipient}>
              <span>
                <span className="visually-hidden">Плательщик </span>
                {labels.get(payer)}
                <span className="family-arrow" aria-hidden="true">
                  {' '}
                  →
                </span>
                <span className="visually-hidden"> Получатель </span>
                {labels.get(recipient)}
              </span>
              <strong>
                <span className="visually-hidden"> Сумма </span>
                {money(amount)}
              </strong>
            </li>
          ))}
        </ul>
      ) : (
        <div className="family-outcome">
          <b>{outcomes[state]}</b>
          {state === 'balanced' && <p>У каждого оплата совпадает с долей.</p>}
        </div>
      )}
      {refunds && (
        <p>
          {partial ? 'Подтверждённые возвраты' : 'Возвраты'} учтены в месяце зачисления по долям
          исходной покупки.
        </p>
      )}
      {items.some((t) => t.reversed && t.kind === 'expense') && state !== 'reversed' && (
        <p>Отменённые расходы исключены из расчёта.</p>
      )}
      <p>Расчёт по общим расходам. Деньги автоматически не переводятся.</p>
      {totals.length > 0 && (
        <details>
          <summary>{partial ? 'Подтверждённая часть расходов' : 'Как рассчитано'}</summary>
          <p>
            {partial
              ? 'Здесь только проверенные записи. Итог пока недоступен.'
              : 'Из оплаты вычитаем долю. Если оплата больше, участник получает разницу. Если меньше, он её компенсирует.'}
          </p>
          <h4>Вклад участников</h4>
          {totals.map((t) => {
            const diff = t.paid - t.part;
            return (
              <div key={t.id} className="family-contribution">
                <b>{t.name}</b>
                <Comparisons
                  rows={[
                    ['Оплачено', t.paid],
                    ['Доля', t.part],
                  ]}
                />
                {!partial && (
                  <div>
                    <span>
                      {diff > 0 ? 'К получению' : diff < 0 ? 'К компенсации' : 'Разницы нет'}
                    </span>
                    <strong>{money(Math.abs(diff))}</strong>
                  </div>
                )}
              </div>
            );
          })}
        </details>
      )}
    </section>
  );
}

export function LegacyContributions({ report }: { report: LegacyReport }) {
  return (
    <section className="family-settlements" aria-label="Вклад участников">
      <h3>Взаиморасчёты пока недоступны</h3>
      {!report.writable && <p>Только чтение</p>}
      <p>Не распределено · {money(report.pending)}</p>
      <h4>Вклад участников</h4>
      {Children.toArray(
        report.totals.map((t) => (
          <div className="family-contribution">
            <b>{t.name}</b>
            <Comparisons
              rows={[
                ['Оплачено', t.paid],
                ['Доля', t.part],
              ]}
            />
            <div>
              Разница <strong>{money(t.paid - t.part)}</strong>
            </div>
          </div>
        )),
      )}
    </section>
  );
}
