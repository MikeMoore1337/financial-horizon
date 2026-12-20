<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/brand/logo-dark.svg">
  <img src="assets/brand/logo-light.svg" width="680" alt="Financial Horizon - personal finance tracker">
</picture>

<h1>Your finances. A clearer horizon.</h1>

<p>Track income, expenses, recurring payments, and loans in one place.<br>
A responsive web app and installable PWA - a shared account across devices, no bank API connection.</p>

<p>
  <a href="https://fin-horizon.mikemoore.top/"><strong>Open the app</strong></a>
  &nbsp;·&nbsp;
  <a href="#features">Features</a>
  &nbsp;·&nbsp;
  <a href="#quick-start">Run locally</a>
  &nbsp;·&nbsp;
  <a href="README.md">Русский</a>
</p>

<p>
  <a href="https://github.com/MikeMoore1337/financial-horizon/actions/workflows/tests.yml">
    <img src="https://github.com/MikeMoore1337/financial-horizon/actions/workflows/tests.yml/badge.svg?branch=main" alt="GitHub Actions status">
  </a>
  <br>
  <sub>React 19 · TypeScript · Vite · PWA · PostgreSQL · FastAPI</sub>
</p>

</div>

---

## See it in action

A responsive interface with light and dark modes. Screenshots use demonstration data.

<table>
  <tr>
    <td align="center" width="50%">
      <a href="docs/screenshots/overview_desktop_light.png">
        <img src="docs/screenshots/overview_desktop_light.png" width="480" alt="Desktop budget overview in light mode">
      </a>
      <br><sub>Overview · light mode</sub>
    </td>
    <td align="center" width="50%">
      <a href="docs/screenshots/overview_desktop_dark.png">
        <img src="docs/screenshots/overview_desktop_dark.png" width="480" alt="Desktop budget overview in dark mode">
      </a>
      <br><sub>Overview · dark mode</sub>
    </td>
  </tr>
  <tr>
    <td align="center">
      <a href="docs/screenshots/calendar_mobile_dark.png">
        <img src="docs/screenshots/calendar_mobile_dark.png" width="260" alt="Mobile payment calendar">
      </a>
      <br><sub>Calendar · mobile</sub>
    </td>
    <td align="center">
      <a href="docs/screenshots/obligations_mobile_dark.png">
        <img src="docs/screenshots/obligations_mobile_dark.png" width="260" alt="Mobile payment obligations">
      </a>
      <br><sub>Payments · mobile</sub>
    </td>
  </tr>
</table>

## Features

| | What you can do |
| --- | --- |
| **Budget overview** | Track income, expenses, categories, planned amounts, and actual payments. |
| **Payment calendar** | See upcoming obligations; record full or partial payments and undo mistaken entries. |
| **Recurring transactions** | Plan one-off and repeating income and expenses. |
| **Loans** | Track outstanding balances and estimate the impact of early repayments by reducing the term or monthly payment. |
| **Imports** | Preview compatible XLSX worksheets, detect duplicates, and import CSV loan schedules for reference. |
| **Encrypted backups** | Export and restore data using an AES-256-GCM encrypted file. |
| **Installable PWA** | Use light/dark themes and load the cached app shell; internet access is required for current financial records and changes. |

Entries can be edited, archived, and restored. Personal and family budgets are separate; family access depends on the member's role.

## Privacy by design - and its boundaries

Financial Horizon uses **account-only storage**:

- Financial records are stored in server-side PostgreSQL. Signing into the same account provides access to the budget across devices. The app does not directly connect to bank accounts.
- Sign-in is required to access a budget; guest mode is no longer supported. Email and enabled OAuth providers are available.
- Personal records are not shared with family-budget members. Owner, editor, and viewer roles have different permissions within the family space.
- If records from an older version remain on a device, use the explicit migration flow if available. Old records are not automatically merged.
- Service Worker caching covers the application shell, **not** current financial responses; an internet connection is required to work with a budget.

> **Loan projections are estimates**, not official bank repayment schedules. Actual interest calculations, fees, and payment dates may differ.

## Quick start

