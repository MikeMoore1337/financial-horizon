import { LoanStudy } from './analytics/LoanStudy';
import { analyticsServerAsOf as snapshotDay } from '../domain/analytics/history.ts';
import { openSection } from './cashflow/intent';
import { MonthReview } from './MonthReview';
import { FamilyActivity } from './FamilyActivity';
import { ExcelPanel } from './ExcelPanel';
import { DailyTemplates, useDaily } from './DailyTemplates';
import { DailyJournal, type JournalPosition } from './DailyJournal';
import { AccountTabs } from './Navigation';
import { DailyPayments } from './DailyPayments';
import { captureFinanceSpace } from '../cloud/family-space.mjs';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Accounts,
  type AccountCreation,
  type AccountModification,
  type AccountArchive,
  type AccountTransfer,
} from './Accounts';
import {
  decodeCompleteFinanceState,
  type AccountServerView,
} from '../domain/accounts/server-snapshot.ts';
import { formatRubMinor, isValidLedgerDate, parseRubMinor } from './accounts-view-model';
import { FinanceSyncController } from '../cloud/finance-sync-controller.mjs';
import { AccountOnlineController } from '../cloud/account-online-controller.mjs';
import { SnapshotError, snapshotMessage } from '../cloud/complete-snapshot.mjs';
import { FOREGROUND_ACCOUNT_REFRESH_EVENT } from '../cloud/foreground-account-refresh.mjs';
import './offline-sync.css';
import { Budgets } from './Budgets';
import { GoalWorkspace } from './goals/GoalWorkspace';
import { CashflowWorkspace } from './cashflow/CashflowWorkspace';
import { AnalyticsWorkspace, type ReportPosition } from './analytics/AnalyticsWorkspace';
import { localCalendarDate } from '../domain/cashflow/in-app-reminders.ts';
import { ServerLoanComparison } from './ServerLoanComparison';
import { PlannerRecords } from './PlannerRecords';
import { importedReserveHints } from '../domain/reserves/xlsx-account-hints.mjs';
import { PlannerPreferences, type ArchivedPlannerPreferences } from './PlannerPreferences';

type Command = {
  schema_version: number;
  client_mutation_id: string;
  base_revision: number;
  action: string;
  expected_entity_revisions: Record<string, number>;
  payload: Record<string, unknown>;
};
type QueueItem = { mutationId: string; command: Command };
type Conflict = { kind: string; mutationId: string; httpStatus: number; decision: string };
type TransactionData = {
  kind?: string;
  occurred_on?: string;
  reversed_transaction_id?: string | null;
  postings?: Array<{ account_id: string; signed_minor: number }>;
  payment_link?: { settlement_id?: string | null; loan_payment_id?: string | null };
  reserve_allocation?: { reserve_id?: string };
};
export type SyncState = {
  status: string;
  cloud: {
    profileId: string;
    revision: number;
    entities: Array<{ id: string; entity_revision: number; kind: string; data: unknown }>;
  };
  outbox: QueueItem[];
  conflicts: Conflict[];
  bundleEpoch: number;
  canCancel: boolean;
  canBudget?: boolean;
  canGoal?: boolean;
  canPlanner?: boolean;
  readOnly?: boolean;
  onlineVerified: boolean;
  confirmedServerAt?: string | null;
  onlinePending?: string | null;
};
function onlineView(value: ReturnType<AccountOnlineController['read']>): SyncState {
  return {
    ...value,
    outbox: [],
    conflicts: [],
    bundleEpoch: 0,
    onlinePending: value.pendingMutationId,
  } as SyncState;
}
const isSyncBusy = (error: unknown): boolean =>
  error instanceof Error && (error as Error & { code?: string }).code === 'SYNC_BUSY';
const isSyncNetwork = (error: unknown): boolean =>
  error instanceof Error && (error as Error & { code?: string }).code === 'SYNC_NETWORK';

export function operationLabel(command: Command, state: Pick<SyncState, 'cloud'>): string {
  const p = command.payload;
  const accountName = (id: unknown) => {
    const entity = state.cloud.entities.find((x) => x.kind === 'account' && x.id === id);
    const data = entity?.data as { name?: unknown } | undefined;
    return typeof data?.name === 'string' ? data.name : 'счёт недоступен';
  };
  const amount = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value)
      ? formatRubMinor(value)
      : 'сумма недоступна';
  if (command.action.startsWith('planner.preferences.')) return 'Настройки бюджета';
  if (command.action.startsWith('planner.')) {
    const [, kind, operation] = command.action.split('.');
    const noun = kind === 'loan' ? 'Кредит' : 'Обязательство';
    const target = state.cloud.entities.find((e) => e.id === p.id);
    const title = p.title ?? (target?.data as { title?: string } | undefined)?.title ?? '';
    const action = {
      create: 'Создать',
      update: 'Изменить',
      archive: 'Архивировать',
      restore: 'Восстановить',
      schedule: 'Обновить график',
    }[operation ?? ''];
    return `${action ?? 'Проверить'}: ${noun} «${String(title)}»`;
  }
  switch (command.action) {
    case 'goal.append':
      return 'Изменение финансовой цели: ' + accountName(p.account_id);
    case 'budget.create':
      return 'Создать лимит: ' + amount(p.limit_minor);
    case 'budget.amend':
      return 'Изменить лимит: ' + amount(p.limit_minor);
    case 'budget.archive':
      return 'Архивировать лимит';
    case 'budget.category.create':
      return 'Создать категорию: ' + String(p.name);
    case 'budget.category.rename':
      return 'Переименовать категорию: ' + String(p.name);
    case 'budget.category.archive':
      return 'Архивировать категорию';
    case 'budget.category.assign':
      return 'Изменить категорию расхода';
    case 'reserve.create':
      return `Создать резерв «${String(p.title)}» на ${amount(p.target_minor)}, начальное распределение ${amount(p.opening_reserved_minor)}`;
    case 'reserve.update':
      return `Изменить резерв «${String(p.title)}»: цель ${amount(p.target_minor)}`;
    case 'reserve.skip':
      return `Отметить пропущенный взнос за ${String(p.slot_on)}`;
    case 'reserve.event.void':
      return `Отменить событие резерва: ${String(p.reason)}`;
    case 'reserve.cycle.close':
      return `Завершить цикл резерва от ${String(p.occurred_on)}`;
    case 'reserve.cycle.void':
      return `Отменить закрытие цикла: ${String(p.reason)}`;
    case 'reserve.allocate': {
      const reserve = state.cloud.entities.find(
        (x) => x.kind === 'reserve' && x.id === p.reserve_id,
      );
      const title = (reserve?.data as { title?: unknown } | undefined)?.title;
      const delta = Number(p.delta_minor);
      return `${delta > 0 ? 'Пополнить' : 'Освободить'} резерв «${typeof title === 'string' ? title : 'резерв'}» на ${amount(Math.abs(delta))}`;
    }
    case 'reserve.archive': {
      const reserve = state.cloud.entities.find(
        (x) => x.kind === 'reserve' && x.id === p.reserve_id,
      );
      const title = (reserve?.data as { title?: unknown } | undefined)?.title;
      return `Архивировать резерв «${typeof title === 'string' ? title : 'резерв'}»`;
    }
    case 'obligation.create':
      return `Создать обязательство «${String(p.title)}» на ${amount(p.amount_minor)}`;
    case 'account.create':
      return `Создать счёт «${String(p.name)}», начальный остаток ${amount(p.opening_minor)}`;
    case 'account.update':
      return `Изменить счёт «${accountName(p.account_id)}»: ${String(p.name)}`;
    case 'account.archive':
      return `Архивировать счёт «${accountName(p.account_id)}»`;
    case 'account.unarchive':
      return `Восстановить счёт «${accountName(p.account_id)}»`;
    case 'account.transfer':
      return `Перевести ${amount(p.amount_minor)}: «${accountName(p.from_account_id)}» → «${accountName(p.to_account_id)}»`;
    case 'settlement.batch': {
      const items = p.items as { amount_minor: number }[];
      return (
        'Оплата обязательств (' +
        items.length +
        ') · ' +
        amount(items.reduce((sum, row) => sum + row.amount_minor, 0)) +
        ' · ' +
        accountName(p.account_id)
      );
    }
    case 'transaction.correct':
      return 'Исправление суммы до ' + amount(p.amount_minor) + ' · ' + accountName(p.account_id);
    case 'transaction.record':
      return `${p.kind === 'income' ? 'Доход' : 'Расход'} ${amount(Math.abs(Number(p.signed_minor)))}: «${accountName(p.account_id)}»`;
    case 'transaction.reverse': {
      const original = state.cloud.entities.find(
        (x) => x.kind === 'transaction' && x.id === p.transaction_id,
      );
      const date = (original?.data as TransactionData | undefined)?.occurred_on;
      return `Отменить операцию${date ? ` от ${date}` : ''}: ${String(p.reason)}`;
    }
    case 'settlement.payment.record': {
      const obligation = state.cloud.entities.find(
        (x) => x.kind === 'obligation' && x.id === p.obligation_id,
      );
      const title = (obligation?.data as { title?: unknown } | undefined)?.title;
      return `Оплата «${typeof title === 'string' ? title : 'обязательство'}» на ${amount(p.amount_minor)}`;
    }
    case 'settlement.payment.void':
      return `Отмена оплаты: ${String(p.reason)}`;
    case 'loan.payment.record': {
      const loan = state.cloud.entities.find((x) => x.kind === 'loan' && x.id === p.loan_id);
      const title = (loan?.data as { title?: unknown } | undefined)?.title;
      return `Платёж по кредиту «${typeof title === 'string' ? title : 'кредит'}» на ${amount(p.amount_minor)}`;
    }
    case 'loan.payment.void':
      return `Отмена платежа по кредиту: ${String(p.reason)}`;
    default:
      return 'Операция ожидает проверки';
  }
}

import type { AddIntent } from './Toolbar';

