import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';

export interface ConfirmationDialogProps {
  title: string;
  description: string;
  onChoose: (confirmed: boolean) => void;
  confirmationPhrase?: string;
}

/** View-only dialog. Existing action handlers retain ownership of financial mutations. */
export function ConfirmationDialog({
  title,
  description,
  onChoose,
  confirmationPhrase,
}: ConfirmationDialogProps) {
  const [answer, setAnswer] = useState('');
  const canConfirm = confirmationPhrase === undefined || answer === confirmationPhrase;
  return (
    <div className="dialog-body">
      <div className="dialog-head">
        <h2 id="confirmation-title">{title}</h2>
      </div>
      <p className="form-note" id="confirmation-text">
        {description}
      </p>
      {confirmationPhrase !== undefined && (
        <label className="field">
          <span>Введите «{confirmationPhrase}» для подтверждения</span>
          <input
            id="confirmation-phrase"
            type="text"
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
        </label>
      )}
      <div className="dialog-actions">
        <button
          type="button"
          className="button-secondary"
          id="confirm-cancel"
          onClick={() => onChoose(false)}
        >
          Отмена
        </button>
        <button
          type="button"
          className="button-primary danger-button"
          id="confirm-yes"
          disabled={!canConfirm}
          onClick={() => {
            if (canConfirm) onChoose(true);
          }}
        >
          Подтвердить
        </button>
      </div>
    </div>
  );
}

/**
 * Owns only the contents of #confirmation-dialog. Esc/native close always resolve false.
 * The controller is disposable on logout/account revocation before legacy DOM is cleared.
 */
export function createConfirmationDialogController(dialog: HTMLDialogElement) {
  const root = createRoot(dialog);
  let disposed = false;
  let pending: ((result: boolean) => void) | null = null;
  let accepted = false;

  const onClose = () => {
    const settle = pending;
    if (!settle) return;
    pending = null;
    const result = accepted;
    accepted = false;
    flushSync(() => root.render(null));
    settle(result);
  };
  dialog.addEventListener('close', onClose);

  return {
    confirm(title: string, description: string, confirmationPhrase?: string): Promise<boolean> {
      if (disposed || pending || dialog.open) {
        return Promise.reject(new Error('Предыдущее подтверждение ещё не закрыто'));
      }
      if (confirmationPhrase !== undefined && !confirmationPhrase.trim()) {
        return Promise.reject(new Error('Не задана фраза подтверждения'));
      }
      return new Promise<boolean>((resolve, reject) => {
        pending = resolve;
        accepted = false;
        try {
          flushSync(() =>
            root.render(
              <StrictMode>
                <ConfirmationDialog
                  title={title}
                  description={description}
                  confirmationPhrase={confirmationPhrase}
                  onChoose={(confirmed) => {
                    accepted = confirmed;
                    if (dialog.open) dialog.close();
                  }}
                />
              </StrictMode>,
            ),
          );
          dialog.showModal();
        } catch (error) {
          pending = null;
          accepted = false;
          flushSync(() => root.render(null));
          reject(error);
        }
      });
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      dialog.removeEventListener('close', onClose);
      if (dialog.open) dialog.close();
      const settle = pending;
      pending = null;
      accepted = false;
      root.unmount();
      settle?.(false);
    },
  };
}
