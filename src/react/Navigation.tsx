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
  | 'analytics';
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

export function Navigation({
  view,
  variant,
  budgetsEnabled = false,
  goalsEnabled = false,
  cashflowEnabled = false,
  analyticsEnabled = false,
}: {
  view: FinanceView;
  variant: NavigationVariant;
  budgetsEnabled?: boolean;
  goalsEnabled?: boolean;
  cashflowEnabled?: boolean;
  analyticsEnabled?: boolean;
}) {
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
