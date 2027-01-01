import { useCallback, useEffect, useRef, useState } from 'react';
import { captureFinanceSpace, FAMILY_ACCESS_REJECTED } from '../cloud/family-space.mjs';
import './family-spaces.css';

export type Space = {
  profile_id: string;
  type: 'personal' | 'family';
  role: 'owner' | 'editor' | 'viewer';
  name?: string;
  archived_at?: string | null;
};
export type FinanceBootstrap = {
  ok: boolean;
  profile_id: string;
  payment_guard_v1?: boolean;
  sync_profile_fence_v1?: boolean;
  sync_cancel_fence_v1?: boolean;
  sync_allowed_v1?: boolean;
  budget_commands_v1?: boolean;
  goal_commands_v1?: boolean;
  planner_commands_v1?: boolean;
};
type Member = { user_id: string; role: Space['role'] };
type Invitation = {
  id: string;
  profile_id: string;
  family_name?: string;
  role: Space['role'];
  status: string;
  expires_at: string;
};
type Metadata = Space & { members: Member[] };
const roleName = { owner: 'Владелец', editor: 'Редактор', viewer: 'Только чтение' };
const statusName: Record<string, string> = {
  pending: 'Ожидает ответа',
  accepted: 'Принято',
  declined: 'Отклонено',
  cancelled: 'Отменено',
  expired: 'Истекло',
};
const base = '/api/finance/v2';

