import { createPortal } from 'react-dom';
import { RepeatEntry, RepeatTrigger } from './RepeatEntry';
import { QuickEntry, type Identity } from './QuickEntry';
import { Privacy } from './Privacy';
import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from './Calendar';
import type { AccountNavigationOptions } from './Navigation';
import { FamilySpaces, type Space, type FinanceBootstrap } from './FamilySpaces';

export type AddIntentKind =
  | 'setup'
  | 'expense'
  | 'income'
  | 'transfer'
  | 'planned'
  | 'recurring'
  | 'loan'
  | 'monthly-expense';
export type AddIntent = {
  kind:
    | AddIntentKind
    | 'payment-month'
    | 'journal'
    | 'record'
    | 'setup'
    | 'workbook'
    | 'edit-obligation';
  fromCalendar?: boolean;
  date?: string;
  token: number;
  recordId?: string;
  payment?: Identity & { source: string; id: string; occurrence: string; revision: number };
};
const addGroups: readonly {
  label: string;
  items: readonly { kind: AddIntentKind; title: string; hint: string; icon: string }[];
}[] = [
  {
    label: 'Фактические операции',
    items: [
      {
        kind: 'expense',
        title: 'Фактический расход',
        hint: 'Деньги уже потрачены',
        icon: 'upload',
      },
      { kind: 'income', title: 'Фактический доход', hint: 'Деньги уже получены', icon: 'download' },
      {
        kind: 'transfer',
        title: 'Внутренний перевод',
        hint: 'Между счетами бюджета',
        icon: 'layers',
      },
    ],
  },
  {
    label: 'Планирование',
    items: [
      { kind: 'planned', title: 'Плановый платёж', hint: 'Предстоит оплатить', icon: 'calendar' },
      {
        kind: 'recurring',
        title: 'Регулярный доход',
        hint: 'Ожидаемые поступления по графику',
        icon: 'download',
      },
      { kind: 'loan', title: 'Кредит', hint: 'Условия и график выплат', icon: 'credit' },
    ],
  },
];