[Sign into your account](https://fin-horizon.mikemoore.top/), or build and serve the application locally with Vite (serving raw source HTML is no longer supported):

~~~bash
git clone https://github.com/MikeMoore1337/financial-horizon.git
cd financial-horizon
npm ci
npm run build
python3 -m http.server 8765 --bind 127.0.0.1 --directory dist
~~~

Open **http://127.0.0.1:8765/** to inspect the app shell. Full local use requires configured isolated authentication and financial API services with PostgreSQL. On Windows, use `py` instead of `python3`. Avoid opening `index.html` directly from a `file://` URL.

HTTPS is required to install the hosted PWA. The installed app uses the same account budget; signing in on another device does not require transferring records.

## Technology

| Layer | Implementation |
| --- | --- |
| Frontend | Vite 8, TypeScript 6, React 19 (all five main screens; staged shell/forms migration), HTML/CSS and existing ES modules |
| Storage | PostgreSQL, server-side finance APIs; compatibility with legacy IndexedDB data |
| Backup encryption | Web Crypto API, AES-256-GCM, PBKDF2-SHA256 |
| Offline | Web App Manifest, Service Worker |
| Authentication | Python, FastAPI, SQLite, Argon2id, external TLS email relay, Turnstile |
| Quality | Node.js test runner, pytest, real-browser Playwright E2E, GitHub Actions |

<details>
<summary><strong>Repository layout and test commands</strong></summary>

~~~text
index.html / app.js / styles.css   UI entry point and shell
src/react/Calendar.tsx             React Calendar (stage #72)
src/react/Overview.tsx             React Overview (stage #72)
src/react/Obligations.tsx          React obligations
src/react/Loans.tsx                React loans
src/react/Settings.tsx             React settings
src/react/ScreenRoot.tsx           Shared React root for financial screens
src/react/AppShell.tsx             React-owned navigation and toolbar
src/react/Toolbar.tsx              React account, theme and storage-context toolbar
src/react/AuthBoundary.tsx         Read-only auth presentation gate
legacy/app.js                      Older installed PWA compatibility
finance.js / ledger-operations.js  Financial calculations and ledger
storage.js / state-migrations.js   IndexedDB and migrations
backup.js / excel-import.js        Encrypted backup and imports
account.html / account.js          Authentication UI
backend/fh_email_auth/             Independent email-auth API
tests/ and backend/tests/          Unit, backend, and browser tests
docs/                               Technical and operational docs
deploy/                             Deployment configuration example
~~~

**Unit and backend tests** (Node.js 24, Python 3.12+):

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

**Real-browser E2E** (Linux, Chromium):

~~~bash
npx playwright install --with-deps chromium
FH_E2E_PYTHON=python3 npm run test:e2e
~~~

E2E tests start isolated FastAPI/SQLite services and use synthetic test data. See [docs/E2E.md](docs/E2E.md) for Linux/Windows setup. CI runs these checks on pull requests to `main`.

</details>

## Roadmap

Current code and public availability are deliberately distinguished:

- **Implemented:** account-based budgeting, family budgets, loan projections, imports, email/OAuth sign-in, PWA and real-browser E2E.
- **In progress:** [UX and feature development #248](https://github.com/MikeMoore1337/financial-horizon/issues/248).
- **Quality work:** [accessibility and PWA improvements #44](https://github.com/MikeMoore1337/financial-horizon/issues/44).

See [GitHub Issues](https://github.com/MikeMoore1337/financial-horizon/issues) for the current status. Code or passing automated checks alone do **not** imply a feature is enabled in production.

## Documentation

[XLSX import (RU)](docs/EXCEL_IMPORT.md) ·
[Data model (RU)](docs/DATA_MODEL.md) ·
[Browser E2E (RU)](docs/E2E.md) ·
[Email authentication operations](docs/EMAIL_AUTH_OPERATIONS.md) ·
[Brand assets (RU)](docs/BRANDING.md)

Share feature ideas and bug reports through [GitHub Issues](https://github.com/MikeMoore1337/financial-horizon/issues). Never post passwords, tokens, financial records, or personal details in public issues.

---

<div align="center">
  <sub>Financial Horizon · Clearer plans. Better financial visibility.</sub>
</div>
