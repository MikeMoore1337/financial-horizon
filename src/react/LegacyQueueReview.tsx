import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FinanceSyncController } from '../cloud/finance-sync-controller.mjs';
import { FOREGROUND_ACCOUNT_REFRESH_EVENT } from '../cloud/foreground-account-refresh.mjs';
import { operationLabel } from './OfflineSyncAccounts';

type QueueState = Awaited<ReturnType<FinanceSyncController['read']>>;

/** One-time access to the already-existing encrypted queue, never a new vault. */
export function LegacyQueueReview({ actor, profileId }: { actor: string; profileId: string }) {
  const controller = useRef<FinanceSyncController | null>(null);
  const mounted = useRef(false);
  const locked = useRef(false);
  const [state, setState] = useState<QueueState | null>(null);
  const [credentialKind, setCredentialKind] = useState<'passphrase' | 'recoveryKey'>('passphrase');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const current = controller.current;
      controller.current = null;
      current?.close();
    };
  }, []);

  const report = (error: unknown) => {
    if (mounted.current)
      setMessage(error instanceof Error ? error.message.replace(/^SYNC_HOLD: /, '') : 'Ошибка сверки');
  };

  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current || !password || !navigator.onLine) return;
    locked.current = true;
    setBusy(true);
    setMessage('');
    const current = new FinanceSyncController({
      verifiedActorUserId: actor,
      retirementOnly: true,
      onClose: () => {
        if (controller.current !== current) return;
        controller.current = null;
        if (mounted.current) {
          setState(null);
          setPassword('');
          setMessage('Сеанс завершён. Прежние операции сохранены.');
        }
      },
    });
    controller.current = current;
    try {
      const credential =
        credentialKind === 'passphrase' ? { passphrase: password } : { recoveryKey: password };
      const result = await current.unlock(credential, profileId);
      if (mounted.current && controller.current === current) {
        setState(result);
        setMessage('Прежние операции прочитаны. Ничего не отправлено автоматически.');
      }
    } catch (error) {
      if (controller.current === current) {
        controller.current = null;
        current.close();
      }
      report(error);
    } finally {
      locked.current = false;
      if (mounted.current) {
        setPassword('');
        setBusy(false);
      }
    }
  }

  async function review(choice: 'refresh' | 'send' | 'accept') {
    const current = controller.current;
    const head = state?.outbox[0];
    if (!current || !state || locked.current || !navigator.onLine) return;
    if (choice !== 'refresh' && !head) return;
    locked.current = true;
    setBusy(true);
    try {
      if (choice === 'send') {
        const result = await current.dispatchOnce(head.mutationId);
        setMessage(
          result.status === 'DURABLY_CONFIRMED'
            ? 'Прежняя операция подтверждена сервером.'
            : 'Операция требует сверки. Она не удалена и не будет повторена автоматически.',
        );
      } else if (choice === 'accept') {
        await current.resolve({
          mutationId: head.mutationId,
          observedRevision: state.cloud.revision,
          choice: 'ACCEPT_SERVER',
          replacementCommand: null,
          explicitUserChoice: true,
        });
        setMessage('Принята серверная версия после проверки отмены.');
      } else {
        await current.refresh();
        setMessage('Данные сверены с сервером.');
      }
      const result = await current.read();
      if (mounted.current && controller.current === current) {
        setState(result);
        window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));
      }
    } catch (error) {
      report(error);
      try {
        const result = await current.read();
        if (mounted.current && controller.current === current) setState(result);
      } catch {
        // Keep the original encrypted source unchanged on a failed read.
      }
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  const head = state?.outbox[0];
  const conflict = state?.conflicts.find(
    (item: { kind: string; mutationId: string }) =>
      item.kind === 'finance_sync_hold' && item.mutationId === head?.mutationId,
  );

  return (
    <details>
      <summary>Проверить прежние зашифрованные операции</summary>
      <p className="small-hint">
        Старый ключ нужен только для чтения оставшихся зашифрованных операций. Для обычной работы
        с аккаунтом он не требуется. Новые копии не создаются.
      </p>
      {!state ? (
        <form onSubmit={unlock}>
          <label className="field">
            Способ разблокировки прежних операций
            <select
              value={credentialKind}
              disabled={busy}
              onChange={(event) => {
                setCredentialKind(event.target.value as 'passphrase' | 'recoveryKey');
                setPassword('');
              }}
            >
              <option value="passphrase">Прежняя парольная фраза</option>
              <option value="recoveryKey">Прежний ключ восстановления</option>
            </select>
          </label>
          <label className="field">
            {credentialKind === 'passphrase' ? 'Прежняя парольная фраза' : 'Прежний ключ восстановления'}
            <input
              type="password"
              autoComplete="off"
              value={password}
              disabled={busy}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          <button type="submit" className="button-secondary" disabled={busy || !password}>
            Прочитать прежние операции
          </button>
        </form>
      ) : (
        <>
          <p>Ожидающих операций: {state.outbox.length}</p>
          {head && (
            <>
              <ul>
                {state.outbox.map((item: typeof head) => (
                  <li key={item.mutationId}>{operationLabel(item.command, state)}</li>
                ))}
              </ul>
              {conflict && <p role="alert">Прежняя операция конфликтует с данными аккаунта.</p>}
              <div className="setting-actions">
                <button
                  type="button"
                  className="button-secondary"
                  disabled={busy}
                  onClick={() => void review('send')}
                >
                  Сверить и отправить первую операцию
                </button>
                {conflict && (
                  <button
                    type="button"
                    className="button-secondary"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm('Принять серверную версию без повторного проведения операции?'))
                        void review('accept');
                    }}
                  >
                    Принять серверную версию
                  </button>
                )}
              </div>
            </>
          )}
          {!head && <p>Неподтверждённых операций нет. Прежнюю копию можно удалить.</p>}
          <button
            type="button"
            className="button-secondary"
            disabled={busy}
            onClick={() => void review('refresh')}
          >
            Обновить список
          </button>
        </>
      )}
      <p role="status">{message}</p>
    </details>
  );
}
