<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/brand/logo-dark.svg">
  <img src="assets/brand/logo-light.svg" width="680" alt="Финансовый горизонт - личная бухгалтерия">
</picture>

<h1>Личные финансы под контролем</h1>

<p>Доходы, расходы, регулярные платежи и кредиты в одном удобном приложении.<br>
Без подключения к банковским API. В едином аккаунте на телефоне и компьютере.</p>

<p>
  <a href="https://fin-horizon.mikemoore.top/"><strong>Открыть приложение</strong></a>
  &nbsp;·&nbsp;
  <a href="#возможности">Возможности</a>
  &nbsp;·&nbsp;
  <a href="#быстрый-старт">Запустить локально</a>
  &nbsp;·&nbsp;
  <a href="README.en.md">English</a>
</p>

<p>
  <a href="https://github.com/MikeMoore1337/financial-horizon/actions/workflows/tests.yml">
    <img src="https://github.com/MikeMoore1337/financial-horizon/actions/workflows/tests.yml/badge.svg?branch=main" alt="Проверки GitHub Actions">
  </a>
  <br>
  <sub>React 19 · TypeScript · Vite · PWA · PostgreSQL · FastAPI</sub>
</p>

</div>

---

## Приложение в действии

Светлая и тёмная темы, адаптивная компоновка для больших экранов и мобильная PWA. На скриншотах используются демонстрационные данные.

<table>
  <tr>
    <td align="center" width="50%">
      <a href="docs/screenshots/overview_desktop_light.png">
        <img src="docs/screenshots/overview_desktop_light.png" width="480" alt="Обзор бюджета на компьютере в светлой теме">
      </a>
      <br><sub>Обзор · светлая тема</sub>
    </td>
    <td align="center" width="50%">
      <a href="docs/screenshots/overview_desktop_dark.png">
        <img src="docs/screenshots/overview_desktop_dark.png" width="480" alt="Обзор бюджета на компьютере в тёмной теме">
      </a>
      <br><sub>Обзор · тёмная тема</sub>
    </td>
  </tr>
  <tr>
    <td align="center">
      <a href="docs/screenshots/calendar_mobile_dark.png">
        <img src="docs/screenshots/calendar_mobile_dark.png" width="260" alt="Календарь платежей на смартфоне">
      </a>
      <br><sub>Календарь · мобильная версия</sub>
    </td>
    <td align="center">
      <a href="docs/screenshots/obligations_mobile_dark.png">
        <img src="docs/screenshots/obligations_mobile_dark.png" width="260" alt="Обязательства и платежи на смартфоне">
      </a>
      <br><sub>Платежи · мобильная версия</sub>
    </td>
  </tr>
</table>

## Возможности

| | Что можно делать |
| --- | --- |
| **Бюджет и обзор** | Учитывать доходы и расходы, категории, плановые и фактически внесённые суммы. |
| **Календарь платежей** | Видеть предстоящие обязательства, фиксировать полную или частичную оплату и отменять ошибочные операции. |
| **Регулярные записи** | Планировать разовые и повторяющиеся поступления и расходы. |
| **Кредиты** | Учитывать остаток долга, платежи и досрочное погашение с прогнозом уменьшения срока или ежемесячного платежа. |
| **Импорт** | Загружать совместимые XLSX-таблицы с предварительным просмотром и защитой от дублей; добавлять CSV-графики кредитов для сверки. |
| **Резервные копии** | Экспортировать и восстанавливать данные из файла, зашифрованного AES-256-GCM. |
| **PWA** | Установить приложение на устройство, переключать светлую и тёмную темы, открывать оболочку после первоначальной загрузки; для актуальных финансовых данных и записи нужен интернет. |

Записи можно создавать, редактировать, архивировать и восстанавливать. Личные и семейные бюджеты разделены; доступ к семейному бюджету определяется ролью участника.

## Ваши данные - под вашим контролем

Financial Horizon использует **хранение в аккаунте**:

- Финансовые записи хранятся на сервере в PostgreSQL. Войдя в один аккаунт, можно работать со своим бюджетом на разных устройствах. Приложение не подключается напрямую к банковским счетам.
- Для доступа к бюджету необходим вход; гостевой режим больше не поддерживается. Доступны email и включённые провайдеры OAuth.
- Личные записи не раскрываются участникам семейного бюджета. В семейном пространстве владелец, редактор и читатель имеют разные права.
- Если на устройстве остались записи старой версии, используйте предусмотренный явный процесс миграции, если он доступен. Старые данные не объединяются автоматически.
- Офлайн-кэш Service Worker содержит файлы приложения, **не** актуальные финансовые ответы; для работы с бюджетом необходима сеть.

> **Важно:** расчёт кредитов - ориентировочная аннуитетная модель, а не точный график конкретного банка. Реальные проценты, комиссии и даты списаний могут отличаться.

## Быстрый старт

