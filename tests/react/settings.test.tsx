import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { Settings, type SettingsProps } from '../../src/react/Settings';

const empty: SettingsProps = {
  currentDate: '2026-11-07',
  categories: [],
  archived: [],
  audit: [],
  storageMessage: 'Постоянное хранение не подтверждено.',
  formatDate: (date) => date,
  showBankStatementImport: true,
};
afterEach(cleanup);

describe('React Settings - local data controls', () => {
  it('renders eight approved cards and no duplicate account/theme controls', () => {
    render(
      <StrictMode>
        <Settings {...empty} />
      </StrictMode>,
    );
    expect(screen.getByRole('heading', { name: 'Настройки' })).toBeTruthy();
    const cards = document.querySelectorAll('[data-settings-card]');
    expect(cards.length).toBe(8);
    expect([...cards].map((card) => card.getAttribute('data-settings-card'))).toEqual([
      'security',
      'backup',
      'import',
      'bank-statement-import',
      'categories',
      'archive',
      'history',
      'install',
    ]);
    expect(document.querySelector('.settings-install')).not.toBeNull();
    expect(document.querySelector('#storage-status')?.getAttribute('role')).toBe('status');
    expect(screen.getByText(empty.storageMessage)).toBeTruthy();
    expect(document.querySelector('[data-action="account-logout"]')).toBeNull();
    expect(document.querySelector('[data-action="theme"]')).toBeNull();
  });
  it('does not inject category or audit record names and preserves action attributes', () => {
    const props: SettingsProps = {
      ...empty,
      categories: ['<img src=x onerror=alert(1)>'],
      archived: [{ id: 'e1', entity: 'entry', title: '<script>alert(1)</script>' }],
      audit: [{ id: 'h1', date: '2026-11-07', description: '<iframe src=x>' }],
    };
    const original = structuredClone(props.categories);
    render(<Settings {...props} />);
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(screen.getByText('<script>alert(1)</script>')).toBeTruthy();
    expect(screen.getByText('<iframe src=x>')).toBeTruthy();
    expect(document.querySelector('img,script,iframe')).toBeNull();
    expect(
      document.querySelector('[data-action="restore-item"][data-entity="entry"][data-id="e1"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-action="delete-category"]')?.getAttribute('data-category'),
    ).toBe(props.categories[0]);
    expect(document.querySelector('[data-action="backup"]')).toBeTruthy();
    expect(document.querySelector('[data-action="excel-import"]')).toBeTruthy();
    expect(props.categories).toEqual(original);
  });
  it('supports native category submit through exactly one document handler under StrictMode', () => {
    const submissions: string[] = [];
    const handler = (event: Event) => {
      if ((event.target as Element).id === 'category-form') {
        event.preventDefault();
        submissions.push(
          (event.target as HTMLFormElement).elements.namedItem('name') instanceof HTMLInputElement
            ? ((event.target as HTMLFormElement).elements.namedItem('name') as HTMLInputElement)
                .value
            : '',
        );
      }
    };
    document.addEventListener('submit', handler);
    try {
      render(
        <StrictMode>
          <Settings {...empty} />
        </StrictMode>,
      );
      const form = document.querySelector<HTMLFormElement>('#category-form')!;
      const field = form.elements.namedItem('name') as HTMLInputElement;
      field.value = 'QA category';
      fireEvent.submit(form);
      expect(submissions).toEqual(['QA category']);
    } finally {
      document.removeEventListener('submit', handler);
    }
  });
});

it('optional server accounts entry is hidden by default and only routes on explicit opt-in', () => {
  render(<Settings {...empty} showFinanceAccounts />);
  const cards = document.querySelectorAll('[data-settings-card]');
  expect(cards).toHaveLength(9);
  const accountCard = document.querySelector('[data-settings-card="finance-accounts"]');
  expect(accountCard).not.toBeNull();
  expect(accountCard?.querySelector('[data-view="accounts-connected"]')).not.toBeNull();
  expect(screen.getByText('Счета и кошельки')).toBeTruthy();
  expect(document.querySelector('[data-action="account-logout"]')).toBeNull();
});

it('personal cloud import requires independent accounts and import opt-ins', () => {
  render(<Settings {...empty} showFinanceImport />);
  expect(document.querySelector('[data-action="cloud-import"]')).toBeNull();
  cleanup();
  render(<Settings {...empty} showFinanceAccounts />);
  expect(document.querySelector('[data-action="cloud-import"]')).toBeNull();
  cleanup();
  render(<Settings {...empty} showFinanceAccounts showFinanceImport />);
  expect(document.querySelectorAll('[data-settings-card]')).toHaveLength(9);
  const action = document.querySelector<HTMLButtonElement>('[data-action="cloud-import"]');
  expect(action).not.toBeNull();
  expect(action?.textContent).toContain('Перенести данные');
  expect(document.querySelector('[data-action="account-logout"]')).toBeNull();
});

