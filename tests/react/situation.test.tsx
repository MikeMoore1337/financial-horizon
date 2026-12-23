import { afterEach, it, expect } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Situation } from '../../src/react/Situation';
import type { ComponentProps } from 'react';
afterEach(cleanup);
type Props = ComponentProps<typeof Situation>;
const base: Props = {
  day: '2026-12-23',
  received: '12:00',
  view: { accounts: [], availableMinor: 0, revision: 2 } as unknown as Props['view'],
  fallback: [],
  selected: [],
  incomplete: false,
};
it('keeps overdue payments when rules are missing', () => {
  render(
    <Situation
      {...base}
      fallback={[{ title: 'Аренда', date: '2026-12-21', plannedCents: 3000000, paidCents: 500000 }]}
    />,
  );
  expect(screen.getByRole('status').textContent?.replace(/\s/g, '')).toContain(
    'Просрочено·Аренда·21.12.2026·25000',
  );
  expect(screen.queryByText(/хватит$/)).toBeNull();
});
it('distinguishes reconciliation from server refresh', () => {
  render(<Situation {...base} review={{ revision: 1, reviewed_at: '2026-12-20T08:00:00Z' }} />);
  expect(screen.getByText(/С сервера/).textContent).toContain('данные изменились');
});
it('shows known deficit before generic unavailability', () => {
  render(<Situation {...base} view={{ ...base.view, availableMinor: -1 }} />);
  expect(screen.getByRole('status').className).toContain('red');
  expect(screen.getByText(/Дефицит бюджета/).textContent).toContain('0,01');
});
it('does not show limits for missing loan terms', () => {
  render(<Situation {...base} incomplete limit={{ margin: 10000 } as Props['limit']} />);
  expect(screen.getByText('Лимит недоступен')).toBeTruthy();
});
