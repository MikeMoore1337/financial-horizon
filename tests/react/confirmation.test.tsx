import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { createConfirmationDialogController } from '../../src/react/ConfirmationDialog';

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

function createDialog() {
  const dialog = document.createElement('dialog');
  dialog.id = 'confirmation-dialog';
  dialog.setAttribute('aria-labelledby', 'confirmation-title');
  document.body.append(dialog);
  let isOpen = false;
  Object.defineProperty(dialog, 'open', { get: () => isOpen, configurable: true });
  dialog.showModal = vi.fn(() => {
    if (isOpen) throw new Error('Already open');
    isOpen = true;
    dialog.setAttribute('open', '');
  });
  dialog.close = vi.fn(() => {
    isOpen = false;
    dialog.removeAttribute('open');
    dialog.dispatchEvent(new Event('close'));
  });
  return dialog;
}

describe('React confirmation dialog', () => {
  it('accepts once and cancels without stale state', async () => {
    const dialog = createDialog();
    const controller = createConfirmationDialogController(dialog);
    const accepted = controller.confirm('Удалить запись?', 'Только синтетическая запись');
    expect(dialog.open).toBe(true);
    expect(screen.getByRole('heading', { name: 'Удалить запись?' })).toBeTruthy();
    expect(screen.getByText('Только синтетическая запись')).toBeTruthy();
    await expect(controller.confirm('Нельзя', 'Повторная форма')).rejects.toThrow(
      'Предыдущее подтверждение',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить' }));
    await expect(accepted).resolves.toBe(true);

    const cancelled = controller.confirm('Очистить?', 'Старые данные');
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    await expect(cancelled).resolves.toBe(false);
    expect(dialog.close).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it('rejects native Escape close and pending confirmation on scope revocation', async () => {
    const dialog = createDialog();
    const controller = createConfirmationDialogController(dialog);
    const byEscape = controller.confirm('Удалить?', 'Проверка клавиатуры');
    dialog.close();
    await expect(byEscape).resolves.toBe(false);

    const pending = controller.confirm('Подтвердить?', 'Другой пользователь');
    controller.dispose();
    await expect(pending).resolves.toBe(false);
    await expect(controller.confirm('Нельзя', 'После отзыва')).rejects.toThrow(
      'Предыдущее подтверждение',
    );
  });

  it('requires the exact reset phrase and clears it on every new confirmation', async () => {
    const dialog = createDialog();
    const controller = createConfirmationDialogController(dialog);
    const pending = controller.confirm('Сбросить данные?', 'Синтетический профиль', 'СБРОСИТЬ');
    const input = screen.getByRole('textbox', {
      name: 'Введите «СБРОСИТЬ» для подтверждения',
    }) as HTMLInputElement;
    const yes = screen.getByRole('button', { name: 'Подтвердить' }) as HTMLButtonElement;
    expect(yes.disabled).toBe(true);
    fireEvent.click(yes);
    expect(dialog.open).toBe(true);
    for (const wrong of ['сбросить', 'СБРОСИТ', ' СБРОСИТЬ', 'СБРОСИТЬ ']) {
      fireEvent.change(input, { target: { value: wrong } });
      expect(yes.disabled).toBe(true);
    }
    fireEvent.change(input, { target: { value: 'СБРОСИТЬ' } });
    expect(yes.disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    await expect(pending).resolves.toBe(false);

    const next = controller.confirm('Сбросить данные?', 'Синтетический профиль', 'СБРОСИТЬ');
    const nextInput = screen.getByRole('textbox') as HTMLInputElement;
    const nextYes = screen.getByRole('button', { name: 'Подтвердить' }) as HTMLButtonElement;
    expect(nextInput.value).toBe('');
    expect(nextYes.disabled).toBe(true);
    fireEvent.change(nextInput, { target: { value: 'СБРОСИТЬ' } });
    fireEvent.click(nextYes);
    await expect(next).resolves.toBe(true);
    controller.dispose();
  });

  it('never accepts a typed reset on native close or scope revocation', async () => {
    const dialog = createDialog();
    const controller = createConfirmationDialogController(dialog);
    const byEscape = controller.confirm('Сбросить?', 'Синтетические данные', 'СБРОСИТЬ');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'СБРОСИТЬ' } });
    dialog.close();
    await expect(byEscape).resolves.toBe(false);
    const pending = controller.confirm('Сбросить?', 'Синтетические данные', 'СБРОСИТЬ');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'СБРОСИТЬ' } });
    controller.dispose();
    await expect(pending).resolves.toBe(false);
  });

  it('rejects an empty confirmation phrase rather than enabling a reset', async () => {
    const dialog = createDialog();
    const controller = createConfirmationDialogController(dialog);
    await expect(controller.confirm('Сбросить?', 'Синтетические данные', ' ')).rejects.toThrow(
      'Не задана фраза подтверждения',
    );
    expect(dialog.open).toBe(false);
    controller.dispose();
  });

  it('renders user-provided text as plain text, not executable markup', async () => {
    const dialog = createDialog();
    const controller = createConfirmationDialogController(dialog);
    const response = controller.confirm(
      '<img src=x onerror=alert(1)>',
      '<script>alert(1)</script>',
    );
    expect(dialog.querySelector('script')).toBeNull();
    expect(dialog.querySelector('img')).toBeNull();
    expect(dialog.querySelector('#confirmation-title')?.textContent).toContain('<img');
    controller.dispose();
    await expect(response).resolves.toBe(false);
  });
});