it('server bank import card requires explicit independent opt-in', () => {
  render(<Settings {...empty} showFinanceAccounts showBankStatementImport={false} />);
  expect(document.querySelector('[data-settings-card="bank-statement-import"]')).toBeNull();
  expect(document.querySelector('[data-settings-card="finance-accounts"]')).not.toBeNull();
});

it('preserves access to loans when budgets occupy one of five mobile navigation items', () => {
  const { rerender } = render(<Settings {...empty} />);
  expect(screen.queryByRole('button', { name: 'Кредиты' })).toBeNull();
  rerender(<Settings {...empty} showLoansShortcut />);
  expect(screen.getByRole('button', { name: 'Кредиты' }).getAttribute('data-view')).toBe('loans');
});

it('adds planning shortcuts only for a reachable forecast and never removes the eight base cards', () => {
  const { rerender } = render(<Settings {...empty} />);
  expect(document.querySelector('[data-settings-card="finance-planning"]')).toBeNull();
  expect(document.querySelectorAll('[data-settings-card]')).toHaveLength(8);
  rerender(<Settings {...empty} showCashflowShortcuts />);
  const card = document.querySelector('[data-settings-card="finance-planning"]');
  expect(document.querySelectorAll('[data-settings-card]')).toHaveLength(9);
  expect(card?.querySelector('[data-view="obligations"]')).not.toBeNull();
  expect(card?.querySelector('[data-view="budgets"]')).toBeNull();
  rerender(<Settings {...empty} showCashflowShortcuts showBudgetShortcut showLoansShortcut />);
  expect(card?.querySelector('[data-view="budgets"]')).not.toBeNull();
  expect(screen.getByRole('button', { name: 'Кредиты' }).getAttribute('data-view')).toBe('loans');
});

it('analytics is a single independently gated mobile shortcut', () => {
  const { rerender } = render(<Settings {...empty} />);
  expect(screen.queryByRole('button', { name: 'Аналитика' })).toBeNull();
  rerender(<Settings {...empty} showAnalyticsShortcut />);
  expect(document.querySelectorAll('[data-settings-card]')).toHaveLength(9);
  expect(screen.getByRole('button', { name: 'Аналитика' }).getAttribute('data-view')).toBe(
    'analytics',
  );
});

it('account reset requires both server-backed account access and a complete handler', () => {
  const request = vi.fn();
  const { rerender } = render(<Settings {...empty} onAccountReset={request} />);
  expect(screen.queryByRole('button', { name: 'Сбросить данные аккаунта' })).toBeNull();
  rerender(<Settings {...empty} showFinanceAccounts />);
  expect(screen.queryByRole('button', { name: 'Сбросить данные аккаунта' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Очистить локальные записи' })).toBeTruthy();
  const notice = 'Локальная очистка не удаляет финансовые записи на сервере.';
  expect(screen.getByText(notice)).toBeTruthy();

  rerender(<Settings {...empty} showFinanceAccounts onAccountReset={request} />);
  expect(request).not.toHaveBeenCalled();
  const button = screen.getByRole('button', { name: 'Сбросить данные аккаунта' });
  expect(button.getAttribute('type')).toBe('button');
  fireEvent.click(button);
  expect(request).toHaveBeenCalledTimes(1);
  rerender(<Settings {...empty} showFinanceAccounts />);
  expect(screen.queryByRole('button', { name: 'Сбросить данные аккаунта' })).toBeNull();
});

it('connected setup presents one account merge action, not two duplicate controls', () => {
  render(<Settings {...empty} showFinanceAccounts showFinanceImport showAccountLink />);
  expect(document.querySelectorAll('[data-action="cloud-import"]')).toHaveLength(1);
  expect(screen.getByRole('button', { name: 'Объединить данные' })).toBeTruthy();
  expect(document.querySelectorAll('[data-action="cloud-import-guest"]')).toHaveLength(1);
});

it('restores Excel in account-only mode without restoring local storage actions', () => {
  const online = { ...empty, accountOnly: true, accountLinked: true, accountLinkReady: true };
  const { rerender } = render(<Settings {...online} />);
  expect(screen.queryByRole('heading', { name: 'Импорт из Excel' })).toBeNull();
  rerender(<Settings {...online} showAccountExcelImport />);
  expect(screen.getByRole('heading', { name: 'Импорт из Excel' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Выбрать файл' })).toBeTruthy();
  expect(document.querySelector('[data-action="backup"]')).toBeNull();
  expect(document.querySelector('[data-action="connect-account-sync"]')).toBeNull();
});
