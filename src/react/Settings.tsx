import { type ReactNode } from 'react';
import { Icon, type CalendarProps } from './Calendar';
import { LegacyQueueReview } from './LegacyQueueReview';

export interface SettingsArchiveItem {
  id: string;
  title: string;
  entity: 'entry' | 'loan';
}
export interface SettingsAuditItem {
  id: string;
  description: string;
  date: string;
}
export interface SettingsProps {
  displayScope?: string;
  currentDate: string;
  categories: readonly string[];
  archived: readonly SettingsArchiveItem[];
  audit: readonly SettingsAuditItem[];
  storageMessage: string;
  formatDate: CalendarProps['formatDate'];
  showFinanceAccounts?: boolean;
  showFinanceImport?: boolean;
  showAccountExcelImport?: boolean;
  showAccountLink?: boolean;
  accountLinked?: boolean;
  accountLinkReady?: boolean;
  accountOnly?: boolean;
  legacyTransition?: {
    legacy: boolean;
    pendingPayment: boolean;
    encrypted: boolean;
    staging: boolean;
    canTransfer: boolean;
  };
  legacyInspectionFailed?: boolean;
  legacyQueueIdentity?: {
    actor: string;
    profileId: string;
    onBusyChange?: (busy: boolean) => boolean;
  };
  showBankStatementImport?: boolean;
  showLoansShortcut?: boolean;
  showCashflowShortcuts?: boolean;
  showAnalyticsShortcut?: boolean;
  showBudgetShortcut?: boolean;
  /** Supply only when the verified, complete account reset handler is available. */
  onAccountReset?: () => void;
}

function SettingsCard({
  id,
  icon,
  children,
  install = false,
}: {
  id: string;
  icon: string;
  children: ReactNode;
  install?: boolean;
}) {
  return (
    <section
      className={'surface settings-card' + (install ? ' settings-install' : '')}
      data-settings-card={id}
      tabIndex={-1}
    >
      <div className="settings-symbol" aria-hidden="true">
        <Icon name={icon} />
      </div>
      <div className="settings-card-body">{children}</div>
    </section>
  );
}

