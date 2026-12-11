import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PlannerPreferences } from '../../src/react/PlannerPreferences';

afterEach(cleanup);

const base = {
  actor: 'synthetic-actor',
  profileId: '00000000-0000-4000-8000-000000000001',
  revision: 5,
  entities: [
    {
      id: '00000000-0000-4000-8000-000000000002',
      kind: 'planner_preferences',
      entity_revision: 3,
      data: {
        categories: ['Existing', 'Shared'],
        payment_reminders: { enabled: true, daysBefore: [1, 7] },
      },
    },
  ],
  currentDate: '2026-12-11',
  writable: true,
  archivedPreferences: {
    actor: 'synthetic-actor',
    profileId: '00000000-0000-4000-8000-000000000001',
    categories: ['shared', 'Archive'],
    paymentReminders: { enabled: false, daysBefore: [3] },
  },
};

describe('archived account planner preferences', () => {
  it('prepares an editable union without changing the account until explicit save', async () => {
    const onCommand = vi.fn(async () => {});
    const original = structuredClone(base);
    render(<PlannerPreferences {...base} onCommand={onCommand} />);
    const prepare = screen.getByRole('button', { name: 'Подготовить настройки из архива' });
    fireEvent.click(prepare);
    const categories = screen.getByLabelText('Категории (по одной на строку)') as HTMLTextAreaElement;
    const reminders = screen.getByLabelText('Включить напоминания об оплате') as HTMLInputElement;
    expect(categories.value).toBe('Existing\nShared\nArchive');
    expect(reminders.checked).toBe(false);
    expect(onCommand).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    expect(onCommand).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Подготовить настройки из архива' }));
    fireEvent.submit(screen.getByRole('form', { name: 'Редактор настроек бюджета' }));
    const expected = expect.objectContaining({
      base_revision: 5,
      action: 'planner.preferences.update',
      expected_entity_revisions: { [base.entities[0].id]: 3 },
      payload: {
        id: base.entities[0].id,
        categories: ['Existing', 'Shared', 'Archive'],
        payment_reminders: { enabled: false, daysBefore: [3] },
      },
    });
    await waitFor(() => expect(onCommand).toHaveBeenCalledWith(expected));
    expect(base).toEqual(original);
  });

  it('does not offer an archive from another actor or reset profile', () => {
    const onCommand = vi.fn(async () => {});
    const { rerender } = render(
      <PlannerPreferences {...base} actor="another" onCommand={onCommand} />,
    );
    expect(screen.queryByRole('button', { name: 'Подготовить настройки из архива' })).toBeNull();
    rerender(
      <PlannerPreferences
        {...base}
        profileId="00000000-0000-4000-8000-000000000003"
        onCommand={onCommand}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Подготовить настройки из архива' })).toBeNull();
    expect(onCommand).not.toHaveBeenCalled();
  });
});
