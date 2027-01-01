<p align="center">
  <a href="https://fin-horizon.mikemoore.top/"><img src="docs/branding/horizon-en.svg" width="100%" alt="Financial Horizon - personal finance"></a>
</p>

<div align="center">

**Which bills can this paycheck cover, and what can wait until the next one?**<br>
Financial Horizon shows planned expenses, the money already set aside and the balance left over for each payday.

[**Open the app**](https://fin-horizon.mikemoore.top/) · [Import from Excel](#working-with-budget-data) · [Run locally](#quick-start) · [Русский](README.md)

[![Checks on main](https://github.com/MikeMoore1337/financial-horizon/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/MikeMoore1337/financial-horizon/actions/workflows/tests.yml)

</div>

## From payday to payment

1. **Select an advance or salary payment.** Review income, bills and the projected balance for that payday.
2. **Allocate the money.** Choose the accounts and amounts. If funds are already in the right account, earmark them without recording another transfer.
3. **Record the payment.** Match a journal entry or add one. Setting money aside leaves the outstanding debt unchanged.

**Example.** You normally set aside rent from your advance. This month you want to use your next paycheck instead. Select «Перенести» (Move) and compare the two remaining balances. A one-time change preserves the due date and the rule for future months.

Make transfers through your bank. The app records the result without connecting to bank accounts. [How allocation works (RU)](docs/payday-distribution.md)

## See it in action

[![Desktop budget overview in dark mode](docs/ux-audits/desktop-plan-first/after-home.png)](docs/ux-audits/desktop-plan-first/after-home.png)

<details>
<summary>Payment calendar and upcoming bills on mobile</summary>

<p align="center">
  <img src="docs/ux-audits/mobile-overdue/after-calendar.png" width="42%" alt="Mobile payment calendar">
  <img src="docs/ux-audits/mobile-overdue/after-obligations.png" width="42%" alt="Upcoming bills and partial payments">
</p>

</details>

The screenshots show the Russian interface with sample data. Layout and features depend on the version and configuration.

## Features

| Task | Tools |
| --- | --- |
| Track your money | Accounts, income, expenses, transaction history and planned versus actual amounts by category. |
| Plan payments | Calendar, recurring bills, partial payments and corrections. |
| Look ahead | Daily balance projections, spending analysis, reserves and savings goals. |
| Track loans | Outstanding balances and early repayment scenarios. Annuity estimates may differ from your lender’s schedule. |
| Share a budget | Separate personal and family records, member roles and expense splits. |
| Move data | XLSX plans, CSV/XLSX statements, editable FH/2 workbooks and encrypted backups. |

## Working with budget data

- **First import.** Select an XLSX workbook and review the detected salary and advance payment sections. For other layouts, pick the sheet and columns. Confirm before saving. [Workbook format (RU)](docs/EXCEL_IMPORT.md)
- **Plan updates.** Download an editable FH/2 workbook, keep the service sheet and confirm selected rows within 15 minutes of reconciliation. Omitting a row preserves the record. [Import and export (RU)](docs/EXCEL_EXPERIENCE.md)
- **History and undo.** For supported journal changes, check whether you can undo the entire batch within 30 days. Dependent records block the operation. FH/2 undo excludes the initial migration.
- **Bank statements.** Import statements separately from your plan. Check the target account, transactions and possible duplicates.
- **Family expenses.** In Accounts, choose the month, payer and participants. Each difference shows the amount paid above or below a member's share. Settlement is manual.

### Storage and access

Account budgets live in PostgreSQL. Sign in with the same account on another device using email or an enabled provider. Family members can see shared records according to their roles. Personal budgets stay separate.

Signing in leaves old IndexedDB records in place. Use explicit recovery to transfer them. Local and guest flows depend on configuration. Account-only mode requires sign-in and network access. The PWA caches the shell and excludes private finance API responses.

## Quick start

For everyday use, [open the app](https://fin-horizon.mikemoore.top/). For a local interface preview, use Git, Node.js 24, npm and Python 3.

```bash
git clone https://github.com/MikeMoore1337/financial-horizon.git
cd financial-horizon
npm ci
npm run build
python3 -m http.server 8765 --bind 127.0.0.1 --directory dist
```

Open <http://127.0.0.1:8765/>. On Windows, use `py` in place of `python3`. This serves the built interface only. Sign-in and server-backed budgets also require isolated authentication and finance services with PostgreSQL. Public PWA installation requires HTTPS.

## Technology

| Component | Source |
| --- | --- |
| React, TypeScript, Vite | [Screens](src/react/) · [Paydays](src/react/PaydayDashboard.tsx) · [Allocation](src/react/Distribution.tsx) |
| Import and recovery | [Excel](src/excel/) · [Bank statements](src/importers/bank-statements/) · [Backups](backup.js) |
| FastAPI and PostgreSQL | [Authentication](backend/fh_email_auth/) · [Finance API](backend/finance_api/) · [Ledger and migrations](backend/finance_db/) |
| On-device storage | [Service worker](sw.js) · [IndexedDB](storage.js) · [Migrations](state-migrations.ts) |

<details>
<summary>Unit, backend and browser checks</summary>

After `npm ci`, prepare a separate Python 3.12 virtual environment.

```bash
npm run lint
npm run typecheck
npm run test:component
npm run build
npm run test:build
npm test
python3 -m pip install -r backend/requirements-test.txt
python3 -m pytest -q backend/tests/
```

For browser testing on Linux, install both Playwright engines.

```bash
npx playwright install --with-deps chromium webkit
FH_E2E_PYTHON=python3 npm run test:e2e
```

Use synthetic data and a disposable PostgreSQL instance for finance API and database tests. [E2E setup (RU)](docs/E2E.md) · [Current CI workflow](.github/workflows/tests.yml)

</details>

## Documentation

[Data model (RU)](docs/DATA_MODEL.md) · [Analytics](docs/FINANCIAL_ANALYTICS.md) · [Authentication](docs/EMAIL_AUTH_OPERATIONS.md) · [Brand assets (RU)](docs/BRANDING.md) · [Project issues](https://github.com/MikeMoore1337/financial-horizon/issues)

Use fictional examples in public reports. Remove personal records, bank details, passwords and tokens from attachments.
