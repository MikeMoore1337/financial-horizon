import { exportBlocked } from './Privacy';
import { workbook } from '../excel/workbook.mjs';
import { UploadHistory } from './UploadHistory';
import { automate, Workbook } from './Automation';
import { useEffect, useRef, useState } from 'react';
import { AccountOnlineController } from '../cloud/account-online-controller.mjs';
import { AccountSnapshotError, exportBudget } from '../excel/export.mjs';
import { journalRows } from './DailyJournal';
import type { SyncState } from './OfflineSyncAccounts';
import { formatRubMinor } from './accounts-view-model';

import { displayPrefs, preferenceKey, saveDisplay } from './DisplayOptions';
export function ExcelPanel({
  onChanged,
  openSetup = false,
  actor,
  cloud,
  space,
  today,
  writable,
  canBudget,
}: {
  onChanged?: () => Promise<void>;
  openSetup?: boolean;
  actor: string;
  cloud: SyncState['cloud'];
  space: string;
  today: string;
  writable: boolean;
  canBudget: boolean;
}) {
  const [from, start] = useState(today.slice(0, 7) + '-01'),
    [to, end] = useState(today),
    [notice, say] = useState(''),
    [loading, lock] = useState(false);
  const current = useRef<AccountOnlineController | null>(null);
  useEffect(
    () => () => {
      current.current?.close();
      current.current = null;
    },
    [],
  );
  async function download() {
    if (exportBlocked()) return;
    if (current.current) return;
    if (!from || !to || from > to) {
      say('Укажите даты начала и окончания в правильном порядке.');
      return;
    }
    const client = new AccountOnlineController({ verifiedActorUserId: actor });
    current.current = client;
    lock(true);
    say('');
    try {
      const confirmed = await client.open();
      if (
        current.current !== client ||
        !confirmed.onlineVerified ||
        confirmed.cloud.profileId !== cloud.profileId ||
        confirmed.cloud.revision !== cloud.revision ||
        !navigator.onLine
      )
        throw Error();
      if (exportBlocked()) return;
      const entities = confirmed.cloud.entities;
      const file = exportBudget(entities, journalRows(entities), from, to, today);
      const url = URL.createObjectURL(file);
      try {
        const a = document.createElement('a');
        a.href = url;
        a.download = 'Budget-' + from + '-' + to + '.xlsx';
        document.body.append(a);
        a.click();
        a.remove();
        say('Файл подготовлен. Проверьте загрузки браузера.');
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      }
    } catch (error) {
      if (current.current === client)
        say(
          error instanceof AccountSnapshotError
            ? error.message
            : 'Выгрузка не выполнена. Проверьте сеть и обновите данные бюджета.',
        );
    } finally {
      if (current.current === client) {
        current.current = null;
        lock(false);
      }
      client.close();
    }
  }
  const scope = preferenceKey(actor, cloud.profileId);
  const [setup, setSetup] = useState(() => displayPrefs(scope).setup);
  const [later, defer] = useState(false);
  const [failed, fail] = useState(false);
  const wizard = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (openSetup && wizard.current) {
      wizard.current.open = true;
      wizard.current.querySelector('summary')?.focus();
    }
  }, [openSetup]);
  function finish(mode: 'done' | 'skip') {
    if (!saveDisplay(scope, { setup: mode })) {
      fail(true);
      return false;
    }
    fail(false);
    setSetup(mode);
    return true;
  }
  const entries = cloud.entities.filter((e) => {
    const d = e.data as { deleted_at?: string; archived_at?: string; archived?: boolean };
    return !d.deleted_at && !d.archived_at && !d.archived;
  });
  const count = (kind: string, direction?: string) =>
    entries.filter(
      (x) =>
        x.kind === kind &&
        (!direction || (x.data as { direction: string }).direction === direction),
    ).length;
  const empty = !entries.some((e) => e.kind !== 'planner_preferences');
  return (
    <section className="surface p3-panel">
      <h2>Бюджет и Excel</h2>
      <p>
        {space} · Бюджет Excel, обновление FH/2 или выписка CSV / XLSX. Формат проверим на
        устройстве.
      </p>
      {writable && (
        <div className="header-tools">
          <button type="button" className="button-primary" data-action="map-excel">
            Загрузить файл
          </button>
          <button
            type="button"
            className="button-secondary"
            onClick={() => {
              const url = URL.createObjectURL(
                workbook({
                  План: [['Название', 'Сумма', 'Направление', 'Дата', 'Категория', 'Повтор']],
                }),
              );
              const a = document.createElement('a');
              a.href = url;
              a.download = 'Financial-Horizon-template.xlsx';
              a.click();
              setTimeout(() => URL.revokeObjectURL(url), 60000);
            }}
          >
            Скачать шаблон
          </button>
        </div>
      )}
      {!writable && (
        <UploadHistory
          ctx={{ actor, profile: cloud.profileId, revision: cloud.revision }}
          request={automate}
        />
      )}
      {writable && canBudget && (
        <Workbook
          onChanged={onChanged}
          key={actor + cloud.profileId + cloud.revision}
          ctx={{ actor, profile: cloud.profileId, revision: cloud.revision }}
          from={from}
          to={to}
        />
      )}
      {writable && (
        <>
          {count('account') > 0 &&
            document.querySelector('meta[name="fh-finance-cashflow"]')?.getAttribute('content') ===
              'enabled' && (
              <div className="header-tools">
                <button type="button" className="button-secondary" data-view="cashflow">
                  {later ? 'Продолжить настройку прогноза' : 'Настроить прогноз'}
                </button>
                {!later && (
                  <button type="button" className="button-secondary" onClick={() => defer(true)}>
                    Позже
                  </button>
                )}
              </div>
            )}
          {empty && setup === 'start' && (
            <p>Начните с таблицы Excel или настройте бюджет вручную. Любой шаг можно пропустить.</p>
          )}
          {setup !== 'done' && (
            <details ref={wizard}>
              <summary>{setup === 'skip' ? 'Продолжить настройку' : 'Настроить вручную'}</summary>
              <p>
                Подтверждайте каждый шаг отдельно. Вернитесь в «Счета», чтобы продолжить.
                Пропущенные шаги ничего не создают.
              </p>
              <ol>
                <li>
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={() => document.getElementById('p3-account-create')?.click()}
                  >
                    Счета и начальные остатки · {count('account')}
                  </button>
                </li>
                <li>
                  <button type="button" className="button-secondary" data-action="setup-income">
                    Доходы · {count('obligation', 'income')}
                  </button>
                </li>
                <li>
                  <button type="button" className="button-secondary" data-action="setup-expense">
                    Регулярные расходы · {count('obligation', 'expense')}
                  </button>
                </li>
                <li>
                  <button type="button" className="button-secondary" data-action="setup-loan">
                    Кредиты · {count('loan')}
                  </button>
                </li>
                {canBudget && (
                  <li>
                    <button type="button" className="button-secondary" data-view="budgets">
                      Категории · {count('budget_category')}
                    </button>
                  </li>
                )}
              </ol>
              <h3>Проверка бюджета</h3>
              {!count('account') && <p>Фактический остаток не указан.</p>}
              {entries
                .filter((x) => ['account', 'obligation', 'loan'].includes(x.kind))
                .map((e) => {
                  const d = e.data as {
                    name: string;
                    title: string;
                    balance_minor: number;
                    amount_minor: number;
                    opening_minor: number;
                    starts_on: string;
                    direction: string;
                  };
                  return (
                    <p key={e.id}>
                      {e.kind === 'account'
                        ? 'Остаток'
                        : e.kind === 'loan'
                          ? 'Исходный долг'
                          : d.direction === 'income'
                            ? 'План дохода'
                            : 'План расхода'}{' '}
                      · {d.name || d.title} ·{' '}
                      {formatRubMinor(d.balance_minor ?? d.amount_minor ?? d.opening_minor)}{' '}
                      {d.starts_on}
                    </p>
                  );
                })}
              <button
                className="button-secondary"
                data-view="overview"
                onClick={(e) => {
                  if (!finish('done')) e.stopPropagation();
                }}
              >
                Завершить и открыть обзор
              </button>
              <button
                type="button"
                className="button-text"
                data-view="overview"
                onClick={(e) => {
                  if (!finish('skip')) e.stopPropagation();
                }}
              >
                Пропустить
              </button>
            </details>
          )}
          {failed && <p role="alert">Не удалось сохранить выбор на этом устройстве.</p>}
        </>
      )}
      <details>
        <summary>Экспорт в Excel</summary>
        <p>
          {space} · Счета, кредиты, резервы и цели на дату выгрузки. За период включены
          подтверждённые операции, плановые записи и лимиты. Прогнозы не включены.
        </p>
        <div className="p3-grid">
          <label className="field">
            С
            <input
              type="date"
              disabled={loading}
              value={from}
              onChange={(e) => start(e.target.value)}
            />
          </label>
          <label className="field">
            По
            <input
              type="date"
              disabled={loading}
              value={to}
              onChange={(e) => end(e.target.value)}
            />
          </label>
        </div>
        <p>
          Разовая выгрузка. Не заменяет резервную копию. Полный обратный импорт не поддерживается.
        </p>
        <button
          type="button"
          className="button-primary"
          disabled={loading}
          onClick={() => void download()}
        >
          {loading ? 'Сверяем бюджет…' : 'Скачать XLSX'}
        </button>
        <p role="status">{notice}</p>
      </details>
    </section>
  );
}