import { DisplayOptions } from './DisplayOptions';
export function Settings({
  displayScope,
  currentDate,
  categories,
  archived,
  audit,
  storageMessage,
  formatDate,
  showFinanceAccounts = false,
  showFinanceImport = false,
  showAccountExcelImport = false,
  showAccountLink = false,
  accountLinked = false,
  accountLinkReady = false,
  accountOnly = false,
  legacyTransition,
  legacyInspectionFailed = false,
  legacyQueueIdentity,
  showBankStatementImport = false,
  showLoansShortcut = false,
  showCashflowShortcuts = false,
  showAnalyticsShortcut = false,
  showBudgetShortcut = false,
  onAccountReset,
}: SettingsProps) {
  return (
    <>
      <header className="page-header">
        <div>
          <div className="eyebrow">{formatDate(currentDate)} · Личные финансы</div>
          <h1>Настройки</h1>
          <div className="atlas-jump">
            <label>
              Перейти к разделу
              <select
                defaultValue=""
                onFocus={(e) => {
                  const select = e.currentTarget;
                  select.options.length = 1;
                  select
                    .closest('main')
                    ?.querySelectorAll<HTMLElement>('[data-settings-card]')
                    .forEach((card) => {
                      const label = card.querySelector('h2')?.textContent;
                      if (label && card.dataset.settingsCard && card.getClientRects().length)
                        select.add(new Option(label, card.dataset.settingsCard));
                    });
                }}
                onChange={(e) => {
                  const target = e.currentTarget.value;
                  const card = Array.from(
                    e.currentTarget
                      .closest('main')
                      ?.querySelectorAll<HTMLElement>('[data-settings-card]') ?? [],
                  ).find((x) => x.dataset.settingsCard === target);
                  e.currentTarget.value = '';
                  card?.focus({ preventScroll: true });
                  card?.scrollIntoView({ block: 'center' });
                }}
              >
                <option value="">Все настройки</option>
              </select>
            </label>
          </div>
        </div>
        <div className="header-tools">
          {!accountOnly && showLoansShortcut && (
            <button type="button" className="button-secondary" data-view="loans">
              <Icon name="credit" /> Кредиты
            </button>
          )}
        </div>
      </header>
      <div className="settings-grid">
        {accountOnly && (
          <SettingsCard id="account" icon="shield">
            <h2>Аккаунт</h2>
            <p>Управление email, паролем и способами входа.</p>
            <div className="setting-actions">
              <a className="button-secondary" href="./account.html">
                Управление аккаунтом
              </a>
              <button className="button-secondary" data-action="account-logout">
                Выйти из аккаунта
              </button>
            </div>
          </SettingsCard>
        )}
        {accountOnly && (
          <SettingsCard id="preferences" icon="settings">
            <h2>Предпочтения</h2>
            <p>Отображение приложения на этом устройстве.</p>
            {displayScope && <DisplayOptions scope={displayScope} />}
            <div className="setting-actions">
              <button className="button-secondary" data-action="theme" data-theme="light">
                Светлая тема
              </button>
              <button className="button-secondary" data-action="theme" data-theme="dark">
                Тёмная тема
              </button>
            </div>
          </SettingsCard>
        )}
        {!accountOnly && showAnalyticsShortcut && (
          <SettingsCard id="finance-analytics" icon="chart">
            <h2>Финансовая аналитика</h2>
            <p>Доходы, расходы, категории и исполнение бюджетов за выбранный период.</p>
            <div className="setting-actions">
              <button type="button" className="button-secondary" data-view="analytics">
                <Icon name="chart" /> Аналитика
              </button>
            </div>
          </SettingsCard>
        )}
        {!accountOnly && showCashflowShortcuts && (
          <SettingsCard id="finance-planning" icon="layers">
            <h2>Планирование</h2>
            <div className="setting-actions">
              <button type="button" className="button-secondary" data-view="obligations">
                <Icon name="layers" /> Обязательства
              </button>
              {showBudgetShortcut && (
                <button type="button" className="button-secondary" data-view="budgets">
                  <Icon name="tag" /> Бюджеты
                </button>
              )}
            </div>
          </SettingsCard>
        )}
        {!accountOnly && showFinanceAccounts && (
          <SettingsCard id="finance-accounts" icon="credit">
            <h2>Счета и кошельки</h2>
            <p>
              {accountOnly
                ? 'Остатки и операции из бюджета аккаунта.'
                : 'Подтверждённые остатки с сервера. Локальные данные не меняются.'}
            </p>
            <div className="setting-actions">
              <button type="button" className="button-secondary" data-view="accounts-connected">
                <Icon name="credit" /> Открыть счета
              </button>
            </div>
          </SettingsCard>
        )}
        {accountOnly && (
          <SettingsCard id="account-budget" icon="layers">
            <h2>Справочники и напоминания</h2>
            <p>Данные текущего бюджета сохраняются в аккаунте.</p>
            <div className="setting-actions">
              <button className="button-secondary" data-view="obligations">
                Категории и напоминания
              </button>
            </div>
          </SettingsCard>
        )}
        {accountOnly && (legacyTransition || legacyInspectionFailed) && (
          <SettingsCard id="previous-device-data" icon="database">
            <h2>Прежние данные устройства</h2>
            <details open={legacyInspectionFailed || undefined}>
              <summary>Восстановление данных</summary>
              {legacyInspectionFailed ? (
                <>
                  <p>
                    Не удалось проверить прежние данные. Бюджет аккаунта доступен; ничего не
                    удалено.
                  </p>
                  <button className="button-secondary" data-action="inspect-account-local">
                    Проверить ещё раз
                  </button>
                </>
              ) : (
                <>
                  <p>
                    На устройстве остались данные прежней версии. Перенос или удаление нужны только
                    один раз; новые записи сохраняются только в аккаунте.
                  </p>
                  {(legacyTransition?.pendingPayment ||
                    legacyTransition?.encrypted ||
                    legacyTransition?.staging) && (
                    <p>
                      Старое хранилище может содержать неподтверждённые операции. Проверьте бюджет
                      аккаунта перед удалением.
                    </p>
                  )}
                  {legacyTransition?.pendingPayment && (
                    <button className="button-secondary" data-action="review-account-local-payment">
                      Сверить прежнюю оплату
                    </button>
                  )}
                  {legacyTransition?.encrypted && legacyQueueIdentity && (
                    <LegacyQueueReview
                      key={legacyQueueIdentity.actor + ':' + legacyQueueIdentity.profileId}
                      {...legacyQueueIdentity}
                    />
                  )}
                  <div className="setting-actions">
                    {legacyTransition?.canTransfer && showFinanceImport && (
                      <button className="button-primary" data-action="direct-account-import">
                        Перенести прежние записи
                      </button>
                    )}
                    {legacyTransition?.canTransfer && showFinanceImport && (
                      <button
                        className="button-secondary"
                        data-action="review-account-local-preferences"
                      >
                        Проверить прежние настройки и способы оплаты
                      </button>
                    )}
                    <button
                      className="button-secondary danger-zone"
                      data-action="retire-account-local"
                    >
                      Удалить прежние данные устройства
                    </button>
                  </div>
                </>
              )}
            </details>
          </SettingsCard>
        )}
        {!accountOnly && (showAccountLink || accountLinked) && (
          <SettingsCard id="account-sync" icon="layers">
            <h2>Синхронизация бюджета</h2>
            <p>
              {accountLinked
                ? accountLinkReady
                  ? 'Устройство подключено. Прежняя локальная база сохранена как архив.'
                  : 'Доступ к бюджету аккаунта не подтверждён. Архив защищён от изменений.'
                : 'Сравните данные и выберите бюджет аккаунта для работы на разных устройствах.'}
            </p>
            <div className="setting-actions">
              {!accountLinked ? (
                <>
                  <button className="button-primary" data-action="connect-account-sync">
                    Подключить устройство
                  </button>
                  {showFinanceImport && (
                    <button className="button-secondary" data-action="cloud-import">
                      Объединить данные
                    </button>
                  )}
                </>
              ) : (
                <>
                  <button
                    className="button-primary"
                    data-view="accounts-connected"
                    disabled={!accountLinkReady}
                  >
                    Синхронизировать
                  </button>
                  <button
                    className="button-secondary"
                    data-view="obligations"
                    disabled={!accountLinkReady}
                  >
                    Категории и напоминания
                  </button>
                </>
              )}
            </div>
            {!accountLinked && (
              <p className="small-hint">
                Для объединения существующих записей сначала сохраните копию и выполните перенос.
                Подключение само по себе ничего не отправляет и не удаляет.
              </p>
            )}
          </SettingsCard>
        )}
        {!accountOnly && (
          <SettingsCard id="security" icon="shield">
            <h2>Локальная безопасность</h2>
            <p>
              {accountLinked
                ? 'Прежние локальные записи хранятся в архиве. Подтверждённый бюджет находится в аккаунте.'
                : 'Финансовые записи хранятся в этом браузере и не передаются на сервер. В приватном режиме они могут быть удалены после закрытия окна.'}
            </p>
            <div className="setting-actions">
              <button className="button-secondary" data-action="persist">
                <Icon name="lock" /> Запросить постоянное хранение
              </button>
            </div>
            <p id="storage-status" className="small-hint settings-footnote" role="status">
              {storageMessage}
            </p>
          </SettingsCard>
        )}
        {!accountOnly && (
          <SettingsCard id="backup" icon="download">
            <h2>{accountLinked ? 'Архив прежних локальных записей' : 'Зашифрованная копия'}</h2>
            <p>
              {accountLinked
                ? 'Скачайте архив в зашифрованном виде. Эта копия не содержит новые данные аккаунта.'
                : 'Сохраните записи в зашифрованный файл (AES-256-GCM) для переноса на другое устройство или восстановления.'}
            </p>
            <div className="setting-actions">
              <button className="button-primary" data-action="backup">
                <Icon name="download" /> Скачать копию
              </button>
              <button className="button-secondary" data-action="verify-backup">
                <Icon name="shield" /> Проверить копию
              </button>
              {!accountLinked && (
                <button className="button-secondary" data-action="restore">
                  <Icon name="upload" /> Восстановить
                </button>
              )}
              {showFinanceAccounts && showFinanceImport && (
                <>
                  {!showAccountLink && (
                    <button className="button-secondary" data-action="cloud-import">
                      <Icon name="upload" /> Перенести данные в аккаунт
                    </button>
                  )}
                  <button className="button-secondary" data-action="cloud-import-guest">
                    <Icon name="upload" /> Перенести гостевые данные
                  </button>
                </>
              )}
            </div>
            <p
              id="backup-verify-status"
              className="small-hint settings-footnote"
              role="status"
              aria-live="polite"
            />
          </SettingsCard>
        )}
        {(!accountLinked || (accountOnly && showAccountExcelImport)) && (
          <>
            <SettingsCard id="import" icon="sheet">
              <h2>Импорт из Excel</h2>
              <p>
                {accountOnly
                  ? 'Выберите XLSX. После проверки записи будут добавлены в бюджет аккаунта. Существующие данные не заменяются.'
                  : 'Выберите XLSX для предварительного просмотра. Файл обрабатывается в браузере, текущие записи не заменяются.'}
              </p>
              <div className="setting-actions">
                <button className="button-secondary" data-action="excel-import">
                  <Icon name="upload" /> Выбрать файл
                </button>
                {accountOnly && showAccountExcelImport && (
                  <button className="button-secondary" data-action="map-excel">
                    Выбрать лист и колонки
                  </button>
                )}
              </div>
              <p className="small-hint settings-footnote">
                Поддерживается шаблон с доходами и кредитами. Перед импортом проверьте суммы, даты и
                остатки.
              </p>
            </SettingsCard>
          </>
        )}
        {showBankStatementImport && (
          <SettingsCard id="bank-statement-import" icon="sheet">
            <h2>Импорт банковской выписки</h2>
            <p>
              Загрузите CSV или XLSX, проверьте сопоставление колонок и исключите уже проведённые
              операции. Оригинал файла остаётся в браузере.
            </p>
            <div className="setting-actions">
              <button type="button" className="button-secondary" data-view="bank-import">
                <Icon name="upload" /> Импортировать выписку
              </button>
            </div>
          </SettingsCard>
        )}
        {!accountLinked && (
          <>
            <SettingsCard id="categories" icon="tag">
              <h2>Категории</h2>
              <p>
                Добавляйте, переименовывайте и удаляйте категории. Используемую категорию сначала
                замените в записях.
              </p>
              <div className="category-items">
                {categories.map((category) => (
                  <span className="category-chip" key={category}>
                    <span className="category-name">{category}</span>
                    <button
                      type="button"
                      data-action="edit-category"
                      data-category={category}
                      aria-label={'Переименовать категорию ' + category}
                      title="Переименовать"
                    >
                      <Icon name="edit" />
                    </button>
                    <button
                      type="button"
                      data-action="delete-category"
                      data-category={category}
                      aria-label={'Удалить категорию ' + category}
                      title="Удалить"
                    >
                      <Icon name="trash" />
                    </button>
                  </span>
                ))}
              </div>
              <form id="category-form" className="category-add">
                <input
                  name="name"
                  maxLength={40}
                  required
                  aria-label="Новая категория"
                  placeholder="Название категории"
                />
                <button className="button-primary" type="submit">
                  Добавить
                </button>
              </form>
            </SettingsCard>
            <SettingsCard id="archive" icon="archive">
              <h2>Архив записей</h2>
              <p>Удалённые записи остаются в архиве и доступны для восстановления.</p>
              <div className="archive-list">
                {archived.length ? (
                  archived.map((item) => (
                    <div className="archive-row" key={item.entity + ':' + item.id}>
                      <span>{item.title}</span>
                      <button
                        className="button-text"
                        data-action="restore-item"
                        data-id={item.id}
                        data-entity={item.entity}
                      >
                        Восстановить
                      </button>
                    </div>
                  ))
                ) : (
                  <div className="small-hint">Архив пуст.</div>
                )}
              </div>
            </SettingsCard>
            <SettingsCard id="history" icon="database">
              <h2>Пример и история</h2>
              <p>Загрузите пример записей для знакомства с интерфейсом или очистите бухгалтерию.</p>
              <div className="setting-actions">
                <button className="button-secondary" data-action="sample">
                  Загрузить пример
                </button>
                <button className="button-secondary danger-zone" data-action="clear">
                  {showFinanceAccounts ? 'Очистить локальные записи' : 'Очистить бухгалтерию'}
                </button>
              </div>
              {showFinanceAccounts && (
                <p className="small-hint settings-footnote">
                  Локальная очистка не удаляет финансовые записи на сервере.
                </p>
              )}
              <details className="settings-history">
                <summary>
                  Последние изменения{audit.length ? ' (' + Math.min(audit.length, 8) + ')' : ''}
                </summary>
                <div className="archive-list">
                  {audit.length ? (
                    audit.map((item) => (
                      <div className="archive-row" key={item.id}>
                        <span>{item.description}</span>
                        <span className="muted">{formatDate(item.date)}</span>
                      </div>
                    ))
                  ) : (
                    <div className="small-hint">Пока изменений нет.</div>
                  )}
                </div>
              </details>
            </SettingsCard>
          </>
        )}
        {accountOnly && (
          <SettingsCard id="family" icon="layers">
            <h2>Семья</h2>
            <p>
              Создайте общий бюджет или примите приглашение через кнопку «Семья» на верхней панели.
            </p>
          </SettingsCard>
        )}
        {showFinanceAccounts && onAccountReset && (
          <SettingsCard id="account-reset" icon="trash">
            <h2>Сброс данных аккаунта</h2>
            <p>
              Удаление финансовых данных текущего аккаунта на сервере и устройстве. Сам аккаунт и
              способы входа сохраняются.{' '}
              {!accountOnly && 'При необходимости скачайте локальную копию заранее.'}
            </p>
            <div className="setting-actions">
              <button
                type="button"
                className="button-secondary danger-zone"
                onClick={onAccountReset}
              >
                <Icon name="trash" /> Сбросить данные аккаунта
              </button>
            </div>
          </SettingsCard>
        )}
        <SettingsCard id="install" icon="smartphone" install>
          <h2>Установка приложения</h2>
          <p>
            Установите приложение через меню браузера. На iPhone используйте «Поделиться» → «На
            экран Домой», на Mac - «Добавить в Dock». Подключённые устройства используют бюджет
            аккаунта.
          </p>
          <div className="setting-actions">
            <button className="button-secondary" data-action="install">
              Установить (где поддерживается)
            </button>
          </div>
        </SettingsCard>
      </div>
    </>
  );
}
