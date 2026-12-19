import type { ReactNode } from 'react';
import { EventRow, Icon, type CalendarEvent, type CalendarProps } from './Calendar';
import { ReserveHighlights } from './ReserveHighlights';
import type { ReservesServerView } from './reserves-finance-gateway';

export interface OverviewTotals {
  netPlanCents: number;
  incomeCents: number;
  incomePaidCents: number;
  expenseCents: number;
  expensePaidCents: number;
}
export interface OverviewCategory {
  name: string;
  amountCents: number;
  percent: number;
}
export interface OverviewLoan {
  id: string;
  title: string;
  outstandingCents: number;
  monthlyCents: number;
  months: number | null;
  percent: number;
}
export interface OverviewProps {
  currentDate: string;
  monthTitle: string;
  hasData: boolean;
  totals: OverviewTotals;
  payPeriods?: readonly {
    name: string;
    incomeCents: number;
    expenseCents: number;
    netCents: number;
  }[];
  categories: readonly OverviewCategory[];
  upcoming: readonly CalendarEvent[];
  loan: OverviewLoan | null;
  rubles: CalendarProps['rubles'];
  formatDate: CalendarProps['formatDate'];
  financeEnabled?: boolean;
  verifiedActorUserId?: string | null;
  month?: string;
  serverView?: boolean;
  serverReserveView?: ReservesServerView;
  accountLinked?: boolean;
  spaceName?: string;
  spaceReadOnly?: boolean;
  connectionAvailable?: boolean;
  onSourceChange?: (source: 'server' | 'local') => void;
}

function PageHeader({
  title,
  subtitle,
  currentDate,
  formatDate,
  children,
  spaceName,
}: {
  title: string;
  subtitle: string;
  currentDate: string;
  formatDate: OverviewProps['formatDate'];
  children?: ReactNode;
  spaceName?: string;
}) {
  return (
    <header className="page-header">
      <div>
        <div className="eyebrow">
          {formatDate(currentDate)} · {spaceName ?? 'Личные финансы'}
        </div>
        <h1>{title}</h1>
        <p className="subtitle">{subtitle}</p>
      </div>
      <div className="header-tools">{children}</div>
    </header>
  );
}

