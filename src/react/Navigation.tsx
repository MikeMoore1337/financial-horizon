import { createPortal } from 'react-dom';
import { Fragment, useEffect, useId, useRef, useState } from 'react';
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
  const buttons = useRef<Record<string, HTMLButtonElement | null>>({});
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const mobile = variant === 'bottom';
  const analytics: Destination = {
    label: 'Аналитика',
    view: 'analytics',
    enabled: Boolean(options.analyticsEnabled),
  };
  const settings: Destination = { label: 'Настройки', view: 'settings', enabled: true };
  const groups = [
    {
      id: 'overview',
      label: 'Обзор',
      icon: 'nav-overview',
      direct: 'overview' as FinanceView,
      children: [],
    },
    {
      id: 'accounts',
      label: mobile ? 'Счета' : 'Счета и операции',
      icon: 'credit',
      children: [
        {
          label: 'Счета и кошельки',
          view: 'accounts-connected',
          enabled: Boolean(options.accountsEnabled),
        },
        {
          label: 'Открыть журнал',
          action: 'show-journal',
          enabled: Boolean(options.accountsEnabled),
        },
        {
          label: 'Импорт банковской выписки',
          view: 'bank-import',
          enabled: Boolean(options.bankImportEnabled),
        },
        {
          label: 'Импорт из Excel',
          action: 'excel-import',
          enabled: Boolean(options.excelImportEnabled),
        },
      ] as Destination[],
    },
    {
      id: 'payments',
      label: 'Платежи',
      icon: 'calendar',
      children: [
        { label: 'Обязательства и центр оплат', view: 'obligations', enabled: true },
        { label: 'Календарь', view: 'calendar', enabled: true },
      ] as Destination[],
    },
    {
      id: 'planning',
      label: mobile ? 'Планы' : 'Планирование',
      icon: 'layers',
      children: [
        { label: 'Бюджеты', view: 'budgets', enabled: Boolean(options.budgetsEnabled) },
        {
          label: 'Прогноз и сценарии',
          view: 'cashflow',
          enabled: Boolean(options.cashflowEnabled),
        },
        { label: 'Кредиты', view: 'loans', enabled: true },
        { label: 'Финансовые цели', view: 'goals', enabled: Boolean(options.goalsEnabled) },
        {
          label: 'Накопления и резервы',
          action: 'open-reserves',
          enabled: Boolean(options.reservesEnabled),
        },
      ] as Destination[],
    },
    ...(mobile
      ? [{ id: 'more', label: 'Ещё', icon: 'menu', children: [analytics, settings] }]
      : [
          {
            id: 'analytics',
            label: 'Аналитика',
            icon: 'nav-analytics',
            direct: 'analytics' as FinanceView,
            disabled: !options.analyticsEnabled,
            children: [],
          },
          {
            id: 'settings',
            label: 'Настройки',
            icon: 'settings',
            direct: 'settings' as FinanceView,
            children: [],
          },
        ]),
  ];
  const selectedGroup = groups.find((group) =>
    group.children.some((item) => item.view === view),
  )?.id;
  useEffect(() => setOpen(mobile ? null : (selectedGroup ?? null)), [view, mobile, selectedGroup]);
  useEffect(() => {
    if (mobile && open)
      panel.current?.querySelector<HTMLButtonElement>('.nav-item:not(:disabled)')?.focus();
  }, [mobile, open]);
  const close = (id: string) => {
    setOpen(null);
    buttons.current[id]?.focus();
  };
  return (
    <>
      {mobile &&
        open &&
        createPortal(
          <div className="mobile-menu-shade" aria-hidden="true" onClick={() => close(open)} />,
          document.body,
        )}
      {groups.map((group) => {
        const active = group.direct === view || group.children.some((item) => item.view === view);
        const expanded = open === group.id;
        return (
          <Fragment key={group.id}>
            <button
              ref={(node) => {
                buttons.current[group.id] = node;
              }}
              type="button"
              className={
                (mobile ? 'p1-nav-item' : 'nav-item p1-nav-item') +
                (active && !(mobile && open) ? ' active' : '')
              }
              data-view={group.direct}
              data-nav-group={group.id}
              disabled={group.disabled}
              aria-current={active ? 'page' : undefined}
              aria-expanded={group.direct ? undefined : expanded}
              aria-controls={expanded ? panelId : undefined}
              onKeyDown={(event) => {
                if (expanded && event.key === 'Escape') close(group.id);
              }}
              onClick={() => (group.direct ? setOpen(null) : setOpen(expanded ? null : group.id))}
            >
              <Icon name={group.icon} />
              <span>{group.label}</span>
            </button>
            {expanded && !group.direct && (
              <div
                className="p1-nav-destinations"
                id={panelId}
                ref={panel}
                role="group"
                aria-label={group.label}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    close(group.id);
                  }
                }}
              >
                {mobile && (
                  <div className="mobile-menu-head">
                    <strong>{group.label}</strong>
                    <button type="button" aria-label="Закрыть меню" onClick={() => close(group.id)}>
                      ×
                    </button>
                  </div>
                )}
                {group.children.map((item) => (
                  <button
                    type="button"
                    key={item.label}
                    className="nav-item"
                    data-view={item.view}
                    data-action={item.action}
                    disabled={!item.enabled}
                    aria-current={item.view === view ? 'page' : undefined}
                    onClick={() => {
                      if (mobile) close(group.id);
                    }}
                  >
                    <span>{item.label}</span>
                    {mobile && item.enabled && (
                      <span aria-hidden="true" className="mobile-menu-mark">
                        {item.view === view ? '✓' : '›'}
                      </span>
                    )}
                    {!item.enabled && <small>Недоступно</small>}
                  </button>
                ))}
              </div>
            )}
          </Fragment>
        );
      })}
    </>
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