async function request(actor: string, path: string, signal: AbortSignal, body?: unknown) {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'same-origin',
    signal,
    headers: {
      Accept: 'application/json',
      'X-FH-Expected-Actor': actor,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (signal.aborted) throw Error('Запрос отменён');
  if (!response.ok)
    throw Object.assign(
      Error(
        response.status === 403
          ? 'Доступ изменился.'
          : response.status === 429
            ? 'Слишком много запросов. Повторите позже.'
            : 'Сервер не подтвердил действие. Проверьте данные и соединение.',
      ),
      { status: response.status },
    );
  const data = await response.json();
  if (signal.aborted) throw Error('Запрос отменён');
  return data;
}

export function FamilySpaces({
  actor,
  onSelect,
  onUnavailable,
}: {
  actor: string;
  onSelect: (space: Space, forced?: boolean, session?: FinanceBootstrap | null) => boolean;
  onUnavailable: () => void;
}) {
  const [spaces, setSpaces] = useState<Space[] | null>(null);
  const [selected, setSelected] = useState('');
  const [metadata, setMetadata] = useState<Metadata | null>(null);
  const seen = useRef(new Set<string>());
  const [unread, setUnread] = useState(0);
  const [incoming, setIncoming] = useState<Invitation[]>([]);
  const [outgoing, setOutgoing] = useState<Invitation[]>([]);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'email' | 'code'>('email');
  const [recipient, setRecipient] = useState('');
  const [role, setRole] = useState<'editor' | 'viewer'>('editor');
  const [recipientCode, setRecipientCode] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const lifetime = useRef<AbortController | null>(null);
  const session = useRef<FinanceBootstrap | null>(null);
  const callbacks = useRef({ onSelect, onUnavailable });
  callbacks.current = { onSelect, onUnavailable };
  const working = useRef(false);
  const refresh = useCallback(
    async (signal: AbortSignal, initial = false) => {
      const data = await request(actor, base + '/spaces', signal);
      if (
        !Array.isArray(data.spaces) ||
        !data.spaces.some((space: Space) => space.type === 'personal')
      )
        throw Error('Список пространств недоступен');
      if (signal.aborted) return;
      const list = data.spaces as Space[];
      const personal = list.find((space) => space.type === 'personal')!;
      if (session.current?.profile_id !== personal.profile_id) {
        session.current = await request(actor, '/api/auth/email/finance/session', signal, {});
        if (session.current?.profile_id !== personal.profile_id)
          throw Error('Личный профиль изменился');
      }
      setSpaces(list);
      const current = captureFinanceSpace();
      const active = list.find((space) => space.profile_id === current?.profileId);
      if (!current && initial) {
        if (callbacks.current.onSelect(personal, false, session.current))
          setSelected(personal.profile_id);
      } else if (
        active &&
        current &&
        (current.role !== active.role ||
          current.writable !== (active.role !== 'viewer' && !active.archived_at))
      ) {
        callbacks.current.onSelect(active, true, session.current);
        setSelected(active.profile_id);
      } else if (current && !active) {
        callbacks.current.onUnavailable();
        setSelected('');
        setMessage('Доступ к пространству прекращён. Выберите доступное пространство.');
      } else if (active) {
        setSelected(active.profile_id);
      } else {
        setSelected('');
      }
      try {
        const inbox = await request(actor, base + '/family-invitations', signal);
        const pending = inbox.invitations.filter((i: Invitation) => i.status === 'pending');
        if (dialog.current?.open) {
          pending.forEach((i: Invitation) => seen.current.add(i.id));
          setIncoming(inbox.invitations);
        }
        setUnread(pending.filter((i: Invitation) => !seen.current.has(i.id)).length);
      } catch {
        if (signal.aborted) return;
        setUnread(0);
        if (dialog.current?.open) throw Error('Приглашения недоступны');
      }
      if (dialog.current?.open) {
        const space = list.find((item) => item.profile_id === captureFinanceSpace()?.profileId);
        if (space?.type === 'family') {
          const path = base + '/families/' + space.profile_id;
          const details = await request(actor, path, signal);
          setMetadata(details);
          setOutgoing(
            details.role === 'owner'
              ? (await request(actor, path + '/invitations', signal)).invitations
              : [],
          );
        } else {
          setMetadata(null);
          setOutgoing([]);
        }
      }
    },
    [actor],
  );
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const load = async (initial = false) => {
      if (working.current || controller.signal.aborted || !navigator.onLine) return;
      working.current = true;
      try {
        if (initial)
          session.current = await request(
            actor,
            '/api/auth/email/finance/session',
            controller.signal,
            {},
          );
        await refresh(controller.signal, initial);
      } catch {
        if (!controller.signal.aborted && captureFinanceSpace()?.type === 'family') {
          callbacks.current.onUnavailable();
          setSelected('');
          setMessage('Семейный бюджет недоступен. Выберите пространство после проверки связи.');
          setMetadata(null);
          setIncoming([]);
          setOutgoing([]);
          setRecipientCode('');
        }
      } finally {
        working.current = false;
      }
    };
    void load(true);
    const focus = () => {
      if (document.visibilityState === 'visible') void load();
    };
    const offline = () => {
      if (captureFinanceSpace()?.type === 'family') {
        callbacks.current.onUnavailable();
        setSelected('');
        setMessage('Нет сети. Семейный бюджет недоступен.');
      }
      dialog.current?.close();
      setMetadata(null);
      setIncoming([]);
      setOutgoing([]);
      setRecipientCode('');
    };
    const rejected = () => {
      setSelected('');
      setMessage('Доступ к семейному бюджету не подтверждён. Выберите пространство.');
      setMetadata(null);
      setOutgoing([]);
      setRecipientCode('');
    };
    window.addEventListener(FAMILY_ACCESS_REJECTED, rejected);
    window.addEventListener('focus', focus);
    window.addEventListener('online', focus);
    window.addEventListener('offline', offline);
    const timer = window.setInterval(focus, 30000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener(FAMILY_ACCESS_REJECTED, rejected);
      window.removeEventListener('focus', focus);
      window.removeEventListener('online', focus);
      window.removeEventListener('offline', offline);
      lifetime.current = null;
      session.current = null;
      working.current = false;
    };
  }, [actor, refresh]);
  if (!spaces) return null;
  const choose = (space: Space) => {
    if (!navigator.onLine || busy || !onSelect(space, false, session.current)) return;
    setSelected(space.profile_id);
    setMetadata(null);
    setOutgoing([]);
    setRecipientCode('');
  };
  const operation = async (run: (signal: AbortSignal) => Promise<void>) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || busy || working.current) return;
    setBusy(true);
    working.current = true;
    setMessage('');
    try {
      await run(signal);
      await refresh(signal);
    } catch (error) {
      if (!signal.aborted) {
        const status = (error as { status?: number }).status;
        if ([401, 403].includes(status ?? 0)) {
          try {
            await refresh(signal);
          } catch {
            if (captureFinanceSpace()?.type === 'family') callbacks.current.onUnavailable();
            setSelected('');
            setMetadata(null);
            setIncoming([]);
            setOutgoing([]);
            setRecipientCode('');
          }
        }
        setMessage(error instanceof Error ? error.message : 'Действие недоступно.');
      }
    } finally {
      working.current = false;
      if (!signal.aborted) setBusy(false);
    }
  };
  const action = (actionName: string, target?: string, nextRole?: string) => {
    if (!metadata) return;
    const confirmation = {
      remove: 'Исключить участника из семейного бюджета?',
      transfer: 'Передать владение? Вы станете редактором.',
      leave: 'Покинуть семейный бюджет?',
      archive: 'Архивировать семейный бюджет? Финансовые изменения будут запрещены.',
    }[actionName];
    if (
      confirmation &&
      !window.confirm(
        confirmation +
          (target
            ? ' Участник ' + ((metadata?.members.findIndex((m) => m.user_id === target) ?? -1) + 1)
            : ''),
      )
    )
      return;
    void operation(async (signal) => {
      await request(actor, base + '/families/' + metadata.profile_id + '/actions', signal, {
        action: actionName,
        ...(target ? { target_user: target } : {}),
        ...(nextRole ? { role: nextRole } : {}),
      });
      window.dispatchEvent(new Event('fh-family-members-changed'));
      setMessage('Действие выполнено.');
    });
  };
  const invitationAction = (item: Invitation, action: string) => {
    void operation(async (signal) => {
      await request(
        actor,
        base + '/families/' + item.profile_id + '/invitations/' + item.id + '/actions',
        signal,
        { action },
      );
      setMessage('Приглашение обновлено.');
    });
  };
  const current = spaces.find((space) => space.profile_id === selected);
  return (
    <div className="fh-family-toolbar">
      {spaces.some((s) => s.type === 'family') || !selected ? (
        <select
          aria-label="Финансовое пространство"
          value={selected}
          disabled={busy}
          onChange={(event) => {
            const space = spaces.find((item) => item.profile_id === event.target.value);
            if (space) choose(space);
          }}
        >
          {!selected && <option value="">Выберите бюджет</option>}
          {spaces.map((space) => (
            <option key={space.profile_id} value={space.profile_id}>
              {space.type === 'personal' ? 'Личный бюджет' : space.name}
              {space.archived_at ? ' · Архив' : ''}
            </option>
          ))}
        </select>
      ) : (
        <span className="fh-family-role">Личный бюджет</span>
      )}
      {current?.type === 'family' && (
        <span className="fh-family-role">
          {roleName[current.role]}
          {current.archived_at ? ' · Архив' : ''}
        </span>
      )}
      <button
        className="button-secondary"
        type="button"
        onClick={() => {
          dialog.current?.showModal();
          void operation(async () => {});
        }}
      >
        Семья
      </button>
      {unread > 0 && <span role="status">Новые приглашения: {unread}</span>}
      <dialog
        ref={dialog}
        className="fh-family-dialog"
        aria-labelledby="fh-family-heading"
        onClose={() => {
          setRecipientCode('');
          setRecipient('');
          setMetadata(null);
          setIncoming([]);
          setOutgoing([]);
        }}
      >
        <div className="fh-family-heading">
          <h2 id="fh-family-heading">Семейные бюджеты</h2>
          <button
            type="button"
            className="button-secondary"
            onClick={() => dialog.current?.close()}
          >
            Закрыть
          </button>
        </div>
        <p>Личные и семейные финансы хранятся отдельно.</p>
        <p role="status" aria-live="polite">
          {message}
        </p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void operation(async (signal) => {
              const result = await request(actor, base + '/families', signal, {
                name: name.trim(),
              });
              setName('');
              setMessage('Семейный бюджет создан. Выберите его в списке.');
              if (!result.profile_id) throw Error('Профиль не подтверждён');
            });
          }}
        >
          <label>
            Название семьи
            <input
              required
              maxLength={120}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <button type="submit" className="button-primary" disabled={busy || !name.trim()}>
            Создать семью
          </button>
        </form>
        <section>
          <h3>Мои приглашения</h3>
          <p aria-live="polite">
            Ждут ответа: {incoming.filter((item) => item.status === 'pending').length}
          </p>
          {!incoming.length && <p>Приглашений пока нет.</p>}
          {incoming.map((item) => (
            <article key={item.id} className="fh-family-row">
              <span>
                {item.family_name} · {roleName[item.role]} ·{' '}
                {statusName[item.status] || item.status}
                {item.status === 'pending' &&
                  ' · До ' + new Date(item.expires_at).toLocaleDateString('ru-RU')}
              </span>
              {item.status === 'pending' && (
                <div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => invitationAction(item, 'accept')}
                  >
                    Принять
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => invitationAction(item, 'decline')}
                  >
                    Отклонить
                  </button>
                </div>
              )}
            </article>
          ))}
          <button
            type="button"
            className="button-secondary"
            disabled={busy}
            onClick={() =>
              void operation(async (signal) => {
                const result = await request(actor, base + '/family-recipient-code', signal, {});
                setRecipientCode(result.code);
              })
            }
          >
            Получить код приглашения
          </button>
          {recipientCode && (
            <p>
              Передайте код только приглашающему участнику. <code>{recipientCode}</code>
            </p>
          )}
        </section>
        {metadata && (
          <section>
            <h3>{metadata.name}</h3>
            <p>
              {roleName[metadata.role]}
              {metadata.archived_at ? ' · Архив' : ''}
            </p>
            <h4>Участники</h4>
            <p>
              Владелец управляет доступом. Редактор меняет записи. Читатель может только
              просматривать бюджет.
            </p>
            {metadata.members.map((member, index) => (
              <article className="fh-family-row" key={member.user_id}>
                <span>
                  {member.user_id === actor
                    ? 'Вы'
                    : member.role === 'owner'
                      ? 'Владелец семьи'
                      : 'Участник ' + (index + 1)}{' '}
                  · {roleName[member.role]}
                </span>
                {metadata.role === 'owner' && member.role !== 'owner' && !metadata.archived_at && (
                  <div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        action(
                          'role',
                          member.user_id,
                          member.role === 'editor' ? 'viewer' : 'editor',
                        )
                      }
                    >
                      {member.role === 'editor' ? 'Только чтение' : 'Редактор'}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => action('transfer', member.user_id)}
                    >
                      Передать владение
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => action('remove', member.user_id)}
                    >
                      Исключить
                    </button>
                  </div>
                )}
              </article>
            ))}
            {metadata.role === 'owner' && !metadata.archived_at && (
              <>
                <h4>Пригласить участника</h4>
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void operation(async (signal) => {
                      await request(
                        actor,
                        base + '/families/' + metadata.profile_id + '/invitations',
                        signal,
                        { kind, recipient: recipient.trim(), role },
                      );
                      setRecipient('');
                      setMessage('Запрос принят. Ответ появится в списке приглашений.');
                    });
                  }}
                >
                  <label>
                    Способ
                    <select
                      value={kind}
                      onChange={(event) => setKind(event.target.value as 'email' | 'code')}
                    >
                      <option value="email">Подтверждённый email</option>
                      <option value="code">Код приглашения</option>
                    </select>
                  </label>
                  <label>
                    {kind === 'email' ? 'Email' : 'Код'}
                    <input
                      required
                      value={recipient}
                      onChange={(event) => setRecipient(event.target.value)}
                    />
                  </label>
                  <label>
                    Права
                    <select
                      value={role}
                      onChange={(event) => setRole(event.target.value as 'editor' | 'viewer')}
                    >
                      <option value="editor">Редактор</option>
                      <option value="viewer">Только чтение</option>
                    </select>
                  </label>
                  <button
                    type="submit"
                    className="button-primary"
                    disabled={busy || !recipient.trim()}
                  >
                    Пригласить
                  </button>
                </form>
              </>
            )}
            {metadata.role === 'owner' && (
              <>
                <h4>Отправленные приглашения</h4>
                {!outgoing.length && <p>Приглашений пока нет.</p>}
                {outgoing.map((item) => (
                  <article key={item.id} className="fh-family-row">
                    <span>
                      {roleName[item.role]} · {statusName[item.status] || item.status}
                      {item.status === 'pending' &&
                        ' · До ' + new Date(item.expires_at).toLocaleDateString('ru-RU')}
                    </span>
                    {item.status === 'pending' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => invitationAction(item, 'cancel')}
                      >
                        Отменить
                      </button>
                    )}
                  </article>
                ))}
                {!metadata.archived_at && (
                  <button
                    type="button"
                    className="button-secondary"
                    disabled={busy}
                    onClick={() => action('archive')}
                  >
                    Архивировать семью
                  </button>
                )}
              </>
            )}
            {(metadata.role !== 'owner' || metadata.archived_at) && (
              <button
                type="button"
                className="button-secondary"
                disabled={busy}
                onClick={() => action('leave')}
              >
                Покинуть семью
              </button>
            )}
          </section>
        )}
      </dialog>
    </div>
  );
}