export function OfflineSyncAccounts({
  actor,
  onBack,
  offlineOnly = false,
  onSessionRevoked,
  budgetMode: initialBudgetMode = false,
  allowOfflineBudgets = false,
  goalMode: initialGoalMode = false,
  allowOfflineGoals = false,
  cashflowMode: initialCashflowMode = false,
  allowOfflineCashflow = false,
  analyticsMode: initialAnalyticsMode = false,
  allowOfflineAnalytics = false,
  plannerMode = null,
  linkedAccount = false,
  accountOnly = false,
  onPendingChange,
  archivedPreferences,
  addIntent,
}: {
  actor: string;
  onBack: () => void;
  offlineOnly?: boolean;
  onSessionRevoked?: () => void;
  budgetMode?: boolean;
  allowOfflineBudgets?: boolean;
  goalMode?: boolean;
  allowOfflineGoals?: boolean;
  cashflowMode?: boolean;
  allowOfflineCashflow?: boolean;
  analyticsMode?: boolean;
  allowOfflineAnalytics?: boolean;
  plannerMode?: 'obligations' | 'loans' | null;
  linkedAccount?: boolean;
  accountOnly?: boolean;
  onPendingChange?: (pending: boolean) => void;
  archivedPreferences?: ArchivedPlannerPreferences;
  addIntent?: AddIntent | null;
}) {
  const controller = useRef<FinanceSyncController | null>(null);
  const onlineController = useRef<AccountOnlineController | null>(null);
  const submittingOnline = useRef(false);
  const mounted = useRef(true);
  const [password, setPassword] = useState('');
  const [credentialKind, setCredentialKind] = useState<'passphrase' | 'recoveryKey'>('passphrase');
  const [recovery, setRecovery] = useState('');
  const [savedRecovery, setSavedRecovery] = useState(false);
  const [recoveryPassphrase, setRecoveryPassphrase] = useState('');
  const [replacementRecovery, setReplacementRecovery] = useState('');
  const [confirmRecoveryChange, setConfirmRecoveryChange] = useState(false);
  const [state, setState] = useState<SyncState | null>(null);
  const [localBudgetMode, setLocalBudgetMode] = useState(false);
  const [localGoalMode, setLocalGoalMode] = useState(false);
  const [localCashflowMode, setLocalCashflowMode] = useState(false);
  const [localAnalyticsMode, setLocalAnalyticsMode] = useState(false);
  const analyticsMode =
    initialAnalyticsMode || (offlineOnly && allowOfflineAnalytics && localAnalyticsMode);
  const cashflowMode =
    !analyticsMode &&
    (initialCashflowMode || (offlineOnly && allowOfflineCashflow && localCashflowMode));
  const goalMode =
    !analyticsMode &&
    !cashflowMode &&
    (initialGoalMode || (offlineOnly && allowOfflineGoals && localGoalMode));
  const budgetMode =
    !analyticsMode &&
    !cashflowMode &&
    !goalMode &&
    (initialBudgetMode || (offlineOnly && allowOfflineBudgets && localBudgetMode));
  const [view, setView] = useState<AccountServerView | null>(null);
  const [busy, setBusy] = useState(false);
  const pendingDraft = useRef<{ id: string; action: string; profile: string } | null>(null);
  const [recoveredMutation, setRecoveredMutation] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(
    accountOnly ? 'Загрузка бюджета аккаунта…' : 'Для доступа нужна отдельная парольная фраза.',
  );
  const [online, setOnline] = useState(navigator.onLine);
  const [needsVerification, setNeedsVerification] = useState(offlineOnly);
  const [autoPaused, setAutoPaused] = useState(false);
  const [cashAccount, setCashAccount] = useState('');
  const [cashKind, setCashKind] = useState<'income' | 'expense'>('expense');
  const [cashAmount, setCashAmount] = useState('');
  const [cashDate, setCashDate] = useState(() =>
    accountOnly ? localCalendarDate(new Date()) : '',
  );
  const [cashVersion, bumpCash] = useState(0);
  const [category, setCategory] = useState('');
  const daily = useDaily(
    actor,
    accountOnly && online && !needsVerification && state?.onlineVerified && !goalMode
      ? state.cloud.profileId
      : '',
    state?.cloud.revision || 0,
    !!cashflowMode || !!analyticsMode,
  );
  const [cashNote, setCashNote] = useState('');
  const cashDetails = useRef<HTMLDetailsElement>(null);
  const reportPosition = useRef<ReportPosition | null>(null);
  const journalPosition = useRef<JournalPosition | null>(null);
  const journal = accountOnly && addIntent?.kind === 'journal';
  const focusedIntent = useRef<number | null>(null);
  useEffect(() => {
    if (
      !accountOnly ||
      !addIntent ||
      focusedIntent.current === addIntent.token ||
      !view ||
      !state?.onlineVerified ||
      !online ||
      needsVerification
    )
      return;
    if (addIntent.kind !== 'journal' && addIntent.kind !== 'record') return;
    const target =
      addIntent.kind === 'journal'
        ? document.getElementById('account-journal')
        : document.getElementById('plan-' + addIntent.recordId);
    if (!target) return;
    const frame = requestAnimationFrame(() => {
      if (!target.isConnected) return;
      focusedIntent.current = addIntent.token;
      if (target instanceof HTMLDetailsElement) target.open = true;
      if (
        addIntent.kind === 'journal' &&
        (document.activeElement?.getAttribute('role') === 'tab' ||
          target.contains(document.activeElement))
      )
        return;
      const focus = target instanceof HTMLDetailsElement ? target.querySelector('summary') : target;
      if (focus instanceof HTMLElement) {
        focus.focus({ preventScroll: true });
        if (addIntent.kind !== 'journal') focus.scrollIntoView({ block: 'start' });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [accountOnly, addIntent, view, state, online, needsVerification, plannerMode]);
  const consumedCashIntent = useRef<number | null>(null);
  useEffect(() => {
    if (
      !accountOnly ||
      !addIntent ||
      !['expense', 'income'].includes(addIntent.kind) ||
      consumedCashIntent.current === addIntent.token ||
      !view ||
      !state ||
      !cashDetails.current ||
      plannerMode ||
      busy ||
      !online ||
      needsVerification ||
      state.readOnly ||
      !state.onlineVerified ||
      state.onlinePending ||
      state.status === 'CONFLICT'
    )
      return;
    consumedCashIntent.current = addIntent.token;
    setCashKind(addIntent.kind === 'income' ? 'income' : 'expense');
    setCashAccount('');
    setCashAmount('');
    setCashDate(localCalendarDate(new Date()));
    setCashNote('');
    bumpCash((x) => x + 1);
    setCategory('');
    cashDetails.current.open = true;
    cashDetails.current.querySelector<HTMLInputElement>('form input')?.focus();
  }, [accountOnly, addIntent, view, state, plannerMode, busy, online, needsVerification]);
  const paymentRef = useRef<HTMLDetailsElement>(null),
    reverseRef = useRef<HTMLDetailsElement>(null);
  const space = captureFinanceSpace();
  const spaceName = space?.type === 'family' ? 'Семейный бюджет · ' + space.name : 'Личный бюджет';
  const [reverseId, setReverseId] = useState('');
  const [reverseReason, setReverseReason] = useState('');
  const [paymentObligation, setPaymentObligation] = useState('');
  const [paymentAccount, setPaymentAccount] = useState('');
  const [paymentAmount, setPaymentAmount] = useState('');
  const [paymentDate, setPaymentDate] = useState('');
  const [paymentOccurrence, setPaymentOccurrence] = useState('');
  const [paymentReserve, setPaymentReserve] = useState('');
  const [paymentReservedUsed, setPaymentReservedUsed] = useState('0');
  const [paymentOrigin, setPaymentOrigin] = useState<AddIntent['payment']>();
  // A collapsed form survives a foreground refresh. Never submit the old
  // occurrence against the refreshed ledger revision.
  const stalePayment =
    !!paymentOrigin &&
    (paymentOrigin.actor !== actor ||
      paymentOrigin.profile !== state?.cloud.profileId ||
      paymentOrigin.revision !== state?.cloud.revision ||
      state?.readOnly);
  useEffect(() => {
    if (!stalePayment || busy) return;
    setPaymentOrigin(undefined);
    setPaymentObligation('');
    setPaymentOccurrence('');
    setPaymentDate('');
    setPaymentAmount('');
    setPaymentAccount('');
    setPaymentReserve('');
    setPaymentReservedUsed('0');
    if (paymentAmount) setMessage('План изменился. Откройте платёж заново.');
  }, [stalePayment, busy, paymentAmount]);
  const [loanId, setLoanId] = useState('');
  const [loanAccount, setLoanAccount] = useState('');
  const [loanAmount, setLoanAmount] = useState('');
  const [loanDate, setLoanDate] = useState('');
  const [loanStrategy, setLoanStrategy] = useState<'term' | 'amount'>('term');
  const [obligationTitle, setObligationTitle] = useState('');
  const [obligationDirection, setObligationDirection] = useState<'expense' | 'income'>('expense');
  const [obligationAmount, setObligationAmount] = useState('');
  const [obligationDate, setObligationDate] = useState('');
  const [obligationRecurrence, setObligationRecurrence] = useState<'none' | 'month' | 'year'>(
    'none',
  );
  const [allocationReserve, setAllocationReserve] = useState('');
  const [allocationAmount, setAllocationAmount] = useState('');
  const [allocationDate, setAllocationDate] = useState('');
  const [allocationKind, setAllocationKind] = useState<'contribution' | 'release'>('contribution');
  const [reserveTitle, setReserveTitle] = useState('');
  const [reserveObligation, setReserveObligation] = useState('');
  const [reserveAccount, setReserveAccount] = useState('');
  const [reserveTarget, setReserveTarget] = useState('');
  const [reserveOpened, setReserveOpened] = useState('');
  const [reserveDue, setReserveDue] = useState('');
  const [reservePeriod, setReservePeriod] = useState('1');
  const [reserveDay, setReserveDay] = useState('');
  const [reserveMode, setReserveMode] = useState<'auto' | 'fixed'>('auto');
  const [reserveFixed, setReserveFixed] = useState('');
  const [reserveOpening, setReserveOpening] = useState('0');
  const [editReserveId, setEditReserveId] = useState('');
  const [editReserveTitle, setEditReserveTitle] = useState('');
  const [editReserveTarget, setEditReserveTarget] = useState('');
  const [editReserveDate, setEditReserveDate] = useState('');
  const [editReserveDue, setEditReserveDue] = useState('');
  const [editReservePeriod, setEditReservePeriod] = useState('');
  const [editReserveDay, setEditReserveDay] = useState('');
  const [editReserveMode, setEditReserveMode] = useState<'auto' | 'fixed'>('auto');
  const [editReserveFixed, setEditReserveFixed] = useState('');
  const [skipReserveId, setSkipReserveId] = useState('');
  const [skipSlot, setSkipSlot] = useState('');
  const [skipDate, setSkipDate] = useState('');
  const [voidReserveId, setVoidReserveId] = useState('');
  const [voidReserveEvent, setVoidReserveEvent] = useState('');
  const [voidReserveDate, setVoidReserveDate] = useState('');
  const [voidReserveReason, setVoidReserveReason] = useState('');
  const [cycleReserveId, setCycleReserveId] = useState('');
  const [cycleDate, setCycleDate] = useState('');
  const [cycleReason, setCycleReason] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retries = useRef(0);
  const busyRetries = useRef(0);
  const sending = useRef(false);
  const syncChannel = useRef<BroadcastChannel | null>(null);

  useEffect(() => {
    mounted.current = true;
    const onOnline = () => {
      const connected = navigator.onLine;
      setOnline(connected);
      if (connected) {
        retries.current = 0;
        setAutoPaused(false);
      } else {
        controller.current?.markOffline();
        onlineController.current?.markOffline();
        setNeedsVerification(true);
      }
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOnline);
    return () => {
      mounted.current = false;
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOnline);
      if (timer.current !== null) clearTimeout(timer.current);
      controller.current?.close();
      controller.current = null;
      onlineController.current?.close();
      onlineController.current = null;
    };
  }, []);

  const instance = useCallback(() => {
    if (!controller.current)
      controller.current = new FinanceSyncController({
        ...(offlineOnly ? { lastVerifiedActorUserId: actor } : { verifiedActorUserId: actor }),
        onClose: () => {
          controller.current = null;
          if (mounted.current) {
            setState(null);
            setView(null);
            setPassword('');
            setRecovery('');
            setRecoveryPassphrase('');
            setReplacementRecovery('');
            setMessage('Доступ к аккаунту отозван. Войдите снова.');
            onSessionRevoked?.();
          }
        },
      });
    return controller.current;
  }, [actor, offlineOnly, onSessionRevoked]);
  const show = useCallback(
    (value: SyncState) => {
      const snapshot = {
        schema_version: 1,
        profile_id: value.cloud.profileId,
        currency: 'RUB',
        revision: value.cloud.revision,
        entities: value.cloud.entities,
        next_cursor: null,
      };
      const decoded = decodeCompleteFinanceState(snapshot, value.cloud.profileId, actor);
      if (!mounted.current) return;
      setState(value);
      setView(decoded);
      if (accountOnly) onPendingChange?.(submittingOnline.current || Boolean(value.onlinePending));
    },
    [actor, accountOnly, onPendingChange],
  );
  const showError = useCallback((error: unknown) => {
    if (!mounted.current) return;
    if (!controller.current && !onlineController.current) {
      setMessage('Доступ к аккаунту отозван. Войдите снова.');
      return;
    }
    if (onlineController.current) {
      if ((error as { code?: string } | null)?.code === 'DISPLAY_WRITE_ERROR') return;
      if (submittingOnline.current) {
        setMessage('Проверьте результат перед следующим действием.');
        return;
      }
      const code = (error as { code?: string } | null)?.code;
      if (error instanceof SnapshotError) {
        setMessage(snapshotMessage(error));
        return;
      }
      if (code === 'ACCOUNT_CONFLICT') {
        setMessage(
          (error as { staleRevision?: boolean }).staleRevision
            ? 'Данные изменены на другом устройстве. Обновите данные и сравните изменения.'
            : 'Не удалось сохранить. Обновите данные и проверьте ввод.',
        );
        return;
      }
      setMessage('Не удалось выполнить действие. Проверьте ввод и подключение.');
      return;
    }
    setMessage(
      error instanceof Error ? error.message.replace(/^SYNC_HOLD: /, '') : 'Ошибка синхронизации',
    );
  }, []);

  const create = async () => {
    if (busy || !password) return;
    setBusy(true);
    try {
      const result = await instance().createLocal(password, true);
      if (!mounted.current) return;
      setRecovery(result.recoveryKey);
      setSavedRecovery(false);
      setMessage(
        'Сохраните ключ восстановления вне браузера. Без него и парольной фразы копию не открыть.',
      );
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const unlock = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !password || (recovery && !savedRecovery)) return;
    setBusy(true);
    try {
      const credential =
        credentialKind === 'passphrase' ? { passphrase: password } : { recoveryKey: password };
      const opened = offlineOnly
        ? await instance().unlockOffline(credential)
        : await instance().unlock(credential);
      show(opened as SyncState);
      setPassword('');
      setRecovery('');
      setMessage(
        offlineOnly
          ? 'Открыта локальная копия последнего подтверждённого аккаунта.'
          : 'Показаны подтверждённые сервером остатки.',
      );
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const read = useCallback(async () => {
    if (accountOnly) {
      if (onlineController.current) {
        try {
          show(onlineView(onlineController.current.read()));
        } catch (error) {
          showError(error);
        }
      }
      return;
    }
    if (!controller.current) return;
    try {
      show((await controller.current.read()) as SyncState);
    } catch (error) {
      showError(error);
    }
  }, [accountOnly, show, showError]);
  const announce = useCallback(() => {
    try {
      syncChannel.current?.postMessage('changed');
    } catch {
      /* Local queue remains authoritative. */
    }
  }, []);
  useEffect(() => {
    try {
      const channel = new BroadcastChannel('fh-finance-sync-v1');
      syncChannel.current = channel;
      channel.onmessage = (event) => {
        if (event.data !== 'changed' || !controller.current) return;
        void controller.current
          .read()
          .then((value) => show(value as SyncState))
          .catch(() => {});
      };
      return () => {
        channel.close();
        if (syncChannel.current === channel) syncChannel.current = null;
      };
    } catch {
      return undefined;
    }
  }, [show]);
  const refresh = async () => {
    if (accountOnly) {
      const current = onlineController.current;
      if (busy || !current || !online) return;
      setBusy(true);
      try {
        show(onlineView(await current.refresh()));
        setNeedsVerification(false);
        setMessage('Данные аккаунта обновлены.');
      } catch (error) {
        await read();
        showError(error);
      } finally {
        if (mounted.current) setBusy(false);
      }
      return;
    }
    if (busy || !controller.current) return;
    setBusy(true);
    try {
      show((await controller.current.refresh()) as SyncState);
      setNeedsVerification(false);
      announce();
      setMessage('Серверные данные обновлены.');
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  useEffect(() => {
    if (!online || !needsVerification || !state || !controller.current) return;
    let active = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let networkAttempts = 0;
    const verify = () => {
      if (!active || !controller.current || !navigator.onLine) return;
      void controller.current
        .refresh()
        .then((value) => {
          if (!active || !mounted.current) return;
          show(value as SyncState);
          setNeedsVerification(false);
          setMessage('Сессия и серверный снимок подтверждены.');
        })
        .catch((error) => {
          if (!active) return;
          if (isSyncBusy(error) && attempts++ < 20) retry = setTimeout(verify, 250);
          else if (isSyncNetwork(error) && networkAttempts < 5) {
            showError(error);
            const delay =
              Math.min(1000 * 2 ** networkAttempts++, 16000) * (0.75 + Math.random() * 0.5);
            retry = setTimeout(verify, delay);
          } else showError(error);
        });
    };
    verify();
    return () => {
      active = false;
      if (retry !== undefined) clearTimeout(retry);
    };
  }, [online, needsVerification, Boolean(state), show, showError]);
  // The account-only path never constructs or unlocks a local vault. Keep the
  // same financial forms and independent receipt validation, without a second
  // authoritative source or an automatic offline retry.
  const openAccount = useCallback(async () => {
    if (!accountOnly || !navigator.onLine || onlineController.current) return;
    const current: AccountOnlineController = new AccountOnlineController({
      verifiedActorUserId: actor,
      onClose: () => {
        if (onlineController.current !== current) return;
        onlineController.current = null;
        if (mounted.current) {
          onPendingChange?.(false);
          setState(null);
          setView(null);
          onSessionRevoked?.();
        }
      },
    });
    onlineController.current = current;
    setBusy(true);
    try {
      const result = await current.open();
      if (mounted.current && onlineController.current === current) {
        show(onlineView(result));
        setNeedsVerification(false);
        setMessage('Данные аккаунта загружены.');
      }
    } catch (error) {
      if (mounted.current && onlineController.current === current) {
        onlineController.current = null;
        current.close();
        setMessage(
          error instanceof SnapshotError
            ? snapshotMessage(error)
            : 'Не удалось открыть бюджет аккаунта. Проверьте подключение и доступ.',
        );
      }
    } finally {
      if (mounted.current && (!onlineController.current || onlineController.current === current))
        setBusy(false);
    }
  }, [accountOnly, actor, onSessionRevoked, show, onPendingChange]);

  useEffect(() => {
    if (accountOnly && online && !onlineController.current) void openAccount();
  }, [accountOnly, online, openAccount]);

  useEffect(() => {
    if (!accountOnly || !state || !online || busy || state.onlinePending) return;
    let active = true;
    let reading = false;
    const hasEditor = () =>
      Boolean(
        document.querySelector(
          '#offline-sync-main details[open] form, #offline-sync-main [role="dialog"], #offline-sync-main form[aria-label="Редактор планировщика"], #offline-sync-main form[aria-label="Редактор способов оплаты"], #offline-sync-main form[aria-label="Редактор настроек бюджета"]',
        ),
      );
    const load = () => {
      const current = onlineController.current;
      if (
        !active ||
        reading ||
        !current ||
        !navigator.onLine ||
        hasEditor() ||
        document.querySelector<HTMLElement>('#offline-sync-main')?.style.display === 'none'
      )
        return;
      reading = true;
      void current
        .refresh()
        .then((value) => {
          if (active && mounted.current && onlineController.current === current) {
            show(onlineView(value));
            setNeedsVerification(false);
          }
        })
        .catch((error: unknown) => {
          if (!active || onlineController.current !== current) return;
          if ((error as { code?: string })?.code === 'ACCOUNT_BUSY') return;
          showError(error);
          void read();
        })
        .finally(() => {
          reading = false;
        });
    };
    if (needsVerification || !state.onlineVerified) load();
    window.addEventListener(FOREGROUND_ACCOUNT_REFRESH_EVENT, load);
    return () => {
      active = false;
      window.removeEventListener(FOREGROUND_ACCOUNT_REFRESH_EVENT, load);
    };
  }, [
    accountOnly,
    Boolean(state),
    state?.onlinePending,
    state?.onlineVerified,
    online,
    busy,
    needsVerification,
    show,
    showError,
    read,
  ]);

  const settleOnlinePending = async (cancel: boolean) => {
    const current = onlineController.current;
    if (!current || busy || !online || !state?.onlinePending) return;
    if (cancel && !window.confirm('Проверить и отменить только ещё не проведённую операцию?'))
      return;
    setBusy(true);
    try {
      if (cancel) await current.cancelPending(true);
      else {
        const receipt = await current.retryPending();
        const draft = pendingDraft.current;
        if (!mounted.current || onlineController.current !== current) return;
        if (draft && draft.id === receipt.mutationId && draft.profile === state.cloud.profileId) {
          setRecoveredMutation(draft.id);
          switch (draft.action) {
            case 'transaction.record':
              setCashAmount('');
              setCashNote('');
              bumpCash((x) => x + 1);
              setCategory('');
              break;
            case 'reserve.allocate':
              setAllocationAmount('');
              break;
            case 'loan.payment.record':
              setLoanAmount('');
              break;
            case 'settlement.payment.record':
              setPaymentAmount('');
              setPaymentReserve('');
              setPaymentReservedUsed('0');
              break;
          }
        }
      }
      pendingDraft.current = null;
      await read();
      setNeedsVerification(false);
      setMessage(cancel ? 'Отмена подтверждена сервером.' : 'Операция подтверждена сервером.');
      window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));
    } catch (error) {
      await read();
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const reissueRecovery = async () => {
    if (!controller.current || busy || !confirmRecoveryChange || !recoveryPassphrase) return;
    setBusy(true);
    try {
      const result = await controller.current.reissueRecovery(recoveryPassphrase);
      if (!mounted.current) return;
      setReplacementRecovery(result.recoveryKey);
      setRecoveryPassphrase('');
      setConfirmRecoveryChange(false);
      setMessage('Сохраните новый ключ вне браузера: предыдущий ключ больше не действует.');
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const send = useCallback(async () => {
    const current = controller.current;
    if (!current || !navigator.onLine || sending.current) return;
    sending.current = true;
    try {
      const result = await current.dispatchOnce();
      if (!mounted.current) return;
      if (result.status === 'DURABLY_CONFIRMED') {
        retries.current = 0;
        busyRetries.current = 0;
        try {
          show((await current.refresh()) as SyncState);
        } catch {
          await read();
        }
        setMessage('Операция подтверждена сервером.');
        announce();
      } else {
        await read();
        announce();
        if (result.status === 'RETRY_SAME_UUID' && retries.current++ < 5 && result.retryDelayMs) {
          timer.current = setTimeout(() => {
            timer.current = null;
            void send();
          }, result.retryDelayMs);
          setMessage('Нет связи с сервером. Операция сохранена и будет повторена.');
        } else if (result.status === 'LEASE_BUSY') {
          setAutoPaused(true);
          setMessage('Другая вкладка отправляет операцию.');
        } else if (result.status !== 'EMPTY_OUTBOX') {
          setAutoPaused(true);
          setMessage('Операция сохранена. Проверьте состояние синхронизации.');
        }
      }
    } catch (error) {
      if (isSyncBusy(error) && busyRetries.current++ < 20 && navigator.onLine) {
        timer.current = setTimeout(() => {
          timer.current = null;
          void send();
        }, 250);
      } else {
        busyRetries.current = 0;
        setAutoPaused(true);
        showError(error);
      }
    } finally {
      sending.current = false;
    }
  }, [announce, read, show, showError]);
  useEffect(() => {
    if (
      !state?.outbox.length ||
      state.status === 'CONFLICT' ||
      !online ||
      needsVerification ||
      autoPaused ||
      timer.current !== null
    )
      return;
    const id = setTimeout(() => {
      timer.current = null;
      void send();
    }, 300);
    timer.current = id;
    return () => {
      clearTimeout(id);
      if (timer.current === id) timer.current = null;
    };
  }, [
    state?.bundleEpoch,
    state?.outbox.length,
    state?.status,
    online,
    needsVerification,
    autoPaused,
    send,
  ]);

  // #238: refresh an explicitly unlocked encrypted cache while a read-only
  // forecast or analytics screen is active. Never auto-rebase an edit form or
  // take over a pending/conflicting command; existing queue recovery owns those.
  useEffect(() => {
    if (
      (!analyticsMode && !cashflowMode && !linkedAccount) ||
      offlineOnly ||
      !online ||
      needsVerification ||
      busy ||
      !state?.onlineVerified ||
      state.outbox.length !== 0 ||
      state.conflicts.length !== 0
    )
      return;
    let active = true;
    let reading = false;
    const hasOpenEditor = () =>
      linkedAccount &&
      Boolean(
        document.querySelector(
          '#offline-sync-main details[open] form, #offline-sync-main [role="dialog"], #offline-sync-main form[aria-label="Редактор планировщика"], #offline-sync-main form[aria-label="Редактор способов оплаты"], #offline-sync-main form[aria-label="Редактор настроек бюджета"]',
        ),
      );
    const refreshVisible = () => {
      const current = controller.current;
      if (
        !active ||
        reading ||
        !current ||
        hasOpenEditor() ||
        sending.current ||
        timer.current !== null ||
        document.visibilityState !== 'visible' ||
        !navigator.onLine
      )
        return;
      reading = true;
      void current
        .refresh()
        .then((value) => {
          if (active && mounted.current && controller.current === current && !hasOpenEditor())
            show(value as SyncState);
        })
        .catch((error: unknown) => {
          if (!active || controller.current !== current || isSyncBusy(error)) return;
          current.markOffline();
          setNeedsVerification(true);
          showError(error);
        })
        .finally(() => {
          reading = false;
        });
    };
    window.addEventListener(FOREGROUND_ACCOUNT_REFRESH_EVENT, refreshVisible);
    return () => {
      active = false;
      window.removeEventListener(FOREGROUND_ACCOUNT_REFRESH_EVENT, refreshVisible);
    };
  }, [
    analyticsMode,
    cashflowMode,
    linkedAccount,
    offlineOnly,
    online,
    needsVerification,
    busy,
    state?.onlineVerified,
    state?.outbox.length,
    state?.conflicts.length,
    show,
    showError,
  ]);

  const enqueue = async (command: Command) => {
    if (accountOnly) {
      const current = onlineController.current;
      if (
        !current ||
        !online ||
        !state?.onlineVerified ||
        state.readOnly ||
        state.onlinePending ||
        submittingOnline.current
      )
        throw Error('Нет подтверждённого доступа к записи. Обновите данные аккаунта.');
      submittingOnline.current = true;
      setSaving(true);
      setMessage('');
      onPendingChange?.(true);
      try {
        await current.submit(command);
        setMessage('Операция подтверждена сервером.');
      } catch (error) {
        const failed = current === onlineController.current ? current.read() : null;
        const code = (error as { code?: string } | null)?.code;
        pendingDraft.current =
          failed?.pendingMutationId === command.client_mutation_id
            ? {
                id: command.client_mutation_id,
                profile: state.cloud.profileId,
                action: command.action,
              }
            : null;
        const notice = failed?.pendingMutationId
          ? 'Результат операции требует проверки. Не повторяйте операцию.'
          : code === 'ACCOUNT_CONFLICT' && (error as { staleRevision?: boolean }).staleRevision
            ? 'Данные изменены на другом устройстве. Обновите данные и сравните изменения.'
            : 'Не удалось сохранить. Обновите данные и проверьте ввод.';
        if (failed && mounted.current) setMessage(notice);
        throw Object.assign(new Error(notice), { code: 'DISPLAY_WRITE_ERROR' });
      } finally {
        submittingOnline.current = false;
        try {
          await read();
        } finally {
          if (mounted.current) setSaving(false);
        }
      }
      window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));
      return;
    }
    if (!controller.current) throw Error('Локальная копия заблокирована');
    await controller.current.enqueue(command);
    await read();
    announce();
    if (mounted.current) setMessage('Операция сохранена на устройстве и ожидает отправки.');
  };
  const createAccount = (x: AccountCreation) =>
    enqueue({
      schema_version: 2,
      client_mutation_id: crypto.randomUUID(),
      base_revision: x.baseRevision,
      action: 'account.create',
      expected_entity_revisions: {},
      payload: {
        id: crypto.randomUUID(),
        name: x.name,
        kind: x.kind,
        currency: 'RUB',
        opening_minor: x.openingMinor,
      },
    });
  const updateAccount = (x: AccountModification) =>
    enqueue({
      schema_version: 2,
      client_mutation_id: crypto.randomUUID(),
      base_revision: x.baseRevision,
      action: 'account.update',
      expected_entity_revisions: { [x.accountId]: x.expectedEntityRevision },
      payload: { account_id: x.accountId, name: x.name, kind: x.kind },
    });
  const archive = (x: AccountArchive, restore: boolean) =>
    enqueue({
      schema_version: 2,
      client_mutation_id: crypto.randomUUID(),
      base_revision: x.baseRevision,
      action: restore ? 'account.unarchive' : 'account.archive',
      expected_entity_revisions: { [x.accountId]: x.expectedEntityRevision },
      payload: { account_id: x.accountId },
    });
  const transfer = (x: AccountTransfer) =>
    enqueue({
      schema_version: 1,
      client_mutation_id: crypto.randomUUID(),
      base_revision: x.baseRevision,
      action: 'account.transfer',
      expected_entity_revisions: x.expectedEntityRevisions,
      payload: {
        ...(x.planningVersion !== undefined ? { planning_version: x.planningVersion } : {}),
        from_account_id: x.fromAccountId,
        to_account_id: x.toAccountId,
        amount_minor: x.amountMinor,
        occurred_on: x.occurredOn,
      },
    });

  const recordCashMovement = async (event: FormEvent) => {
    event.preventDefault();
    if (
      !state ||
      busy ||
      state.status === 'CONFLICT' ||
      (accountOnly &&
        (!online || needsVerification || !state.onlineVerified || Boolean(state.onlinePending)))
    )
      return;
    const account = state.cloud.entities.find(
      (entity) => entity.kind === 'account' && entity.id === cashAccount,
    );
    const data = account?.data as
      { archived_at?: unknown; reserved_minor?: unknown; available_minor?: unknown } | undefined;
    try {
      if (!account || data?.archived_at !== null) throw Error('Выберите действующий счёт');
      const amount = parseRubMinor(cashAmount);
      if (amount <= 0) throw Error('Укажите сумму больше нуля');
      if (!isValidLedgerDate(cashDate)) throw Error('Укажите корректную дату');
      if (
        cashKind === 'expense' &&
        typeof data.reserved_minor === 'number' &&
        data.reserved_minor > 0 &&
        (typeof data.available_minor !== 'number' || data.available_minor < amount)
      )
        throw Error('Расход затронет зарезервированные средства');
      if (cashNote.length > 500) throw Error('Примечание слишком длинное');
      const transactionId = crypto.randomUUID();
      const current = onlineController.current;
      setBusy(true);
      await enqueue({
        schema_version: 2,
        client_mutation_id: crypto.randomUUID(),
        base_revision: state.cloud.revision,
        action: 'transaction.record',
        expected_entity_revisions: { [account.id]: account.entity_revision },
        payload: {
          id: transactionId,
          account_id: account.id,
          kind: cashKind,
          signed_minor: cashKind === 'expense' ? -amount : amount,
          occurred_on: cashDate,
          ...(cashNote ? { note: cashNote } : {}),
        },
      });
      if (mounted.current) {
        setCashAmount('');
        setCashNote('');
        bumpCash((x) => x + 1);
        setCategory('');
      }

      if (
        accountOnly &&
        current &&
        current === onlineController.current &&
        mounted.current &&
        category &&
        cashKind === 'expense' &&
        state.canBudget
      ) {
        try {
          const latest = onlineView(current.read());
          if (
            latest.cloud.profileId !== state.cloud.profileId ||
            !latest.cloud.entities.some((e) => e.id === transactionId && e.kind === 'transaction')
          )
            throw Error();
          await enqueue({
            schema_version: 2,
            client_mutation_id: crypto.randomUUID(),
            base_revision: latest.cloud.revision,
            action: 'budget.category.assign',
            expected_entity_revisions: { [transactionId]: 1 },
            payload: { transaction_id: transactionId, category_id: category },
          });
        } catch {
          if (mounted.current)
            setMessage(
              'Расход сохранён. Назначение категории не подтверждено. Проверьте раздел «Бюджеты», не повторяйте расход.',
            );
        }
      }
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const reverseCashMovement = async (event: FormEvent) => {
    event.preventDefault();
    if (
      !state ||
      busy ||
      state.status === 'CONFLICT' ||
      (accountOnly &&
        (!online || needsVerification || !state.onlineVerified || Boolean(state.onlinePending)))
    )
      return;
    try {
      const original = state.cloud.entities.find(
        (x) => x.kind === 'transaction' && x.id === reverseId,
      );
      const data = original?.data as TransactionData | undefined;
      const settlementId =
        data?.kind === 'payment' && !data.payment_link?.loan_payment_id
          ? data.payment_link?.settlement_id
          : null;
      const loanPaymentId =
        data?.kind === 'payment' && !data.payment_link?.settlement_id
          ? data.payment_link?.loan_payment_id
          : null;
      if (
        !original ||
        !data ||
        (!['income', 'expense', 'adjustment', 'transfer'].includes(data.kind || '') &&
          !settlementId &&
          !loanPaymentId) ||
        !Array.isArray(data.postings) ||
        !data.postings.length ||
        data.postings.length > 2 ||
        state.cloud.entities.some(
          (x) =>
            x.kind === 'transaction' &&
            (x.data as TransactionData)?.reversed_transaction_id === reverseId,
        )
      ) {
        throw Error('Операция недоступна для отмены');
      }
      if (!reverseReason.trim() || reverseReason.length > 500)
        throw Error('Укажите причину отмены');
      const revisions: Record<string, number> = { [original.id]: original.entity_revision };
      for (const posting of data.postings) {
        const account = state.cloud.entities.find(
          (x) => x.kind === 'account' && x.id === posting.account_id,
        );
        if (!account || Object.hasOwn(revisions, account.id))
          throw Error('Счёт операции недоступен');
        revisions[account.id] = account.entity_revision;
      }
      let action = 'transaction.reverse';
      let schemaVersion = 1;
      let payload: Record<string, unknown> = {
        transaction_id: original.id,
        reason: reverseReason.trim(),
      };
      if (settlementId) {
        if (data.postings.length !== 1) throw Error('Проводка оплаты недоступна');
        const fact = state.cloud.entities.find(
          (x) => x.kind === 'settlement' && x.id === settlementId,
        );
        if (
          !fact ||
          (fact.data as { voided_at?: unknown })?.voided_at !== null ||
          Object.hasOwn(revisions, fact.id)
        ) {
          throw Error('Факт оплаты недоступен для отмены');
        }
        revisions[fact.id] = fact.entity_revision;
        const reserves = state.cloud.entities.filter((x) => {
          if (x.kind !== 'reserve') return false;
          const log = (x.data as { event_log?: Array<{ kind?: string; transaction_id?: string }> })
            ?.event_log;
          return (
            Array.isArray(log) &&
            log.some((item) => item.kind === 'payment' && item.transaction_id === original.id)
          );
        });
        if (
          reserves.length > 1 ||
          (data.reserve_allocation &&
            (reserves.length !== 1 || reserves[0]?.id !== data.reserve_allocation.reserve_id))
        ) {
          throw Error('Связь с резервом не подтверждена');
        }
        payload = {
          transaction_id: original.id,
          fact_id: fact.id,
          account_id: data.postings[0]!.account_id,
          reason: reverseReason.trim(),
        };
        if (reserves.length === 1) {
          if (Object.hasOwn(revisions, reserves[0]!.id)) throw Error('Некорректная связь резерва');
          revisions[reserves[0]!.id] = reserves[0]!.entity_revision;
          payload.reserve_id = reserves[0]!.id;
        }
        action = 'settlement.payment.void';
        schemaVersion = 2;
      } else if (loanPaymentId) {
        if (data.postings.length !== 1 || data.reserve_allocation)
          throw Error('Проводка кредита недоступна');
        const fact = state.cloud.entities.find(
          (x) => x.kind === 'loan_payment' && x.id === loanPaymentId,
        );
        if (
          !fact ||
          (fact.data as { voided_at?: unknown })?.voided_at !== null ||
          Object.hasOwn(revisions, fact.id)
        )
          throw Error('Факт платежа недоступен для отмены');
        revisions[fact.id] = fact.entity_revision;
        payload = {
          transaction_id: original.id,
          fact_id: fact.id,
          account_id: data.postings[0]!.account_id,
          reason: reverseReason.trim(),
        };
        action = 'loan.payment.void';
        schemaVersion = 2;
      }
      setBusy(true);
      await enqueue({
        schema_version: schemaVersion,
        client_mutation_id: crypto.randomUUID(),
        base_revision: state.cloud.revision,
        action,
        expected_entity_revisions: revisions,
        payload,
      });
      if (mounted.current) {
        setReverseId('');
        setReverseReason('');
      }
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const changeReserveCycle = async (closing: boolean) => {
    if (
      !state ||
      busy ||
      state.status === 'CONFLICT' ||
      (accountOnly &&
        (!online || needsVerification || !state.onlineVerified || Boolean(state.onlinePending)))
    )
      return;
    try {
      const reserve = state.cloud.entities.find(
        (x) => x.kind === 'reserve' && x.id === cycleReserveId,
      );
      const data = reserve?.data as
        { title?: unknown; archived_at?: unknown; period_months?: unknown } | undefined;
      if (
        !reserve ||
        data?.archived_at !== null ||
        typeof data.period_months !== 'number' ||
        !isValidLedgerDate(cycleDate) ||
        (!closing && (!cycleReason.trim() || cycleReason.length > 500))
      )
        throw Error('Проверьте резерв, дату и причину отмены');
      if (
        !window.confirm(
          `${closing ? 'Завершить цикл' : 'Отменить закрытие цикла'} резерва «${String(data.title)}»?`,
        )
      )
        return;
      const payload: Record<string, unknown> = { reserve_id: reserve.id, occurred_on: cycleDate };
      if (!closing) payload.reason = cycleReason.trim();
      setBusy(true);
      await enqueue({
        schema_version: 2,
        client_mutation_id: crypto.randomUUID(),
        base_revision: state.cloud.revision,
        action: closing ? 'reserve.cycle.close' : 'reserve.cycle.void',
        expected_entity_revisions: { [reserve.id]: reserve.entity_revision },
        payload,
      });
      if (mounted.current && !closing) setCycleReason('');
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const voidReserveEventAction = async (event: FormEvent) => {
    event.preventDefault();
    if (
      !state ||
      busy ||
      state.status === 'CONFLICT' ||
      (accountOnly &&
        (!online || needsVerification || !state.onlineVerified || Boolean(state.onlinePending)))
    )
      return;
    try {
      const reserve = state.cloud.entities.find(
        (x) => x.kind === 'reserve' && x.id === voidReserveId,
      );
      const data = reserve?.data as
        | {
            archived_at?: unknown;
            account_id?: unknown;
            cycle_number?: unknown;
            event_log?: Array<{
              id?: string;
              kind?: string;
              cycle_number?: number;
              target_event_id?: string;
            }>;
          }
        | undefined;
      const account = state.cloud.entities.find(
        (x) => x.kind === 'account' && x.id === data?.account_id,
      );
      const original = data?.event_log?.find((entry) => entry.id === voidReserveEvent);
      if (
        !reserve ||
        data?.archived_at !== null ||
        !account ||
        !original ||
        !['skip', 'contribution', 'release'].includes(String(original.kind)) ||
        original.cycle_number !== data.cycle_number ||
        data.event_log?.some(
          (entry) => entry.kind === 'void' && entry.target_event_id === original.id,
        ) ||
        !isValidLedgerDate(voidReserveDate) ||
        !voidReserveReason.trim() ||
        voidReserveReason.length > 500
      )
        throw Error('Проверьте событие, дату и причину отмены');
      setBusy(true);
      await enqueue({
        schema_version: 2,
        client_mutation_id: crypto.randomUUID(),
        base_revision: state.cloud.revision,
        action: 'reserve.event.void',
        expected_entity_revisions: {
          [reserve.id]: reserve.entity_revision,
          [account.id]: account.entity_revision,
        },
        payload: {
          reserve_id: reserve.id,
          account_id: account.id,
          target_event_id: original.id,
          occurred_on: voidReserveDate,
          reason: voidReserveReason.trim(),
        },
      });
      if (mounted.current) {
        setVoidReserveEvent('');
        setVoidReserveReason('');
      }
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const skipReserveContribution = async (event: FormEvent) => {
    event.preventDefault();
    if (
      !state ||
      busy ||
      state.status === 'CONFLICT' ||
      (accountOnly &&
        (!online || needsVerification || !state.onlineVerified || Boolean(state.onlinePending)))
    )
      return;
    try {
      const reserve = state.cloud.entities.find(
        (x) => x.kind === 'reserve' && x.id === skipReserveId,
      );
      const data = reserve?.data as { archived_at?: unknown; period_months?: unknown } | undefined;
      if (
        !reserve ||
        data?.archived_at !== null ||
        typeof data.period_months !== 'number' ||
        !isValidLedgerDate(skipSlot) ||
        !isValidLedgerDate(skipDate)
      )
        throw Error('Выберите резерв и укажите корректные даты');
      setBusy(true);
      await enqueue({
        schema_version: 2,
        client_mutation_id: crypto.randomUUID(),
        base_revision: state.cloud.revision,
        action: 'reserve.skip',
        expected_entity_revisions: { [reserve.id]: reserve.entity_revision },
        payload: { reserve_id: reserve.id, slot_on: skipSlot, occurred_on: skipDate },
      });
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const updateReserve = async (event: FormEvent) => {
    event.preventDefault();
    if (
      !state ||
      busy ||
      state.status === 'CONFLICT' ||
      (accountOnly &&
        (!online || needsVerification || !state.onlineVerified || Boolean(state.onlinePending)))
    )
      return;
    try {
      const reserve = state.cloud.entities.find(
        (x) => x.kind === 'reserve' && x.id === editReserveId,
      );
      const data = reserve?.data as
        | {
            archived_at?: unknown;
            first_due_on?: unknown;
            period_months?: unknown;
            due_day?: unknown;
            contribution_mode?: unknown;
            fixed_monthly_minor?: unknown;
          }
        | undefined;
      const target = parseRubMinor(editReserveTarget);
      if (
        !reserve ||
        data?.archived_at !== null ||
        typeof data.first_due_on !== 'string' ||
        typeof data.period_months !== 'number' ||
        typeof data.due_day !== 'number' ||
        !['auto', 'fixed'].includes(String(data.contribution_mode)) ||
        !editReserveTitle.trim() ||
        editReserveTitle.length > 160 ||
        target <= 0 ||
        !isValidLedgerDate(editReserveDate)
      )
        throw Error('Проверьте резерв, название, цель и дату изменения');
      const payload: Record<string, unknown> = {
        reserve_id: reserve.id,
        title: editReserveTitle.trim(),
        target_minor: target,
        first_due_on: editReserveDue,
        period_months: Number(editReservePeriod),
        due_day: Number(editReserveDay),
        contribution_mode: editReserveMode,
        occurred_on: editReserveDate,
      };
      if (editReserveMode === 'fixed')
        payload.fixed_monthly_minor = parseRubMinor(editReserveFixed);
      setBusy(true);
      await enqueue({
        schema_version: 2,
        client_mutation_id: crypto.randomUUID(),
        base_revision: state.cloud.revision,
        action: 'reserve.update',
        expected_entity_revisions: { [reserve.id]: reserve.entity_revision },
        payload,
      });
      if (mounted.current) setEditReserveId('');
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const excelReserveHints = importedReserveHints(
    state?.cloud.entities ?? [],
    localCalendarDate(new Date()),
  );
  function prepareImportedReserve(hint: ReturnType<typeof importedReserveHints>[number]) {
    setReserveTitle(hint.title);
    setReserveObligation(hint.obligationId);
    setReserveAccount('');
    setReserveTarget(hint.targetCents ? String(hint.targetCents / 100) : '');
    setReserveOpened(localCalendarDate(new Date()));
    setReserveDue(hint.firstDueOn ?? '');
    setReserveDay(hint.firstDueOn ? String(Number(hint.firstDueOn.slice(-2))) : '');
    setReservePeriod(hint.periodMonths ? String(hint.periodMonths) : '');
    setReserveMode(hint.monthlyCents ? 'fixed' : 'auto');
    setReserveFixed(hint.monthlyCents ? String(hint.monthlyCents / 100) : '');
    setReserveOpening('0');
  }

  const createReserve = async (event: FormEvent) => {
    event.preventDefault();
    if (
      !state ||
      busy ||
      state.status === 'CONFLICT' ||
      (accountOnly &&
        (!online || needsVerification || !state.onlineVerified || Boolean(state.onlinePending)))
    )
      return;
    try {
      const obligation = state.cloud.entities.find(
        (x) => x.kind === 'obligation' && x.id === reserveObligation,
      );
      const account = state.cloud.entities.find(
        (x) => x.kind === 'account' && x.id === reserveAccount,
      );
      const data = obligation?.data as { deleted_at?: unknown; direction?: unknown } | undefined;
      const target = parseRubMinor(reserveTarget);
      const opening = parseRubMinor(reserveOpening);
      if (
        !obligation ||
        data?.deleted_at !== null ||
        data.direction !== 'expense' ||
        !account ||
        (account.data as { archived_at?: unknown })?.archived_at !== null ||
        !reserveTitle.trim() ||
        reserveTitle.length > 160 ||
        target <= 0 ||
        !isValidLedgerDate(reserveOpened) ||
        !isValidLedgerDate(reserveDue)
      )
        throw Error('Проверьте название, обязательство, счёт, сумму и даты');
      setBusy(true);
      await enqueue({
        schema_version: 2,
        client_mutation_id: crypto.randomUUID(),
        base_revision: state.cloud.revision,
        action: 'reserve.create',
        expected_entity_revisions: {
          [obligation.id]: obligation.entity_revision,
          [account.id]: account.entity_revision,
        },
        payload: {
          id: crypto.randomUUID(),
          obligation_id: obligation.id,
          account_id: account.id,
          title: reserveTitle.trim(),
          target_minor: target,
          opened_on: reserveOpened,
          first_due_on: reserveDue,
          period_months: Number(reservePeriod),
          due_day: Number(reserveDay),
          contribution_mode: reserveMode,
          opening_reserved_minor: opening,
          ...(reserveMode === 'fixed' ? { fixed_monthly_minor: parseRubMinor(reserveFixed) } : {}),
        },
      });
      if (mounted.current) {
        setReserveTitle('');
        setReserveTarget('');
      }
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const archiveReserve = async () => {
    if (
      !state ||
      busy ||
      state.status === 'CONFLICT' ||
      (accountOnly &&
        (!online || needsVerification || !state.onlineVerified || Boolean(state.onlinePending)))
    )
      return;
    try {
      const reserve = state.cloud.entities.find(
        (x) => x.kind === 'reserve' && x.id === allocationReserve,
      );
      const data = reserve?.data as
        { title?: unknown; archived_at?: unknown; allocated_minor?: unknown } | undefined;
      if (!reserve || data?.archived_at !== null || data.allocated_minor !== 0)
        throw Error('Сначала выберите резерв без остатка');
      if (!window.confirm(`Архивировать резерв «${String(data.title)}»?`)) return;
      setBusy(true);
      await enqueue({
        schema_version: 2,
        client_mutation_id: crypto.randomUUID(),
        base_revision: state.cloud.revision,
        action: 'reserve.archive',
        expected_entity_revisions: { [reserve.id]: reserve.entity_revision },
        payload: { reserve_id: reserve.id },
      });
      if (mounted.current) setAllocationReserve('');
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const allocateReserve = async (event: FormEvent) => {
    event.preventDefault();
    if (
      !state ||
      busy ||
      state.status === 'CONFLICT' ||
      (accountOnly &&
        (!online || needsVerification || !state.onlineVerified || Boolean(state.onlinePending)))
    )
      return;
    try {
      const reserve = state.cloud.entities.find(
        (x) => x.kind === 'reserve' && x.id === allocationReserve,
      );
      const data = reserve?.data as
        { account_id?: unknown; archived_at?: unknown; period_months?: unknown } | undefined;
      const account = state.cloud.entities.find(
        (x) => x.kind === 'account' && x.id === data?.account_id,
      );
      if (
        !reserve ||
        data?.archived_at !== null ||
        typeof data.period_months !== 'number' ||
        !account ||
        (account.data as { archived_at?: unknown })?.archived_at !== null
      )
        throw Error('Выберите действующий резерв, связанный со счётом');
      const amount = parseRubMinor(allocationAmount);
      if (amount <= 0 || !isValidLedgerDate(allocationDate))
        throw Error('Укажите сумму и корректную дату');
      setBusy(true);
      await enqueue({
        schema_version: 2,
        client_mutation_id: crypto.randomUUID(),
        base_revision: state.cloud.revision,
        action: 'reserve.allocate',
        expected_entity_revisions: {
          [reserve.id]: reserve.entity_revision,
          [account.id]: account.entity_revision,
        },
        payload: {
          reserve_id: reserve.id,
          account_id: account.id,
          delta_minor: allocationKind === 'contribution' ? amount : -amount,
          occurred_on: allocationDate,
        },
      });
      if (mounted.current) setAllocationAmount('');
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const createObligation = async (event: FormEvent) => {
    event.preventDefault();
    if (
      !state ||
      busy ||
      state.status === 'CONFLICT' ||
      (accountOnly &&
        (!online || needsVerification || !state.onlineVerified || Boolean(state.onlinePending)))
    )
      return;
    try {
      const amount = parseRubMinor(obligationAmount);
      if (
        !obligationTitle.trim() ||
        obligationTitle.length > 160 ||
        !isValidLedgerDate(obligationDate)
      )
        throw Error('Укажите название и корректную дату');
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (!timezone) throw Error('Не удалось определить часовой пояс');
      setBusy(true);
      await enqueue({
        schema_version: 1,
        client_mutation_id: crypto.randomUUID(),
        base_revision: state.cloud.revision,
        action: 'obligation.create',
        expected_entity_revisions: {},
        payload: {
          title: obligationTitle.trim(),
          direction: obligationDirection,
          amount_minor: amount,
          starts_on: obligationDate,
          timezone,
          recurrence_unit: obligationRecurrence,
          recurrence_every: 1,
        },
      });
      if (mounted.current) {
        setObligationTitle('');
        setObligationAmount('');
      }
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const recordLoanPayment = async (event: FormEvent) => {
    event.preventDefault();
    if (
      !state ||
      busy ||
      state.status === 'CONFLICT' ||
      (accountOnly &&
        (!online || needsVerification || !state.onlineVerified || Boolean(state.onlinePending)))
    )
      return;
    try {
      const loan = state.cloud.entities.find((x) => x.kind === 'loan' && x.id === loanId);
      const account = state.cloud.entities.find(
        (x) => x.kind === 'account' && x.id === loanAccount,
      );
      if (
        !loan ||
        (loan.data as { deleted_at?: unknown })?.deleted_at !== null ||
        !account ||
        (account.data as { archived_at?: unknown })?.archived_at !== null
      )
        throw Error('Выберите действующие кредит и счёт');
      const amount = parseRubMinor(loanAmount);
      if (amount <= 0 || !isValidLedgerDate(loanDate))
        throw Error('Укажите сумму и корректную дату');
      setBusy(true);
      await enqueue({
        schema_version: 2,
        client_mutation_id: crypto.randomUUID(),
        base_revision: state.cloud.revision,
        action: 'loan.payment.record',
        expected_entity_revisions: {
          [loan.id]: loan.entity_revision,
          [account.id]: account.entity_revision,
        },
        payload: {
          loan_id: loan.id,
          account_id: account.id,
          amount_minor: amount,
          paid_on: loanDate,
          strategy: loanStrategy,
        },
      });
      if (mounted.current) setLoanAmount('');
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const recordSettlement = async (event: FormEvent) => {
    event.preventDefault();
    if (
      stalePayment ||
      !state ||
      busy ||
      state.status === 'CONFLICT' ||
      (accountOnly &&
        (!online || needsVerification || !state.onlineVerified || Boolean(state.onlinePending)))
    )
      return;
    try {
      const obligation = state.cloud.entities.find(
        (x) => x.kind === 'obligation' && x.id === paymentObligation,
      );
      const account = state.cloud.entities.find(
        (x) => x.kind === 'account' && x.id === paymentAccount,
      );
      const obligationData = obligation?.data as
        { deleted_at?: unknown; direction?: unknown } | undefined;
      const accountData = account?.data as { archived_at?: unknown } | undefined;
      if (
        !obligation ||
        obligationData?.deleted_at !== null ||
        !['income', 'expense'].includes(String(obligationData?.direction)) ||
        !account ||
        accountData?.archived_at !== null
      )
        throw Error('Выберите действующие обязательство и счёт');
      const amount = parseRubMinor(paymentAmount);
      if (amount <= 0) throw Error('Укажите сумму больше нуля');
      if (!isValidLedgerDate(paymentDate) || !isValidLedgerDate(paymentOccurrence))
        throw Error('Укажите корректные даты');
      const revisions: Record<string, number> = {
        [account.id]: account.entity_revision,
        [obligation.id]: obligation.entity_revision,
      };
      const payload: Record<string, unknown> = {
        account_id: account.id,
        obligation_id: obligation.id,
        amount_minor: amount,
        paid_on: paymentDate,
        occurrence_on: paymentOccurrence,
      };
      if (paymentReserve) {
        const reserve = state.cloud.entities.find(
          (x) => x.kind === 'reserve' && x.id === paymentReserve,
        );
        const data = reserve?.data as
          | {
              account_id?: unknown;
              obligation_id?: unknown;
              target_on?: unknown;
              archived_at?: unknown;
            }
          | undefined;
        const used = parseRubMinor(paymentReservedUsed);
        if (
          !reserve ||
          data?.archived_at !== null ||
          data.account_id !== account.id ||
          data.obligation_id !== obligation.id ||
          data.target_on !== paymentOccurrence ||
          used > amount
        ) {
          throw Error('Проверьте резерв, счёт и период обязательства');
        }
        revisions[reserve.id] = reserve.entity_revision;
        payload.reserve_id = reserve.id;
        payload.reserved_used_minor = used;
      }
      setBusy(true);
      await enqueue({
        schema_version: 2,
        client_mutation_id: crypto.randomUUID(),
        base_revision: state.cloud.revision,
        action: 'settlement.payment.record',
        expected_entity_revisions: revisions,
        payload,
      });
      if (mounted.current) {
        setPaymentAmount('');
        setPaymentReserve('');
        setPaymentReservedUsed('0');
      }
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const conflict = state?.conflicts.find((x) => x.kind === 'finance_sync_hold');
  const pending = conflict && state?.outbox.find((x) => x.mutationId === conflict.mutationId);
  const resolve = async (choice: 'ACCEPT_SERVER' | 'REAPPLY') => {
    if (!controller.current || !state || !pending || busy) return;
    setBusy(true);
    try {
      let replacement: Command | null = null;
      if (choice === 'REAPPLY') {
        if (pending.command.action.startsWith('planner.'))
          throw Error('Примите серверную версию и заново откройте редактор.');
        const revisions: Record<string, number> = {};
        for (const id of Object.keys(pending.command.expected_entity_revisions)) {
          const entity = state.cloud.entities.find((x) => x.id === id);
          if (!entity)
            throw Error(
              'Связанная запись больше недоступна. Сохраните исходную операцию для проверки.',
            );
          revisions[id] = entity.entity_revision;
        }
        replacement = {
          ...pending.command,
          client_mutation_id: crypto.randomUUID(),
          base_revision: state.cloud.revision,
          expected_entity_revisions: revisions,
        };
        if (replacement.action === 'goal.append')
          replacement.payload = {
            ...replacement.payload,
            event: {
              ...(replacement.payload.event as Record<string, unknown>),
              id: replacement.client_mutation_id,
            },
          };
      }
      await controller.current.resolve({
        mutationId: pending.mutationId,
        observedRevision: state.cloud.revision,
        choice,
        replacementCommand: replacement,
        explicitUserChoice: true,
      });
      await read();
      announce();
      retries.current = 0;
      setAutoPaused(false);
      setMessage(
        choice === 'REAPPLY' ? 'Новая операция ожидает отправки.' : 'Выбрана серверная версия.',
      );
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  if (accountOnly && (!state || !view))
    return (
      <section className="fh-sync" aria-label="Бюджет аккаунта">
        <p role="status">
          {online ? message : 'Нет подключения. Проверьте сеть и обновите данные.'}
        </p>
        <button
          type="button"
          className="button-secondary"
          disabled={busy || !online}
          onClick={() => void openAccount()}
        >
          Обновить данные
        </button>
      </section>
    );
  if (!state || !view)
    return (
      <section className="fh-sync" aria-labelledby="sync-unlock-title">
        <button type="button" className="button-secondary" onClick={onBack}>
          {offlineOnly && <span className="lucide-logout-icon" aria-hidden="true" />}
          {offlineOnly ? 'Выйти' : 'Назад'}
        </button>
        <h2 id="sync-unlock-title">
          {analyticsMode
            ? 'Финансовая аналитика'
            : cashflowMode
              ? 'Прогноз денежных потоков'
              : goalMode
                ? 'Финансовые цели'
                : budgetMode
                  ? 'Бюджеты'
                  : plannerMode === 'loans'
                    ? 'Кредиты аккаунта'
                    : plannerMode === 'obligations'
                      ? 'Обязательства аккаунта'
                      : 'Офлайн-синхронизация'}
        </h2>
        {offlineOnly && (
          <p>
            Доступна только локальная зашифрованная копия последнего подтверждённого аккаунта.
            Удалённый отзыв сессии нельзя обнаружить без сети; перед отправкой аккаунт проверится
            снова.
          </p>
        )}
        <p>
          Создайте отдельную зашифрованную копию или разблокируйте существующую. Локальные и
          гостевые записи не переносятся автоматически.
        </p>
        <p>
          Здесь синхронизируются счета, переводы, отдельные доходы и расходы, обязательства, платежи
          по кредитам и распределения существующих резервов. Остальные операции работают отдельно.
        </p>
        <form onSubmit={unlock}>
          <label className="field">
            <span>Способ разблокировки</span>
            <select
              value={credentialKind}
              onChange={(event) => {
                setCredentialKind(event.target.value as 'passphrase' | 'recoveryKey');
                setPassword('');
              }}
            >
              <option value="passphrase">Парольная фраза</option>
              <option value="recoveryKey">Ключ восстановления</option>
            </select>
          </label>
          <label className="field">
            <span>
              {credentialKind === 'passphrase' ? 'Парольная фраза' : 'Ключ восстановления'}
            </span>
            <input
              type="password"
              value={password}
              autoComplete="off"
              minLength={12}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          {recovery && (
            <>
              <p>
                Ключ восстановления: <output>{recovery}</output>
              </p>
              <label>
                <input
                  type="checkbox"
                  checked={savedRecovery}
                  onChange={(event) => setSavedRecovery(event.target.checked)}
                />{' '}
                Я сохранил ключ вне браузера
              </label>
            </>
          )}
          <div className="dialog-actions">
            <button
              type="button"
              className="button-secondary"
              disabled={
                offlineOnly ||
                busy ||
                !password ||
                Boolean(recovery) ||
                credentialKind !== 'passphrase'
              }
              onClick={() => void create()}
            >
              Создать копию
            </button>
            <button
              type="submit"
              className="button-primary"
              disabled={busy || !password || Boolean(recovery && !savedRecovery)}
            >
              Разблокировать
            </button>
          </div>
        </form>
        <p role="status" aria-live="polite">
          {message}
        </p>
      </section>
    );

  const accountWriteBlocked =
    accountOnly &&
    (state.readOnly ||
      !online ||
      needsVerification ||
      !state.onlineVerified ||
      Boolean(state.onlinePending));
  const submitDaily = async (action: string, payload: Record<string, unknown>, ids: string[]) => {
    if (!accountOnly || accountWriteBlocked || busy || state.status === 'CONFLICT') return false;
    const versions: Record<string, number> = {};
    for (const id of ids) {
      const entity = state.cloud.entities.find((x) => x.id === id);
      if (!entity) return false;
      versions[id] = entity.entity_revision;
    }
    setBusy(true);
    try {
      await enqueue({
        schema_version: 2,
        client_mutation_id: crypto.randomUUID(),
        base_revision: state.cloud.revision,
        action,
        payload,
        expected_entity_revisions: versions,
      });
      return true;
    } catch (error) {
      showError(error);
      return false;
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const studyDate = snapshotDay({ server_at: state.confirmedServerAt });
  const studyReady =
    online &&
    !offlineOnly &&
    !needsVerification &&
    state.onlineVerified &&
    state.status !== 'CONFLICT' &&
    !state.outbox.length &&
    !state.conflicts.length &&
    !!studyDate;
  const canCompareServerLoan =
    online &&
    !offlineOnly &&
    !needsVerification &&
    state.onlineVerified &&
    state.status !== 'CONFLICT' &&
    !accountWriteBlocked &&
    !state.outbox.length &&
    !state.conflicts.length;
  const leave = () => {
    if (
      accountOnly &&
      state.onlinePending &&
      !window.confirm(
        'Результат операции ещё не подтверждён. Перед повтором проверьте данные аккаунта. Перейти в другой раздел?',
      )
    )
      return;
    if (
      state.outbox.length &&
      !window.confirm(
        'В очереди есть операции. Они останутся на устройстве и будут отправлены после проверки сессии. Выйти?',
      )
    )
      return;
    onBack();
  };
  const recent = state.cloud.entities
    .filter((e) => e.kind === 'transaction' && (e.data as TransactionData).kind === cashKind)
    .sort((a, b) =>
      String((b.data as { posted_at: string }).posted_at).localeCompare(
        String((a.data as { posted_at: string }).posted_at),
      ),
    )
    .slice(0, 20);
  const recentAccounts = recent.map((e) => (e.data as TransactionData).postings?.[0]?.account_id);
  const recentCategories = new Set(
    state.cloud.entities
      .filter(
        (e) =>
          e.kind === 'budget_assignment' &&
          recent.some((r) => r.id === (e.data as { transaction_id: string }).transaction_id),
      )
      .map((e) => (e.data as { category_id: string }).category_id),
  );
  const appliedExpenses = new Set(
    state.cloud.entities.flatMap((entity) => {
      const d = entity.data as { expense_transaction_id?: string; voided_at?: string | null };
      return entity.kind === 'settlement' && d.expense_transaction_id && d.voided_at === null
        ? [d.expense_transaction_id]
        : [];
    }),
  );
  const reversible = state.cloud.entities.filter((entity) => {
    if (entity.kind !== 'transaction' || appliedExpenses.has(entity.id)) return false;
    if (
      view.goals.some((g) =>
        g.record.events.some(
          (e) =>
            (e.type === 'contribution' || e.type === 'use') && e.ledgerMovementId === entity.id,
        ),
      )
    )
      return false;
    const data = entity.data as TransactionData;
    return (
      (['income', 'expense', 'adjustment', 'transfer'].includes(data?.kind || '') ||
        (data?.kind === 'payment' &&
          Boolean(data.payment_link?.settlement_id) !==
            Boolean(data.payment_link?.loan_payment_id))) &&
      Array.isArray(data.postings) &&
      data.postings.length > 0 &&
      data.postings.length <= 2 &&
      !state.cloud.entities.some(
        (other) =>
          other.kind === 'transaction' &&
          (other.data as TransactionData)?.reversed_transaction_id === entity.id,
      )
    );
  });
  return (
    <section
      className="fh-sync"
      data-online={accountOnly && !state.outbox.length}
      data-journal={(accountOnly && addIntent?.kind === 'journal') || undefined}
      data-current={
        (accountOnly &&
          online &&
          state.onlineVerified &&
          !busy &&
          !saving &&
          !accountWriteBlocked &&
          !state.onlinePending &&
          !state.readOnly &&
          !needsVerification &&
          !state.outbox.length &&
          !state.conflicts.length &&
          state.status !== 'CONFLICT' &&
          message === 'Данные аккаунта загружены.') ||
        undefined
      }
    >
      {!accountOnly && !budgetMode && !goalMode && !cashflowMode && !analyticsMode && (
        <p>
          Синхронизация счетов, переводов, отдельных доходов и расходов, обязательств и платежей по
          кредитам и распределения существующих резервов. Остальные операции с резервами и разделы
          работают отдельно.
        </p>
      )}
      <div className="sync-status" role="status" aria-live="polite">
        <strong>
          {accountOnly
            ? saving
              ? 'Сохраняем'
              : state.onlinePending
                ? 'Результат операции требует проверки'
                : !online
                  ? 'Нет подключения'
                  : message === 'Операция подтверждена сервером.'
                    ? 'Сохранено'
                    : state.readOnly
                      ? 'Доступно только чтение'
                      : accountWriteBlocked
                        ? 'Данные требуют обновления'
                        : 'Данные аккаунта'
            : online && needsVerification
              ? 'Проверяем доступ'
              : state.status === 'CONFLICT'
                ? 'Конфликт'
                : state.outbox.length
                  ? 'Ожидает отправки'
                  : online && state.onlineVerified
                    ? 'Синхронизировано'
                    : 'Локально'}
        </strong>
        {!online && ' · Проверьте сеть и обновите данные.'}
        {accountOnly &&
          state.onlinePending &&
          ' Не повторяйте операцию. Нажмите «Проверить результат» после подключения.'}
        {!accountOnly && ' · Подтверждённые сервером остатки'}
        {!accountOnly && <> · В очереди: {state.outbox.length}</>}
        {accountOnly && (
          <details>
            <summary>Диагностика</summary>
            <p>
              {online ? 'Есть подключение' : 'Нет подключения'} · Версия состояния:{' '}
              {state.cloud.revision}
            </p>
          </details>
        )}
        {!accountOnly && state.confirmedServerAt && (
          <p>
            Последняя подтверждённая сверка:{' '}
            {new Date(state.confirmedServerAt).toLocaleString('ru-RU')}
          </p>
        )}
        <p>{message}</p>
      </div>
      {state.outbox.length > 0 && (
        <details>
          <summary>Ожидающие операции</summary>
          <ul>
            {state.outbox.map((item) => (
              <li key={item.mutationId}>{operationLabel(item.command, state)}</li>
            ))}
          </ul>
        </details>
      )}
      <div className="dialog-actions">
        <button
          type="button"
          className="button-secondary"
          disabled={busy || !online || Boolean(state.onlinePending)}
          onClick={() => void refresh()}
        >
          {accountOnly
            ? 'Обновить данные'
            : linkedAccount
              ? 'Синхронизировать'
              : 'Обновить с сервера'}
        </button>
        {!accountOnly && (
          <button
            type="button"
            className="button-secondary"
            disabled={busy || !online || !state.outbox.length}
            onClick={() => {
              retries.current = 0;
              setAutoPaused(false);
              void send();
            }}
          >
            Повторить отправку
          </button>
        )}
        {accountOnly && state.onlinePending && (
          <>
            <button
              type="button"
              className="button-secondary"
              disabled={busy || !online}
              onClick={() => void settleOnlinePending(false)}
            >
              Проверить результат
            </button>
            <button
              type="button"
              className="button-secondary"
              disabled={busy || !online}
              onClick={() => void settleOnlinePending(true)}
            >
              Отменить неподтверждённую операцию
            </button>
          </>
        )}
      </div>
      {offlineOnly && allowOfflineBudgets && state.canBudget === true && (
        <button
          type="button"
          className="button-secondary"
          onClick={() => {
            setLocalGoalMode(false);
            setLocalCashflowMode(false);
            setLocalAnalyticsMode(false);
            setLocalBudgetMode((v) => !v);
          }}
        >
          {budgetMode ? 'Счета и кошельки' : 'Бюджеты'}
        </button>
      )}
      {offlineOnly && allowOfflineGoals && state.canGoal === true && (
        <button
          type="button"
          className="button-secondary"
          onClick={() => {
            setLocalBudgetMode(false);
            setLocalCashflowMode(false);
            setLocalAnalyticsMode(false);
            setLocalGoalMode((v) => !v);
          }}
        >
          {goalMode ? 'Счета и кошельки' : 'Финансовые цели'}
        </button>
      )}
      {offlineOnly && allowOfflineCashflow && (
        <button
          type="button"
          className="button-secondary"
          onClick={() => {
            setLocalBudgetMode(false);
            setLocalGoalMode(false);
            setLocalAnalyticsMode(false);
            setLocalCashflowMode((v) => !v);
          }}
        >
          {cashflowMode ? 'Счета и кошельки' : 'Прогноз'}
        </button>
      )}
      {offlineOnly && allowOfflineAnalytics && (
        <button
          type="button"
          className="button-secondary"
          onClick={() => {
            setLocalBudgetMode(false);
            setLocalGoalMode(false);
            setLocalCashflowMode(false);
            setLocalAnalyticsMode((v) => !v);
          }}
        >
          {analyticsMode ? 'Счета и кошельки' : 'Аналитика'}
        </button>
      )}
      {analyticsMode && accountOnly && !offlineOnly && (
        <button
          type="button"
          className="button-text cushion-link"
          data-view="cashflow"
          onClick={() => openSection('cushion')}
        >
          Финансовая подушка
        </button>
      )}
      {analyticsMode && accountOnly && (
        <MonthReview
          key={'review:' + actor + ':' + state.cloud.profileId}
          actor={actor}
          state={state}
          daily={daily}
          blocked={!!accountWriteBlocked}
          today={localCalendarDate(new Date())}
        />
      )}
      {(analyticsMode || budgetMode) &&
      state.cloud.entities.some(
        (e) =>
          e.kind === 'budget_assignment' &&
          (e.data as { category_id: string | null }).category_id === null,
      ) &&
      daily.value?.partsRevision !== state.cloud.revision ? (
        <section className="surface" role="status">
          Нужно сверить распределение покупок.{' '}
          <button onClick={() => void refresh()}>Обновить</button>
        </section>
      ) : (
        <>
          {analyticsMode && (
            <AnalyticsWorkspace
              position={reportPosition}
              canExport={!state.readOnly}
              opening={daily.value?.ruleset?.opening ?? null}
              writable={!state.readOnly && !accountWriteBlocked && !busy}
              daily={daily}
              parts={daily.value?.parts}
              key={'analytics:' + actor + ':' + state.cloud.profileId}
              mode="account"
              asOfDate={localCalendarDate(new Date())}
              profileId={state.cloud.profileId}
              actor={actor}
              revision={state.cloud.revision}
              entities={state.cloud.entities}
              serverAt={state.confirmedServerAt ?? null}
              stale={offlineOnly || !online || needsVerification || !state.onlineVerified}
              blocked={
                state.status === 'CONFLICT' ||
                state.outbox.length > 0 ||
                state.conflicts.length > 0 ||
                (online && !offlineOnly && (needsVerification || !state.onlineVerified))
              }
              onRefresh={() => void refresh()}
            />
          )}
          {cashflowMode && (
            <CashflowWorkspace
              onCommand={enqueue}
              transfer={transfer}
              daily={daily}
              writable={!state.readOnly && !accountWriteBlocked && !busy}
              key={'cashflow:' + actor + ':' + state.cloud.profileId}
              mode="account"
              asOfDate={localCalendarDate(new Date())}
              profileId={state.cloud.profileId}
              actor={actor}
              revision={state.cloud.revision}
              entities={state.cloud.entities}
              accounts={view.ledger.accounts.map((a) => ({ id: a.id, name: a.name }))}
              stale={offlineOnly || !online || needsVerification || !state.onlineVerified}
              blocked={
                state.status === 'CONFLICT' ||
                state.outbox.length > 0 ||
                state.conflicts.length > 0 ||
                (online && !offlineOnly && (needsVerification || !state.onlineVerified))
              }
            />
          )}
          {goalMode && (
            <GoalWorkspace
              goals={view.goals}
              accounts={view.ledger.accounts.map((a) => ({
                id: a.id,
                name: a.name,
                available: (
                  state.cloud.entities.find((e) => e.kind === 'account' && e.id === a.id)?.data as {
                    available_minor: number;
                  }
                ).available_minor,
                archived: a.archivedAt !== null,
              }))}
              entities={state.cloud.entities}
              revision={state.cloud.revision}
              writable={
                state.canGoal === true &&
                !busy &&
                !accountWriteBlocked &&
                state.status !== 'CONFLICT'
              }
              pending={state.outbox.length > 0}
              onCommand={enqueue}
            />
          )}
          {budgetMode && (
            <Budgets
              today={studyReady && daily.value ? studyDate : null}
              key={actor + state.cloud.profileId}
              parts={daily.value?.parts}
              view={view}
              entities={state.cloud.entities}
              writable={
                state.canBudget === true &&
                !busy &&
                !accountWriteBlocked &&
                state.status !== 'CONFLICT'
              }
              pending={state.outbox.length > 0}
              onCommand={(action, payload, versions) =>
                enqueue({
                  schema_version: 2,
                  client_mutation_id: crypto.randomUUID(),
                  base_revision: state.cloud.revision,
                  action,
                  expected_entity_revisions: versions,
                  payload,
                })
              }
            />
          )}
        </>
      )}
      {!budgetMode && !goalMode && !cashflowMode && !analyticsMode && (
        <>
          {accountOnly && <strong>{spaceName}</strong>}
          {accountOnly && !plannerMode && <AccountTabs journal={journal} />}
          {!plannerMode && (
            <div
              id={accountOnly ? 'operations-panel' : undefined}
              role={accountOnly ? 'tabpanel' : undefined}
              aria-labelledby={accountOnly ? (journal ? 'journal-tab' : 'accounts-tab') : undefined}
            >
              {accountOnly && space?.type === 'family' && !journal && (
                <FamilyActivity
                  key={actor + state.cloud.profileId + state.cloud.revision}
                  ctx={{ actor, profile: state.cloud.profileId, revision: state.cloud.revision }}
                  today={localCalendarDate(new Date())}
                />
              )}
              {!journal && (
                <Accounts
                  snapshot={view.ledger}
                  activeProfileId={state.cloud.profileId}
                  reservedMinorByAccount={view.reservedMinorByAccount}
                  status="ready"
                  writable={!busy && !accountWriteBlocked && state.status !== 'CONFLICT'}
                  onBack={leave}
                  exitLocalCopy={offlineOnly}
                  onRefresh={() => void (accountOnly ? refresh() : read())}
                  onCreate={createAccount}
                  onUpdate={updateAccount}
                  onArchive={(x) => archive(x, false)}
                  onUnarchive={(x) => archive(x, true)}
                  onTransfer={transfer}
                  addIntent={accountOnly ? addIntent : undefined}
                />
              )}

              {daily.error && (
                <p role="alert">
                  {daily.error}{' '}
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={() => void daily.load()}
                  >
                    Повторить загрузку
                  </button>
                </p>
              )}
              {journal && state.onlineVerified && online && !needsVerification && (
                <DailyJournal
                  canExport={!state.readOnly}
                  position={journalPosition}
                  snapshot={
                    !state.outbox.length &&
                    !state.conflicts.length &&
                    state.status !== 'CONFLICT' &&
                    !state.onlinePending &&
                    daily.value &&
                    (daily.value.partsRevision === state.cloud.revision ||
                      (!daily.value.parts &&
                        !state.cloud.entities.some(
                          (e) =>
                            e.kind === 'budget_assignment' &&
                            (e.data as { category_id: string | null }).category_id === null,
                        )))
                      ? {
                          actor,
                          profileId: state.cloud.profileId,
                          revision: state.cloud.revision,
                          serverAt: state.confirmedServerAt ?? null,
                          today: localCalendarDate(new Date()),
                        }
                      : undefined
                  }
                  filterScope={JSON.stringify([actor, state.cloud.profileId])}
                  parts={daily.value?.parts}
                  canPlan={!!state.canPlanner}
                  key={actor + state.cloud.profileId}
                  entities={state.cloud.entities}
                  authors={daily.value?.authors || {}}
                  automation={
                    state.canBudget &&
                    !busy &&
                    !accountWriteBlocked &&
                    state.status !== 'CONFLICT' &&
                    daily.value
                      ? { actor, profile: state.cloud.profileId, revision: state.cloud.revision }
                      : undefined
                  }
                  categories={daily.value?.categories || []}
                  dismissed={daily.value?.dismissed || []}
                  corrections={daily.value?.corrections}
                  correct={
                    busy || accountWriteBlocked || state.status === 'CONFLICT'
                      ? undefined
                      : (id, account, amount) =>
                          void submitDaily(
                            'transaction.correct',
                            { transaction_id: id, account_id: account, amount_minor: amount },
                            [account, id],
                          )
                  }
                  canReverse={new Set(reversible.map((r) => r.id))}
                  reverse={
                    busy || accountWriteBlocked
                      ? undefined
                      : (id) => {
                          setReverseId(id);
                          setReverseReason('');
                          if (reverseRef.current) {
                            reverseRef.current.open = true;
                            reverseRef.current.querySelector('input')?.focus();
                          }
                        }
                  }
                />
              )}
            </div>
          )}
          {accountOnly &&
            state.onlineVerified &&
            online &&
            !needsVerification &&
            plannerMode === 'obligations' && (
              <DailyPayments
                key={JSON.stringify([
                  actor,
                  state.cloud.profileId,
                  addIntent?.kind === 'payment-month' ? addIntent.token : null,
                ])}
                initialPeriod={addIntent?.kind === 'payment-month' ? addIntent.date : undefined}
                target={addIntent?.kind === 'payment-month' ? addIntent.payment : undefined}
                actor={actor}
                profile={state.cloud.profileId}
                revision={state.cloud.revision}
                submit={state.readOnly ? undefined : submitDaily}
                canPlan={!!state.canPlanner}
                entities={state.cloud.entities}
                today={localCalendarDate(new Date())}
                disabled={busy || accountWriteBlocked || state.status === 'CONFLICT'}
                pay={(id, date, amount, launch) => {
                  const reserve = launch?.reserve;
                  setPaymentOrigin(launch?.target);
                  setPaymentObligation(id);
                  setPaymentOccurrence(date);
                  setPaymentAmount(amount);
                  setPaymentDate(localCalendarDate(new Date()));
                  setPaymentReserve(reserve?.id ?? '');
                  setPaymentReservedUsed('0');
                  setPaymentAccount(reserve?.account ?? '');
                  if (paymentRef.current) {
                    paymentRef.current.open = true;
                    paymentRef.current.querySelector('select')?.focus();
                  }
                }}
              />
            )}
          <details ref={cashDetails} hidden={journal || Boolean(plannerMode) || !!state.readOnly}>
            <summary>Записать доход или расход</summary>
            {accountOnly &&
              !state.cloud.entities.some(
                (entity) =>
                  entity.kind === 'account' &&
                  (entity.data as { archived_at?: unknown })?.archived_at === null,
              ) && (
                <p className="small-hint">
                  Для фактической операции сначала добавьте действующий счёт.
                </p>
              )}
            {accountOnly && !state.readOnly && (
              <DailyTemplates
                key={actor + state.cloud.profileId + cashVersion}
                daily={daily}
                entities={state.cloud.entities}
                draft={{
                  amount: cashAmount,
                  category: cashKind === 'expense' ? category : '',
                  account: cashAccount,
                  note: cashNote,
                  kind: cashKind,
                }}
                blocked={busy || accountWriteBlocked}
                apply={(v) => {
                  setCashDate(localCalendarDate(new Date()));
                  setCashAmount(v.amount);
                  setCashKind(v.kind);
                  setCashAccount(v.account);
                  setCategory(v.category);
                  setCashNote(v.note);
                  cashDetails.current?.querySelector<HTMLInputElement>('form input')?.focus();
                }}
              />
            )}
            <form onSubmit={(event) => void recordCashMovement(event)}>
              <label className="field">
                <span>Сумма, ₽</span>
                <input
                  readOnly={accountOnly && (busy || !!state.onlinePending)}
                  value={cashAmount}
                  onChange={(event) => setCashAmount(event.target.value)}
                  inputMode="decimal"
                  required
                />
              </label>
              <label className="field">
                <span>Счёт операции</span>
                <select
                  value={cashAccount}
                  onChange={(event) => setCashAccount(event.target.value)}
                  required
                >
                  <option value="">Выберите счёт</option>
                  {state.cloud.entities
                    .filter(
                      (entity) =>
                        entity.kind === 'account' &&
                        (entity.data as { archived_at?: unknown })?.archived_at === null,
                    )
                    .sort(
                      (a, b) =>
                        Number(recentAccounts.includes(b.id)) -
                        Number(recentAccounts.includes(a.id)),
                    )
                    .map((entity) => (
                      <option key={entity.id} value={entity.id}>
                        {String((entity.data as { name: string }).name)}
                      </option>
                    ))}
                </select>
              </label>
              <label className="field">
                <span>Направление</span>
                <select
                  value={cashKind}
                  onChange={(event) => setCashKind(event.target.value as 'income' | 'expense')}
                >
                  <option value="expense">Расход</option>
                  <option value="income">Доход</option>
                </select>
              </label>
              {accountOnly && state.canBudget && cashKind === 'expense' && (
                <label className="field">
                  Категория расхода
                  <select value={category} onChange={(e) => setCategory(e.target.value)}>
                    <option value="">Без категории</option>
                    {state.cloud.entities
                      .filter(
                        (e) =>
                          e.kind === 'budget_category' &&
                          !(e.data as { archived: boolean }).archived,
                      )
                      .sort(
                        (a, b) =>
                          Number(recentCategories.has(b.id)) - Number(recentCategories.has(a.id)),
                      )
                      .map((e) => (
                        <option key={e.id} value={e.id}>
                          {(e.data as { name: string }).name}
                        </option>
                      ))}
                  </select>
                </label>
              )}
              <details open={!accountOnly || undefined}>
                <summary>Дата и примечание · {cashDate}</summary>
                <label className="field">
                  <span>Дата операции</span>
                  <input
                    type="date"
                    value={cashDate}
                    onChange={(event) => setCashDate(event.target.value)}
                    required
                  />
                </label>
                <label className="field">
                  <span>Примечание</span>
                  <input
                    readOnly={accountOnly && (busy || !!state.onlinePending)}
                    value={cashNote}
                    onChange={(event) => setCashNote(event.target.value)}
                    maxLength={500}
                  />
                </label>
              </details>
              {accountOnly && (
                <p aria-live="polite">
                  {spaceName} · {cashKind === 'income' ? 'Поступление' : 'Списание'}{' '}
                  {cashAmount + ' ₽'}· {cashDate}{' '}
                  {(() => {
                    try {
                      const data = state.cloud.entities.find(
                        (e) => e.kind === 'account' && e.id === cashAccount,
                      )?.data as { balance_minor: number; name: string } | undefined;
                      const amount = parseRubMinor(cashAmount);
                      return data && amount > 0
                        ? ' · ' +
                            data.name +
                            ' → ' +
                            formatRubMinor(
                              data.balance_minor + (cashKind === 'income' ? amount : -amount),
                            )
                        : '';
                    } catch {
                      return cashAmount ? 'Проверьте сумму' : '';
                    }
                  })()}
                </p>
              )}
              <p>Остаток изменится после подтверждения сервером.</p>
              <button
                type="submit"
                className="button-secondary"
                disabled={busy || state.status === 'CONFLICT' || accountWriteBlocked}
              >
                Сохранить операцию
              </button>
            </form>
          </details>
          {accountOnly &&
            !plannerMode &&
            !journal &&
            state.onlineVerified &&
            online &&
            !needsVerification &&
            !busy &&
            !state.onlinePending &&
            state.status !== 'CONFLICT' && (
              <ExcelPanel
                onChanged={refresh}
                openSetup={addIntent?.kind === 'setup'}
                key={[
                  actor,
                  state.cloud.profileId,
                  state.cloud.revision,
                  addIntent?.kind === 'setup' || addIntent?.kind === 'workbook'
                    ? addIntent.token
                    : 0,
                ].join(':')}
                actor={actor}
                cloud={state.cloud}
                space={spaceName}
                today={localCalendarDate(new Date())}
                writable={!state.readOnly && !accountWriteBlocked}
                canBudget={!!state.canBudget}
              />
            )}
          {(!accountOnly || plannerMode === 'obligations') && (
            <div className="reserve-actions">
              <details hidden={plannerMode === 'loans'}>
                <summary>Создать резерв</summary>
                {accountOnly && (
                  <div aria-label="Резервы из Excel">
                    {excelReserveHints.map((hint) => (
                      <div key={hint.obligationId}>
                        <p className="small-hint">{hint.note}</p>
                        <button
                          type="button"
                          className="button-secondary"
                          disabled={busy || accountWriteBlocked}
                          onClick={() => prepareImportedReserve(hint)}
                        >
                          Подготовить резерв: {hint.title}
                        </button>
                      </div>
                    ))}
                    <p className="small-hint">
                      Проверьте сумму платежа, период и дату. Выберите реальный счёт и укажите уже
                      накопленные средства. Резерв не создаёт новый доход или банковский остаток.
                    </p>
                  </div>
                )}
                <form onSubmit={(event) => void createReserve(event)}>
                  <label className="field">
                    <span>Название резерва</span>
                    <input
                      value={reserveTitle}
                      onChange={(event) => setReserveTitle(event.target.value)}
                      maxLength={160}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Расход для резерва</span>
                    <select
                      value={reserveObligation}
                      onChange={(event) => setReserveObligation(event.target.value)}
                      required
                    >
                      <option value="">Выберите обязательство</option>
                      {state.cloud.entities
                        .filter((entity) => {
                          const data = entity.data as { deleted_at?: unknown; direction?: unknown };
                          return (
                            entity.kind === 'obligation' &&
                            data?.deleted_at === null &&
                            data.direction === 'expense'
                          );
                        })
                        .map((entity) => (
                          <option key={entity.id} value={entity.id}>
                            {String((entity.data as { title: string }).title)}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Счёт для резерва</span>
                    <select
                      value={reserveAccount}
                      onChange={(event) => setReserveAccount(event.target.value)}
                      required
                    >
                      <option value="">Выберите счёт</option>
                      {state.cloud.entities
                        .filter(
                          (entity) =>
                            entity.kind === 'account' &&
                            (entity.data as { archived_at?: unknown })?.archived_at === null,
                        )
                        .map((entity) => (
                          <option key={entity.id} value={entity.id}>
                            {String((entity.data as { name: string }).name)}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Цель резерва, ₽</span>
                    <input
                      value={reserveTarget}
                      onChange={(event) => setReserveTarget(event.target.value)}
                      inputMode="decimal"
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Дата открытия резерва</span>
                    <input
                      type="date"
                      value={reserveOpened}
                      onChange={(event) => setReserveOpened(event.target.value)}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Первая дата оплаты резерва</span>
                    <input
                      type="date"
                      value={reserveDue}
                      onChange={(event) => {
                        setReserveDue(event.target.value);
                        setReserveDay(String(Number(event.target.value.slice(-2)) || ''));
                      }}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Период резерва, месяцев</span>
                    <input
                      type="number"
                      min="1"
                      max="60"
                      step="1"
                      value={reservePeriod}
                      onChange={(event) => setReservePeriod(event.target.value)}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>День месяца резерва</span>
                    <input
                      type="number"
                      min="1"
                      max="31"
                      step="1"
                      value={reserveDay}
                      onChange={(event) => setReserveDay(event.target.value)}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Режим взноса резерва</span>
                    <select
                      value={reserveMode}
                      onChange={(event) => setReserveMode(event.target.value as 'auto' | 'fixed')}
                    >
                      <option value="auto">Автоматический</option>
                      <option value="fixed">Фиксированный</option>
                    </select>
                  </label>
                  {reserveMode === 'fixed' && (
                    <label className="field">
                      <span>Фиксированный взнос, ₽</span>
                      <input
                        value={reserveFixed}
                        onChange={(event) => setReserveFixed(event.target.value)}
                        inputMode="decimal"
                        required
                      />
                    </label>
                  )}
                  <label className="field">
                    <span>Начальное распределение резерва, ₽</span>
                    <input
                      value={reserveOpening}
                      onChange={(event) => setReserveOpening(event.target.value)}
                      inputMode="decimal"
                      required
                    />
                  </label>
                  <p>
                    Начальное распределение повлияет на доступный остаток после подтверждения
                    сервером.
                  </p>
                  <button
                    type="submit"
                    className="button-secondary"
                    disabled={busy || state.status === 'CONFLICT' || accountWriteBlocked}
                  >
                    {accountOnly ? 'Сохранить резерв' : 'Сохранить резерв в очередь'}
                  </button>
                </form>
              </details>
              <details hidden={plannerMode === 'loans'}>
                <summary>Завершить или восстановить цикл резерва</summary>
                <label className="field">
                  <span>Резерв для цикла</span>
                  <select
                    value={cycleReserveId}
                    onChange={(event) => setCycleReserveId(event.target.value)}
                  >
                    <option value="">Выберите резерв</option>
                    {state.cloud.entities
                      .filter((entity) => {
                        const data = entity.data as {
                          archived_at?: unknown;
                          period_months?: unknown;
                        };
                        return (
                          entity.kind === 'reserve' &&
                          data?.archived_at === null &&
                          typeof data.period_months === 'number'
                        );
                      })
                      .map((entity) => (
                        <option key={entity.id} value={entity.id}>
                          {String((entity.data as { title: string }).title)}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="field">
                  <span>Дата действия с циклом</span>
                  <input
                    type="date"
                    value={cycleDate}
                    onChange={(event) => setCycleDate(event.target.value)}
                  />
                </label>
                <label className="field">
                  <span>Причина восстановления цикла</span>
                  <input
                    value={cycleReason}
                    onChange={(event) => setCycleReason(event.target.value)}
                    maxLength={500}
                  />
                </label>
                <p>Цикл можно завершить после полной оплаты. Результат подтвердит сервер.</p>
                <div className="dialog-actions">
                  <button
                    type="button"
                    className="button-secondary"
                    disabled={
                      busy || state.status === 'CONFLICT' || accountWriteBlocked || !cycleReserveId
                    }
                    onClick={() => void changeReserveCycle(true)}
                  >
                    Завершить цикл
                  </button>
                  <button
                    type="button"
                    className="button-secondary"
                    disabled={
                      busy || state.status === 'CONFLICT' || accountWriteBlocked || !cycleReserveId
                    }
                    onClick={() => void changeReserveCycle(false)}
                  >
                    Отменить закрытие цикла
                  </button>
                </div>
              </details>
              <details hidden={plannerMode === 'loans'}>
                <summary>Отменить событие резерва</summary>
                <form onSubmit={(event) => void voidReserveEventAction(event)}>
                  <label className="field">
                    <span>Резерв для отмены события</span>
                    <select
                      value={voidReserveId}
                      onChange={(event) => {
                        setVoidReserveId(event.target.value);
                        setVoidReserveEvent('');
                      }}
                      required
                    >
                      <option value="">Выберите резерв</option>
                      {state.cloud.entities
                        .filter((entity) => {
                          const data = entity.data as {
                            archived_at?: unknown;
                            account_id?: unknown;
                          };
                          return (
                            entity.kind === 'reserve' &&
                            data?.archived_at === null &&
                            typeof data.account_id === 'string'
                          );
                        })
                        .map((entity) => (
                          <option key={entity.id} value={entity.id}>
                            {String((entity.data as { title: string }).title)}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Событие для отмены</span>
                    <select
                      value={voidReserveEvent}
                      onChange={(event) => setVoidReserveEvent(event.target.value)}
                      required
                    >
                      <option value="">Выберите событие</option>
                      {(() => {
                        const reserve = state.cloud.entities.find(
                          (x) => x.kind === 'reserve' && x.id === voidReserveId,
                        );
                        const data = reserve?.data as
                          | {
                              cycle_number?: number;
                              event_log?: Array<{
                                id: string;
                                kind: string;
                                cycle_number: number;
                                occurred_on: string;
                                target_event_id?: string | null;
                              }>;
                            }
                          | undefined;
                        const history = data?.event_log || [];
                        return history
                          .filter(
                            (item) =>
                              ['skip', 'contribution', 'release'].includes(item.kind) &&
                              item.cycle_number === data?.cycle_number &&
                              !history.some(
                                (other) =>
                                  other.kind === 'void' && other.target_event_id === item.id,
                              ),
                          )
                          .map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.occurred_on} ·{' '}
                              {item.kind === 'skip'
                                ? 'Пропуск'
                                : item.kind === 'contribution'
                                  ? 'Пополнение'
                                  : 'Освобождение'}
                            </option>
                          ));
                      })()}
                    </select>
                  </label>
                  <label className="field">
                    <span>Дата отмены события</span>
                    <input
                      type="date"
                      value={voidReserveDate}
                      onChange={(event) => setVoidReserveDate(event.target.value)}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Причина отмены события</span>
                    <input
                      value={voidReserveReason}
                      onChange={(event) => setVoidReserveReason(event.target.value)}
                      maxLength={500}
                      required
                    />
                  </label>
                  <p>Компенсация распределения и остаток будут подтверждены сервером.</p>
                  <button
                    type="submit"
                    className="button-secondary"
                    disabled={busy || state.status === 'CONFLICT' || accountWriteBlocked}
                  >
                    {accountOnly
                      ? 'Сохранить отмену события'
                      : 'Сохранить отмену события в очередь'}
                  </button>
                </form>
              </details>
              <details hidden={plannerMode === 'loans'}>
                <summary>Отметить пропущенный взнос</summary>
                <form onSubmit={(event) => void skipReserveContribution(event)}>
                  <label className="field">
                    <span>Резерв для пропуска</span>
                    <select
                      value={skipReserveId}
                      onChange={(event) => setSkipReserveId(event.target.value)}
                      required
                    >
                      <option value="">Выберите резерв</option>
                      {state.cloud.entities
                        .filter((entity) => {
                          const data = entity.data as {
                            archived_at?: unknown;
                            period_months?: unknown;
                          };
                          return (
                            entity.kind === 'reserve' &&
                            data?.archived_at === null &&
                            typeof data.period_months === 'number'
                          );
                        })
                        .map((entity) => (
                          <option key={entity.id} value={entity.id}>
                            {String((entity.data as { title: string }).title)}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Дата пропущенного взноса</span>
                    <input
                      type="date"
                      value={skipSlot}
                      onChange={(event) => setSkipSlot(event.target.value)}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Дата отметки пропуска</span>
                    <input
                      type="date"
                      value={skipDate}
                      onChange={(event) => setSkipDate(event.target.value)}
                      required
                    />
                  </label>
                  <p>Остаток счёта и резерва не изменится.</p>
                  <button
                    type="submit"
                    className="button-secondary"
                    disabled={busy || state.status === 'CONFLICT' || accountWriteBlocked}
                  >
                    {accountOnly ? 'Сохранить пропуск' : 'Сохранить пропуск в очередь'}
                  </button>
                </form>
              </details>
              <details hidden={plannerMode === 'loans'}>
                <summary>Изменить название или цель резерва</summary>
                <form onSubmit={(event) => void updateReserve(event)}>
                  <label className="field">
                    <span>Резерв для изменения</span>
                    <select
                      value={editReserveId}
                      onChange={(event) => {
                        const id = event.target.value;
                        const selected = state.cloud.entities.find(
                          (item) => item.kind === 'reserve' && item.id === id,
                        );
                        const data = selected?.data as
                          | {
                              title?: unknown;
                              target_minor?: unknown;
                              first_due_on?: unknown;
                              period_months?: unknown;
                              due_day?: unknown;
                              contribution_mode?: unknown;
                              fixed_monthly_minor?: unknown;
                            }
                          | undefined;
                        setEditReserveId(id);
                        setEditReserveTitle(typeof data?.title === 'string' ? data.title : '');
                        setEditReserveTarget(
                          typeof data?.target_minor === 'number'
                            ? (data.target_minor / 100).toFixed(2).replace('.', ',')
                            : '',
                        );
                        setEditReserveDue(
                          typeof data?.first_due_on === 'string' ? data.first_due_on : '',
                        );
                        setEditReservePeriod(
                          typeof data?.period_months === 'number' ? String(data.period_months) : '',
                        );
                        setEditReserveDay(
                          typeof data?.due_day === 'number' ? String(data.due_day) : '',
                        );
                        setEditReserveMode(data?.contribution_mode === 'fixed' ? 'fixed' : 'auto');
                        setEditReserveFixed(
                          typeof data?.fixed_monthly_minor === 'number'
                            ? (data.fixed_monthly_minor / 100).toFixed(2).replace('.', ',')
                            : '',
                        );
                      }}
                      required
                    >
                      <option value="">Выберите резерв</option>
                      {state.cloud.entities
                        .filter((entity) => {
                          const data = entity.data as {
                            archived_at?: unknown;
                            period_months?: unknown;
                          };
                          return (
                            entity.kind === 'reserve' &&
                            data?.archived_at === null &&
                            typeof data.period_months === 'number'
                          );
                        })
                        .map((entity) => (
                          <option key={entity.id} value={entity.id}>
                            {String((entity.data as { title: string }).title)}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Новое название резерва</span>
                    <input
                      value={editReserveTitle}
                      onChange={(event) => setEditReserveTitle(event.target.value)}
                      maxLength={160}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Новая цель резерва, ₽</span>
                    <input
                      value={editReserveTarget}
                      onChange={(event) => setEditReserveTarget(event.target.value)}
                      inputMode="decimal"
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Первая дата оплаты изменённого резерва</span>
                    <input
                      type="date"
                      value={editReserveDue}
                      onChange={(event) => setEditReserveDue(event.target.value)}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Период изменённого резерва, месяцев</span>
                    <input
                      type="number"
                      min="1"
                      max="60"
                      step="1"
                      value={editReservePeriod}
                      onChange={(event) => setEditReservePeriod(event.target.value)}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>День месяца изменённого резерва</span>
                    <input
                      type="number"
                      min="1"
                      max="31"
                      step="1"
                      value={editReserveDay}
                      onChange={(event) => setEditReserveDay(event.target.value)}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Режим взноса изменённого резерва</span>
                    <select
                      value={editReserveMode}
                      onChange={(event) =>
                        setEditReserveMode(event.target.value as 'auto' | 'fixed')
                      }
                    >
                      <option value="auto">Автоматический</option>
                      <option value="fixed">Фиксированный</option>
                    </select>
                  </label>
                  {editReserveMode === 'fixed' && (
                    <label className="field">
                      <span>Новый фиксированный взнос, ₽</span>
                      <input
                        value={editReserveFixed}
                        onChange={(event) => setEditReserveFixed(event.target.value)}
                        inputMode="decimal"
                        required
                      />
                    </label>
                  )}
                  <label className="field">
                    <span>Дата изменения резерва</span>
                    <input
                      type="date"
                      value={editReserveDate}
                      onChange={(event) => setEditReserveDate(event.target.value)}
                      required
                    />
                  </label>
                  <p>Остаток резерва сохраняется. Изменение графика доступно до первых событий.</p>
                  <button
                    type="submit"
                    className="button-secondary"
                    disabled={busy || state.status === 'CONFLICT' || accountWriteBlocked}
                  >
                    {accountOnly
                      ? 'Сохранить изменение резерва'
                      : 'Сохранить изменение резерва в очередь'}
                  </button>
                </form>
              </details>
              <details hidden={plannerMode === 'loans'}>
                <summary>Пополнить или освободить резерв</summary>
                <form onSubmit={(event) => void allocateReserve(event)}>
                  <label className="field">
                    <span>Резерв</span>
                    <select
                      value={allocationReserve}
                      onChange={(event) => setAllocationReserve(event.target.value)}
                      required
                    >
                      <option value="">Выберите резерв</option>
                      {state.cloud.entities
                        .filter((entity) => {
                          const data = entity.data as {
                            archived_at?: unknown;
                            period_months?: unknown;
                            account_id?: unknown;
                          };
                          return (
                            entity.kind === 'reserve' &&
                            data?.archived_at === null &&
                            typeof data.period_months === 'number' &&
                            typeof data.account_id === 'string'
                          );
                        })
                        .map((entity) => (
                          <option key={entity.id} value={entity.id}>
                            {String((entity.data as { title: string }).title)}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Действие с резервом</span>
                    <select
                      value={allocationKind}
                      onChange={(event) =>
                        setAllocationKind(event.target.value as 'contribution' | 'release')
                      }
                    >
                      <option value="contribution">Пополнить</option>
                      <option value="release">Освободить</option>
                    </select>
                  </label>
                  <label className="field">
                    <span>Сумма распределения, ₽</span>
                    <input
                      value={allocationAmount}
                      onChange={(event) => setAllocationAmount(event.target.value)}
                      inputMode="decimal"
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Дата распределения</span>
                    <input
                      type="date"
                      value={allocationDate}
                      onChange={(event) => setAllocationDate(event.target.value)}
                      required
                    />
                  </label>
                  <p>
                    Доступный и зарезервированный остатки изменятся после подтверждения сервером.
                  </p>
                  <button
                    type="submit"
                    className="button-secondary"
                    disabled={busy || state.status === 'CONFLICT' || accountWriteBlocked}
                  >
                    {accountOnly ? 'Сохранить распределение' : 'Сохранить распределение в очередь'}
                  </button>
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={() => void archiveReserve()}
                    disabled={
                      busy ||
                      state.status === 'CONFLICT' ||
                      accountWriteBlocked ||
                      !allocationReserve
                    }
                  >
                    Архивировать выбранный резерв
                  </button>
                </form>
              </details>
            </div>
          )}
          {state.canPlanner === true &&
            plannerMode !== 'loans' &&
            (!accountOnly || plannerMode) && (
              <PlannerPreferences
                key={'PlannerPreferences:' + actor + ':' + state.cloud.profileId}
                actor={actor}
                profileId={state.cloud.profileId}
                revision={state.cloud.revision}
                entities={state.cloud.entities}
                currentDate={localCalendarDate(new Date())}
                archivedPreferences={
                  linkedAccount && !offlineOnly ? archivedPreferences : undefined
                }
                accountOnly={accountOnly}
                writable={
                  !busy &&
                  !accountWriteBlocked &&
                  state.status !== 'CONFLICT' &&
                  state.outbox.length === 0
                }
                onCommand={enqueue}
              />
            )}
          {plannerMode === 'loans' &&
            (studyReady && studyDate ? (
              <LoanStudy
                key={
                  actor + ':' + state.cloud.profileId + ':' + state.cloud.revision + ':' + studyDate
                }
                actor={actor}
                profileId={state.cloud.profileId}
                revision={state.cloud.revision}
                entities={state.cloud.entities}
                today={studyDate}
              />
            ) : (
              <p>Сравнение стратегий доступно после синхронизации.</p>
            ))}
          {state.canPlanner === true && (!accountOnly || plannerMode) && (
            <PlannerRecords
              recoveredMutation={recoveredMutation}
              key={'PlannerRecords:' + actor + ':' + state.cloud.profileId}
              revision={state.cloud.revision}
              profileId={state.cloud.profileId}
              entities={state.cloud.entities}
              currentDate={localCalendarDate(new Date())}
              accountOnly={accountOnly}
              archivedPaymentSources={
                linkedAccount &&
                !offlineOnly &&
                archivedPreferences?.actor === actor &&
                archivedPreferences.profileId === state.cloud.profileId
                  ? archivedPreferences.paymentSources
                  : undefined
              }
              addIntent={accountOnly ? addIntent : undefined}
              onlyKind={
                plannerMode === 'loans'
                  ? 'loan'
                  : plannerMode === 'obligations'
                    ? 'obligation'
                    : undefined
              }
              writable={
                !busy &&
                !accountWriteBlocked &&
                state.status !== 'CONFLICT' &&
                state.outbox.length === 0
              }
              onCommand={enqueue}
            />
          )}
          <details hidden={linkedAccount || plannerMode === 'loans'}>
            <summary>Создать обязательство</summary>
            <form onSubmit={(event) => void createObligation(event)}>
              <label className="field">
                <span>Название обязательства</span>
                <input
                  value={obligationTitle}
                  onChange={(event) => setObligationTitle(event.target.value)}
                  maxLength={160}
                  required
                />
              </label>
              <label className="field">
                <span>Направление обязательства</span>
                <select
                  value={obligationDirection}
                  onChange={(event) =>
                    setObligationDirection(event.target.value as 'expense' | 'income')
                  }
                >
                  <option value="expense">Расход</option>
                  <option value="income">Доход</option>
                </select>
              </label>
              <label className="field">
                <span>Сумма обязательства, ₽</span>
                <input
                  value={obligationAmount}
                  onChange={(event) => setObligationAmount(event.target.value)}
                  inputMode="decimal"
                  required
                />
              </label>
              <label className="field">
                <span>Дата начала обязательства</span>
                <input
                  type="date"
                  value={obligationDate}
                  onChange={(event) => setObligationDate(event.target.value)}
                  required
                />
              </label>
              <label className="field">
                <span>Повторение обязательства</span>
                <select
                  value={obligationRecurrence}
                  onChange={(event) =>
                    setObligationRecurrence(event.target.value as 'none' | 'month' | 'year')
                  }
                >
                  <option value="none">Один раз</option>
                  <option value="month">Каждый месяц</option>
                  <option value="year">Каждый год</option>
                </select>
              </label>
              <p>
                {accountOnly
                  ? 'Запись появится после подтверждения сервером.'
                  : 'Обязательство появится в подтверждённой копии после ответа сервера.'}
              </p>
              <button
                type="submit"
                className="button-secondary"
                disabled={busy || state.status === 'CONFLICT' || accountWriteBlocked}
              >
                {accountOnly ? 'Сохранить обязательство' : 'Сохранить обязательство в очередь'}
              </button>
            </form>
          </details>
          <details
            ref={paymentRef}
            hidden={plannerMode === 'loans' || (accountOnly && !plannerMode)}
          >
            <summary>Записать оплату обязательства</summary>
            <form onSubmit={(event) => void recordSettlement(event)}>
              <label className="field">
                <span>Обязательство</span>
                <select
                  value={paymentObligation}
                  onChange={(event) => setPaymentObligation(event.target.value)}
                  required
                >
                  <option value="">Выберите обязательство</option>
                  {state.cloud.entities
                    .filter(
                      (entity) =>
                        entity.kind === 'obligation' &&
                        (entity.data as { deleted_at?: unknown })?.deleted_at === null,
                    )
                    .map((entity) => (
                      <option key={entity.id} value={entity.id}>
                        {String((entity.data as { title: string }).title)}
                      </option>
                    ))}
                </select>
              </label>
              <label className="field">
                <span>Счёт оплаты</span>
                <select
                  value={paymentAccount}
                  onChange={(event) => setPaymentAccount(event.target.value)}
                  required
                >
                  <option value="">Выберите счёт</option>
                  {state.cloud.entities
                    .filter(
                      (entity) =>
                        entity.kind === 'account' &&
                        (entity.data as { archived_at?: unknown })?.archived_at === null,
                    )
                    .map((entity) => (
                      <option key={entity.id} value={entity.id}>
                        {String((entity.data as { name: string }).name)}
                      </option>
                    ))}
                </select>
              </label>
              <label className="field">
                <span>Сумма оплаты, ₽</span>
                <input
                  value={paymentAmount}
                  onChange={(event) => setPaymentAmount(event.target.value)}
                  inputMode="decimal"
                  required
                />
              </label>
              <label className="field">
                <span>Дата оплаты</span>
                <input
                  type="date"
                  value={paymentDate}
                  onChange={(event) => setPaymentDate(event.target.value)}
                  required
                />
              </label>
              <label className="field">
                <span>Дата периода обязательства</span>
                <input
                  type="date"
                  value={paymentOccurrence}
                  onChange={(event) => setPaymentOccurrence(event.target.value)}
                  required
                />
              </label>
              <label className="field">
                <span>Резерв для оплаты</span>
                <select
                  value={paymentReserve}
                  onChange={(event) => {
                    setPaymentReserve(event.target.value);
                    setPaymentReservedUsed('0');
                  }}
                >
                  <option value="">Без резерва</option>
                  {state.cloud.entities
                    .filter((entity) => {
                      const data = entity.data as {
                        account_id?: unknown;
                        obligation_id?: unknown;
                        archived_at?: unknown;
                      };
                      return (
                        entity.kind === 'reserve' &&
                        data?.account_id === paymentAccount &&
                        data?.obligation_id === paymentObligation &&
                        data?.archived_at === null
                      );
                    })
                    .map((entity) => (
                      <option key={entity.id} value={entity.id}>
                        {String((entity.data as { title: string }).title)}
                      </option>
                    ))}
                </select>
              </label>
              {paymentReserve && (
                <label className="field">
                  <span>Из резерва, ₽</span>
                  <input
                    value={paymentReservedUsed}
                    onChange={(event) => setPaymentReservedUsed(event.target.value)}
                    inputMode="decimal"
                    required
                  />
                </label>
              )}
              <p>Оплата и остаток будут подтверждены сервером после отправки.</p>
              <button
                type="submit"
                className="button-secondary"
                disabled={
                  stalePayment || busy || state.status === 'CONFLICT' || accountWriteBlocked
                }
              >
                {accountOnly ? 'Сохранить оплату' : 'Сохранить оплату в очередь'}
              </button>
            </form>
          </details>
          <details hidden={plannerMode === 'obligations' || (accountOnly && !plannerMode)}>
            <summary>Записать платёж по кредиту</summary>
            <form onSubmit={(event) => void recordLoanPayment(event)}>
              <label className="field">
                <span>Кредит</span>
                <select value={loanId} onChange={(event) => setLoanId(event.target.value)} required>
                  <option value="">Выберите кредит</option>
                  {state.cloud.entities
                    .filter(
                      (entity) =>
                        entity.kind === 'loan' &&
                        (entity.data as { deleted_at?: unknown })?.deleted_at === null,
                    )
                    .map((entity) => (
                      <option key={entity.id} value={entity.id}>
                        {String((entity.data as { title: string }).title)}
                      </option>
                    ))}
                </select>
              </label>
              <label className="field">
                <span>Счёт платежа по кредиту</span>
                <select
                  value={loanAccount}
                  onChange={(event) => setLoanAccount(event.target.value)}
                  required
                >
                  <option value="">Выберите счёт</option>
                  {state.cloud.entities
                    .filter(
                      (entity) =>
                        entity.kind === 'account' &&
                        (entity.data as { archived_at?: unknown })?.archived_at === null,
                    )
                    .map((entity) => (
                      <option key={entity.id} value={entity.id}>
                        {String((entity.data as { name: string }).name)}
                      </option>
                    ))}
                </select>
              </label>
              <label className="field">
                <span>Сумма платежа по кредиту, ₽</span>
                <input
                  value={loanAmount}
                  onChange={(event) => setLoanAmount(event.target.value)}
                  inputMode="decimal"
                  required
                />
              </label>
              <label className="field">
                <span>Дата платежа по кредиту</span>
                <input
                  type="date"
                  value={loanDate}
                  onChange={(event) => setLoanDate(event.target.value)}
                  required
                />
              </label>
              <label className="field">
                <span>Стратегия досрочного погашения</span>
                <select
                  value={loanStrategy}
                  onChange={(event) => setLoanStrategy(event.target.value as 'term' | 'amount')}
                >
                  <option value="term">Сократить срок</option>
                  <option value="amount">Уменьшить платёж</option>
                </select>
              </label>
              <p>Платёж и остаток будут подтверждены сервером после отправки.</p>
              <button
                type="submit"
                className="button-secondary"
                disabled={busy || state.status === 'CONFLICT' || accountWriteBlocked}
              >
                {accountOnly ? 'Сохранить платёж' : 'Сохранить платёж в очередь'}
              </button>
            </form>
            {loanId &&
              (canCompareServerLoan ? (
                <ServerLoanComparison
                  actor={actor}
                  profileId={state.cloud.profileId}
                  revision={state.cloud.revision}
                  entities={state.cloud.entities}
                  loanId={loanId}
                  asOfDate={localCalendarDate(new Date())}
                />
              ) : (
                <p className="small-hint">Сверка доступна после подтверждения серверного снимка.</p>
              ))}
          </details>
          <details ref={reverseRef}>
            <summary>Отменить подтверждённую операцию</summary>
            <p>
              Будет создана компенсирующая проводка; история сохранится. До ответа сервера остаток
              не изменится.
            </p>
            <form onSubmit={(event) => void reverseCashMovement(event)}>
              <label className="field">
                <span>Операция для отмены</span>
                <select
                  value={reverseId}
                  onChange={(event) => setReverseId(event.target.value)}
                  required
                >
                  <option value="">Выберите операцию</option>
                  {reversible.map((entity) => {
                    const data = entity.data as TransactionData;
                    const first = data.postings?.[0]?.signed_minor;
                    return (
                      <option key={entity.id} value={entity.id}>
                        {data.occurred_on || 'Дата недоступна'} ·{' '}
                        {data.kind === 'transfer'
                          ? 'Перевод'
                          : data.kind === 'income'
                            ? 'Доход'
                            : data.kind === 'expense'
                              ? 'Расход'
                              : data.kind === 'payment'
                                ? 'Оплата обязательства'
                                : 'Корректировка'}{' '}
                        · {typeof first === 'number' ? formatRubMinor(first) : 'сумма недоступна'}
                      </option>
                    );
                  })}
                </select>
              </label>
              <label className="field">
                <span>Причина отмены</span>
                <input
                  value={reverseReason}
                  onChange={(event) => setReverseReason(event.target.value)}
                  maxLength={500}
                  required
                />
              </label>
              <button
                type="submit"
                className="button-secondary"
                disabled={
                  busy || state.status === 'CONFLICT' || accountWriteBlocked || !reversible.length
                }
              >
                Сохранить отмену
              </button>
            </form>
          </details>
          {!accountOnly && (
            <details>
              <summary>Ключ восстановления</summary>
              <p>
                Новый ключ заменит прежний; парольная фраза останется прежней. Для выпуска требуется
                сеть и действующая сессия.
              </p>
              <label className="field">
                <span>Парольная фраза для нового ключа</span>
                <input
                  type="password"
                  autoComplete="off"
                  value={recoveryPassphrase}
                  onChange={(event) => setRecoveryPassphrase(event.target.value)}
                />
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={confirmRecoveryChange}
                  onChange={(event) => setConfirmRecoveryChange(event.target.checked)}
                />{' '}
                Понимаю, что прежний ключ перестанет действовать
              </label>
              <button
                type="button"
                className="button-secondary"
                disabled={busy || !online || !confirmRecoveryChange || !recoveryPassphrase}
                onClick={() => void reissueRecovery()}
              >
                Выпустить новый ключ
              </button>
              {replacementRecovery && (
                <p>
                  Новый ключ восстановления: <output>{replacementRecovery}</output>
                </p>
              )}
            </details>
          )}
        </>
      )}
      {conflict && pending && (
        <section aria-labelledby="sync-conflict-title">
          <h3 id="sync-conflict-title">Конфликт операции</h3>
          <p>Исходная операция сохранена. Сначала обновите данные с сервера и выберите действие.</p>
          {[409, 410].includes(conflict.httpStatus) && (
            <p>
              Сервер сначала проверит, что исходная операция не проведена. Если она уже выполнена,
              очередь сохранится для сверки.
            </p>
          )}
          <details>
            <summary>Локальная операция</summary>
            <p>{operationLabel(pending.command, state)}</p>
          </details>
          <details>
            <summary>Текущие серверные записи</summary>
            <ul>
              {state.cloud.entities
                .filter(
                  (x) =>
                    x.kind === 'account' &&
                    Object.hasOwn(pending.command.expected_entity_revisions, x.id),
                )
                .map((x) => {
                  const data = x.data as { name?: unknown; balance_minor?: unknown };
                  return (
                    <li key={x.id}>
                      {typeof data.name === 'string' ? data.name : 'Счёт'}:{' '}
                      {typeof data.balance_minor === 'number' &&
                      Number.isSafeInteger(data.balance_minor)
                        ? formatRubMinor(data.balance_minor)
                        : 'остаток недоступен'}
                    </li>
                  );
                })}
            </ul>
          </details>
          <button
            type="button"
            className="button-secondary"
            disabled={
              busy ||
              (conflict.httpStatus !== 412 &&
                (!state.canCancel || !online || ![409, 410].includes(conflict.httpStatus)))
            }
            onClick={() => void resolve('ACCEPT_SERVER')}
          >
            Принять серверную версию
          </button>
          {pending.command.action.startsWith('planner.') ? (
            <p className="small-hint">
              После принятия серверной версии откройте запись заново и проверьте условия.
            </p>
          ) : (
            <button
              type="button"
              className="button-secondary"
              disabled={
                busy ||
                (conflict.httpStatus !== 412 &&
                  (!state.canCancel || !online || ![409, 410].includes(conflict.httpStatus)))
              }
              onClick={() => void resolve('REAPPLY')}
            >
              Применить заново
            </button>
          )}
        </section>
      )}
      {(plannerMode || budgetMode || goalMode || cashflowMode || analyticsMode) && (
        <button type="button" className="button-secondary" onClick={leave}>
          {offlineOnly && <span className="lucide-logout-icon" aria-hidden="true" />}
          {offlineOnly ? 'Выйти' : 'Назад'}
        </button>
      )}
    </section>
  );
}
