import { createPortal } from 'react-dom';
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from './Calendar';

export type FinanceView =
  | 'overview'
  | 'calendar'
  | 'obligations'
  | 'loans'
  | 'settings'
  | 'budgets'
  | 'goals'
  | 'cashflow'
  | 'analytics'
  | 'accounts-connected'
  | 'bank-import';
export type NavigationVariant = 'sidebar' | 'bottom';
type NavigationItem = {
  view: FinanceView;
  title: string;
  shortTitle: string;
  icon: string;
};

const items: readonly NavigationItem[] = [
  { view: 'overview', title: 'Обзор', shortTitle: 'Обзор', icon: 'nav-overview' },
  { view: 'calendar', title: 'Календарь', shortTitle: 'Календарь', icon: 'calendar' },
  { view: 'cashflow', title: 'Прогноз', shortTitle: 'Прогноз', icon: 'nav-forecast' },
  { view: 'analytics', title: 'Аналитика', shortTitle: 'Аналитика', icon: 'nav-analytics' },
  {
    view: 'obligations',
    title: 'Обязательства',
    shortTitle: 'Обязательства',
    icon: 'nav-obligations',
  },
  { view: 'budgets', title: 'Бюджеты', shortTitle: 'Бюджеты', icon: 'nav-budgets' },
  { view: 'goals', title: 'Финансовые цели', shortTitle: 'Цели', icon: 'goal' },
  { view: 'loans', title: 'Кредиты', shortTitle: 'Кредиты', icon: 'nav-loans' },
  { view: 'settings', title: 'Настройки', shortTitle: 'Настройки', icon: 'settings' },
];

export interface AccountNavigationOptions {
  journal?: boolean;
  accountsEnabled?: boolean;
  bankImportEnabled?: boolean;
  excelImportEnabled?: boolean;
  reservesEnabled?: boolean;
  budgetsEnabled?: boolean;
  goalsEnabled?: boolean;
  cashflowEnabled?: boolean;
  analyticsEnabled?: boolean;
}

type Destination = {
  label: string;
  shortLabel?: string;
  view?: FinanceView;
  action?: string;
  enabled: boolean;
};

function AccountNavigation({
  view,
  variant,
  options,
}: {
  view: FinanceView;
  variant: NavigationVariant;
  options: AccountNavigationOptions;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const mobile = variant === 'bottom';
  const id = useId();
  const more = useRef<HTMLButtonElement>(null);
  const links = useRef<HTMLDivElement>(null);
  const target = document.getElementById('section-links');
  const groups: {
    id: string;
    label: string;
    icon: string;
    direct?: FinanceView;
    action?: string;
    children: Destination[];
  }[] = [
    { id: 'overview', label: 'Главная', icon: 'vf-home', direct: 'overview', children: [] },
    {
      id: 'accounts',
      label: 'Операции',
      icon: 'vf-journal',
      action: 'show-journal',
      children: [
        {
          label: 'Импорт банковской выписки',
          view: 'bank-import',
          enabled: !!options.bankImportEnabled,
        },
      ],
    },
    {
      id: 'planning',
      label: mobile ? 'Планы' : 'Планирование',
      icon: 'calendar',
      direct: 'obligations',
      children: [
        {
          label: 'Календарь всех событий',
          shortLabel: 'Календарь',
          view: 'calendar',
          enabled: true,
        },
        { label: 'Бюджеты', view: 'budgets', enabled: !!options.budgetsEnabled },
        {
          label: 'Финансовые цели',
          shortLabel: 'Цели',
          view: 'goals',
          enabled: !!options.goalsEnabled,
        },
        { label: 'Кредиты', view: 'loans', enabled: true },
        {
          label: 'Накопления и резервы',
          shortLabel: 'Резервы',
          action: 'open-reserves',
          enabled: !!options.reservesEnabled,
        },
      ],
    },
    {
      id: 'analytics',
      label: 'Аналитика',
      icon: 'vf-chart',
      direct: 'analytics',
      children: [
        { label: 'Прогноз и сценарии', view: 'cashflow', enabled: !!options.cashflowEnabled },
      ],
    },
    {
      id: 'more',
      label: 'Ещё',
      icon: 'vf-more',
      children: [
        {
          label: 'Счета и кошельки',
          view: 'accounts-connected',
          enabled: !!options.accountsEnabled,
        },
        { label: 'Импорт из Excel', action: 'excel-import', enabled: !!options.excelImportEnabled },
        {
          label: 'Импорт банковской выписки',
          view: 'bank-import',
          enabled: !!options.bankImportEnabled,
        },
        { label: 'Настройки', view: 'settings', enabled: true },
      ],
    },
  ];
  const current =
    view === 'accounts-connected' && options.journal
      ? 'accounts'
      : groups.find((g) => g.direct === view || g.children.some((c) => c.view === view))?.id;
  useEffect(() => setOpen(null), [view, current]);
  useEffect(() => {
    if (open !== 'more' || !mobile) return;
    window.scrollTo(0, 0);
    links.current?.focus({ preventScroll: true });
    const query = window.matchMedia?.('(max-width:900px)');
    const collapse = () => {
      if (!query?.matches) setOpen(null);
    };
    query?.addEventListener('change', collapse);
    return () => {
      query?.removeEventListener('change', collapse);
    };
  }, [open, mobile]);
  function close() {
    setOpen(current === 'more' ? 'closed' : null);
    more.current?.focus();
  }
  return (
    <>
      {groups.map((g) => {
        const active = open === 'more' ? g.id === 'more' : g.id === current;
        const extra = g.id === 'more';
        const destinations = g.children.filter((c) => c.enabled);
        const expanded =
          destinations.length > 0 && (open === null ? active && !(mobile && extra) : open === g.id);
        const renderDestination = (c: Destination) => (
          <button
            key={c.label}
            type="button"
            className="nav-item"
            aria-label={mobile && c.shortLabel ? c.label : undefined}
            data-view={c.view}
            data-action={c.enabled ? c.action : undefined}
            disabled={!c.enabled}
            aria-current={active && c.view === view ? 'page' : undefined}
            onClick={() => setOpen(extra && mobile ? 'closed' : null)}
          >
            <Icon
              name={
                c.view
                  ? (items.find((item) => item.view === c.view)?.icon ??
                    (c.view === 'bank-import' ? 'vf-journal' : 'vf-card'))
                  : c.action === 'open-reserves'
                    ? 'vf-wallet'
                    : 'download'
              }
            />
            <span>{mobile ? (c.shortLabel ?? c.label) : c.label}</span>
          </button>
        );
        const panel = expanded ? (
          <div
            tabIndex={-1}
            ref={links}
            id={id}
            role="group"
            aria-label={g.label}
            className={mobile ? 'p2-section-links' : 'p1-nav-destinations'}
            data-section={g.id}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && extra) close();
            }}
          >
            {extra ? (
              <>
                {mobile && (
                  <header className="more-heading">
                    <h2>Ещё</h2>
                    <button
                      className="tool-icon"
                      type="button"
                      aria-label="Закрыть меню"
                      onClick={close}
                    >
                      <Icon name="close" />
                    </button>
                  </header>
                )}
                <div className="more-group">{destinations.map(renderDestination)}</div>
              </>
            ) : (
              destinations.map(renderDestination)
            )}
          </div>
        ) : null;
        return (
          <Fragment key={g.id}>
            <button
              type="button"
              ref={extra ? more : undefined}
              className={(mobile ? '' : 'nav-item ') + 'p1-nav-item' + (active ? ' active' : '')}
              data-view={g.direct}
              data-action={g.action}
              data-nav-group={g.id}
              disabled={
                g.id === 'analytics'
                  ? !options.analyticsEnabled
                  : g.id === 'accounts'
                    ? !options.accountsEnabled
                    : false
              }
              aria-current={active ? 'page' : undefined}
              aria-expanded={extra ? expanded : undefined}
              aria-controls={expanded ? id : undefined}
              onClick={() =>
                setOpen(extra ? (expanded ? (current === 'more' ? 'closed' : null) : 'more') : null)
              }
            >
              <Icon name={g.icon} />
              <span>{g.label}</span>
            </button>
            {mobile && target ? createPortal(panel, target) : panel}
          </Fragment>
        );
      })}
    </>
  );
}

