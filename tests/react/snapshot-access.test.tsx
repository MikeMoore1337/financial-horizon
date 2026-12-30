import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ConnectedCalendar } from '../../src/react/ConnectedCalendar';
import { ConnectedOverview } from '../../src/react/ConnectedOverview';
import { FOREGROUND_ACCOUNT_REFRESH_EVENT } from '../../src/cloud/foreground-account-refresh.mjs';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const props = {
  financeEnabled: true,
  accountLinked: true,
  currentDate: '2026-12-29',
  month: '2026-12',
  monthTitle: 'декабрь 2026',
  formatDate: String,
  rubles: String,
};

it.each(
  ['overview', 'calendar'].flatMap((view) => [401, 403, 200].map((status) => ({ view, status }))),
)(
  '#354 $view stops automatic reads on access loss or a wrong profile (HTTP $status)',
  async ({ view, status }) => {
    const profile_id = '11111111-2222-4333-8444-000000000000';
    const id = '11111111-2222-4333-8444-000000000001';
    const next_cursor = '1:obligation:' + id;
    const calls: string[] = [];
    let rejectPage!: () => void;
    const denied = new Promise<Response>((resolve) => {
      rejectPage = () =>
        resolve(
          Response.json(
            {
              schema_version: 1,
              revision: 1,
              profile_id: '11111111-2222-4333-8444-000000000002',
              currency: 'RUB',
              entities: [],
            },
            { status, headers: { ETag: '"fh.1.1.abcdef1234567890"' } },
          ),
        );
    });
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/api/auth/email/finance/session') {
        calls.push('session');
        return Response.json({ ok: true, profile_id });
      }
      const cursor = url.searchParams.get('cursor');
      calls.push(cursor ?? url.pathname);
      if (cursor) return (await denied).clone();
      return Response.json(
        {
          schema_version: 1,
          revision: 1,
          profile_id,
          currency: 'RUB',
          entities: [
            {
              id,
              kind: 'obligation',
              entity_revision: 1,
              data: {
                title: 'Выплата',
                direction: 'income',
                amount_minor: 2000000,
                starts_on: '2026-12-30',
                recurrence_unit: 'month',
                recurrence_every: 1,
                note: 'Расчётный период: Аванс',
                deleted_at: null,
                timezone: 'UTC',
                category: null,
              },
            },
          ],
          next_cursor,
        },
        { status: 206, headers: { ETag: '"fh.1.1.abcdef1234567890"' } },
      );
    });
    const verifiedActorUserId = (view === 'overview' ? 'a' : 'b').repeat(29) + status;
    render(
      view === 'overview' ? (
        <ConnectedOverview
          {...props}
          verifiedActorUserId={verifiedActorUserId}
          hasData={false}
          totals={{
            netPlanCents: 0,
            incomeCents: 0,
            expenseCents: 0,
            incomePaidCents: 0,
            expensePaidCents: 0,
          }}
          categories={[]}
          upcoming={[]}
        />
      ) : (
        <ConnectedCalendar
          {...props}
          verifiedActorUserId={verifiedActorUserId}
          events={[]}
          netPlanCents={0}
          netFactCents={0}
          selectedDate={props.currentDate}
        />
      ),
    );
    const expected = ['session', '/api/finance/v1/state', next_cursor];
    await waitFor(() => expect(calls).toEqual(expected));
    expect(screen.queryByRole('region', { name: 'Бюджет по поступлениям' })).toBeNull();
    fireEvent(window, new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));
    await act(async () => rejectPage());
    expect((await screen.findByRole('alert')).textContent).toContain('Доступ к бюджету изменился');
    expect(screen.queryByRole('region', { name: 'Бюджет по поступлениям' })).toBeNull();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));
    });
    expect(calls).toEqual(expected);
    if (view === 'overview') {
      fireEvent.click(screen.getByRole('button', { name: 'Проверить ещё раз' }));
      await waitFor(() => expect(calls).toEqual([...expected, ...expected]));
      expect((await screen.findByRole('alert')).textContent).toContain(
        'Доступ к бюджету изменился',
      );
    }
  },
);