export function Overview({
  currentDate,
  monthTitle,
  hasData,
  totals,
  payPeriods = [],
  categories,
  upcoming,
  loan,
  rubles,
  formatDate,
  financeEnabled = false,
  verifiedActorUserId = null,
  serverView = false,
  serverReserveView,
  accountLinked = false,
  spaceName,
  spaceReadOnly = false,
}: OverviewProps) {
  if (!hasData) {
    return (
      <>
        <PageHeader
          title="Обзор месяца"
          spaceName={spaceName}
          currentDate={currentDate}
          formatDate={formatDate}
          subtitle={
            serverView
              ? spaceName
                ? 'Обязательства и оплаты в выбранном бюджете.'
                : 'Обязательства и оплаты в аккаунте.'
              : 'Начните без регистрации. Все записи сохранятся только в этом браузере.'
          }
        />
        <div className="surface empty-panel">
          <Icon name="lock" />
          <h3>
            {serverView
              ? spaceName
                ? 'В семейном бюджете пока нет обязательств'
                : 'В аккаунте пока нет обязательств'
              : 'Ваша бухгалтерия пока пуста'}
          </h3>
          {serverView ? (
            <p>
              {spaceName
                ? spaceReadOnly
                  ? 'Записи могут добавлять владелец и редакторы.'
                  : 'Создайте обязательство в этом бюджете.'
                : 'Создайте обязательство или перенесите проверенную локальную копию через настройки.'}
            </p>
          ) : (
            <p>
              Добавьте поступления, обязательные платежи и ипотеку. Можно сначала включить
              вымышленные данные, чтобы посмотреть приложение.
            </p>
          )}
          {serverView ? (
            <button className="button-primary" data-action="open-server-payments">
              Открыть центр оплат
            </button>
          ) : (
            <div className="setting-actions" style={{ justifyContent: 'center' }}>
              <button className="button-primary" data-action="new-entry" data-kind="income">
                Добавить доход
              </button>
              <button className="button-secondary" data-action="new-loan">
                Добавить кредит
              </button>
              <button className="button-secondary" data-action="sample">
                Показать пример
              </button>
            </div>
          )}
        </div>
        {financeEnabled && verifiedActorUserId ? (
          <ReserveHighlights
            verifiedActorUserId={verifiedActorUserId}
            currentDate={currentDate}
            providedView={serverReserveView}
          />
        ) : null}
      </>
    );
  }
  return (
    <>
      <PageHeader
        title="Обзор месяца"
        spaceName={spaceName}
        currentDate={currentDate}
        formatDate={formatDate}
        subtitle={monthTitle + ' · план и фактически внесённые суммы'}
      >
        <button className="button-secondary" data-action="prev-month" aria-label="Предыдущий месяц">
          <Icon name="chevron" />
        </button>
        <button className="button-secondary" data-action="next-month" aria-label="Следующий месяц">
          <Icon name="chevron" />
        </button>
      </PageHeader>
      <div className="overview-grid">
        <div className="overview-column">
          <div className="surface hero-money">
            <div className="hero-label">Плановый остаток после обязательств</div>
            <div className="hero-amount">{rubles(totals.netPlanCents)}</div>
            <div className="hero-foot">
              Доходы за месяц минус обязательные платежи. Это не остаток на банковском счёте.
            </div>
          </div>
          <div className="kpi-grid">
            <div className="surface kpi">
              <div className="kpi-label">Плановые доходы</div>
              <div className="kpi-num pos">{rubles(totals.incomeCents)}</div>
              <div className="small-hint">Получено: {rubles(totals.incomePaidCents)}</div>
            </div>
            <div className="surface kpi">
              <div className="kpi-label">Обязательства</div>
              <div className="kpi-num">{rubles(totals.expenseCents)}</div>
              <div className="small-hint">Оплачено: {rubles(totals.expensePaidCents)}</div>
            </div>
          </div>
          {payPeriods.length > 0 && (
            <section className="surface" aria-label="Бюджет по поступлениям">
              <h2>Бюджет по поступлениям</h2>
              {payPeriods.map((period) => (
                <div className="allocation-row" key={period.name}>
                  <div className="allocation-label">
                    <span>{period.name}</span>
                    <strong>{rubles(period.netCents)}</strong>
                  </div>
                  <p className="small-hint">
                    Доходы: {rubles(period.incomeCents)} · План: {rubles(period.expenseCents)}
                  </p>
                </div>
              ))}
              <p className="small-hint">
                Распределение исходных обязательств, не остаток счёта. Резервы показаны отдельно.
              </p>
            </section>
          )}
          <div className="section-title">
            <h2>Распределение платежей</h2>
            <button
              className="button-text"
              data-view={serverView ? undefined : 'obligations'}
              data-action={serverView ? 'open-server-payments' : undefined}
            >
              Все записи <Icon name="chevron" />
            </button>
          </div>
          <div className="surface">
            {categories.length ? (
              categories.map((category) => (
                <div className="allocation-row" key={category.name}>
                  <div className="allocation-label">
                    <span>{category.name}</span>
                    <strong>{rubles(category.amountCents)}</strong>
                  </div>
                  <div className="progress-track">
                    <div className="progress-fill" style={{ width: category.percent + '%' }} />
                  </div>
                </div>
              ))
            ) : (
              <p className="small-hint">Добавьте расходы для построения распределения.</p>
            )}
          </div>
        </div>
        <div className="overview-column">
          <div className="section-title" style={{ marginTop: 0 }}>
            <h2>Ближайшие события</h2>
            <button className="button-text" data-view="calendar">
              Календарь <Icon name="chevron" />
            </button>
          </div>
          <div className="surface plain-list">
            {upcoming.length ? (
              upcoming.map((event, index) => (
                <EventRow
                  key={event.source + '-' + event.id + '-' + index}
                  event={event}
                  rubles={rubles}
                  formatDate={formatDate}
                  serverView={serverView}
                />
              ))
            ) : (
              <div className="empty-mini">В этом месяце больше нет запланированных событий.</div>
            )}
          </div>
          <div className="section-title">
            <h2>{loan ? 'Кредитный горизонт' : 'Кредиты'}</h2>
            <button className="button-text" data-view="loans">
              Подробнее <Icon name="chevron" />
            </button>
          </div>
          <div className="surface loan-spotlight">
            {loan ? (
              <>
                <div className="small-hint">Осталось выплатить · {loan.title}</div>
                <div className="loan-balance">{rubles(loan.outstandingCents)}</div>
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: loan.percent + '%' }} />
                </div>
                <p className="small-hint" style={{ margin: '10px 0' }}>
                  Ориентировочный срок:{' '}
                  {loan.months === null ? 'не рассчитывается' : loan.months + ' мес.'}. Платёж:{' '}
                  {rubles(loan.monthlyCents)}
                </p>
                <button className="button-primary" data-action="pay" data-id={loan.id}>
                  <Icon name="plus" /> Внести платёж
                </button>
              </>
            ) : (
              <>
                <p className="small-hint">
                  {serverView && !accountLinked
                    ? 'Кредиты доступны в локальном разделе.'
                    : 'Нет кредитов с доступным расчётом.'}
                </p>
                {(!serverView || accountLinked) && (
                  <button className="button-primary" data-action="new-loan">
                    Добавить кредит
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
      {financeEnabled && verifiedActorUserId ? (
        <ReserveHighlights
          verifiedActorUserId={verifiedActorUserId}
          currentDate={currentDate}
          providedView={serverReserveView}
        />
      ) : null}
    </>
  );
}
