import './overview.css';
import { period } from '../domain/cashflow/planning';
import { Amount } from './Situation';
import { openSection } from './cashflow/intent';
import { metrics } from '../domain/metric-labels.mjs';
import { displayPrefs, DisplayOptions } from './DisplayOptions';
import { calculateGoal } from '../domain/goals/engine';

import { Fragment, useState, type ReactNode } from 'react';
import { EventRow, Icon, type CalendarEvent, type CalendarProps } from './Calendar';
import { ReserveHighlights } from './ReserveHighlights';
import type { ReservesServerView } from './reserves-finance-gateway';
import type { ForecastPreview } from './cashflow/forecast-preview';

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
  situation?: ReactNode;
  planFirst?: boolean;
  paidForMonth?: number;
  displayScope?: string;
  analyticsEnabled?: boolean;
  goalsEnabled?: boolean;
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
  cashflowEnabled?: boolean;
  forecastPreview?: ForecastPreview | null;
  verifiedActorUserId?: string | null;
  month?: string;
  planResult?: import('../domain/cashflow/types').CashflowResult;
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

export function ConfirmedBalances({
  view,
  rubles,
}: {
  view: Pick<ReservesServerView, 'accounts' | 'totalMinor' | 'reservedMinor' | 'availableMinor'>;
  rubles: OverviewProps['rubles'];
}) {
  const hasAccounts = view.accounts.some((account) => !account.archived);
  return (
    <section className="surface p1-confirmed-balances" aria-label="Средства сейчас">
      <div className="section-title" style={{ marginTop: 0 }}>
        <h2>Средства сейчас</h2>
        <button type="button" className="button-text" data-view="accounts-connected">
          Счета и операции <Icon name="chevron" />
        </button>
      </div>
      {hasAccounts ? (
        <>
          <div className="p1-balance-available">
            <div className="hero-label">{metrics.available}</div>
            <div className="p1-balance-amount">{rubles(view.availableMinor)}</div>
            <p className="small-hint">Остатки за вычетом резервов.</p>
          </div>
          <div className="kpi-grid">
            <div className="kpi">
              <div className="kpi-label">{metrics.balance}</div>
              <strong>{rubles(view.totalMinor)}</strong>
            </div>
            <div className="kpi">
              <div className="kpi-label">{metrics.reserved}</div>
              <strong>{rubles(view.reservedMinor)}</strong>
            </div>
          </div>
        </>
      ) : (
        <p>Пока нет действующих счетов. Добавьте счёт или импортируйте данные.</p>
      )}
    </section>
  );
}

function ForecastAvailability({
  preview,
  rubles,
  formatDate,
}: {
  preview: ForecastPreview | null;
  rubles: OverviewProps['rubles'];
  formatDate: OverviewProps['formatDate'];
}) {
  return (
    <section className="surface p1-forecast-summary" aria-label="Прогноз">
      <div className="section-title" style={{ marginTop: 0 }}>
        <h2>Прогноз</h2>
        <button type="button" className="button-text" data-view="cashflow">
          Открыть прогноз <Icon name="chevron" />
        </button>
      </div>
      {preview ? (
        <>
          <p className="small-hint">
            {metrics.closing} на {formatDate(preview.endDate)}
          </p>
          <div className="kpi-num">{rubles(preview.closingAvailableMinor)}</div>
          <p className="small-hint">Минимум за месяц: {rubles(preview.minimumAvailableMinor)}</p>
          {preview.firstGap ? (
            <p className="neg">
              Кассовый разрыв {formatDate(preview.firstGap.date)}:{' '}
              {rubles(preview.firstGap.shortfallCents)}
            </p>
          ) : (
            <p className="small-hint">Кассовый разрыв не прогнозируется.</p>
          )}
          {preview.warning && (
            <p className="neg">
              {preview.warning.name} · риск с {formatDate(preview.warning.date)} · до конца периода
              не хватает {rubles(preview.warning.amount)}
            </p>
          )}
          {preview.spending && (
            <details open>
              <summary>Можно потратить до дохода</summary>
              <strong className={preview.spending.margin < 0 ? 'neg' : 'kpi-num'}>
                {preview.spending.margin < 0 ? 'Не хватает ' : ''}
                {rubles(Math.abs(preview.spending.margin))}
              </strong>
              <p>
                {rubles(preview.spending.daily)} в день · {preview.spending.days} дн. до{' '}
                {formatDate(preview.spending.next)}
              </p>
              <p className="small-hint">
                Минимум {rubles(preview.spending.minimum)} · страховой остаток{' '}
                {rubles(preview.spending.floor)}
              </p>
              <button
                type="button"
                className="button-text"
                data-view="cashflow"
                onClick={() => openSection('buy')}
              >
                Проверить покупку
              </button>
            </details>
          )}
          {preview.loanEstimated && (
            <p className="small-hint">Кредитный календарь ориентировочный.</p>
          )}
        </>
      ) : (
        <p className="small-hint">
          Прогноз пока недоступен. Подтвердите начальные остатки в разделе прогноза.
        </p>
      )}
    </section>
  );
}

