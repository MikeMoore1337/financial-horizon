import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Accounts, type AccountsProps } from './Accounts';
import { AccountsFinanceGateway, FinanceBridgeError } from './accounts-finance-gateway';
import type { AccountServerView } from '../domain/accounts/server-snapshot.ts';
import { FOREGROUND_ACCOUNT_REFRESH_EVENT } from '../cloud/foreground-account-refresh.mjs';

export interface ConnectedAccountsProps {
  verifiedActorUserId: string | null;
  syncEnabled: boolean;
  onOpenSync: () => void;
  refreshVersion: number;
  onBack: () => void;
}

export function ConnectedAccounts({
  verifiedActorUserId,
  syncEnabled,
  onOpenSync,
  refreshVersion,
  onBack,
}: ConnectedAccountsProps) {
  const [syncActor, setSyncActor] = useState<string | null>(null);
  return (
    <>
      {syncEnabled && verifiedActorUserId && syncActor === verifiedActorUserId && (
        <button
          type="button"
          className="button-secondary"
          onClick={onOpenSync}
          disabled={!verifiedActorUserId}
        >
          Офлайн-синхронизация
        </button>
      )}
      <OnlineAccounts
        key={refreshVersion}
        verifiedActorUserId={verifiedActorUserId}
        syncEnabled={syncEnabled}
        onOpenSync={onOpenSync}
        refreshVersion={refreshVersion}
        onBack={onBack}
        onSyncAvailability={setSyncActor}
      />
    </>
  );
}

function OnlineAccounts({
  verifiedActorUserId,
  onBack,
  onSyncAvailability,
}: ConnectedAccountsProps & {
  onSyncAvailability: (actor: string | null) => void;
}) {
  const gateway = useMemo(() => new AccountsFinanceGateway(), [verifiedActorUserId]);
  const [serverView, setServerView] = useState<AccountServerView | null>(null);
  const [status, setStatus] = useState<AccountsProps['status']>('locked');
  const [blocked, setBlocked] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const lifecycle = useRef<{ abort: AbortController; opened: boolean; busy: boolean } | null>(null);

  const fail = useCallback(
    (error: unknown) => {
      const kind = error instanceof FinanceBridgeError ? error.kind : 'error';
      setStatus(kind);
      setBlocked(true);
      if (kind === 'locked' || kind === 'error') {
        setServerView(null);
        onSyncAvailability(null);
      }
    },
    [onSyncAvailability],
  );

  const refresh = useCallback(
    (background = false) => {
      const current = lifecycle.current;
      if (!verifiedActorUserId || !current || current.busy || current.abort.signal.aborted)
        return;
      current.busy = true;
      setRefreshing(true);
      if (!background) setStatus('loading');
      // Opening again is only safe before the first successful read. A
      // generic refresh must not reset an ambiguous financial mutation.
      const request = current.opened
        ? gateway.refresh(verifiedActorUserId, current.abort.signal)
        : gateway.open(verifiedActorUserId, current.abort.signal);
      void request
        .then((view) => {
          if (current.abort.signal.aborted || lifecycle.current !== current) return;
          current.opened = true;
          setServerView(view);
          onSyncAvailability(gateway.syncRolloutAllowed ? verifiedActorUserId : null);
          setBlocked(gateway.writeBlocked);
          setStatus('ready');
        })
        .catch((error: unknown) => {
          if (!current.abort.signal.aborted && lifecycle.current === current) fail(error);
        })
        .finally(() => {
          current.busy = false;
          if (!current.abort.signal.aborted && lifecycle.current === current) setRefreshing(false);
        });
    },
    [gateway, verifiedActorUserId, fail, onSyncAvailability],
  );

  useEffect(() => {
    const current = { abort: new AbortController(), opened: false, busy: false };
    lifecycle.current = current;
    setServerView(null);
    setBlocked(true);
    setRefreshing(false);
    setStatus(verifiedActorUserId ? 'loading' : 'locked');
    if (verifiedActorUserId) refresh();
    const refreshVisible = () => {
      if (document.visibilityState === 'visible' && navigator.onLine !== false) refresh(true);
    };
    window.addEventListener(FOREGROUND_ACCOUNT_REFRESH_EVENT, refreshVisible);
    return () => {
      current.abort.abort();
      lifecycle.current = null;
      gateway.invalidate();
      onSyncAvailability(null);
      window.removeEventListener(FOREGROUND_ACCOUNT_REFRESH_EVENT, refreshVisible);
    };
  }, [gateway, verifiedActorUserId, refresh, onSyncAvailability]);

  const commit = useCallback(
    async (run: () => Promise<AccountServerView>) => {
      const current = lifecycle.current;
      if (!current || current.busy || current.abort.signal.aborted || !current.opened)
        throw new FinanceBridgeError('conflict');
      current.busy = true;
      try {
        const view = await run();
        if (current.abort.signal.aborted || lifecycle.current !== current)
          throw new FinanceBridgeError('locked');
        setServerView(view);
        setBlocked(gateway.writeBlocked);
        setStatus('ready');
      } catch (error) {
        if (!current.abort.signal.aborted && lifecycle.current === current) fail(error);
        throw error;
      } finally {
        current.busy = false;
      }
    },
    [gateway, fail],
  );

  return (
    <Accounts
      snapshot={serverView?.ledger ?? null}
      activeProfileId={gateway.profileId}
      reservedMinorByAccount={serverView?.reservedMinorByAccount ?? null}
      status={status}
      writable={status === 'ready' && !blocked && !refreshing && !gateway.writeBlocked}
      onBack={onBack}
      onRefresh={() => refresh()}
      onCreate={(input) => commit(() => gateway.create(input))}
      onUpdate={(input) => commit(() => gateway.update(input))}
      onTransfer={(input) => commit(() => gateway.transfer(input))}
      onArchive={(input) => commit(() => gateway.archive(input))}
      onUnarchive={(input) => commit(() => gateway.archive(input, true))}
    />
  );
}