Для работы с приложением [войдите в аккаунт](https://fin-horizon.mikemoore.top/). Для локального запуска соберите приложение через Vite (прямой запуск исходного `index.html` больше не поддерживается):

~~~bash
git clone https://github.com/MikeMoore1337/financial-horizon.git
cd financial-horizon
npm ci
npm run build
python3 -m http.server 8765 --bind 127.0.0.1 --directory dist
~~~

Откройте **http://127.0.0.1:8765/** для проверки оболочки. Для полноценной локальной работы нужны настроенные изолированные службы входа и финансового API с PostgreSQL. В Windows вместо `python3` можно использовать `py`. Не открывайте `index.html` через `file://`.

Для установки как PWA в публичном интернете требуется HTTPS. В установленном приложении используется тот же бюджет аккаунта: повторный вход на другом устройстве не требует переноса записей.

## Технологии и устройство проекта

| Уровень | Реализация |
| --- | --- |
| Интерфейс | Vite 8, TypeScript 6, React 19 (все пять основных разделов; поэтапная миграция оболочки/форм), HTML/CSS и существующие ES-модули |
| Данные | PostgreSQL, серверные финансовые API; совместимость со старыми IndexedDB-данными |
| Резервирование | Web Crypto API, AES-256-GCM, PBKDF2-SHA256 |
| Офлайн | Web App Manifest и Service Worker |
| Авторизация | Python, FastAPI, SQLite, Argon2id, внешняя TLS-почта и Turnstile |
| Проверки | Node.js test runner, pytest, Playwright с настоящими IndexedDB, Service Worker, FastAPI и SQLite; GitHub Actions |

<details>
<summary><strong>Структура репозитория и команды проверки</strong></summary>

~~~text
index.html / app.js / styles.css   Точка входа и оболочка
src/react/Calendar.tsx             React-календарь (этап #72)
src/react/Overview.tsx             React-обзор (этап #72)
src/react/Obligations.tsx          React-обязательства
src/react/Loans.tsx                React-кредиты
src/react/Settings.tsx             React-настройки
src/react/ScreenRoot.tsx           Единый React root для финансовых экранов
src/react/AppShell.tsx             React-контейнеры навигации и верхней панели
src/react/Toolbar.tsx              React-верхняя панель аккаунта, темы и контекста хранения
src/react/AuthBoundary.tsx         Граница отображения авторизованных данных
legacy/app.js                      Совместимость со старыми установленными PWA
finance.js / ledger-operations.js  Финансовые расчёты и операции
storage.js / state-migrations.js   IndexedDB и миграции
backup.js / excel-import.js        Резервные копии и импорт
account.html / account.js          Авторизация
backend/fh_email_auth/             Независимый backend email-аккаунтов
tests/ и backend/tests/            Модульные и браузерные проверки
docs/                               Техническая и эксплуатационная документация
deploy/                             Пример конфигурации размещения
~~~

**Модульные и серверные тесты** (Node.js 24, Python 3.12+):

~~~bash
npm ci
npm run lint
npm run typecheck
npm run test:component
npm run build
npm run test:build
npm test
python3 -m pip install -r backend/requirements-test.txt
python3 -m pytest -q backend/tests/
~~~

**Реальные браузерные E2E** (Linux, Chromium):

~~~bash
npx playwright install --with-deps chromium
FH_E2E_PYTHON=python3 npm run test:e2e
~~~

E2E поднимают изолированный тестовый FastAPI/SQLite и используют синтетические данные. Подробные инструкции для Linux и Windows: [docs/E2E.md](docs/E2E.md). CI запускает проверки автоматически для PR в `main`.

</details>

## Развитие проекта

Проект развивается публично; готовые функции отделены от ещё не включённых:

- **Реализовано:** учёт в аккаунте, семейные бюджеты, кредитные расчёты, импорт, вход по email/OAuth, PWA и реальные E2E-тесты.
- **В разработке:** [UX и функциональное развитие #248](https://github.com/MikeMoore1337/financial-horizon/issues/248).
- **Качество интерфейса:** [доработки доступности и PWA #44](https://github.com/MikeMoore1337/financial-horizon/issues/44).

Актуальные планы и проблемы - в [GitHub Issues](https://github.com/MikeMoore1337/financial-horizon/issues). Наличие кода или зелёных тестов само по себе не означает, что функция включена для всех пользователей.

## Документация

[Импорт из Excel](docs/EXCEL_IMPORT.md) ·
[Модель данных и миграции](docs/DATA_MODEL.md) ·
[Реальные E2E-тесты](docs/E2E.md) ·
[Email-авторизация и эксплуатация](docs/EMAIL_AUTH_OPERATIONS.md) ·
[Фирменные ресурсы](docs/BRANDING.md)

Предложения и сообщения об ошибках можно оставить в [Issues](https://github.com/MikeMoore1337/financial-horizon/issues). Не публикуйте там пароли, токены, финансовые записи или другие личные данные.

---

<div align="center">
  <sub>Финансовый горизонт · Удобный учёт сегодня, ясный взгляд на завтра.</sub>
</div>
