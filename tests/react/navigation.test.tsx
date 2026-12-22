import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { AppShell, createAppShellRoots } from '../../src/react/AppShell';
import { Navigation } from '../../src/react/Navigation';
import { AuthBoundary, isAuthorized } from '../../src/react/AuthBoundary';

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

describe('React navigation shell and auth boundary', () => {
  it('distinguishes an expanded mobile group from the current page and restores focus', () => {
    render(
      <Navigation variant="bottom" view="calendar" accountNavigation={{ accountsEnabled: true }} />,
    );
    const payments = screen.getByRole('button', { name: 'Платежи' });
    const accounts = screen.getByRole('button', { name: 'Счета' });
    fireEvent.click(accounts);
    expect(payments.getAttribute('aria-current')).toBe('page');
    expect(payments.classList.contains('active')).toBe(false);
    expect(screen.getByText('Счета', { selector: 'strong' })).toBeTruthy();
    fireEvent.click(payments);
    expect(screen.getAllByRole('group')).toHaveLength(1);
    expect(accounts.getAttribute('aria-expanded')).toBe('false');
    expect(
      screen.getByRole('button', { name: 'Календарь' }).querySelector('.mobile-menu-mark')
        ?.textContent,
    ).toBe('✓');
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть меню' }));
    expect(document.activeElement).toBe(payments);
    fireEvent.click(accounts);
    fireEvent.click(document.querySelector('.mobile-menu-shade')!);
    expect(screen.queryByRole('group')).toBeNull();
    expect(payments.classList.contains('active')).toBe(true);
    fireEvent.click(accounts);
    fireEvent.click(accounts);
    expect(document.querySelector('.mobile-menu-shade')).toBeNull();
  });
  it('keeps stable account-only groups and exposes valid existing routes', () => {
    const { rerender } = render(
      <Navigation
        variant="bottom"
        view="bank-import"
        accountNavigation={{ accountsEnabled: true, bankImportEnabled: true }}
      />,
    );
    expect(document.querySelectorAll('[data-nav-group]')).toHaveLength(5);
    const accounts = screen.getByRole('button', { name: 'Счета' });
    expect(accounts.getAttribute('aria-current')).toBe('page');
    fireEvent.click(accounts);
    expect(
      screen.getByRole('button', { name: 'Импорт банковской выписки' }).getAttribute('data-view'),
    ).toBe('bank-import');
    expect(screen.getByRole('button', { name: /Импорт из Excel/ })).toHaveProperty(
      'disabled',
      true,
    );
    fireEvent.keyDown(screen.getByRole('group', { name: 'Счета' }), { key: 'Escape' });
    expect(accounts.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(accounts);
    rerender(<Navigation variant="sidebar" view="calendar" accountNavigation={{}} />);
    expect(document.querySelectorAll('[data-nav-group]')).toHaveLength(6);
    expect(screen.getByRole('button', { name: 'Платежи' }).getAttribute('aria-current')).toBe(
      'page',
    );
  });
  it('renders five accessible navigation buttons with the original labels and current state', () => {
    render(
      <StrictMode>
        <Navigation variant="sidebar" view="calendar" />
      </StrictMode>,
    );
    expect(document.querySelectorAll('[data-view]')).toHaveLength(5);
    const selected = document.querySelector<HTMLButtonElement>('[data-view="calendar"]')!;
    expect(selected.className).toContain('active');
    expect(selected.getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('button', { name: 'Обязательства' })).toBeTruthy();
    cleanup();
    render(<Navigation variant="bottom" view="settings" />);
    expect(screen.getByRole('button', { name: 'Настройки' }).getAttribute('aria-current')).toBe(
      'page',
    );
    expect(screen.getByRole('button', { name: 'Обязательства' })).toBeTruthy();
  });
  it('uses a single delegated action per click across both React-owned navigation hosts', () => {
    const sidebar = document.createElement('nav'),
      bottom = document.createElement('nav'),
      toolbar = document.createElement('header');
    sidebar.className = 'sidebar-nav';
    bottom.className = 'bottom-nav';
    toolbar.className = 'toolbar';
    document.body.append(sidebar, bottom, toolbar);
    const events: string[] = [];
    const callback = (event: MouseEvent) => {
      const el = (event.target as Element).closest('[data-view]');
      if (el) events.push(el.getAttribute('data-view')!);
    };
    document.addEventListener('click', callback);
    const roots = createAppShellRoots(sidebar, bottom, toolbar);
    try {
      roots.render('overview', {
        title: 'Обзор',
        theme: 'light',
        signedIn: false,
        busy: false,
        serverAccounts: false,
      });
      roots.render('loans', {
        title: 'Кредиты',
        theme: 'dark',
        signedIn: true,
        busy: false,
        serverAccounts: false,
      });
      expect(sidebar.querySelectorAll('[data-view]')).toHaveLength(5);
      expect(bottom.querySelectorAll('[data-view]')).toHaveLength(5);
      expect(toolbar.querySelector('#toolbar-title')?.textContent).toBe('Кредиты');
      expect(sidebar.querySelector('[data-view="loans"]')?.getAttribute('aria-current')).toBe(
        'page',
      );
      expect(bottom.querySelector('[data-view="loans"]')?.className).toBe('active');
      fireEvent.click(sidebar.querySelector('[data-view="loans"]')!);
      expect(events).toEqual(['loans']);
    } finally {
      roots.unmount();
      document.removeEventListener('click', callback);
    }
    expect(sidebar.childElementCount).toBe(0);
    expect(bottom.childElementCount).toBe(0);
    expect(toolbar.childElementCount).toBe(0);
  });
  it('hides all user data until the verified account matches active storage scope', () => {
    const forbidden = {
      kind: 'account',
      accountId: 'one',
      verifiedUserId: 'two',
      sessionValid: true,
    } as const;
    expect(isAuthorized(forbidden)).toBe(false);
    const { rerender } = render(
      <AuthBoundary access={forbidden}>
        <strong>PRIVATE LEDGER</strong>
      </AuthBoundary>,
    );
    expect(screen.queryByText('PRIVATE LEDGER')).toBeNull();
    rerender(
      <AuthBoundary
        access={{ kind: 'account', accountId: 'one', verifiedUserId: 'one', sessionValid: false }}
      >
        <strong>PRIVATE LEDGER</strong>
      </AuthBoundary>,
    );
    expect(screen.queryByText('PRIVATE LEDGER')).toBeNull();
    rerender(
      <AuthBoundary access={{ kind: 'guest' }}>
        <strong>GUEST LEDGER</strong>
      </AuthBoundary>,
    );
    expect(screen.getByText('GUEST LEDGER')).toBeTruthy();
    rerender(
      <AuthBoundary access={{ kind: 'blocked' }}>
        <strong>GUEST LEDGER</strong>
      </AuthBoundary>,
    );
    expect(screen.queryByText('GUEST LEDGER')).toBeNull();
  });
});

it('adds the budget entry only with the explicit flag and retains five mobile actions', () => {
  const { rerender } = render(<Navigation variant="bottom" view="overview" />);
  expect(screen.queryByRole('button', { name: 'Бюджеты' })).toBeNull();
  rerender(<Navigation variant="bottom" view="budgets" budgetsEnabled />);
  expect(document.querySelectorAll('[data-view]')).toHaveLength(5);
  expect(screen.getByRole('button', { name: 'Бюджеты' }).getAttribute('aria-current')).toBe('page');
  expect(screen.queryByRole('button', { name: 'Кредиты' })).toBeNull();
  rerender(<Navigation variant="sidebar" view="budgets" budgetsEnabled />);
  expect(screen.getByRole('button', { name: 'Кредиты' })).toBeTruthy();
  expect(document.querySelectorAll('[data-view]')).toHaveLength(6);
});

it('shows analytics in the desktop rail without adding an extra mobile dock action', () => {
  const { rerender } = render(
    <Navigation
      variant="sidebar"
      view="analytics"
      analyticsEnabled
      cashflowEnabled
      budgetsEnabled
      goalsEnabled
    />,
  );
  expect(screen.getByRole('button', { name: 'Аналитика' }).getAttribute('aria-current')).toBe(
    'page',
  );
  expect(document.querySelectorAll('[data-view]')).toHaveLength(9);
  rerender(
    <Navigation
      variant="bottom"
      view="analytics"
      analyticsEnabled
      cashflowEnabled
      budgetsEnabled
      goalsEnabled
    />,
  );
  expect(document.querySelectorAll('[data-view]')).toHaveLength(5);
  expect(screen.queryByRole('button', { name: 'Аналитика' })).toBeNull();
});

it('renders distinct decorative sidebar SVGs and reuses them on mobile', () => {
  const { rerender } = render(
    <Navigation
      variant="sidebar"
      view="overview"
      analyticsEnabled
      cashflowEnabled
      budgetsEnabled
      goalsEnabled
    />,
  );
  const icons = new Map(
    Array.from(document.querySelectorAll<HTMLButtonElement>('[data-view]'), (button) => {
      const svg = button.querySelector('svg')!;
      expect(svg.getAttribute('aria-hidden')).toBe('true');
      expect(svg.getAttribute('focusable')).toBe('false');
      const href = svg.querySelector('use')?.getAttribute('href');
      expect(href).toMatch(/^#ico-[a-z-]+$/);
      return [button.dataset.view, href] as const;
    }),
  );
  expect(icons.size).toBe(9);
  expect(new Set(icons.values()).size).toBe(9);
  rerender(
    <Navigation
      variant="bottom"
      view="overview"
      analyticsEnabled
      cashflowEnabled
      budgetsEnabled
      goalsEnabled
    />,
  );
  const mobileButtons = document.querySelectorAll<HTMLButtonElement>('[data-view]');
  expect(mobileButtons).toHaveLength(5);
  for (const button of mobileButtons) {
    expect(button.querySelector('svg use')?.getAttribute('href')).toBe(
      icons.get(button.dataset.view),
    );
  }
});