export function AccountTabs({ journal }: { journal: boolean }) {
  const tablist = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Back and Forward can switch panels while focus remains on the previous tab.
    const list = tablist.current;
    if (list?.contains(document.activeElement)) {
      list
        .querySelector<HTMLButtonElement>('[aria-selected="true"]')
        ?.focus({ preventScroll: true });
    }
  }, [journal]);
  return (
    <div
      ref={tablist}
      role="tablist"
      aria-label="Операции и счета"
      className="account-tabs"
      onKeyDown={(event) => {
        const key = event.key;
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
        event.preventDefault();
        const tabs = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]');
        const target = tabs[key === 'Home' ? 0 : key === 'End' ? 1 : journal ? 1 : 0];
        target?.focus({ preventScroll: true });
        if (target?.getAttribute('aria-selected') === 'false') target.click();
      }}
    >
      {['Журнал', 'Счета'].map((title, i) => {
        const active = journal === (i === 0);
        return (
          <button
            type="button"
            key={title}
            role="tab"
            id={i ? 'accounts-tab' : 'journal-tab'}
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            aria-controls="operations-panel"
            data-action={active ? undefined : i ? 'show-accounts' : 'show-journal'}
            onClick={(e) => e.currentTarget.focus({ preventScroll: true })}
          >
            {title}
          </button>
        );
      })}
    </div>
  );
}

export function Navigation({
  view,
  variant,
  budgetsEnabled = false,
  goalsEnabled = false,
  cashflowEnabled = false,
  analyticsEnabled = false,
  accountNavigation,
}: {
  view: FinanceView;
  variant: NavigationVariant;
  budgetsEnabled?: boolean;
  goalsEnabled?: boolean;
  cashflowEnabled?: boolean;
  analyticsEnabled?: boolean;
  accountNavigation?: AccountNavigationOptions;
}) {
  if (accountNavigation)
    return <AccountNavigation view={view} variant={variant} options={accountNavigation} />;
  return (
    <>
      {items
        .filter(
          (item) =>
            (item.view !== 'budgets' || budgetsEnabled) &&
            (item.view !== 'goals' || goalsEnabled) &&
            (item.view !== 'cashflow' || cashflowEnabled) &&
            (item.view !== 'analytics' || (analyticsEnabled && variant === 'sidebar')) &&
            !(
              cashflowEnabled &&
              variant === 'bottom' &&
              (item.view === 'obligations' || item.view === 'budgets' || item.view === 'loans')
            ) &&
            !(budgetsEnabled && variant === 'bottom' && item.view === 'loans'),
        )
        .map((item) => {
          const selected = item.view === view;
          return (
            <button
              key={item.view}
              type="button"
              className={
                variant === 'sidebar'
                  ? 'nav-item' + (selected ? ' active' : '')
                  : selected
                    ? 'active'
                    : ''
              }
              data-view={item.view}
              aria-current={selected ? 'page' : 'false'}
            >
              <Icon name={item.icon} />
              <span>{variant === 'sidebar' ? item.title : item.shortTitle}</span>
            </button>
          );
        })}
    </>
  );
}
