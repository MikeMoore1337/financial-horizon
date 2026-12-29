import { useEffect, useRef, useState } from 'react';
import { ReservesFinanceGateway } from './reserves-finance-gateway';
import { snapshotMessage } from '../cloud/complete-snapshot.mjs';
import { journalRows } from './DailyJournal';
import { formatSummaryMinor as money } from './accounts-view-model';
import { Icon } from './Calendar';
import type { Identity } from './QuickEntry';
import { CategoryIcon } from './FinanceCharts';

export function RepeatTrigger({ enabled, launch }: { enabled: boolean; launch: () => void }) {
  return (
    <button
      className="button-secondary repeat-entry"
      type="button"
      disabled={!enabled}
      onClick={() => {
        if (document.body.dataset.privateMoney === 'true') {
          window.alert('Сначала покажите суммы.');
          return;
        }
        launch();
      }}
    >
      <Icon name="vf-repeat" />
      Повторить
    </button>
  );
}

export function RepeatEntry({
  identity,
  enabled,
  close,
}: {
  identity: Identity;
  enabled: boolean;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [entries, load] = useState<{ rows: ReturnType<typeof journalRows>; revision: number }>();
  const [error, warn] = useState('');
  useEffect(() => {
    load(undefined);
    warn('');
    if (!enabled) {
      dialog.current?.close();
      return;
    }
    const modal = dialog.current!;
    if (!modal.open) modal.showModal();
    const gate = new ReservesFinanceGateway();
    const controller = new AbortController();
    const now = new Date();
    const day = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 10);
    void gate
      .open(identity.actor, day, controller.signal)
      .then((view) => {
        if (controller.signal.aborted) return;
        if (view.profileId !== identity.profile) {
          warn(snapshotMessage({ code: 'locked' }));
          return;
        }
        if (!view.planningSnapshot) throw Error();
        const snapshot = view.planningSnapshot() as { entities: Parameters<typeof journalRows>[0] };
        const rows = journalRows(snapshot.entities)
          .filter(
            (r) =>
              !r.related &&
              !r.source &&
              r.parts.length === 1 &&
              ['Расход', 'Доход'].includes(r.kind),
          )
          .slice(0, 10);
        load({ rows, revision: view.revision });
      })
      .catch((reason) => {
        if (!controller.signal.aborted) warn(snapshotMessage(reason));
      });
    return () => {
      controller.abort();
      gate.invalidate();
    };
  }, [enabled, identity.actor, identity.profile]);
  return (
    <dialog
      className="fh-detail repeat-dialog"
      aria-label="Повторить операцию"
      ref={dialog}
      onClose={close}
    >
      <button type="button" className="button-text" onClick={() => dialog.current?.close()}>
        Закрыть
      </button>
      <h2>Повторить операцию</h2>
      {error ? (
        <p role="alert">{error}</p>
      ) : !entries ? (
        <p role="status">Загружаем операции…</p>
      ) : !entries.rows.length ? (
        <p>После первой покупки здесь появятся недавние операции.</p>
      ) : (
        entries.rows.map((r) => (
          <button
            key={r.id}
            className="recent-item"
            type="button"
            onClick={() => {
              if (!enabled || document.body.dataset.privateMoney === 'true') return;
              dialog.current?.close();
              window.dispatchEvent(
                new CustomEvent('fh-quick', {
                  detail: { source: r.id, revision: entries.revision },
                }),
              );
            }}
          >
            <CategoryIcon name={r.category} />
            <span>
              {r.note || r.category}
              <small>
                {r.date} · {r.accounts[0]}
              </small>
            </span>
            <strong>{money(r.amount)}</strong>
          </button>
        ))
      )}
    </dialog>
  );
}