export function Overview({
  situation,
  planFirst = false,
  month,
  planResult,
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
  cashflowEnabled = false,
  forecastPreview = null,
  verifiedActorUserId = null,
  serverView = false,
  serverReserveView,
  accountLinked = false,
  spaceName,
  spaceReadOnly = false,
  paidForMonth,
  displayScope = '',
  goalsEnabled = false,
}: OverviewProps) {
  const [choice, setChoice] = useState<{
    scope: string;
    value: import('./DisplayOptions').Layout;
  }>();
  const layout = serverView && choice?.scope === displayScope ? choice?.value : undefined;
  const { hidden: prior, setup } = displayPrefs(serverView ? displayScope : '');
  const hidden = layout?.hidden ?? prior;
  const options =
    serverView && displayScope ? (
      <DisplayOptions
        key={displayScope}
        scope={displayScope}
        writable={false}
        onUpdate={(value) => setChoice({ scope: displayScope, value })}
      />
    ) : null;
  const showForecast =
    cashflowEnabled && (!hidden.includes('forecast') || !!forecastPreview?.firstGap);
  const goals =
    goalsEnabled && !hidden.includes('goals')
      ? (serverReserveView?.goals?.flatMap((g) => {
          try {
            const item = calculateGoal(g.record, currentDate);
            return item.status === 'active' ? [item] : [];
          } catch {
            return [];
          }
        }) ?? [])
      : [];
  const overdue = serverView
    ? upcoming.filter((event) => event.date < currentDate && event.plannedCents > event.paidCents)
    : [];
  const goalSummary = !!goals.length && (
    <section className="surface">
      <h2>Финансовые цели</h2>
      {goals.slice(0, 3).map((g) => (
        <p key={g.id}>
          {g.title} · {rubles(g.savedCents)} из {rubles(g.targetCents)}
        </p>
      ))}
      <button className="button-text" data-view="goals">
        Все цели
      </button>
    </section>
  );
  if (!hasData) {
    return (
      <>
        {situation}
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
        <div className="overview-empty-panels">
          {serverView && serverReserveView && (
            <ConfirmedBalances view={serverReserveView} rubles={rubles} />
          )}
          {serverView && showForecast && (
            <ForecastAvailability
              preview={forecastPreview}
              rubles={rubles}
              formatDate={formatDate}
            />
          )}
          {serverView &&
            accountLinked &&
            !spaceReadOnly &&
            setup === 'start' &&
            serverReserveView?.accounts.length === 0 && (
              <section className="surface p3-panel">
                <h2>С чего начнём?</h2>
                <button className="button-primary" data-action="map-excel">
                  Импортировать XLSX
                </button>
                <button className="button-secondary" data-action="p5-setup">
                  Настроить вручную
                </button>
                <p>Можно вернуться позже в раздел «Счета».</p>
              </section>
            )}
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
                  : 'Создайте обязательство или выберите таблицу в настройках.'}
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
        </div>
        {goalSummary}
        {options}
        {financeEnabled && verifiedActorUserId ? (
          <ReserveHighlights
            compact={hidden.includes('reserves')}
            verifiedActorUserId={verifiedActorUserId}
            currentDate={currentDate}
            providedView={serverReserveView}
          />
        ) : null}
      </>
    );
  }
  const start = (month ?? currentDate.slice(0, 7)) + '-01';
  const end = new Date(Date.UTC(+start.slice(0, 4), +start.slice(5, 7), 0))
    .toISOString()
    .slice(0, 10);
  const span = planResult ? period(planResult, start, end, 0) : null;
  const first = planResult?.days.find((d) => d.date === start);
  const held = first
    ? first.expectedReservedCents - first.actualReserveDeltaCents - first.projectedReserveDeltaCents
    : 0;
  const setupShown =
    !!situation && cashflowEnabled && !serverReserveView?.accounts.some((a) => !a.archived);
  const planSummary = (
    <div className="plan-totals">
      <div className={serverView ? 'surface p1-plan-summary' : 'surface hero-money'}>
        <div className="hero-label">Плановый остаток после обязательств</div>
        {serverView ? (
          <Amount label={monthTitle} value={rubles(totals.netPlanCents)} target="obligations">
            <p>Доходы +{rubles(totals.incomeCents)}</p>
            <p>Обязательства −{rubles(totals.expenseCents)}</p>
          </Amount>
        ) : (
          <div className="hero-amount">{rubles(totals.netPlanCents)}</div>
        )}
        <div className="hero-foot">
          Доходы за месяц минус обязательные платежи. Это не остаток на банковском счёте.
        </div>
      </div>
      <div className="kpi-grid">
        <div className="surface kpi">
          <div className="kpi-label">Плановые доходы</div>
          <div className="kpi-num pos">{rubles(totals.incomeCents)}</div>
          <div className="small-hint">
            Получено: <span>{rubles(totals.incomePaidCents)}</span>
          </div>
        </div>
        <div className="surface kpi">
          <div className="kpi-label">{serverView ? 'Запланировано к оплате' : 'Обязательства'}</div>
          <div className="kpi-num">{rubles(totals.expenseCents)}</div>
          <div className="small-hint">
            {serverView && accountLinked ? 'Платежи по дате оплаты' : 'Оплачено'}:{' '}
            <span>{rubles(totals.expensePaidCents)}</span>
          </div>
        </div>
      </div>
    </div>
  );
  const monthBlock = (
    <Fragment key="month">
      <PageHeader
        title="Обзор месяца"
        spaceName={spaceName}
        currentDate={currentDate}
        formatDate={formatDate}
        subtitle={monthTitle + ' · план и факт'}
      >
        <button className="button-secondary" data-action="prev-month" aria-label="Предыдущий месяц">
          <Icon name="chevron" />
        </button>
        <button className="button-secondary" data-action="next-month" aria-label="Следующий месяц">
          <Icon name="chevron" />
        </button>
      </PageHeader>
      {serverView ? (
        <section aria-labelledby="month-plan-title">
          <div className="section-title" style={{ marginTop: 0 }}>
            <h2 id="month-plan-title">План месяца и доходы</h2>
          </div>
          {planSummary}
          {!span && cashflowEnabled && (
            <p className="small-hint">
              Нет полного прогноза на {monthTitle.replace(/\.$/, '')}. Проверьте период и начальные
              остатки.
            </p>
          )}
          {span && (
            <Amount label={'Будет доступно · ' + formatDate(end)} value={rubles(span.available)}>
              <p>
                На начало · {formatDate(start)} · {rubles(span.opening - held)}
              </p>
              <p>Поступления +{rubles(span.income + span.expected)}</p>
              <p>Расходы {rubles(-span.spent - span.planned)}</p>
              <p>Корректировки {rubles(span.adjustment)}</p>
              <p>Изменение резервов {rubles(held - span.reserved)}</p>
            </Amount>
          )}
        </section>
      ) : (
        planSummary
      )}
    </Fragment>
  );
  // Keep the DOM and keyboard order in sync without resetting open disclosures on resize.
  const fundsBlock = <Fragment key="funds">{situation}</Fragment>;
  return (
    <>
      {planFirst ? [monthBlock, fundsBlock] : [fundsBlock, monthBlock]}
      <div className={serverView ? 'overview-grid account-overview' : 'overview-grid'}>
        <div className="overview-column">
          {serverView && serverReserveView && !setupShown && (
            <ConfirmedBalances view={serverReserveView} rubles={rubles} />
          )}
          {payPeriods.length > 0 && (
            <section className="surface period-budget" aria-label="Бюджет по поступлениям">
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
        </div>
        <div className={serverView ? 'overview-column surface month-payments' : 'overview-column'}>
          <div className="section-title" style={{ marginTop: 0 }}>
            <h2>{serverView ? 'Ближайшие платежи' : 'Ближайшие события'}</h2>
            <button className="button-text" data-view="calendar">
              Календарь <Icon name="chevron" />
            </button>
          </div>
          <div className={serverView ? 'plain-list' : 'surface plain-list'}>
            {serverView ? (
              <>
                <div className="payment-totals">
                  <div className="allocation-label">
                    <span>Запланировано</span>
                    <strong>{rubles(totals.expenseCents)}</strong>
                  </div>
                  <div className="allocation-label">
                    <span>Оплачено</span>
                    <strong>
                      {paidForMonth === undefined ? 'Нет данных' : rubles(paidForMonth)}
                    </strong>
                  </div>
                  <div className="allocation-label remaining">
                    <span>Осталось оплатить</span>
                    <strong>
                      {rubles(
                        upcoming.reduce(
                          (total, event) =>
                            total + Math.max(0, event.plannedCents - event.paidCents),
                          0,
                        ),
                      )}
                    </strong>
                  </div>
                </div>
                {overdue.length > 0 && (
                  <div className="p1-urgent" role="status">
                    <span className="neg">
                      Просрочено:{' '}
                      {rubles(
                        overdue.reduce(
                          (sum, event) => sum + event.plannedCents - event.paidCents,
                          0,
                        ),
                      )}
                    </span>
                    <button
                      type="button"
                      className="button-text"
                      data-action="open-server-payments"
                    >
                      Оплаты <Icon name="chevron" />
                    </button>
                  </div>
                )}
                {upcoming.length ? (
                  upcoming.slice(0, 4).map((event) => (
                    <div
                      className="list-row"
                      key={event.source + '-' + event.id + '-' + event.date}
                    >
                      <div className="list-row-main">
                        <strong>{event.title}</strong>
                        <small>
                          {event.date < currentDate
                            ? 'Просрочено'
                            : event.date === currentDate
                              ? 'Сегодня'
                              : 'Скоро'}{' '}
                          · {formatDate(event.date)}
                        </small>
                      </div>
                      <div className="list-row-right">
                        <strong>{rubles(event.plannedCents - event.paidCents)}</strong>
                      </div>
                    </div>
                  ))
                ) : (
                  <p className="small-hint">Неоплаченных платежей нет.</p>
                )}
                <button className="button-text" data-action="open-server-payments">
                  Все платежи <Icon name="chevron" />
                </button>
              </>
            ) : upcoming.length ? (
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
        </div>
      </div>
      {options}
      <div className={serverView ? 'p2-ordered overview-extras' : 'p2-ordered'}>
        {(
          layout?.order ?? (['goals', 'forecast', 'distribution', 'loans', 'reserves'] as const)
        ).map((k) => {
          const content = {
            goals: goalSummary,
            distribution: !hidden.includes('distribution') && (
              <section className="surface">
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
                <div>
                  {categories.length ? (
                    categories.map((category) => (
                      <div className="allocation-row" key={category.name}>
                        <div className="allocation-label">
                          <span>{category.name}</span>
                          <strong>{rubles(category.amountCents)}</strong>
                        </div>
                        <div className="progress-track">
                          <div
                            className="progress-fill"
                            style={{ width: category.percent + '%' }}
                          />
                        </div>
                      </div>
                    ))
                  ) : (
                    <p className="small-hint">Добавьте расходы для построения распределения.</p>
                  )}
                </div>
              </section>
            ),
            forecast: serverView && showForecast && (
              <ForecastAvailability
                preview={forecastPreview}
                rubles={rubles}
                formatDate={formatDate}
              />
            ),
            loans: !hidden.includes('loans') && (!serverView || loan || !spaceReadOnly) && (
              <section className="surface">
                <div className="section-title">
                  <h2>{loan ? 'Кредитный горизонт' : 'Кредиты'}</h2>
                  <button className="button-text" data-view="loans">
                    Подробнее <Icon name="chevron" />
                  </button>
                </div>
                <div className="loan-spotlight">
                  {loan ? (
                    <>
                      <div className="small-hint">Остаток долга · {loan.title}</div>
                      <div className="loan-balance">{rubles(loan.outstandingCents)}</div>
                      <div className="progress-track">
                        <div className="progress-fill" style={{ width: loan.percent + '%' }} />
                      </div>
                      <p className="small-hint" style={{ margin: '10px 0' }}>
                        Ориентировочный срок:{' '}
                        {loan.months === null ? 'не рассчитывается' : loan.months + ' мес.'}.
                        Платёж: {rubles(loan.monthlyCents)}
                      </p>
                      {!spaceReadOnly && (
                        <button className="button-primary" data-action="pay" data-id={loan.id}>
                          <Icon name="plus" /> Внести платёж
                        </button>
                      )}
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
              </section>
            ),
            reserves:
              financeEnabled && verifiedActorUserId ? (
                <ReserveHighlights
                  compact={hidden.includes('reserves')}
                  verifiedActorUserId={verifiedActorUserId}
                  currentDate={currentDate}
                  providedView={serverReserveView}
                />
              ) : null,
          }[k];
          return content ? <div key={k}>{content}</div> : null;
        })}
      </div>
    </>
  );
}
