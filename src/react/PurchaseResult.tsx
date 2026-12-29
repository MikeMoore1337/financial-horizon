import { useSyncExternalStore, type ReactNode } from 'react';
import type { purchaseDecision } from '../domain/cashflow/planning';
import { formatSummaryMinor as money } from './accounts-view-model';

function subscribe(notify: () => void) {
  const observer = new MutationObserver(notify);
  observer.observe(document.body, { attributes: true, attributeFilter: ['data-private-money'] });
  return () => observer.disconnect();
}

// The general mask covers formatted money, but numeric input values have no currency suffix.
export function PurchasePrivacy({ children }: { children: ReactNode }) {
  const hidden = useSyncExternalStore(
    subscribe,
    () => document.body.dataset.privateMoney === 'true',
  );
  return hidden ? <p>Сначала покажите суммы.</p> : children;
}

const day = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC' });
function label(date: string) {
  return day.format(new Date(date + 'T00:00:00Z'));
}

export function PurchaseResult({
  decision: d,
  wallet,
  noIncome,
  belowTarget,
}: {
  decision: ReturnType<typeof purchaseDecision>;
  wallet?: string;
  noIncome: boolean;
  belowTarget?: boolean;
}) {
  const account =
    d.account &&
    `${label(d.account.date)} на счёте «${wallet}» не хватит ${money(d.account.shortfall)}`;
  const floor =
    d.cushion &&
    `${label(d.cushion.date)} до страхового остатка не хватит ${money(d.cushion.shortfall)}`;
  return (
    <>
      <h3>
        {d.kind === 'account'
          ? account
          : d.kind === 'floor'
            ? floor
            : d.kind === 'ok'
              ? belowTarget
                ? 'Ниже выбранного лимита'
                : 'По выбранным данным хватает'
              : `${label(d.date)} не хватит ${money(d.shortfall)}`}
      </h3>
      {d.kind === 'existing' && <p>Дефицит был и без покупки.</p>}
      {d.kind === 'new' && <p>Покупка создаст дефицит.</p>}
      {d.kind === 'worsened' && <p>Покупка увеличит дефицит на {money(d.increase)}.</p>}
      {account && d.kind !== 'account' && <p>{account}.</p>}
      {floor && d.kind !== 'floor' && <p>{floor}.</p>}
      {noIncome && <p>Для дневного лимита нужна следующая дата дохода.</p>}
      {d.conditional && <p>Только после зачисления дохода в выбранный день.</p>}
      {d.projected && <p>Расчёт учитывает ожидаемые поступления.</p>}
    </>
  );
}
