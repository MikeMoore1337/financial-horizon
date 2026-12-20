import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8');
const app=read('app.js');
const settings=read('src/react/Settings.tsx');
const css=read('styles.css');
const html=read('index.html');

test('React Settings offers account/theme preferences only for account-only and retains header access',()=>{
 assert.match(settings,/export function Settings\(/);
 assert.doesNotMatch(settings,/id="account-entry"|id="account-session"|id="account-logout-settings"/);
 assert.match(settings,/\{accountOnly && \(\s*<SettingsCard id="account"/);
 assert.match(settings,/\{accountOnly && \(\s*<SettingsCard id="preferences"/);
 assert.match(settings,/data-action="theme" data-theme="light"/);
 assert.match(settings,/data-action="theme" data-theme="dark"/);
 assert.match(html,/id="account-logout-toolbar"[^>]*data-action="account-logout"/);
 assert.match(html,/id="theme-toggle"/);
 assert.doesNotMatch(settings,/Hermes VPS|MikeMoore|Вариант А|YFC/);
 assert.doesNotMatch(settings,/dangerouslySetInnerHTML|innerHTML/);
});

test('eight Settings cards include approved bank import; optional accounts, planning and analytics require opt-in',()=>{
 for(const id of ['security','backup','import','categories','archive','history','install'])
  assert.ok(settings.includes('<SettingsCard id="'+id+'"'),id);
 const cards=[...settings.matchAll(/<SettingsCard id="([^"]+)"/g)].map(x=>x[1]);
 assert.equal(cards.length,18);
 assert.equal(cards.filter(id=>!['finance-accounts','finance-planning','finance-analytics','account-reset','account-sync','account-budget','previous-device-data','account','preferences','family'].includes(id)).length,8);
 assert.equal(cards.filter(id=>id==='account-sync').length,1);
 assert.match(settings,/\{!accountOnly && \(showAccountLink \|\| accountLinked\) && \(/);
 assert.match(settings,/\{accountOnly && \(legacyTransition \|\| legacyInspectionFailed\) && \(/);
 assert.ok(cards.includes("account-budget"));
 assert.match(settings,/\{!accountOnly && \(\s*<SettingsCard id="backup"/);
 assert.match(settings,/showAccountLink = false/);
 assert.match(settings,/data-action="connect-account-sync"/);
 assert.equal(cards.filter(id=>id==='account-reset').length,1);
 assert.match(settings,/\{showFinanceAccounts && onAccountReset && \(/);
 assert.equal(cards.filter(id=>id==='finance-planning').length,1);
 assert.equal(cards.filter(id=>id==='finance-analytics').length,1);
 assert.match(settings,/\{!accountOnly && showAnalyticsShortcut && \(/);
 assert.match(settings,/showAnalyticsShortcut = false/);
 assert.match(settings,/data-view="analytics"/);
 assert.match(settings,/\{!accountOnly && showCashflowShortcuts && \(/);
 assert.match(settings,/showCashflowShortcuts = false/);
 assert.match(settings,/\{showBudgetShortcut && \(/);
 assert.match(settings,/data-view="obligations"/);
 assert.match(settings,/data-view="budgets"/);
 assert.ok(cards.includes('bank-statement-import'));
 assert.match(settings,/data-view="bank-import"/);
 assert.equal(cards.filter(id=>id==='finance-accounts').length,1);
 assert.match(settings,/\{!accountOnly && showFinanceAccounts && \(/);
 assert.match(html,/<meta name="fh-finance-accounts" content="enabled">/);
 assert.match(html,/<meta name="fh-finance-import" content="enabled">/);
 assert.ok(settings.includes('settings-install'));
 assert.ok(css.includes('.settings-grid{display:grid;'));
 assert.ok(css.includes('grid-template-columns:repeat(2,minmax(0,1fr))'));
 assert.ok(css.includes('.settings-install{grid-column:1/-1}'));
 assert.ok(css.includes('.settings-grid{grid-template-columns:1fr}'));
 for(const symbol of ['shield','sheet','tag','archive','database','smartphone'])
  assert.ok(html.includes('id="ico-'+symbol+'"'),symbol);
});

test('actions, account-safe status, category form and activity log remain available',()=>{
 for(const name of ['persist','backup','restore','excel-import','sample','clear','install','edit-category','delete-category','restore-item'])
  assert.ok(settings.includes('data-action="'+name+'"'),name);
 assert.match(settings,/id="storage-status"/);
 assert.match(settings,/role="status"/);
 assert.match(settings,/id="category-form"/);
 assert.match(settings,/<details className="settings-history">/);
 assert.match(settings,/\{item\.title\}/);
 assert.match(settings,/\{item\.description\}/);
 for(const view of ['calendar','overview','obligations','loans','settings'])
  assert.match(app,new RegExp("screenRoot\\.render\\(\\{view:'"+view+"'"),'React must render '+view+' on navigation');
 assert.match(app,/storageMessage:storageStatusMessage/);
 assert.match(app,/async function renderStorageStatus\(\)/);
 assert.doesNotMatch(app,/\$\('#storage-status'\)\.textContent\s*=/,
   'React exclusively owns the storage status DOM node');
 assert.match(app,/if\(form\.isConnected\)form\.reset\(\)/);
});

test('original PWA shell and revisioned assets remain compatible with older installations',()=>{
 const sw=read('sw.js'),account=read('account.html');
 for(const resource of ['styles.css?rev=auth-theme-v28','app.js?rev=auth-theme-v26']){
  assert.ok(sw.includes(resource),resource);
  assert.ok(html.includes(resource),resource);
 }
 assert.ok(account.includes('styles.css?rev=auth-theme-v28'));
 assert.ok(sw.includes('financial-horizon-shell-v25-theme-auth'));
});

test('approved primary button palettes in light/dark remain unchanged',()=>{
 assert.match(settings,/className="button-primary" data-action="backup"/);
 assert.match(settings,/className="button-primary" type="submit">\s*Добавить/);
 assert.doesNotMatch(settings,/settings-cta|settings-highlight/);
 assert.doesNotMatch(css,/--settings-highlight|\.settings-grid \.settings-cta/);
 assert.match(css,/\.button-primary\{background:var\(--accent\);color:var\(--onaccent\);border:1px solid transparent\}/);
 assert.match(css,/body\[data-theme=dark\][^\n]*--accent:#6c9dff;[^\n]*--onaccent:#081625/);
 assert.match(css,/body\{margin:0;[^\n]*--accent:#3078fa;[^\n]*--onaccent:#fff/);
});


test('storage context distinguishes server accounts from the local browser budget',()=>{
 for(const id of ['storage-context-chip','storage-context-title','storage-context-detail','storage-context-footnote']){
  assert.ok(html.includes('id="'+id+'"'),id);
 }
 assert.match(app,/function syncStorageContext\(\)/);
 assert.match(app,/serverAccounts\?'На сервере':'Локально'/);
 assert.match(app,/serverAccounts\?'Счета в аккаунте':'Хранится на устройстве'/);
 assert.match(app,/serverAccounts\?'Локальный бюджет отдельно':'Без банковских подключений'/);
 assert.match(app,/globalAdd\.hidden=serverAccounts/);
 assert.match(css,/#top-add\[hidden\]\{display:none\}/);
 assert.match(html,/<meta name="fh-finance-import" content="enabled">/);
});