function AccountAdd({
  quickIdentity,
  enabled: allowed,
  spaceName,
  onSelect,
}: {
  quickIdentity?: Identity;
  enabled: boolean;
  spaceName: string;
  onSelect: (kind: AddIntentKind) => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const selecting = useRef(false);
  const titleId = useId();
  const [online, setOnline] = useState(navigator.onLine !== false);
  const enabled = allowed && online;
  useEffect(() => {
    const update = () => setOnline(navigator.onLine !== false);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  useEffect(() => {
    if (!enabled && dialog.current?.open) dialog.current.close();
  }, [enabled]);
  const [repeating, repeat] = useState(false);
  const [mobile, setMobile] = useState(false);
  useEffect(() => {
    if (!quickIdentity || !window.matchMedia) return;
    const screen = window.matchMedia('(max-width:900px)');
    const update = () => setMobile(screen.matches);
    update();
    screen.addEventListener('change', update);
    return () => screen.removeEventListener('change', update);
  }, [!!quickIdentity]);
  const rail = document.getElementById('sidebar-actions');
  const trigger = (
    <button
      title={!enabled ? 'Проверьте доступ к записи и сеть' : 'Добавить запись'}
      ref={button}
      type="button"
      className="button-primary toolbar-add"
      id="top-add"
      aria-label="Добавить запись"
      disabled={!enabled}
      onClick={(event) => {
        event.stopPropagation();
        if (enabled) {
          if (quickIdentity) {
            window.dispatchEvent(new CustomEvent('fh-quick'));
            return;
          }
          selecting.current = false;
          dialog.current?.showModal();
        }
      }}
    >
      <Icon name="plus" />
      <span>Добавить</span>
    </button>
  );
  return (
    <>
      {quickIdentity && (
        <QuickEntry
          identity={quickIdentity}
          enabled={enabled}
          spaceName={spaceName}
          more={() => {
            selecting.current = false;
            dialog.current?.showModal();
          }}
          setup={() => onSelect('setup')}
        />
      )}
      {quickIdentity && repeating && (
        <RepeatEntry identity={quickIdentity} enabled={enabled} close={() => repeat(false)} />
      )}
      {quickIdentity && (mobile || rail)
        ? createPortal(
            <div className={mobile ? 'quick-dock' : 'quick-rail'}>
              {trigger}
              <RepeatTrigger enabled={enabled} launch={() => repeat(true)} />
            </div>,
            mobile ? document.body : rail!,
          )
        : trigger}
      <dialog
        ref={dialog}
        className="dialog p1-add-dialog"
        aria-labelledby={titleId}
        onClose={() => {
          if (!selecting.current) button.current?.focus();
        }}
      >
        <div className="dialog-body">
          <div className="dialog-head">
            <h2 id={titleId}>Добавить запись</h2>
            <button
              type="button"
              className="tool-icon"
              autoFocus
              aria-label="Закрыть"
              onClick={() => dialog.current?.close()}
            >
              <Icon name="close" />
            </button>
          </div>
          <p className="small-hint">{spaceName}</p>
          {addGroups.map((group) => (
            <section key={group.label} className="p1-add-group" aria-label={group.label}>
              <h3>{group.label}</h3>
              {group.items.map((item) => (
                <button
                  type="button"
                  className="p1-add-row"
                  key={item.kind}
                  disabled={!enabled}
                  onClick={() => {
                    if (!enabled || selecting.current) return;
                    selecting.current = true;
                    dialog.current?.close();
                    onSelect(item.kind);
                  }}
                >
                  <Icon name={item.icon} />
                  <span>
                    <strong>{item.title}</strong>
                    <small>{item.hint}</small>
                  </span>
                  <Icon name="chevron" />
                </button>
              ))}
            </section>
          ))}
        </div>
      </dialog>
    </>
  );
}

export interface ToolbarProps {
  title: string;
  serverAccounts: boolean;
  localSnapshot?: boolean;
  budgetsEnabled?: boolean;
  goalsEnabled?: boolean;
  cashflowEnabled?: boolean;
  analyticsEnabled?: boolean;
  accountNavigation?: AccountNavigationOptions;
  quickIdentity?: Identity;
  addEnabled?: boolean;
  addContextKey?: string;
  onAddIntent?: (kind: AddIntentKind) => void;
  hideGlobalAdd?: boolean;
  theme: 'light' | 'dark';
  signedIn: boolean;
  busy: boolean;
  familyActor?: string;
  spaceName?: string;
  onSpaceSelect?: (space: Space, forced?: boolean, session?: FinanceBootstrap | null) => boolean;
  onSpaceUnavailable?: () => void;
}

/** Presentation only; existing delegated handlers own every action. */
export function Toolbar({
  title,
  theme,
  signedIn,
  busy,
  serverAccounts,
  localSnapshot = false,
  hideGlobalAdd = false,
  quickIdentity,
  addEnabled = false,
  addContextKey,
  onAddIntent,
  familyActor,
  spaceName,
  onSpaceSelect,
  onSpaceUnavailable,
}: ToolbarProps) {
  return (
    <>
      <div className="toolbar-leading">
        <button
          type="button"
          className="tool-icon hamburger"
          id="menu-toggle"
          aria-label="Открыть меню"
        >
          <Icon name="menu" />
        </button>
        <img
          className="toolbar-symbol"
          src="./assets/brand/symbol.svg"
          alt=""
          width="34"
          height="34"
        />
        <span className="crumb">{spaceName ?? 'Личные финансы'}</span>
        <span className="crumb-slash">/</span>
        <span id="toolbar-title">{title}</span>
      </div>
      <div className="toolbar-actions">
        {signedIn && <Privacy />}
        {familyActor && onSpaceSelect && onSpaceUnavailable && (
          <FamilySpaces
            key={familyActor}
            actor={familyActor}
            onSelect={onSpaceSelect}
            onUnavailable={onSpaceUnavailable}
          />
        )}
        <span className="local-chip">
          <span className="privacy-dot" />
          <span id="storage-context-chip">
            {localSnapshot ? 'Локальная копия' : serverAccounts ? 'На сервере' : 'Локально'}
          </span>
        </span>
        <button
          type="button"
          className="tool-icon"
          id="theme-toggle"
          aria-label={theme === 'dark' ? 'Включить светлую тему' : 'Включить тёмную тему'}
          title="Переключить тему"
        >
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
        </button>
        <a
          className="tool-icon toolbar-account"
          href="./account.html"
          id="account-entry-toolbar"
          aria-label="Управление аккаунтом"
          title="Управление аккаунтом"
          hidden={!signedIn}
        >
          <span className="lucide-user-icon" aria-hidden="true" />
        </a>
        <button
          type="button"
          className="button-secondary toolbar-logout"
          id="account-logout-toolbar"
          data-action="account-logout"
          aria-label={signedIn ? 'Выйти из аккаунта' : 'Выйти из локального кабинета'}
          title={signedIn ? 'Выйти из аккаунта' : 'Выйти из локального кабинета'}
          disabled={busy}
        >
          <span className="lucide-logout-icon" aria-hidden="true" />
          <span className="toolbar-logout-label">Выйти</span>
        </button>
        {onAddIntent ? (
          <AccountAdd
            quickIdentity={quickIdentity}
            key={addContextKey + ':' + quickIdentity?.profile}
            enabled={addEnabled && !busy}
            spaceName={spaceName ?? 'Личный бюджет'}
            onSelect={onAddIntent}
          />
        ) : (
          <button
            type="button"
            className="button-primary toolbar-add"
            id="top-add"
            aria-label="Добавить запись"
            hidden={serverAccounts || hideGlobalAdd}
          >
            <Icon name="plus" />
            <span>Добавить</span>
          </button>
        )}
      </div>
    </>
  );
}
