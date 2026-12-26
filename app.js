import {preferenceKey,saveDisplay} from './src/react/DisplayOptions.tsx';
import {cents,rubles,numberInput,monthKey,shiftMonth,monthLabel,dayInMonth,loanLedger,previewLoanPayment,getMonthEvents,getReminderMonthEvents,monthTotals,createSampleState,isActive,emptyState,payoffMonths,MAX_QR_BYTES,validQrData,safePaymentUrl,upsertPaymentMethod,deletePaymentMethod,choosePrimaryPaymentMethod} from './finance.js';
import {readState,updateState,replaceState,withStableImportSnapshot,askPersistentStorage,storageStatus,selectStateScope,revokeStateScope,captureStateScope,readAccountSyncLink,confirmAccountSyncLink} from './storage.js?rev=auth-scopes-v18';
import {encryptBackup,decryptBackup} from './backup.js';
import {parseSchedule} from './schedule.js';
import {choosePlan} from './src/excel/wizard.mjs';
import './src/excel/p3.css';
import {readXlsxRows,parseBudgetRows,previewImportChanges,applyExcelRowReview,applyExcelPaymentReview} from './excel-import.js';
import {captureFinanceSpace,selectFinanceSpace,clearFinanceSpace,FAMILY_ACCESS_REJECTED} from './src/cloud/family-space.mjs';
import {prepareAccountExcelImportCandidate,executeAccountExcelImportCandidate} from './src/cloud/excel-account-import.mjs';
import {previewXlsxReserves} from './src/domain/reserves/xlsx-preview.ts';
import {createEmailSession} from './auth-session.js?rev=auth-scopes-v18';
import {audit,applyEntry,applyLoan,applyLoanPayment,applySettlement} from './ledger-operations.js';
import {createScreenRoot,createOfflineSyncRoot} from './src/react/ScreenRoot.tsx';
import {applyGuestBudgetCommand} from './src/domain/budgets/guest.mjs';
import {projectGuestGoals,applyGuestGoalCommand,assertGuestGoalRestore} from './src/domain/goals/guest.mjs';
import {readOfflineActor,forgetOfflineActor} from './src/cloud/offline-access-hint.mjs';
import {projectOverviewCategories,projectOverviewLoan} from './src/react/OverviewModels.tsx';
import {projectObligationRows} from './src/react/ObligationsModels.tsx';
import {buildInAppReminders,readReminderSettings} from './src/domain/cashflow/in-app-reminders.ts';
import {createAppShellRoots} from './src/react/AppShell.tsx';
import {createAuxiliaryDialogRoots} from './src/react/AuxiliaryDialogs.tsx';
import {createFinanceFormRoots} from './src/react/FinanceForms.tsx';
import {createCategoryDialogController} from './src/react/CategoryDialog.tsx';
import {createConfirmationDialogController} from './src/react/ConfirmationDialog.tsx';
import {sameFinancialJSON} from './src/security/protected-staging.ts';
import {addGuestBankAccount,commitGuestBankBatch,undoGuestBankBatch} from './src/importers/bank-statements/guest-ledger.js';
import {prepareLivePersonalImportCandidate,preparePersonalMergeReviewCandidate,executeConfirmedPersonalImportCandidate} from './src/cloud/personal-import-transport-candidate.mjs';
import {verifySavedFinancialBackupReadOnly} from './src/cloud/read-only-backup-verification.mjs';
import {readAccountResetStatus,prepareAccountReset,executeAccountReset,reconcileLocalAccountReset} from './src/cloud/account-reset-client.mjs';
import {createVerifiedForegroundRefresh,FOREGROUND_ACCOUNT_REFRESH_MS,FOREGROUND_ACCOUNT_REFRESH_EVENT} from './src/cloud/foreground-account-refresh.mjs';
import {ReservesFinanceGateway} from './src/react/reserves-finance-gateway.ts';
import {inspectAccountOnlyLegacy,readAccountOnlySource,withStableAccountOnlySource,prepareAccountOnlyRetirement,retireAccountOnlyData,readAccountOnlyPendingPayment,acknowledgeAccountOnlyPendingPayment} from './src/cloud/account-only-transition.mjs';

import {clearForecastPreview} from './src/react/cashflow/forecast-preview.ts';

const $=sel=>document.querySelector(sel);
const svg=name=>`<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><use href="#ico-${name}"></use></svg>`;
const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const formatDate=date=>new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'short',year:'numeric'}).format(new Date(`${date}T12:00:00`));
const today=()=>{const d=new Date();return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;};
const uuid=()=>crypto.randomUUID();
const titles={overview:'Обзор',calendar:'Календарь',obligations:'Обязательства',loans:'Кредиты',budgets:'Бюджеты',goals:'Финансовые цели',cashflow:'Прогноз',analytics:'Аналитика',settings:'Настройки','accounts-connected':'Счета и кошельки','bank-import':'Импорт выписки'};
// Only an explicit reviewed release can present the optional server-backed accounts view.
// FastAPI authentication and profile scoping remain the sole authorization boundary.
const accountOnlyMode=document.querySelector('meta[name="fh-finance-account-only"]')?.content==='enabled';
const financeAccountsEnabled=document.querySelector('meta[name="fh-finance-accounts"]')?.content==='enabled';
const financeSyncEnabled=financeAccountsEnabled&&document.querySelector('meta[name="fh-finance-sync"]')?.content==='enabled';
const financeBudgetsEnabled=financeSyncEnabled&&document.querySelector('meta[name="fh-finance-budgets"]')?.content==='enabled';
const financeGoalsEnabled=document.querySelector('meta[name="fh-finance-goals"]')?.content==='enabled';
const financeCashflowEnabled=document.querySelector('meta[name="fh-finance-cashflow"]')?.content==='enabled';
const financeAnalyticsEnabled=document.querySelector('meta[name="fh-finance-analytics"]')?.content==='enabled';
const financeImportEnabled=financeAccountsEnabled&&document.querySelector('meta[name="fh-finance-import"]')?.content==='enabled';
function canTransferLocalFinance(){if(selectedFamily()||familyUnavailable)return false;if(accountOnlyMode)return canLinkAccount()&&Boolean(legacyTransition?.canTransfer)&&emailSession.financeOwnerImportEnabled===true;
 return !accountSyncLink&&financeAccountsEnabled&&!guestMode&&Boolean(activeUserId)&&
 emailSession.userId===activeUserId&&!emailSession.busy&&
 ((financeImportEnabled&&emailSession.financeLegacyImportEnabled===true)||emailSession.financeOwnerImportEnabled===true);}
// #38 signed bank import needs an independently approved production backend.
const bankImportEnabled=financeAccountsEnabled&&document.querySelector('meta[name="fh-finance-bank-import"]')?.content==='enabled';
const financeReservesEnabled=financeAccountsEnabled&&document.querySelector('meta[name="fh-finance-reserves"]')?.content==='enabled';
let state=null,ui={view:'overview',month:monthKey(today()),selectedDate:today(),filter:'all',selectedLoan:null,expandedEntry:null,obligationsSection:'payments',paymentSource:'local',calendarSource:'local',overviewSource:'local',focusReserveId:null,reserveSuggestions:[]},passwordMode='export',restoreFile=null,verifyBackupFile=null,cloudImportFile=null,pendingCloudImport=null,cloudImportController=null,cloudImportBusy=false,scheduleLoanId=null,channel=null,toastTimer=null,busy=false,installPrompt=null,pendingExcelImport=null;
const emailSession=createEmailSession();
let guestMode=false,activeUserId=null,authBroadcast=null,sessionValidation=null,lastDialogActivator=null;
let accountResetStatus=null,accountResetInProgress=false,accountSyncLink=null,accountLinkBusy=false;
let cloudImportSourceKind='account';
let legacyTransition=null,legacyInspectionFailed=false,accountOnlyAbort=new AbortController(),directImportSource=false,transitionPreferences=null,legacyReviewBusy=false;
const usingAccountBudget=()=>accountOnlyMode||Boolean(accountSyncLink);
let excelImportSubmitting=false;
const guardExcelUnload=event=>{event.preventDefault();event.returnValue='';};
function canImportExcelToAccount(){return !familyUnavailable&&accountOnlyMode&&canLinkAccount()&&emailSession.financeOwnerImportEnabled===true&&selectedFamily()?.writable!==false;}
const hasLegacyTransition=()=>Boolean(legacyTransition&&(legacyTransition.legacy||legacyTransition.pendingPayment||legacyTransition.encrypted||legacyTransition.staging));
async function inspectLegacyTransition(){
 if(!accountOnlyMode||!activeUserId||!accountResetStatus)return;
 try{legacyTransition=await inspectAccountOnlyLegacy(activeUserId,accountResetStatus,accountOnlyAbort.signal);legacyInspectionFailed=false;}
 catch{legacyInspectionFailed=true;}
}
async function reviewLegacyPreferences(){
 if(!accountOnlyMode||!canTransferLocalFinance()||busy||legacyReviewBusy||cloudImportBusy||backgroundSyncRoot?.hasPending?.())return;
 const actor=activeUserId,signal=accountOnlyAbort.signal;
 if(!await refreshEmailSession()||actor!==activeUserId||signal.aborted)throw Error('Аккаунт изменился');
 const status=accountResetStatus,source=await readAccountOnlySource(actor,status,signal);
 if(actor!==activeUserId||signal.aborted||accountResetStatus?.profileId!==status.profileId||accountResetStatus?.generation!==status.generation)throw Error('Аккаунт изменился');
 const local=source.snapshot;
 transitionPreferences={actor,profileId:status.profileId,categories:[...local.categories],
  paymentReminders:local.settings?.paymentReminders,paymentSources:local.entries.filter(entry=>entry.paymentMethods?.length)
   .map(entry=>({id:entry.id,title:entry.title,date:entry.date,methods:structuredClone(entry.paymentMethods)}))};
 navigation('obligations');
}
async function reviewLegacyPayment(){
 if(!accountOnlyMode||!canLinkAccount()||busy||legacyReviewBusy||cloudImportBusy||backgroundSyncRoot?.hasPending?.())return;
 const actor=activeUserId,signal=accountOnlyAbort.signal,gateway=new ReservesFinanceGateway();
 busy=true;
 try{
  if(!await refreshEmailSession()||signal.aborted||actor!==activeUserId)throw Error('Аккаунт изменился');
  const status=accountResetStatus,pending=await readAccountOnlyPendingPayment(actor,status,signal);
  if(!pending)throw Error('Прежняя оплата уже сверена');
  const view=await gateway.open(actor,today(),signal);
  if(view.profileId!==status.profileId)throw Error('Финансовый профиль изменился');
  const p=pending.body.payload;
  const account=view.accounts.find(item=>item.id===p.account_id);
  const obligation=view.obligations.find(item=>item.id===p.obligation_id);
  const fact=view.planner.settlements.find(item=>item.id===p.fact_id);
  const description=pending.body.action==='settlement.payment.record'?
   'Оплата «'+(obligation?.title||'обязательство')+'» на '+rubles(p.amount_minor)+' от '+p.paid_on+'.':
   'Отмена прежней оплаты'+(fact?' на '+rubles(fact.amountCents)+' от '+fact.date:'')+'.';
  if(!await requireConfirm('Сверить прежнюю оплату?',description+' Счёт: '+(account?.name||'не найден')+'. Будет проверена или отправлена только прежняя операция с тем же идентификатором. Повторное списание не создаётся.'))return;
  if(!await refreshEmailSession()||actor!==activeUserId||signal.aborted||accountResetStatus?.profileId!==status.profileId||accountResetStatus?.generation!==status.generation)throw Error('Аккаунт изменился');
  await gateway.resumeRetiredOnlinePayment(async()=>{
   const current=await readAccountOnlyPendingPayment(actor,status,signal);
   if(!sameFinancialJSON(current,pending))throw Error('Прежняя операция изменилась. Проверьте её ещё раз.');
   return current;
  },()=>acknowledgeAccountOnlyPendingPayment(actor,status,pending,signal),today(),signal);
  toast('Прежняя оплата подтверждена сервером.');
 }finally{busy=false;gateway.invalidate();if(state){await inspectLegacyTransition();render();}}
}
async function retireLegacyTransition(){
 if(!accountOnlyMode||!canLinkAccount()||busy||legacyReviewBusy||cloudImportBusy||!hasLegacyTransition())return;
 const actor=activeUserId,signal=accountOnlyAbort.signal;
 busy=true;
 try{
  if(!await refreshEmailSession()||actor!==activeUserId)throw Error('Аккаунт изменился');
  const status=accountResetStatus;
  const prepared=await prepareAccountOnlyRetirement(actor,status,signal);
  if(!await requireConfirm('Удалить прежние данные устройства?',
   'Останется только бюджет аккаунта. Будут удалены прежние локальные записи этого аккаунта, старые зашифрованные данные и неотправленные операции на этом устройстве. Серверный бюджет не изменится. Перед удалением проверьте, что все нужные данные уже в аккаунте. Это действие необратимо.', 'УДАЛИТЬ'))return;
  if(!await refreshEmailSession()||actor!==activeUserId||signal.aborted||accountResetStatus.profileId!==status.profileId||accountResetStatus.generation!==status.generation||accountResetStatus.revision!==status.revision)throw Error('Данные аккаунта изменились. Проверьте их ещё раз.');
  legacyTransition=await retireAccountOnlyData(actor,status,prepared,true,signal);
  transitionPreferences=null;
  forgetOfflineActor(actor);
  try{authBroadcast?.postMessage({type:'session-changed'});}catch{}
  render();toast('Прежние данные устройства удалены. Бюджет аккаунта сохранён.');
 }finally{busy=false;if(state){await inspectLegacyTransition();render();}}
}
const GUEST_MODE_KEY='fh-guest-session-v2';
let screenRoot=null;
let backgroundSyncRoot=null,backgroundSyncHost=null,accountScreenVersion=0;
let navRoots=null;
let auxiliaryDialogRoots=null;
let financeFormRoots=null;
let categoryDialogController=null;
let confirmationController=null;
function getAuthAccess(){
 if(guestMode)return {kind:'guest'};
 return {kind:'account',accountId:activeUserId||'',verifiedUserId:emailSession.userId||null,sessionValid:Boolean(emailSession.userId)};
}
let storageStatusMessage='Браузер может удалить данные при очистке хранилища. Делайте резервные копии.';
let storageStatusRequest=0;
let lastStorageContext=null;
let offlineSyncView=false,lastSyncContext=false;
function canLinkAccount(){return financeAccountsEnabled&&financeSyncEnabled&&financeReservesEnabled&&!guestMode&&Boolean(activeUserId)&&
 emailSession.userId===activeUserId&&emailSession.financePlannerLinkEnabled&&Boolean(accountResetStatus);}
function linkedAccountReady(){return Boolean(accountSyncLink&&canLinkAccount()&&accountSyncLink.actor===activeUserId&&
 accountSyncLink.profileId===accountResetStatus.profileId&&accountSyncLink.generation===accountResetStatus.generation);}
async function refreshAccountLinkBoundary(){
 if(accountOnlyMode||guestMode||!activeUserId)return true;
 const marker=await readAccountSyncLink(activeUserId);
 if(Boolean(marker)!==Boolean(accountSyncLink)||marker&&accountSyncLink&&
   (marker.profileId!==accountSyncLink.profileId||marker.sourceRevision!==accountSyncLink.sourceRevision)){
  revokeDisplayedLedger();window.location.reload();return false;
 }
 return true;
}
async function connectAccountSync(){
 if(accountOnlyMode||!canLinkAccount()||accountSyncLink||accountLinkBusy||busy||cloudImportBusy)return;
 const actor=activeUserId,scopeGuard=captureStateScope();
 const controller=new AbortController(),gateway=new ReservesFinanceGateway();
 accountLinkBusy=true;
 try{
  if(!await refreshEmailSession()||!canLinkAccount())throw Error('Подключение аккаунта недоступно');
  scopeGuard();
  const local=await readState();
  const remote=await gateway.open(actor,today(),controller.signal);
  const status=await readAccountResetStatus(actor);
  if(!accountResetStatus||status.profileId!==accountResetStatus.profileId||status.generation!==accountResetStatus.generation||
     status.profileId!==remote.profileId||status.revision!==remote.revision)throw Error('Состояние аккаунта изменилось. Повторите сравнение.');
  const localCount=local.entries.length+local.loans.length+local.settlements.length+local.loanPayments.length;
  const bankCount=(local.bankStatements?.accounts?.length??0)+(local.bankStatements?.operations?.length??0);
  const confirmed=await requireConfirm('Подключить устройство к бюджету аккаунта?',
   'На устройстве: '+localCount+' плановых записей и фактических оплат, '+bankCount+' банковских записей. '+
   'В аккаунте: '+Object.keys(remote.entityRevisions).length+' финансовых записей, остаток на счетах '+rubles(remote.totalMinor)+'. '+
   'При подтверждении текущий бюджет аккаунта станет рабочим на этом устройстве. Все прежние локальные записи, категории и настройки останутся в неизменном архиве; они не будут отправлены или удалены. '+
   'Если их нужно объединить, отмените подключение, сохраните шифрованную копию и воспользуйтесь переносом данных в аккаунт.');
  if(!confirmed)return;
  if(!await refreshEmailSession()||!canLinkAccount()||activeUserId!==actor)throw Error('Аккаунт изменился');
  scopeGuard();
  const fresh=await readAccountResetStatus(actor);
  if(fresh.profileId!==status.profileId||fresh.generation!==status.generation||fresh.revision!==status.revision||fresh.etag!==status.etag)
   throw Error('Серверные данные изменились. Подготовьте новое сравнение.');
  accountSyncLink=await confirmAccountSyncLink(actor,fresh,local.revision,true);
  scopeGuard();
  try{channel?.postMessage('account-sync-linked');}catch{}
  window.location.reload();
 }finally{controller.abort();gateway.invalidate();accountLinkBusy=false;}
}
let familyUnavailable=false;
const selectedFamily=()=>captureFinanceSpace()?.type==='family'?captureFinanceSpace():null;
function revokeDisplayedLedger(){
 clearForecastPreview();
 clearFinanceSpace();
 accountOnlyAbort.abort();legacyTransition=null;transitionPreferences=null;
 accountSyncLink=null;
 revokeStateScope(); // invalidate pending IDB reads/writes before clearing the UI
 state=null;
 accountResetStatus=null;
 offlineSyncView=false;

 if(typeof ui!=='undefined'){
  ui.reserveSuggestions=[];ui.focusReserveId=null;ui.obligationsSection='payments';
 }
 restoreFile=null;verifyBackupFile=null;cloudImportFile=null;pendingCloudImport=null;cloudImportController?.abort();cloudImportController=null;pendingExcelImport=null;scheduleLoanId=null;lastDialogActivator=null;
 if(screenRoot){screenRoot.unmount();screenRoot=null;}
 if(backgroundSyncRoot){backgroundSyncRoot.unmount();backgroundSyncRoot=null;}
 if(backgroundSyncHost){backgroundSyncHost.remove();backgroundSyncHost=null;}
 if($('#main'))$('#main').style.display='';
 if(navRoots){navRoots.unmount();navRoots=null;}
 if(typeof auxiliaryDialogRoots!=='undefined'&&auxiliaryDialogRoots){auxiliaryDialogRoots.dispose();auxiliaryDialogRoots=null;}
 if(typeof financeFormRoots!=='undefined'&&financeFormRoots){financeFormRoots.dispose();financeFormRoots=null;}
 if(typeof categoryDialogController!=='undefined'&&categoryDialogController){categoryDialogController.dispose();categoryDialogController=null;}
 if(typeof confirmationController!=='undefined'&&confirmationController){confirmationController.dispose();confirmationController=null;}
 $('#main').replaceChildren();
 // Modal forms and previews live OUTSIDE #main; reset alone can retain
 // programmatically inserted finance titles, choices and payment schedules.
 // Every caller immediately redirects to the account page.
 for(const dialog of document.querySelectorAll('dialog')){
  if(dialog.open)dialog.close();
  dialog.replaceChildren();
 }
}
function clearSpaceViews(){
 document.querySelector('[data-p3-receipt]')?.remove();
 clearForecastPreview();
 ui.addIntent=null;
 accountOnlyAbort.abort();accountOnlyAbort=new AbortController();
 pendingExcelImport=null;pendingCloudImport=null;cloudImportController?.abort();cloudImportController=null;
 ui.reserveSuggestions=[];ui.focusReserveId=null;ui.selectedLoan=null;ui.expandedEntry=null;
 for(const dialog of document.querySelectorAll('dialog:not(.fh-family-dialog)')){
  if(dialog.open)dialog.close();
  for(const form of dialog.querySelectorAll('form'))form.reset();
 }
 for(const id of ['excel-import-summary','excel-import-items','excel-import-warnings','cloud-import-comparison','cloud-import-summary','payment-methods-list','payment-preview','settlement-description'])document.getElementById(id)?.replaceChildren();
 for(const id of ['excel-file','cloud-import-file','restore-file','verify-backup-file']){const field=document.getElementById(id);if(field)field.value='';}
 restoreFile=null;verifyBackupFile=null;cloudImportFile=null;scheduleLoanId=null;lastDialogActivator=null;
 if(screenRoot){screenRoot.unmount();screenRoot=null;}
 if(backgroundSyncRoot){backgroundSyncRoot.unmount();backgroundSyncRoot=null;}
 if(backgroundSyncHost){backgroundSyncHost.remove();backgroundSyncHost=null;}
 $('#main').replaceChildren();$('#main').style.display='';offlineSyncView=false;
}
function changeFinancialSpace(space,forced=false,financeSession=null){
 if(!state||!activeUserId||emailSession.userId!==activeUserId||!accountOnlyMode)return false;
 if(!forced&&(busy||cloudImportBusy||legacyReviewBusy||excelImportSubmitting||backgroundSyncRoot?.hasPending?.()||captureFinanceSpace()?.hasPendingWrite())){toast('Сначала проверьте результат предыдущей операции','error');return false;}
 selectFinanceSpace(activeUserId,space,financeSession);familyUnavailable=false;clearSpaceViews();
 if(ui.view==='settings'||ui.view==='bank-import')ui.view='overview';
 render();return true;
}
function suspendFamilySpace(){
 clearFinanceSpace();familyUnavailable=true;clearSpaceViews();render();
}
function startOfflineSync(actor){
 // The hint merely chooses an encrypted vault; it is never a live auth session.
 // If cross-tab revocation cannot be observed, do not expose the local vault.
 authBroadcast=new BroadcastChannel('fh-auth-session-v2');
 authBroadcast.onmessage=event=>{
  if(event.data?.type==='account-reset'&&event.data.userId===actor){
   forgetOfflineActor(actor);revokeDisplayedLedger();window.location.reload();return;
  }
  if(event.data?.type==='session-changed'||(event.data?.type==='logout'&&event.data.userId===actor)){
   forgetOfflineActor(actor);
   revokeDisplayedLedger();
   window.location.replace('./account.html');
  }
 };
 for(const selector of ['.sidebar','.toolbar','.footer','.bottom-nav']){
  const element=$(selector);if(element)element.style.display='none';
 }
 const main=$('#main');main.replaceChildren();
 screenRoot=createOfflineSyncRoot(main,actor,()=>window.location.replace('./account.html'),true,undefined,financeBudgetsEnabled,financeGoalsEnabled,financeCashflowEnabled,financeAnalyticsEnabled);
}
function openBackgroundSync(budgetMode=false,goalMode=false,cashflowMode=false,analyticsMode=false,plannerMode=null){
 if(familyUnavailable||!financeSyncEnabled||guestMode||!activeUserId||emailSession.userId!==activeUserId)return;
 if(!backgroundSyncRoot){
  const main=$('#main');
  backgroundSyncHost=document.createElement('main');
  backgroundSyncHost.className='page';backgroundSyncHost.id='offline-sync-main';
  main.insertAdjacentElement('afterend',backgroundSyncHost);
  const actor=activeUserId;
  backgroundSyncRoot=createOfflineSyncRoot(backgroundSyncHost,actor,()=>navigation('overview'),false,()=>{
   if(selectedFamily()){suspendFamilySpace();return;}
   forgetOfflineActor(actor);revokeDisplayedLedger();window.location.replace('./account.html');
  },false,false,false,false,accountOnlyMode);
 }
 // Only the verified, unchanged archive of this profile can supply a draft.
 const archivedPreferences=selectedFamily()?undefined:accountOnlyMode?transitionPreferences:linkedAccountReady()&&state?.revision===accountSyncLink.sourceRevision
  ?{actor:activeUserId,profileId:accountSyncLink.profileId,categories:[...state.categories],
    paymentReminders:state.settings?.paymentReminders,
    paymentSources:state.entries.filter(entry=>entry.paymentMethods?.length)
     .map(entry=>({id:entry.id,title:entry.title,date:entry.date,methods:structuredClone(entry.paymentMethods)}))}:undefined;
 backgroundSyncRoot.setBudgetMode(budgetMode===true,goalMode===true,cashflowMode===true,analyticsMode===true,plannerMode,usingAccountBudget(),archivedPreferences,ui.addIntent);
 $('#main').style.display='none';backgroundSyncHost.style.display='';
 offlineSyncView=true;syncStorageContext();syncAccountControls();
 if(accountOnlyMode)window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));
}
function hideBackgroundSync(){
 if(backgroundSyncHost)backgroundSyncHost.style.display='none';
 const main=$('#main');if(main)main.style.display='';
 offlineSyncView=false;
}
const hasData=()=>state.entries.some(isActive)||state.loans.some(isActive);
const monthEvents=()=>getMonthEvents(state,ui.month);
// Read-only: reuse the same monthly event oracle as Calendar, including confirmed
// settlements and loan payments. Do not create a duplicate payment ledger.
function currentPaymentReminders(currentDate){
 const payments=getReminderMonthEvents(state,monthKey(currentDate));
 return buildInAppReminders({
  scopeKey:guestMode?'guest-state-v2':'account-state-v2:'+activeUserId,
  currentDate,settings:readReminderSettings(state.settings?.paymentReminders),
  payments,maxAlerts:100,
 });
}
function toast(message,kind='success'){$('#toast').textContent=message;$('#toast').classList.add('visible');clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('#toast').classList.remove('visible'),3800);$('#save-indicator').textContent=kind==='error'?'Ошибка':accountOnlyMode?'Бюджет аккаунта':'Сохранено на устройстве';}
function fail(error){console.error(error);toast(error?.message||'Не удалось выполнить действие','error');}
async function mutate(change,msg='Сохранено на устройстве',expectedRevision=state?.revision){
 if(usingAccountBudget())throw Error('Изменения доступны только в бюджете аккаунта.');
 if(busy)return;busy=true;$('#save-indicator').textContent='Сохранение…';
 try{state=await updateState(s=>change(s),{expectedRevision});channel?.postMessage('updated');render();toast(msg);}catch(e){fail(e);throw e;}finally{busy=false;}
}
function stampFormRevision(form){form.dataset.stateRevision=String(state.revision);}
function revisionForForm(form){const revision=Number(form.dataset.stateRevision);if(!Number.isSafeInteger(revision)||revision<0)throw Error('Не удалось определить версию записи. Откройте форму повторно.');return revision;}
function themeSet(mode){document.documentElement.dataset.theme=mode;document.body.dataset.theme=mode;try{localStorage.setItem('fh-theme',mode);}catch{};$('#theme-color').content=mode==='dark'?'#172336':'#ffffff';if(!navRoots){const toggle=$('#theme-toggle');if(toggle){toggle.innerHTML=svg(mode==='dark'?'sun':'moon');toggle.setAttribute('aria-label',mode==='dark'?'Включить светлую тему':'Включить тёмную тему');}}}
function syncStorageContext(){
 if(accountOnlyMode){
  const labels=[['storage-context-chip','В аккаунте'],['storage-context-title','Бюджет аккаунта'],['storage-context-detail','Единые данные'],['storage-context-footnote','Финансовые данные сохраняются на сервере. Для изменений требуется интернет.']];
  for(const [id,value] of labels){const element=document.getElementById(id);if(element&&(!navRoots||id!=='storage-context-chip'))element.textContent=value;}
  lastStorageContext=true;lastSyncContext=offlineSyncView;
  if($('#save-indicator'))$('#save-indicator').textContent='Бюджет аккаунта';
  if(!navRoots&&$('#top-add'))$('#top-add').hidden=true;
  return;
 }
 const eligible=financeAccountsEnabled&&!guestMode&&Boolean(activeUserId)&&emailSession.userId===activeUserId;
 const serverPayments=eligible&&ui.view==='obligations'&&ui.obligationsSection==='due'&&ui.paymentSource==='server';
 const serverCalendar=eligible&&ui.view==='calendar'&&ui.calendarSource==='server';
 const serverOverview=eligible&&ui.view==='overview'&&ui.overviewSource==='server';
 const serverAccounts=Boolean(accountSyncLink)||eligible&&((ui.view==='accounts-connected'||ui.view==='bank-import'||ui.view==='budgets'||ui.view==='goals'||ui.view==='cashflow'||ui.view==='analytics')||serverPayments||serverCalendar||serverOverview);
 const syncView=serverAccounts&&offlineSyncView&&(Boolean(accountSyncLink)||['accounts-connected','budgets','goals','cashflow','analytics'].includes(ui.view));
 const labels=[
  ['storage-context-chip',syncView?'Локальная копия':serverAccounts?'На сервере':'Локально'],
  ['storage-context-title',syncView?'Офлайн-синхронизация':serverOverview?'Обзор аккаунта':serverCalendar?'Календарь аккаунта':serverPayments?'Оплаты в аккаунте':serverAccounts?'Счета в аккаунте':'Хранится на устройстве'],
  ['storage-context-detail',syncView?'Подтверждённый снимок и очередь':accountSyncLink?'Бюджет аккаунта':serverAccounts?'Локальный бюджет отдельно':'Без банковских подключений'],
  ['storage-context-footnote',syncView?'Снимок и ожидающие операции хранятся на устройстве в зашифрованном виде.':accountSyncLink?'Прежние локальные записи сохранены отдельно в неизменном архиве.':serverOverview||serverCalendar||serverPayments?'Данные хранятся в аккаунте. Локальные записи остаются в этом браузере.':serverAccounts?'Счета хранятся на сервере. Локальная бухгалтерия остаётся в этом браузере.':'Данные остаются в этом браузере. Делайте резервные копии.'],
 ];
 for(const [id,value] of labels){
  const element=document.getElementById(id);
  if(element&&(!navRoots||id!=='storage-context-chip'))element.textContent=value;
 }
 // The global Add action edits the local planner, not a server account.
 // Accounts has its own explicit "Новый счёт" button.
 const globalAdd=$('#top-add');
 if(!navRoots&&globalAdd)globalAdd.hidden=serverAccounts;
 if(lastStorageContext!==serverAccounts||lastSyncContext!==syncView){
  $('#save-indicator').textContent=syncView?'Зашифрованная локальная копия':serverAccounts?'Серверный раздел':'Локальная база готова';
  lastStorageContext=serverAccounts;
  lastSyncContext=syncView;
 }
}
let addIntentSequence=0;
function canOpenGlobalAdd(){return accountOnlyMode&&!familyUnavailable&&canLinkAccount()&&selectedFamily()?.writable!==false&&!busy&&!excelImportSubmitting&&!legacyReviewBusy&&!backgroundSyncRoot?.hasPending?.()&&!captureFinanceSpace()?.hasPendingWrite();}
function openGlobalAdd(kind){
 if(!canOpenGlobalAdd()||navigator.onLine===false)return;
 const target=['expense','income','transfer'].includes(kind)?'accounts-connected':kind==='loan'?'loans':['planned','recurring','monthly-expense'].includes(kind)?'obligations':null;
 if(kind==='setup'){navigation('accounts-connected',{kind:'setup',token:++addIntentSequence});return;}
 if(target)navigation(target,{kind,token:++addIntentSequence});
}
function displayScope(){return accountOnlyMode&&canLinkAccount()?preferenceKey(activeUserId,selectedFamily()?.profileId??accountResetStatus?.profileId):'';}
const accountViews=new Set(['overview','calendar','obligations','loans','settings','budgets','goals','cashflow','analytics','accounts-connected','bank-import']);
function historyPosition(){
 return {scope:displayScope(),fhView:ui.view,month:ui.month,day:ui.selectedDate,journal:ui.addIntent?.kind==='journal',y:window.scrollY};
}
function restorePosition(record){
 if(!state||!accountOnlyMode||!activeUserId||!record||!record.scope||record.scope!==displayScope()||!accountViews.has(record.fhView))return;
 const previous=[ui.month,ui.selectedDate];
 if(/^\d{4}-(0[1-9]|1[0-2])$/.test(record.month))ui.month=record.month;
 if(/^\d{4}-\d{2}-\d{2}$/.test(record.day))ui.selectedDate=record.day;
 navigation(record.fhView,record.journal&&record.fhView==='accounts-connected'?{kind:'journal',token:++addIntentSequence}:null,true);
 if(ui.view!==record.fhView){[ui.month,ui.selectedDate]=previous;return}
 requestAnimationFrame(()=>{if(ui.view===record.fhView)window.scrollTo(0,Number(record.y)||0)});
}
window.addEventListener('popstate',event=>restorePosition(event.state));
function navigation(view,addIntent=null,restoring=false){
 if(accountOnlyMode&&view!==ui.view&&(excelImportSubmitting||legacyReviewBusy||backgroundSyncRoot?.hasPending?.())){toast('Сначала проверьте результат предыдущей операции','error');return;}
 if(view==='analytics'&&(!financeAnalyticsEnabled||(!guestMode&&(!financeSyncEnabled||!activeUserId||emailSession.userId!==activeUserId))))return;
 if(view==='cashflow'&&(!financeCashflowEnabled||(!guestMode&&(!financeSyncEnabled||!activeUserId||emailSession.userId!==activeUserId))))return;
 if(view==='goals'&&(!financeGoalsEnabled||(!guestMode&&(!financeSyncEnabled||!activeUserId||emailSession.userId!==activeUserId))))return;
 if(view==='budgets'&&(!financeBudgetsEnabled||(!guestMode&&(!activeUserId||emailSession.userId!==activeUserId))))return;
 if(view==='accounts-connected'&&(!financeAccountsEnabled||guestMode||!activeUserId||emailSession.userId!==activeUserId))return;
 if(view==='bank-import'&&!guestMode&&(!bankImportEnabled||!activeUserId||emailSession.userId!==activeUserId))return;
 if(accountOnlyMode&&!restoring&&(ui.view!==view||!!(ui.addIntent?.kind==='journal')!==(addIntent?.kind==='journal'))){
   history.replaceState(historyPosition(),'');
   history.pushState({scope:displayScope(),fhView:view,journal:addIntent?.kind==='journal',month:ui.month,day:ui.selectedDate,y:0},'');
 }
 document.querySelector('[data-p3-receipt]')?.remove();
 hideBackgroundSync();
 if(view==='accounts-connected')accountScreenVersion++;
 if(view==='calendar'&&ui.view!=='calendar')ui.calendarSource=financeReservesEnabled&&!guestMode&&Boolean(activeUserId)&&emailSession.userId===activeUserId?'server':'local';
 if(view==='overview'&&ui.view!=='overview')ui.overviewSource=financeReservesEnabled&&!guestMode&&Boolean(activeUserId)&&emailSession.userId===activeUserId?'server':'local';
 ui.addIntent=addIntent;ui.view=view;$('.sidebar')?.classList.remove('open');window.scrollTo({top:0,behavior:'instant'});render();if(view==='settings'){void renderStorageStatus();if(!guestMode)void refreshEmailSession();}}
function render(){
 if(!state)return;
 syncStorageContext();
 const main=$('#main');
 if(familyUnavailable){
  hideBackgroundSync();const message=document.createElement('p');message.setAttribute('role','alert');message.textContent='Выберите доступное финансовое пространство. Данные прежнего бюджета очищены.';main.replaceChildren(message);syncAccountControls();return;
 }
 if(accountOnlyMode&&!canLinkAccount()){
  hideBackgroundSync();
  if(backgroundSyncRoot){backgroundSyncRoot.unmount();backgroundSyncRoot=null;}
  if(backgroundSyncHost){backgroundSyncHost.remove();backgroundSyncHost=null;}
  if(screenRoot){screenRoot.unmount();screenRoot=null;}
  const message=document.createElement('p');message.setAttribute('role','alert');message.textContent='Бюджет аккаунта недоступен. Проверьте соединение и права доступа.';
  const retry=document.createElement('button');retry.className='button-secondary';retry.dataset.action='reload-account';retry.textContent='Повторить';const account=document.createElement('a');account.href='./account.html';account.textContent='Управление аккаунтом';main.replaceChildren(message,retry,document.createTextNode(' '),account);syncAccountControls();return;
 }
 if(accountSyncLink&&!linkedAccountReady()){
  hideBackgroundSync();
  if(backgroundSyncRoot){backgroundSyncRoot.unmount();backgroundSyncRoot=null;}
  if(backgroundSyncHost){backgroundSyncHost.remove();backgroundSyncHost=null;}
 }
 if(accountSyncLink&&ui.view!=='settings'&&!linkedAccountReady()){
  if(screenRoot){screenRoot.unmount();screenRoot=null;}
  const message=document.createElement('p');message.setAttribute('role','alert');
  message.textContent='Не удалось подтвердить доступ к бюджету. Проверьте подключение и войдите снова.';
  const link=document.createElement('button');link.className='button-secondary';link.dataset.view='settings';link.textContent='Настройки';
  main.replaceChildren(message,link);syncAccountControls();return;
 }
 if(usingAccountBudget()&&['obligations','loans','accounts-connected'].includes(ui.view)){
  openBackgroundSync(false,false,false,false,ui.view==='accounts-connected'?null:ui.view);return;
 }
 if(ui.view==='analytics'){
  if(!guestMode){openBackgroundSync(false,false,false,true);return;}
  if(!screenRoot){main.replaceChildren();screenRoot=createScreenRoot(main,getAuthAccess);}
  screenRoot.render({view:'analytics',props:{mode:'guest',guestState:state,asOfDate:today()}});
  syncAccountControls();return;
 }
 if(ui.view==='cashflow'){
  if(!guestMode){openBackgroundSync(false,false,true);return;}
  if(!screenRoot){main.replaceChildren();screenRoot=createScreenRoot(main,getAuthAccess);}
  screenRoot.render({view:'cashflow',props:{mode:'guest',guestState:state,asOfDate:today()}});
  syncAccountControls();return;
 }
 if(ui.view==='goals'){
  if(!guestMode){openBackgroundSync(false,true);return;}
  if(!screenRoot){main.replaceChildren();screenRoot=createScreenRoot(main,getAuthAccess);}
  const revision=state.revision;
  screenRoot.render({view:'goals',props:{...projectGuestGoals(state),revision,writable:true,pending:false,guest:true,
   onCommand:async command=>{
    if(!guestMode||busy)throw Error('Локальная база недоступна');
    await mutate(s=>applyGuestGoalCommand(s,command),'Цель сохранена на устройстве',revision);
   }}});
  syncAccountControls();return;
 }
 if(ui.view==='budgets'){
  if(!guestMode){openBackgroundSync(true);return;}
  if(!screenRoot){main.replaceChildren();screenRoot=createScreenRoot(main,getAuthAccess);}
  const revision=state.revision;
  screenRoot.render({view:'budgets',props:{mode:'guest',guestState:state,writable:true,pending:false,
   onCommand:async(action,payload,versions)=>{
    if(!guestMode||busy)throw Error('Локальная база недоступна');
    await mutate(s=>applyGuestBudgetCommand(s,action,payload,versions,revision),'Бюджет сохранён',revision);
   }}});
  syncAccountControls();return;
 }
 if(selectedFamily()&&ui.view==='settings'){
  if(screenRoot){screenRoot.unmount();screenRoot=null;}
  const space=selectedFamily(),heading=document.createElement('h1'),header=document.createElement('header'),subtitle=document.createElement('p'),grid=document.createElement('div');
  heading.textContent='Настройки';header.className='page-header';subtitle.className='subtitle';subtitle.textContent=space.name+(space.writable?'':' · Только чтение');
  const intro=document.createElement('div');intro.append(heading,subtitle);header.append(intro);grid.className='settings-grid';
  const addCard=(id,title,description)=>{
   const card=document.createElement('section'),body=document.createElement('div'),h=document.createElement('h2'),p=document.createElement('p'),actions=document.createElement('div');
   card.className='surface settings-card p1-family-settings-card';card.dataset.settingsCard=id;body.className='settings-card-body';h.textContent=title;p.textContent=description;actions.className='setting-actions';
   body.append(h,p,actions);card.append(body);grid.append(card);return actions;
  };
  const action=(parent,label,attributes)=>{const button=document.createElement('button');button.type='button';button.className='button-secondary';button.textContent=label;Object.assign(button.dataset,attributes);parent.append(button);};
  const account=addCard('account','Аккаунт','Управление email, паролем и способами входа.');
  const accountLink=document.createElement('a');accountLink.className='button-secondary';accountLink.href='./account.html';accountLink.textContent='Управление аккаунтом';account.append(accountLink);
  action(account,'Выйти из аккаунта',{action:'account-logout'});
  const preferences=addCard('preferences','Предпочтения','Отображение приложения на этом устройстве.');
  action(preferences,'Светлая тема',{action:'theme',theme:'light'});action(preferences,'Тёмная тема',{action:'theme',theme:'dark'});
  action(preferences,'Вид обзора',{view:'overview'});
  if(space.writable)action(preferences,'Первоначальная настройка',{action:'p5-setup'});
  const data=addCard('family-data','Данные семейного бюджета',space.writable?'Импорт и данные относятся к выбранному пространству.':'Только чтение. Импорт и изменение данных недоступны.');
  if(space.writable&&bankImportEnabled)action(data,'Банковские выписки',{view:'bank-import'});
  if(canImportExcelToAccount()){action(data,'Импорт Excel',{action:'excel-import'});action(data,'Выбрать лист и колонки',{action:'map-excel'});}
  addCard('family','Семья','Участники, приглашения и переключение пространств доступны на верхней панели.');
  main.replaceChildren(header,grid);syncAccountControls();return;
 }
 if(ui.view==='calendar'||ui.view==='overview'||ui.view==='obligations'||ui.view==='loans'||ui.view==='settings'||ui.view==='accounts-connected'||ui.view==='bank-import'){
  if(!screenRoot){main.replaceChildren();screenRoot=createScreenRoot(main,getAuthAccess);}
  if(ui.view==='accounts-connected'){
   screenRoot.render({view:'accounts-connected',props:{verifiedActorUserId:emailSession.userId||null,syncEnabled:financeSyncEnabled,onOpenSync:openBackgroundSync,refreshVersion:accountScreenVersion,onBack:()=>navigation('overview')}});
  }else if(ui.view==='bank-import'){
   screenRoot.render({view:'bank-import',props:{
    mode:guestMode?'guest':'account',
    verifiedActorUserId:guestMode?null:(emailSession.userId===activeUserId?emailSession.userId:null),
    guestLedger:guestMode?state.bankStatements||null:null,
    guestRevision:state.revision,
    onBack:()=>navigation(guestMode?'settings':'accounts-connected'),
    onOpenAccounts:()=>navigation('accounts-connected'),
    onGuestAddAccount:async(name,openingMinor,revision)=>{
     if(!guestMode)throw Error('Локальная запись разрешена только гостю');
     await mutate(s=>addGuestBankAccount(s,{id:uuid(),name,openingMinor},revision),
      'Банковский счёт создан локально',revision);
    },
    onGuestCommit:async(plan,digest,revision)=>{
     if(!guestMode)throw Error('Неверный финансовый профиль');
     await mutate(s=>commitGuestBankBatch(s,plan,digest,revision),
      'Банковская партия сохранена локально',revision);
    },
    onGuestUndo:async(key,revision)=>{
     if(!guestMode)throw Error('Неверный финансовый профиль');
     await mutate(s=>undoGuestBankBatch(s,key,revision),
      'Партия отменена локально',revision);
    },
   }});
  }else if(ui.view==='calendar'){
   const events=monthEvents(),totals=monthTotals(events,state,ui.month);
   screenRoot.render({view:'calendar',props:{spaceName:selectedFamily()?.name,spaceReadOnly:selectedFamily()?.writable===false,events,month:ui.month,selectedDate:ui.selectedDate,currentDate:today(),monthTitle:monthLabel(ui.month),netPlanCents:totals.netPlanCents,netFactCents:totals.netFactCents,formatDate,rubles,financeEnabled:financeReservesEnabled&&!guestMode&&emailSession.userId===activeUserId,accountLinked:usingAccountBudget(),verifiedActorUserId:emailSession.userId||null,onSourceChange:source=>{ui.calendarSource=source;syncStorageContext();syncAccountControls();}}});
  }else if(ui.view==='overview'){
   const currentDate=today(),events=monthEvents(),totals=monthTotals(events);
   const upcoming=events.filter(event=>event.date>=currentDate).slice(0,4);
   const categories=projectOverviewCategories(events);
   const loan=state.loans.find(isActive)||null;
   const snapshot=loan?loanLedger(loan,state.loanPayments):null;
   const loanSummary=projectOverviewLoan(loan,snapshot);
   screenRoot.render({view:'overview',props:{goalsEnabled:financeGoalsEnabled,displayScope:displayScope(),spaceName:selectedFamily()?.name,spaceReadOnly:selectedFamily()?.writable===false,currentDate,month:ui.month,monthTitle:monthLabel(ui.month),hasData:hasData(),totals,categories,upcoming,loan:loanSummary,rubles,formatDate,financeEnabled:financeReservesEnabled&&!guestMode&&emailSession.userId===activeUserId,cashflowEnabled:financeCashflowEnabled&&financeSyncEnabled&&Boolean(activeUserId)&&emailSession.userId===activeUserId,accountLinked:usingAccountBudget(),connectionAvailable:!accountOnlyMode&&canLinkAccount()&&!accountSyncLink,verifiedActorUserId:emailSession.userId||null,onSourceChange:source=>{ui.overviewSource=source;syncStorageContext();syncAccountControls();}}});
  }else if(ui.view==='obligations'){
   const rows=projectObligationRows(state.entries,state.settlements,ui.month,ui.filter,dayInMonth);
   const totals=monthTotals(monthEvents()),currentDate=today();
   let reminderResult=null,reminderError=null;
   try{reminderResult=currentPaymentReminders(currentDate);}
   catch(error){reminderError=['История обязательств слишком велика для расчёта напоминаний',
    'Слишком много экземпляров для расчёта напоминаний'].includes(error?.message)?error.message:
    'Не удалось рассчитать напоминания из сохранённых платежей.';}
   const reminderSettings=readReminderSettings(state.settings?.paymentReminders);
   const paymentMethods=Object.fromEntries(state.entries.filter(isActive)
    .map(entry=>[entry.id,entry.paymentMethods||[]]));
   screenRoot.render({view:'obligations',props:{rows,month:ui.month,monthTitle:monthLabel(ui.month),
    filter:ui.filter,expandedEntry:ui.expandedEntry,currentDate,
    expenseCents:totals.expenseCents,expensePaidCents:totals.expensePaidCents,rubles,formatDate,
    financeEnabled:financeReservesEnabled&&!guestMode&&emailSession.userId===activeUserId,
    verifiedActorUserId:emailSession.userId||null,reserveSection:ui.obligationsSection,
    reminderResult,reminderError,reminderSettings,paymentMethods,
    reminderScopeKey:guestMode?'guest-state-v2':'account-state-v2:'+activeUserId,
    onReminderSettingsChange:async next=>{
     await mutate(s=>{
      s.settings.paymentReminders={enabled:next.enabled,daysBefore:[...next.daysBefore]};
      audit(s,'reminder-settings','Изменены локальные настройки напоминаний');
     },'Настройки напоминаний сохранены');
    },
    focusReserveId:ui.focusReserveId,importSuggestions:ui.reserveSuggestions,
    onPaymentSourceChange:source=>{ui.paymentSource=source;syncStorageContext();syncAccountControls();},
    onReserveSectionChange:next=>{
     ui.obligationsSection=next;ui.paymentSource=next==='due'&&financeReservesEnabled&&!guestMode&&emailSession.userId===activeUserId?'server':'local';ui.focusReserveId=null;render();
    }}});
  }else if(ui.view==='loans'){
   const loans=state.loans.filter(isActive);
   if(!loans.find(loan=>loan.id===ui.selectedLoan))ui.selectedLoan=loans[0]?.id||null;
   const projected=loans.map(loan=>({loan,snapshot:loanLedger(loan,state.loanPayments)}));
   const summaries=projected.map(({loan,snapshot})=>({
    id:loan.id,title:loan.title,outstandingCents:snapshot.outstandingCents,
    monthlyCents:snapshot.monthlyCents,months:snapshot.months,
    paidPercent:Math.max(0,Math.min(100,Math.round((1-snapshot.outstandingCents/loan.openingCents)*100))),
   }));
   const current=projected.find(item=>item.loan.id===ui.selectedLoan);
   const summary=summaries.find(item=>item.id===ui.selectedLoan);
   const selected=current&&summary?{
    ...summary,apr:current.loan.apr,dueDay:current.loan.dueDay,
    projectedEnd:current.snapshot.projectedEnd,
    scheduleCount:current.loan.schedule?.length||0,
    scheduleSource:current.loan.scheduleSource||'CSV',
    schedule:current.loan.schedule?.slice(0,4)||[],
    bankSchedule:current.loan.schedule||[],
    legacySnapshot:{
     openingCents:current.loan.openingCents,paymentCents:current.loan.paymentCents,
     termMonths:current.loan.termMonths,dueDay:current.loan.dueDay,
     asOfDate:current.loan.asOfDate,
    },
    stateRevision:state.revision,
    history:state.loanPayments.filter(payment=>payment.loanId===current.loan.id)
     .sort((a,b)=>b.date.localeCompare(a.date)||b.createdAt.localeCompare(a.createdAt)),
   }:null;
   screenRoot.render({view:'loans',props:{loans:summaries,selected,currentDate:today(),rubles,formatDate}});
  }else{
   const archived=[
    ...state.entries.filter(x=>x.deletedAt).map(item=>({id:item.id,title:item.title,entity:'entry'})),
    ...state.loans.filter(x=>x.deletedAt).map(item=>({id:item.id,title:item.title,entity:'loan'})),
   ];
   const audit=state.audit.slice(-8).reverse().map((item,index)=>({
    id:item.id||item.date+'-'+index,description:item.description,date:item.date.slice(0,10),
   }));
   screenRoot.render({view:'settings',props:{displayScope:displayScope(),
    currentDate:today(),categories:state.categories,archived,audit,storageMessage:storageStatusMessage,
    formatDate,showFinanceAccounts:financeAccountsEnabled&&!guestMode&&Boolean(activeUserId)&&emailSession.userId===activeUserId,
    showFinanceImport:canTransferLocalFinance(),showAccountLink:!accountOnlyMode&&canLinkAccount(),accountLinked:usingAccountBudget(),accountLinkReady:accountOnlyMode?canLinkAccount():linkedAccountReady(),
    accountOnly:accountOnlyMode,showAccountExcelImport:canImportExcelToAccount(),legacyTransition:hasLegacyTransition()?legacyTransition:undefined,legacyInspectionFailed,
    legacyQueueIdentity:accountOnlyMode&&canLinkAccount()?{actor:activeUserId,profileId:accountResetStatus.profileId,onBusyChange:value=>{if(value&&(busy||cloudImportBusy||legacyReviewBusy||backgroundSyncRoot?.hasPending?.()))return false;legacyReviewBusy=value;return true;}}:undefined,
    showBankStatementImport:guestMode||(bankImportEnabled&&Boolean(activeUserId)&&emailSession.userId===activeUserId),
    showLoansShortcut:financeBudgetsEnabled||financeCashflowEnabled,
    showAnalyticsShortcut:financeAnalyticsEnabled&&(guestMode||financeSyncEnabled&&Boolean(activeUserId)&&emailSession.userId===activeUserId),
    showCashflowShortcuts:financeCashflowEnabled&&(guestMode||financeSyncEnabled&&Boolean(activeUserId)&&emailSession.userId===activeUserId),
    showBudgetShortcut:financeBudgetsEnabled&&(guestMode||Boolean(activeUserId)&&emailSession.userId===activeUserId),
    onAccountReset:financeAccountsEnabled&&!guestMode&&accountResetStatus?.canReset&&emailSession.userId===activeUserId?requestAccountReset:undefined,
   }});
  }
 }else{
  if(screenRoot){screenRoot.unmount();screenRoot=null;}
  main.textContent='Неизвестный раздел';
 }
 syncAccountControls();
}
function syncAccountControls(){
 if(!state)return;
 const signedIn=Boolean(emailSession.userId);
 if(!navRoots)navRoots=createAppShellRoots($('.sidebar-nav'),$('.bottom-nav'),$('.toolbar'));
 navRoots.render(!accountOnlyMode&&(ui.view==='accounts-connected'||ui.view==='bank-import')?'settings':ui.view,{
  title:titles[ui.view],theme:document.body.dataset.theme==='dark'?'dark':'light',
  signedIn,busy:Boolean(emailSession.busy),
  spaceName:selectedFamily()?.name??(familyUnavailable?'Выберите бюджет':undefined),
  familyActor:accountOnlyMode&&emailSession.financeFamilySpacesEnabled&&!guestMode&&signedIn?activeUserId:undefined,onSpaceSelect:changeFinancialSpace,onSpaceUnavailable:suspendFamilySpace,
  serverAccounts:lastStorageContext===true,
  localSnapshot:!accountOnlyMode&&lastSyncContext,
  budgetsEnabled:financeBudgetsEnabled&&(guestMode||Boolean(activeUserId)&&emailSession.userId===activeUserId),
  goalsEnabled:financeGoalsEnabled&&(guestMode||financeSyncEnabled&&Boolean(activeUserId)&&emailSession.userId===activeUserId),
  analyticsEnabled:financeAnalyticsEnabled&&(guestMode||financeSyncEnabled&&Boolean(activeUserId)&&emailSession.userId===activeUserId),
  cashflowEnabled:financeCashflowEnabled&&(guestMode||financeSyncEnabled&&Boolean(activeUserId)&&emailSession.userId===activeUserId),
  quickIdentity:accountOnlyMode&&activeUserId&&canLinkAccount()&&financeBudgetsEnabled&&accountResetStatus?.profileId?{actor:activeUserId,profile:captureFinanceSpace()?.profileId??accountResetStatus.profileId}:undefined,
  addEnabled:canOpenGlobalAdd(),
  addContextKey:activeUserId+':'+(captureFinanceSpace()?.profileId??'personal'),
  onAddIntent:accountOnlyMode?openGlobalAdd:undefined,
  accountNavigation:accountOnlyMode?{
   journal:ui.addIntent?.kind==='journal',
   accountsEnabled:financeAccountsEnabled&&signedIn,
   bankImportEnabled:bankImportEnabled&&signedIn&&selectedFamily()?.writable!==false,
   excelImportEnabled:canImportExcelToAccount(),
   reservesEnabled:financeReservesEnabled&&signedIn,
   budgetsEnabled:financeBudgetsEnabled&&signedIn,
   goalsEnabled:financeGoalsEnabled&&financeSyncEnabled&&signedIn,
   analyticsEnabled:financeAnalyticsEnabled&&financeSyncEnabled&&signedIn,
   cashflowEnabled:financeCashflowEnabled&&financeSyncEnabled&&signedIn,
  }:undefined,
  hideGlobalAdd:ui.view==='budgets'||ui.view==='goals'||ui.view==='cashflow'||ui.view==='analytics',
 });
}
function resetNoticeKey(actor){return 'fh-account-reset-notice-v1:'+actor;}
function reloadAfterObservedReset(actor){
 forgetOfflineActor(actor);
 revokeDisplayedLedger();
 window.location.reload();
}
async function refreshAccountResetBoundary(actor){
 // A server-confirmed reset is a data boundary, not a feature of the accounts screen.
 if(!emailSession.financeResetEnabled){
  if(accountResetStatus?.generation>0){
   revokeDisplayedLedger();
   onErrorNoStorage(Error('Сервер не подтвердил ранее сброшенный аккаунт. Обновите страницу.'));
   return false;
  }
  if(accountResetStatus){accountResetStatus=null;if(state&&ui.view==='settings')render();}
  return true;
 }
 let status;
 try{status=await readAccountResetStatus(actor);}
 catch(error){
  if([401,403].includes(error?.status)){
   forgetOfflineActor(actor);revokeDisplayedLedger();window.location.replace('./account.html');
  }
  return false;
 }
 if(emailSession.userId!==actor||activeUserId!==actor)return false;
 const previous=accountResetStatus;
 if(previous?.generation>status.generation){
  revokeDisplayedLedger();onErrorNoStorage(Error('Сервер вернул устаревшее поколение аккаунта.'));return false;
 }
 if(status.generation>0&&(!previous||status.generation!==previous.generation||status.profileId!==previous.profileId)){
  reloadAfterObservedReset(actor);return false;
 }
 accountResetStatus=status;
 if(state&&ui.view==='settings'&&previous?.canReset!==status.canReset)render();
 return true;
}
async function requestAccountReset(){
 if(busy||legacyReviewBusy||accountResetInProgress||guestMode||!state||!activeUserId||backgroundSyncRoot?.hasPending?.()||
    emailSession.userId!==activeUserId||!accountResetStatus?.canReset)return;
 const actor=activeUserId,scopeGuard=accountOnlyMode?()=>{if(actor!==activeUserId||emailSession.userId!==actor)throw Error('Аккаунт изменился');}:captureStateScope(),originalRevision=state.revision;
 let serverConfirmed=false;
 accountResetInProgress=true;busy=true;
 const main=$('#main');main.inert=true;
 if(backgroundSyncRoot){backgroundSyncRoot.unmount();backgroundSyncRoot=null;}
 if(backgroundSyncHost){backgroundSyncHost.remove();backgroundSyncHost=null;}
 offlineSyncView=false;
 try{
  if(sessionValidation&&!await sessionValidation)return;
  if(!state||activeUserId!==actor||!await emailSession.refresh()||
     emailSession.userId!==actor||!emailSession.financeResetEnabled)
   throw Error('Аккаунт не подтверждён');
  const preview=await prepareAccountReset(actor);
  if(!accountResetStatus||preview.generation!==accountResetStatus.generation||
     preview.profileId!==accountResetStatus.profileId){
   reloadAfterObservedReset(actor);return;
  }
  const confirmed=await requireConfirm('Сбросить данные аккаунта?',
   accountOnlyMode?'Будут удалены все финансовые данные текущего аккаунта, в том числе счета, обязательства, операции, кредиты, бюджеты и цели. Прежние данные этого аккаунта на устройстве также будут удалены. Email, пароль и способы входа сохранятся. Серверные резервные копии хранятся по действующей политике: три последних независимо от возраста, остальные до 30 дней. Сброс нельзя отменить.':'Будут удалены счета, операции, доходы и расходы, кредиты, обязательства, резервы, бюджеты, цели, архив, история и импорты текущего аккаунта. Локальные данные и очередь синхронизации тоже очистятся. Email, пароль и способы входа сохранятся. Скачайте нужную локальную копию заранее; она не содержит серверные записи. Старые серверные резервные копии хранятся по действующей политике: три последних независимо от возраста, остальные до 30 дней. Сброс нельзя отменить.',
   'СБРОСИТЬ');
  if(!confirmed)return;
  scopeGuard();
  if(!state||activeUserId!==actor||emailSession.userId!==actor||
     (!accountOnlyMode&&(await readState()).revision!==originalRevision))
   throw Error('Локальные данные изменились. Подготовьте новое подтверждение.');
  scopeGuard();
  const outcome=await executeAccountReset(actor,preview,uuid());
  serverConfirmed=true;
  // Broadcast only invalidates a view; recipients independently verify the
  // authenticated server generation before changing any persistent records.
  try{authBroadcast?.postMessage({type:'account-reset',userId:actor});}catch{}
  forgetOfflineActor(actor);
  revokeDisplayedLedger();
  if(accountOnlyMode){
   const cleanup=new AbortController();
   const prepared=await prepareAccountOnlyRetirement(actor,outcome.status,cleanup.signal);
   await retireAccountOnlyData(actor,outcome.status,prepared,true,cleanup.signal);
  }else await reconcileLocalAccountReset(actor,outcome.status);
  try{sessionStorage.setItem(resetNoticeKey(actor),outcome.emptyVerified?'verified':'snapshot-unverified');}catch{}
  window.location.reload();
 }catch(error){
  if(serverConfirmed||error?.code==='RESET_UNCONFIRMED'){
   if(state)revokeDisplayedLedger();
   onErrorNoStorage(Error(serverConfirmed?
    'Сервер подтвердил сброс. Локальная очистка не завершена. Обновите страницу для безопасного продолжения.':
    'Результат сброса неизвестен. Обновите страницу для проверки; запрос не будет автоматически повторён.'));
  }else if(state)fail(error);
 }finally{main.inert=false;accountResetInProgress=false;busy=false;}
}
async function refreshEmailSession(){
 if(guestMode||!activeUserId||emailSession.busy)return true;
 if(accountResetInProgress)return false;
 if(emailSession.userId!==activeUserId){
  forgetOfflineActor(activeUserId);
  revokeDisplayedLedger();
  window.location.replace('./account.html');
  return false;
 }
 // A known offline transition cannot establish whether the session was
 // revoked. Keep the already-open view, but do not authorize new online work.
 if(globalThis.navigator?.onLine===false)return false;
 // Focus, visibility and Settings can request validation together. A single
 // in-flight check avoids a stale response falsely signing out a valid session.
 if(sessionValidation)return sessionValidation;
 const pending=(async()=>{
  const previousFamily=emailSession.financeFamilySpacesEnabled;
  const previousOwnerImport=emailSession.financeOwnerImportEnabled,previousLegacyImport=emailSession.financeLegacyImportEnabled,previousPlannerLink=emailSession.financePlannerLinkEnabled;
  const verified=await emailSession.refresh();
  if(!verified||emailSession.userId!==activeUserId){
   // The connection may have dropped while the request was in flight. An
   // actual HTTP rejection still revokes immediately, even during a drop.
   if(!verified&&emailSession.userId===activeUserId&&['network','unavailable'].includes(emailSession.lastRefreshFailure))return false;
   forgetOfflineActor(activeUserId);
   revokeDisplayedLedger();
   window.location.replace('./account.html');
   return false;
  }
  if(!await refreshAccountResetBoundary(activeUserId)||!await refreshAccountLinkBoundary())return false;
  if(previousFamily&&!emailSession.financeFamilySpacesEnabled&&selectedFamily()){suspendFamilySpace();return false;}
  if((previousOwnerImport!==emailSession.financeOwnerImportEnabled||previousLegacyImport!==emailSession.financeLegacyImportEnabled||previousPlannerLink!==emailSession.financePlannerLinkEnabled)&&state)render();
  syncAccountControls();
  return true;
 })();
 sessionValidation=pending;
 try{return await pending;}
 finally{if(sessionValidation===pending)sessionValidation=null;}
}
async function logoutEmailAccount(){
 if(guestMode){
  if(busy||!state)return;
  // Leaving the guest ledger must never delete its IndexedDB records or
  // revoke an unrelated server session.
  revokeDisplayedLedger();
  try{sessionStorage.removeItem(GUEST_MODE_KEY);}catch{}
  window.location.replace('./account.html');
  return;
 }
 if(busy||!emailSession.userId||emailSession.busy)return;
 if(accountOnlyMode&&backgroundSyncRoot?.hasPending?.()&&!await requireConfirm('Выйти из аккаунта?','Результат операции не подтверждён. Перед новой попыткой проверьте бюджет аккаунта.'))return;
 const pending=emailSession.logout();
 syncAccountControls();
 try{
  if(await pending){
   // Revoke access to the displayed account before leaving the page.
   forgetOfflineActor(activeUserId);
   revokeDisplayedLedger();
   try{sessionStorage.removeItem(GUEST_MODE_KEY);}catch{}
   try{authBroadcast?.postMessage({type:'logout',userId:activeUserId});}catch{}
   window.location.replace('./account.html');
  }
 }catch(error){
  toast(error instanceof Error?error.message:'Не удалось выйти из аккаунта. Повторите попытку.','error');
 }finally{
  syncAccountControls();
 }
}
function pageHead(title,subtitle,actions=''){return `<header class="page-header"><div><div class="eyebrow">${formatDate(today())} · Личные финансы</div><h1>${title}</h1><p class="subtitle">${subtitle}</p></div><div class="header-tools">${actions}</div></header>`;}
const action=(type,label,kind='button-primary',props='')=>`<button class="${kind}" data-action="${type}" ${props}>${label}</button>`;
function openDialog(sel){
 const dlg=$(sel);if(!dlg||dlg.open)return;
 const focused=document.activeElement;
 const opener=focused instanceof HTMLElement&&focused!==document.body?focused:lastDialogActivator;
 if(opener instanceof HTMLElement)dlg.addEventListener('close',()=>{
  if(opener.isConnected&&!document.querySelector('dialog[open]'))opener.focus({preventScroll:true});
 },{once:true});
 dlg.showModal();
}
function formValue(form,name){return form.elements.namedItem(name).value;}
function fillSelect(el,items,selected){el.innerHTML=items.map(x=>`<option value="${escapeHtml(x.id)}" ${x.id===selected?'selected':''}>${escapeHtml(x.title)}</option>`).join('');}

const paymentTypeNames={
 payment_url:'Ссылка',qr_image:'QR-код',sbp_link:'СБП',requisites:'Реквизиты',instructions:'Инструкция'
};
function syncEntryPaymentAccess(){
 const form=$('#entry-form'),id=formValue(form,'id');
 const entry=state.entries.find(e=>e.id===id&&!e.deletedAt);
 $('#entry-methods-access').hidden=!(entry&&formValue(form,'kind')==='expense'&&
   ['monthly','yearly'].includes(formValue(form,'recurrence')));
 $('#entry-method-count').textContent=String(entry?.paymentMethods?.length||0);
}
function updateMethodType(){
 const type=formValue($('#payment-method-form'),'type'),isQr=type==='qr_image';
 $('#payment-method-text-field').hidden=isQr;
 $('#payment-method-qr-field').hidden=!isQr;
 const f=$('#payment-method-form');f.elements.value.required=!isQr;
 $('#payment-method-value-label').textContent=type==='requisites'?'Реквизиты и назначение':type==='instructions'?'Порядок оплаты':'Адрес HTTPS';
 f.elements.value.placeholder=type==='sbp_link'?'https://qr.nspk.ru/...':type==='requisites'?'Банк, номер счёта, получатель, назначение':type==='instructions'?'Как оплатить этот расход':'https://example.com/pay';
}
function resetPaymentMethodForm(){
 const form=$('#payment-method-form');form.reset();form.elements.methodId.value='';
 $('#payment-method-save-title').textContent='Новый способ оплаты';updateMethodType();
}
function currentPaymentEntry(){
 const id=$('#payment-method-form').dataset.entryId;
 const entry=state?.entries.find(e=>e.id===id&&!e.deletedAt);
 if(!entry||entry.kind!=='expense'||!['monthly','yearly'].includes(entry.recurrence))
  throw Error('Регулярный расход недоступен');
 return entry;
}
function renderPaymentMethods(){
 const entry=currentPaymentEntry(),list=$('#payment-methods-list');list.replaceChildren();
 const methods=entry.paymentMethods||[];
 if(!methods.length){
  const empty=document.createElement('p');empty.className='form-note';
  empty.textContent='Способы оплаты пока не добавлены.';list.append(empty);
 }
 for(const method of methods){
  const row=document.createElement('div');row.className='archive-row';
  row.style.alignItems='start';row.style.gap='10px';
  const info=document.createElement('div');info.style.minWidth='0';
  const name=document.createElement('strong');name.textContent=method.label;info.append(name);
  const type=document.createElement('p');type.className='small-hint';
  type.textContent=paymentTypeNames[method.type]+(method.primary?' · Основной':'');
  info.append(type);
  if(method.type==='qr_image'){
   if(validQrData(method.imageData)){
    const img=document.createElement('img');img.src=method.imageData;img.alt='Сохранённый QR-код';
    img.style.cssText='display:block;max-width:160px;max-height:160px;object-fit:contain';
    img.onerror=()=>{img.remove();const err=document.createElement('p');err.textContent='Изображение повреждено. Замените файл.';info.append(err);};
    info.append(img);
   }else{
    const missing=document.createElement('p');missing.textContent='Изображение отсутствует или повреждено. Измените способ оплаты.';info.append(missing);
   }
  }else if(method.type==='payment_url'||method.type==='sbp_link'){
   try{
    const link=safePaymentUrl(method.value),anchor=document.createElement('a');
    anchor.href=link.href;anchor.target='_blank';anchor.rel='noopener noreferrer';anchor.referrerPolicy='no-referrer';
    anchor.textContent='Открыть: '+link.hostname;info.append(anchor);
    if(method.type==='sbp_link'){
     const hint=document.createElement('p');hint.className='small-hint';
     hint.textContent='Если ссылка СБП не поддерживается устройством, воспользуйтесь QR или реквизитами.';
     info.append(hint);
    }
   }catch{
    const invalid=document.createElement('p');invalid.textContent='Небезопасная или неподдерживаемая ссылка. Исправьте её.';info.append(invalid);
   }
  }else{
   const value=document.createElement('p');value.style.cssText='white-space:pre-wrap;overflow-wrap:anywhere';
   value.textContent=method.value;info.append(value);
  }
  const actions=document.createElement('div');actions.style.cssText='display:flex;gap:6px;flex-wrap:wrap';
  function addButton(label,action){
   const button=document.createElement('button');button.type='button';button.className='button-text';
   button.textContent=label;button.dataset.action=action;button.dataset.id=method.id;
   actions.append(button);
  }
  if(!method.primary)addButton('Основным','primary-payment-method');
  addButton('Изменить','edit-payment-method');addButton('Удалить','delete-payment-method');
  row.append(info,actions);list.append(row);
 }
}
function openPaymentMethods(){
 const entry=state.entries.find(e=>e.id===formValue($('#entry-form'),'id')&&!e.deletedAt);
 if(!entry||entry.kind!=='expense'||!['monthly','yearly'].includes(entry.recurrence))
  throw Error('Сначала сохраните регулярный расход');
 const form=$('#payment-method-form');form.dataset.entryId=entry.id;
 resetPaymentMethodForm();stampFormRevision(form);
 $('#payment-methods-heading').textContent='Способы оплаты: '+entry.title;
 renderPaymentMethods();openDialog('#payment-methods-dialog');
}
function editPaymentMethod(id){
 const method=currentPaymentEntry().paymentMethods?.find(x=>x.id===id);
 if(!method)throw Error('Способ оплаты не найден');
 const form=$('#payment-method-form');form.reset();
 form.elements.methodId.value=method.id;form.elements.type.value=method.type;
 form.elements.label.value=method.label;form.elements.value.value=method.value||'';
 form.elements.primary.checked=method.primary;
 $('#payment-method-save-title').textContent='Изменить способ оплаты';updateMethodType();
}
async function localQrImage(file){
 if(!file||!['image/png','image/jpeg','image/webp'].includes(file.type)||
    file.size===0||file.size>MAX_QR_BYTES)
  throw Error('Используйте PNG, JPEG или WebP размером до 192 КБ');
 const data=await new Promise((resolve,reject)=>{
  const reader=new FileReader();
  reader.onload=()=>resolve(reader.result);
  reader.onerror=()=>reject(Error('Не удалось прочитать QR-изображение'));
  reader.readAsDataURL(file);
 });
 if(!validQrData(data))throw Error('Содержимое QR-файла не соответствует его формату');
 await new Promise((resolve,reject)=>{
  const img=new Image();
  img.onload=()=>{
   if(!img.naturalWidth||!img.naturalHeight||img.naturalWidth>4096||img.naturalHeight>4096)
    reject(Error('Недопустимые размеры QR-изображения'));
   else resolve();
  };
  img.onerror=()=>reject(Error('QR-изображение повреждено'));
  img.src=data;
 });
 return data;
}
async function savePaymentMethodForm(form){
 const entry=currentPaymentEntry(),id=formValue(form,'methodId'),type=formValue(form,'type');
 const original=entry.paymentMethods?.find(m=>m.id===id);
 const input={id,type,label:formValue(form,'label'),primary:form.elements.primary.checked};
 if(type==='qr_image'){
  const file=form.elements.qrFile.files?.[0];
  input.imageData=file?await localQrImage(file):original?.type==='qr_image'?original.imageData:undefined;
 }else input.value=formValue(form,'value');
 if(!form.isConnected)throw Error('Сеанс редактирования завершён');
 await mutate(s=>{
  upsertPaymentMethod(s,entry.id,input);
  audit(s,'payment-method-save','Сохранён способ оплаты для записи '+entry.id);
 },'Способ оплаты сохранён',revisionForForm(form));
 stampFormRevision(form);stampFormRevision($('#entry-form'));
 resetPaymentMethodForm();renderPaymentMethods();syncEntryPaymentAccess();
}

function openEntry(id=null,kind='expense'){
 const form=$('#entry-form');form.reset();stampFormRevision(form);const record=state.entries.find(x=>x.id===id);$('#entry-heading').textContent=record?'Изменить запись':'Добавить запись';
 form.elements.id.value=id||'';form.elements.title.value=record?.title||'';form.elements.kind.value=record?.kind||kind;form.elements.amount.value=record?numberInput(record.amountCents):'';
 form.elements.date.value=record?.date||today();form.elements.recurrence.value=record?.recurrence||'monthly';
 fillSelect($('#entry-category'),state.categories.map(x=>({id:x,title:x})),record?.category||'Другое');syncEntryPaymentAccess();openDialog('#entry-dialog');
}
function openLoan(id=null){
 const form=$('#loan-form');form.reset();stampFormRevision(form);const record=state.loans.find(x=>x.id===id);$('#loan-heading').textContent=record?'Изменить кредит':'Добавить кредит';
 form.elements.id.value=id||'';form.elements.title.value=record?.title||'';form.elements.opening.value=record?numberInput(record.openingCents):'';
 form.elements.apr.value=record?String(record.apr).replace('.',','):'';form.elements.payment.value=record?numberInput(record.paymentCents):'';
 form.elements.term.value=record?.termMonths??'';form.elements.asOfDate.value=record?.asOfDate||today();form.elements.dueDay.value=record?.dueDay??15;openDialog('#loan-dialog');
}
function openPayment(id=null,paymentId=null){
 const loans=state.loans.filter(isActive);if(!loans.length){toast('Сначала добавьте кредит','error');return;}
 const form=$('#payment-form');form.reset();stampFormRevision(form);fillSelect($('#payment-loan'),loans.map(x=>({id:x.id,title:x.title})),id||ui.selectedLoan||loans[0].id);
 const payment=state.loanPayments.find(p=>p.id===paymentId&&!p.voidedAt);const loan=loans.find(x=>x.id===formValue(form,'loanId'));
 form.elements.paymentId.value=paymentId||'';form.elements.amount.value=payment?numberInput(payment.amountCents):(loan?numberInput(loanLedger(loan,state.loanPayments).monthlyCents):'');
 form.elements.date.value=payment?.date||today();form.querySelector(`[name="strategy"][value="${payment?.strategy||'term'}"]`).checked=true;$('#payment-heading').textContent=payment?'Изменить платёж':'Внести платёж';
 openDialog('#payment-dialog');updatePaymentPreview();
}
function updatePaymentPreview(){
 const form=$('#payment-form'),panel=$('#payment-preview'),loan=state.loans.find(l=>l.id===formValue(form,'loanId'));
 if(!loan){panel.textContent='Выберите кредит';return;}
 try{
  const amount=cents(formValue(form,'amount'));const date=formValue(form,'date');const strategy=form.querySelector('[name="strategy"]:checked')?.value||'term';
  const paymentId=formValue(form,'paymentId');const activePayments=state.loanPayments.map(p=>p.id===paymentId?{...p,voidedAt:'PREVIEW'}:p);const p=previewLoanPayment(loan,activePayments,amount,date,strategy);
  panel.innerHTML=`<div class="eyebrow">Предварительный пересчёт</div><div class="forecast-row"><span>Из платежа на основной долг</span><strong>${rubles(p.principalPaidCents)}</strong></div><div class="forecast-row"><span>На проценты (модель)</span><strong>${rubles(p.interestPaidCents)}</strong></div><div class="forecast-row"><span>Остаток после платежа</span><strong>${rubles(p.outstandingCents)}</strong></div><div class="forecast-row"><span>${strategy==='term'?'Прогноз срока':'Новый платёж'}</span><strong>${strategy==='term'?(p.months===null?'Не рассчитывается':`${p.months} мес.`):rubles(p.monthlyCents)}</strong></div>${p.canApply?'':'<p class="neg" style="margin:6px 0 0">Сумма превышает долг и проценты в упрощённой модели</p>'}`;
  form.querySelector('button[type=submit]').disabled=!p.canApply;
 }catch(error){panel.textContent=error.message;form.querySelector('button[type=submit]').disabled=true;}
}
function openSettlement(entryId,occurrence=ui.month,paymentId=null){
 const entry=state.entries.find(e=>e.id===entryId);if(!entry)return;
 const form=$('#settlement-form');form.reset();stampFormRevision(form);const existing=state.settlements.find(p=>p.id===paymentId);
 form.elements.entryId.value=entryId;form.elements.occurrence.value=existing?.occurrence||occurrence;
 const paid=state.settlements.filter(s=>s.entryId===entryId&&s.occurrence===occurrence&&!s.voidedAt).reduce((a,b)=>a+b.amountCents,0);
 form.elements.amount.value=existing?numberInput(existing.amountCents):numberInput(Math.max(0,entry.amountCents-paid));
 form.elements.date.value=existing?.date||today();
 form.dataset.paymentId=paymentId||'';
 $('#settlement-heading').textContent=existing?'Изменить фактическую сумму':'Отметить фактическую сумму';
 $('#settlement-description').textContent=`${entry.title}. План: ${rubles(entry.amountCents)}. Уже внесено: ${rubles(paid)}. Осталось: ${rubles(Math.max(0,entry.amountCents-paid))}. Можно внести часть суммы.`;
 openDialog('#settlement-dialog');
}
function requireConfirm(title,text,phrase){
 if(!confirmationController){
  const dialog=$('#confirmation-dialog');
  if(!dialog)throw Error('Диалог подтверждения недоступен');
  confirmationController=createConfirmationDialogController(dialog);
 }
 return confirmationController.confirm(title,text,phrase);
}
async function handleAction(button){
 const type=button.dataset.action,id=button.dataset.id;
 if(type==='account-logout'){await logoutEmailAccount();return;}
 if(type==='reload-account'){window.location.reload();return;}
 if(type==='retire-account-local'){await retireLegacyTransition();return;}
 if(type==='inspect-account-local'){await inspectLegacyTransition();render();return;}
 if(type==='direct-account-import'){await startDirectAccountImport();return;}
 if(type==='review-account-local-preferences'){await reviewLegacyPreferences();return;}
 if(type==='review-account-local-payment'){await reviewLegacyPayment();return;}
 if(accountOnlyMode&&!['new-entry','new-loan','pay','settle','edit-entry','edit-loan','open-server-loans','open-server-payments','overview-day','select-day','prev-month','next-month','filter','theme','install','cancel-cloud-import','prepare-cloud-merge','confirm-cloud-import','setup-loan','setup-income','setup-expense','map-excel','excel-import','cancel-excel-import','confirm-excel-import'].includes(type))return;
 if(type==='connect-account-sync'){await connectAccountSync();return;}
 if(type==='link-after-cloud-import'){$('#cloud-import-dialog').close();await connectAccountSync();return;}
 if(usingAccountBudget()&&['new-entry','new-loan','pay','settle','edit-entry','edit-loan','open-server-loans'].includes(type)){
  navigation(['new-loan','pay','edit-loan','open-server-loans'].includes(type)?'loans':'obligations');return;
 }
 if(type==='new-entry'){openEntry(null,button.dataset.kind||'expense');return;}
 if(type==='copy-payment-requisites'){
  const entry=state.entries.find(row=>row.id===id&&isActive(row));
  const method=entry?.paymentMethods?.find(row=>row.id===button.dataset.methodId);
  if(!method||method.type!=='requisites'||typeof method.value!=='string')
   throw Error('Реквизиты недоступны');
  if(!navigator.clipboard?.writeText)throw Error('Буфер обмена недоступен в этом браузере');
  await navigator.clipboard.writeText(method.value);
  toast('Реквизиты скопированы, оплата ещё не подтверждена');
  return;
 }
 if(type==='new-loan'){openLoan();return;}
 if(type==='edit-entry'){openEntry(id);return;}
 if(type==='open-payment-methods'){openPaymentMethods();return;}
 if(type==='close-payment-methods'){$('#payment-methods-dialog').close();return;}
 if(type==='reset-payment-method'){resetPaymentMethodForm();return;}
 if(type==='edit-payment-method'){editPaymentMethod(id);return;}
 if(type==='primary-payment-method'){
  const form=$('#payment-method-form'),entry=currentPaymentEntry();
  await mutate(s=>{
   choosePrimaryPaymentMethod(s,entry.id,id);
   audit(s,'payment-method-primary','Изменён основной способ для записи '+entry.id);
  },'Основной способ изменён',revisionForForm(form));
  stampFormRevision(form);stampFormRevision($('#entry-form'));
  renderPaymentMethods();syncEntryPaymentAccess();return;
 }
 if(type==='delete-payment-method'){
  const form=$('#payment-method-form'),entry=currentPaymentEntry(),revision=revisionForForm(form);
  if(!await requireConfirm('Удалить способ оплаты?','Будет удалён только способ оплаты. Расход, график и фактические платежи сохранятся.'))return;
  await mutate(s=>{
   deletePaymentMethod(s,entry.id,id);
   audit(s,'payment-method-delete','Удалён способ оплаты для записи '+entry.id);
  },'Способ оплаты удалён',revision);
  stampFormRevision(form);stampFormRevision($('#entry-form'));
  resetPaymentMethodForm();renderPaymentMethods();syncEntryPaymentAccess();return;
 }
 if(type==='edit-loan'){openLoan(id);return;}
 if(type==='pay'){openPayment(id);return;}
 if(type==='edit-payment'){const p=state.loanPayments.find(x=>x.id===id&&!x.voidedAt);if(p)openPayment(p.loanId,id);return;}
 if(type==='open-server-payments'){if(financeReservesEnabled&&!guestMode&&emailSession.userId===activeUserId){ui.obligationsSection='due';ui.paymentSource='server';navigation('obligations');}return;}
 if(type==='settle'){openSettlement(id,button.dataset.month||ui.month);return;}
 if(type==='edit-settlement'){const p=state.settlements.find(x=>x.id===id&&!x.voidedAt);if(p)openSettlement(p.entryId,p.occurrence,id);return;}
 if(type==='expand-entry'){ui.expandedEntry=ui.expandedEntry===id?null:id;render();return;}
 if(type==='select-loan'){ui.selectedLoan=id;render();return;}
 if(type==='overview-day'){const date=button.dataset.date;if(ui.view==='overview'&&/^\d{4}-\d{2}-\d{2}$/.test(date)){ui.month=date.slice(0,7);ui.selectedDate=date;navigation('calendar');}return;}
 if(type==='select-day'){ui.selectedDate=button.dataset.date;render();document.querySelector('.cal-day.selected')?.focus({preventScroll:true});return;}
 if(type==='prev-month'||type==='next-month'){ui.month=shiftMonth(ui.month,type==='prev-month'?-1:1);ui.selectedDate=dayInMonth(ui.month,Math.min(Number(ui.selectedDate.slice(-2))||1,28));render();return;}
 if(type==='filter'){ui.filter=button.dataset.filter;render();return;}
 if(type==='theme'){themeSet(button.dataset.theme);render();return;}
 if(type==='persist'){const ok=await askPersistentStorage();toast(ok?'Браузер подтвердил постоянное хранение':'Браузер не предоставил постоянное хранение. Экспортируйте копии.',ok?'success':'error');renderStorageStatus();return;}
 if(type==='backup'){passwordMode='export';$('#password-heading').textContent='Создать резервную копию';$('#password-form').reset();openDialog('#password-dialog');return;}
 if(type==='verify-backup'){$('#backup-verify-status').textContent='';$('#verify-backup-file').value='';$('#verify-backup-file').click();return;}
 if(type==='restore'){$('#restore-file').value='';$('#restore-file').click();return;}
 if(type==='cloud-import'||type==='cloud-import-guest'){
  if(!canTransferLocalFinance())throw Error('Перенос доступен только своему FH-аккаунту');
  if(cloudImportBusy||busy)throw Error('Дождитесь завершения текущей проверки');
  cloudImportSourceKind=type==='cloud-import-guest'?'guest':'account';
  pendingCloudImport=null;cloudImportFile=null;
  $('#cloud-import-file').value='';$('#cloud-import-file').click();return;
 }
 if(type==='cancel-cloud-import'){
  cloudImportController?.abort();pendingCloudImport=null;cloudImportFile=null;
  $('#cloud-import-final-consent').checked=false;
  $('#cloud-import-guest-consent').checked=false;$('#cloud-import-guest-row').hidden=true;
  $('#cloud-import-preserve-zero-account').checked=false;
  $('#cloud-import-preserve-row').hidden=true;
  $('#cloud-import-dialog').close();return;
 }
 if(type==='prepare-cloud-merge'){await prepareCloudMergeReview();return;}
 if(type==='confirm-cloud-import'){await confirmCloudImport();return;}
 if(['setup-loan','setup-income','setup-expense'].includes(type)){
  openGlobalAdd(type==='setup-loan'?'loan':type==='setup-income'?'recurring':'monthly-expense');return;
 }
 if(type==='map-excel'){
  if(!canImportExcelToAccount()||busy)return;
  if(ui.view!=='settings')navigation('settings');
  if(ui.view!=='settings')return;
  const signal=accountOnlyAbort.signal,profile=selectedFamily()?.profileId??accountResetStatus.profileId;
  const valid=()=>!signal.aborted&&canImportExcelToAccount()&&ui.view==='settings'&&profile===(selectedFamily()?.profileId??accountResetStatus.profileId);
  const picker=document.createElement('input');picker.type='file';picker.accept='.xlsx';
  picker.onchange=async()=>{
   try{
    const file=picker.files[0];if(!file||!valid())return;
    if(file.size>4000000||!/[.]xlsx$/i.test(file.name))throw Error('Выберите XLSX до 4 МБ');
    await choosePlan(file,signal,selectedFamily()?.name??'Личный бюджет',async plan=>{
     if(!valid())return;
     try{await previewExcelImport(file,null,plan);}catch(e){if(valid())fail(e);}
    },[activeUserId,profile]);
   }catch(e){if(valid())fail(e);}
  };
  picker.click();return;
 }
 if(type==='excel-import'){
  if(busy||cloudImportBusy||legacyReviewBusy||backgroundSyncRoot?.hasPending?.()||
     (usingAccountBudget()&&!canImportExcelToAccount()))throw Error('Импорт Excel сейчас недоступен. Проверьте бюджет аккаунта.');
  $('#excel-file').value='';$('#excel-file').click();return;
 }
 if(type==='cancel-excel-import'){if(excelImportSubmitting)return;pendingExcelImport=null;$('#excel-import-dialog').close();return;}
 if(type==='confirm-excel-import'){
  if(!pendingExcelImport||busy)return;
  const data=pendingExcelImport;
  if(accountOnlyMode){
   if(data.review){
    const review=data.review,decisions=readExcelRowReview(review.parsed);
    applyExcelPaymentReview(applyExcelRowReview(review.parsed,decisions.rows),decisions.payments);
    await previewExcelImport(review.file,{...review,decisions});return;
   }
   await confirmAccountExcelImport(data);return;
  }
  await mutate(s=>{
   const diff=previewImportChanges(data.parsed,s);
   if(!diff.entries.length&&!diff.loans.length)throw Error('Все подходящие записи уже есть в бухгалтерии');
   for(const cat of diff.categories)if(!s.categories.includes(cat))s.categories.push(cat);
   for(const row of diff.entries){const {source,...value}=row;s.entries.push({...value,id:uuid()});}
   for(const row of diff.loans){const {source,...value}=row;s.loans.push({...value,id:uuid()});}
   audit(s,'excel-import','Добавлены записи из Excel: '+diff.entries.length+' платежей, '+diff.loans.length+' кредитов');
  },'Данные из Excel добавлены локально');
  ui.reserveSuggestions=data.reservePreviews.filter(preview=>preview.status==='suggestion');
  $('#excel-import-dialog').close();pendingExcelImport=null;ui.view='overview';render();
  if(ui.reserveSuggestions.length){
   toast('Импорт завершён. Найдены предложения по накоплениям ('+ui.reserveSuggestions.length+'). Откройте раздел «Накопления» для ручного подтверждения.');
  }
  return;
 }
 if(type==='install'){if(installPrompt){installPrompt.prompt();await installPrompt.userChoice;installPrompt=null;}else toast('iPhone: Safari → Поделиться → На экран «Домой». Mac: Safari → Добавить в Dock.');return;}
 if(type==='sample'){
  const originalRevision=state?.revision;
  const ok=await requireConfirm('Загрузить вымышленные данные?',hasData()?'Это заменит вашу текущую бухгалтерию демонстрационными записями. Сначала сохраните резервную копию.':'Будет создана отдельная вымышленная бухгалтерия, которую можно удалить.');
  if(!ok)return;const sample=createSampleState();audit(sample,'sample','Загружен вымышленный пример');await mutate(s=>{for(const key of Object.keys(s))delete s[key];Object.assign(s,sample);},'Демонстрационные данные загружены',originalRevision);ui.month='2026-11';ui.selectedDate='2026-11-15';render();return;
 }
 if(type==='clear'){
  const originalRevision=state?.revision;
  const connected=financeAccountsEnabled&&!guestMode&&Boolean(activeUserId)&&emailSession.userId===activeUserId;
  const ok=await requireConfirm(connected?'Удалить локальные записи?':'Удалить всю бухгалтерию?', 'Все локальные доходы, расходы, кредиты, фактические платежи и журнал будут очищены. Восстановить можно только из заранее созданной резервной копии.'+(connected?' Финансовые записи на сервере не изменятся.':''));
  if(!ok)return;const initial=emptyState();await mutate(s=>{for(const key of Object.keys(s))delete s[key];Object.assign(s,initial);},connected?'Локальные записи очищены':'Бухгалтерия очищена',originalRevision);return;
 }
 if(type==='archive-entry'||type==='archive-loan'){
  const originalRevision=state?.revision;
  const isLoan=type==='archive-loan',item=state[isLoan?'loans':'entries'].find(x=>x.id===id);if(!item)return;
  if(!await requireConfirm('Перенести в архив?',`Запись «${item.title}» исчезнет из активных расчётов. История оплат сохранится.`))return;
  await mutate(s=>{const target=s[isLoan?'loans':'entries'].find(x=>x.id===id);target.deletedAt=new Date().toISOString();audit(s,'archive',`Архив: ${target.title}`);},'Запись перенесена в архив',originalRevision);return;
 }
 if(type==='restore-item'){
  const key=button.dataset.entity==='loan'?'loans':'entries';await mutate(s=>{const item=s[key].find(x=>x.id===id);if(!item)return;delete item.deletedAt;if(key==='entries'&&item.category&&!s.categories.includes(item.category))s.categories.push(item.category);audit(s,'restore',`Восстановлено: ${item.title}`);},'Запись восстановлена');return;
 }
 if(type==='void-payment'||type==='void-settlement'){
  const originalRevision=state?.revision;
  const key=type==='void-payment'?'loanPayments':'settlements';const record=state[key].find(x=>x.id===id);if(!record||record.voidedAt)return;
  if(!await requireConfirm('Отменить фактическую оплату?',`Сумма ${rubles(record.amountCents)} перестанет участвовать в расчёте. Запись об отмене останется в истории.`))return;
  await mutate(s=>{s[key].find(x=>x.id===id).voidedAt=new Date().toISOString();audit(s,'void',`Отменена оплата ${rubles(record.amountCents)}`);},'Операция отменена, прогноз обновлён',originalRevision);return;
 }
 if(type==='edit-category'){
  const cat=button.dataset.category;
  if(!categoryDialogController)categoryDialogController=createCategoryDialogController($('#category-dialog'));
  categoryDialogController.render();
  const form=$('#rename-category-form');form.elements.old.value=cat;form.elements.newName.value=cat;
  openDialog('#category-dialog');return;
 }
 if(type==='clear-schedule'){if(!await requireConfirm('Удалить импортированный график?', 'Изменится только справочный график банка. Фактические платежи и параметры кредита сохранятся.'))return;await mutate(s=>{const l=s.loans.find(x=>x.id===id);l.schedule=[];delete l.scheduleSource;audit(s,'schedule-remove',`Удалён график кредита: ${l.title}`);},'График удалён');return;}
 if(type==='delete-category'){
  const cat=button.dataset.category;
  if(state.entries.some(x=>isActive(x)&&x.category===cat)){toast('Категория используется. Сначала измените её в записях.','error');return;}
  await mutate(s=>{s.categories=s.categories.filter(c=>c!==cat);audit(s,'category',`Удалена категория «${cat}»`);},'Категория удалена');return;
 }
 if(type==='schedule-import'){
  scheduleLoanId=id;$('#schedule-file').value='';$('#schedule-file').click();return;
 }
}
async function renderStorageStatus(){
 if(accountOnlyMode)return;
 if(ui.view!=='settings'||!state)return;
 const request=++storageStatusRequest;
 try{
  const info=await storageStatus();
  if(request!==storageStatusRequest||ui.view!=='settings'||!state)return;
  const next=info.persistent===true
   ?'Постоянное хранение браузером разрешено. Экспорт копий всё равно обязателен для надёжности.'
   :'Постоянное хранение не подтверждено. Очистка данных сайта может уничтожить бухгалтерию.';
  if(next!==storageStatusMessage){storageStatusMessage=next;render();}
 }catch(error){
  if(ui.view==='settings')toast('Не удалось проверить состояние хранилища','error');
 }
}
function showExcelRowReview(parsed){
 const summary=$('#excel-import-summary'),items=$('#excel-import-items'),warnings=$('#excel-import-warnings');
 summary.replaceChildren();items.replaceChildren();warnings.replaceChildren();
 const message=document.createElement('p');
 message.textContent='Проверьте строки без суммы и отметки об оплате. Для фактической оплаты требуется точная дата и сумма. Ни одна запись пока не сохранена.';
 summary.append(message);
 for(const draft of parsed.reviewRows){
  const fieldset=document.createElement('fieldset');fieldset.dataset.excelReviewSource=draft.source;
  const legend=document.createElement('legend');legend.textContent=draft.source+' · '+draft.title;fieldset.append(legend);
  if(draft.note){const details=document.createElement('p');details.className='small-hint';details.textContent=draft.note;fieldset.append(details);}
  const field=(title,input,name)=>{const label=document.createElement('label');label.className='field';
   const span=document.createElement('span');span.textContent=title;input.dataset.field=name;
   label.append(span,input);fieldset.append(label);return input;};
  const select=(options,value)=>{const control=document.createElement('select');
   for(const [key,text] of options){const option=document.createElement('option');option.value=key;option.textContent=text;control.append(option);}
   control.value=value;return control;};
  field('Действие',select([['','Выберите'],['keep-note','Сохранить с нулевой суммой и примечанием'],['add','Включить сумму в план'],['skip','Не импортировать']],''),
   'action');
  const amount=document.createElement('input');amount.inputMode='decimal';amount.value=draft.suggestedAmountCents?numberInput(draft.suggestedAmountCents):'';
  field('Сумма платежа, ₽',amount,'amount');
  const date=document.createElement('input');date.type='date';date.value=draft.date;field('Дата начала',date,'date');
  field('Повторение',select([['monthly','Ежемесячно'],['yearly','Ежегодно'],['once','Один раз']],draft.recurrence),'recurrence');
  const every=document.createElement('input');every.type='number';every.min='1';every.max='120';every.value='1';field('Интервал',every,'every');
  items.append(fieldset);
 }
 for(const row of parsed.paymentReviewRows??[]){
  const fieldset=document.createElement('fieldset');fieldset.dataset.excelPaymentSource=row.source;
  const legend=document.createElement('legend');legend.textContent=row.source+' · '+row.title+' · ранее оплачено?';fieldset.append(legend);
  const details=document.createElement('p');details.className='small-hint';
  details.textContent=row.note+' · Период '+row.occurrence+'. Оплата будет сохранена без банковской проводки.';fieldset.append(details);
  const field=(title,input,name)=>{const label=document.createElement('label');label.className='field';
   const span=document.createElement('span');span.textContent=title;input.dataset.field=name;
   label.append(span,input);fieldset.append(label);};
  const action=document.createElement('select');
  for(const [key,text] of [['note','Оставить только примечание'],['paid','Подтвердить историческую оплату']]){
   const option=document.createElement('option');option.value=key;option.textContent=text;action.append(option);}
  field('Отметка об оплате',action,'action');
  const amount=document.createElement('input');amount.inputMode='decimal';amount.value=row.suggestedAmountCents?numberInput(row.suggestedAmountCents):'';
  field('Оплачено, ₽',amount,'amount');
  const date=document.createElement('input');date.type='date';date.max=parsed.asOfDate;field('Фактическая дата оплаты',date,'date');
  items.append(fieldset);
 }
 const button=$('#excel-import-confirm');button.textContent='Подготовить предпросмотр';button.disabled=false;
 openDialog('#excel-import-dialog');
}
function readExcelRowReview(parsed){
 const rows=parsed.reviewRows.map(draft=>{
  const fieldset=[...$('#excel-import-items').querySelectorAll('[data-excel-review-source]')].find(el=>el.dataset.excelReviewSource===draft.source);
  if(!fieldset)throw Error('Строка предпросмотра недоступна');
  const value=name=>fieldset.querySelector('[data-field="'+name+'"]').value;
  const action=value('action');
  return {source:draft.source,action,amountCents:action==='add'?cents(value('amount')):0,
   date:value('date'),recurrence:value('recurrence'),recurrenceEvery:Number(value('every'))};
 });
 const payments=(parsed.paymentReviewRows??[]).map(row=>{
  const fieldset=[...$('#excel-import-items').querySelectorAll('[data-excel-payment-source]')].find(el=>el.dataset.excelPaymentSource===row.source);
  if(!fieldset)throw Error('Строка оплаты недоступна');
  const value=name=>fieldset.querySelector('[data-field="'+name+'"]').value;
  const action=value('action');
  return {source:row.source,action,date:value('date'),amountCents:action==='paid'?cents(value('amount')):0};
 });
 return {rows,payments};
}
async function previewExcelImport(file,review=null,plan=review?.plan){
 if(!file)return;
 if(!/\.xlsx$/i.test(file.name))throw Error('Выберите файл XLSX. Старый формат XLS не поддерживается.');
 if(file.size>4000000)throw Error('Размер XLSX не должен превышать 4 МБ');
 const onlineImport=accountOnlyMode,actor=activeUserId,signal=accountOnlyAbort.signal;
 const label=$('#excel-import-dialog .eyebrow');if(label&&onlineImport)label.textContent=selectedFamily()?.name??'Бюджет аккаунта';
 if(busy||cloudImportBusy||legacyReviewBusy||backgroundSyncRoot?.hasPending?.()||
    (usingAccountBudget()&&!canImportExcelToAccount()))throw Error('Импорт Excel сейчас недоступен');
 if(onlineImport)busy=true;
 pendingExcelImport=null;
 try{
 const fileBytes=await file.arrayBuffer();
 const data=await readXlsxRows(fileBytes,plan?.index??null);
 let parsed=plan?.records?{asOfDate:today(),entries:plan.records.filter(r=>r.kind),loans:plan.records.filter(r=>!r.kind),
 warnings:[],reviewRows:[],paymentReviewRows:[],sourceTotalCents:null,calculatedTotalCents:null}:parseBudgetRows(data.rows,review?.parsed.asOfDate??today());
 if(review)parsed=applyExcelPaymentReview(applyExcelRowReview(parsed,review.decisions.rows),review.decisions.payments);
 let account=null,generation=null;
 if(onlineImport){
  if(!await refreshEmailSession()||signal.aborted||actor!==activeUserId||!canImportExcelToAccount())throw Error('Сессия финансового аккаунта изменилась');
  const personalStatus=accountResetStatus;
  const status=selectedFamily()?{...personalStatus,profileId:selectedFamily().profileId}:personalStatus;
  generation=status.generation;
  if(review&&(review.actor!==actor||review.profileId!==status.profileId||review.generation!==generation))throw Error('Аккаунт изменился после проверки строк');
  if(parsed.reviewRows.length||parsed.paymentReviewRows.length){
   if(signal.aborted||actor!==activeUserId||ui.view!=='settings')throw Error('Сеанс импорта изменился');
   pendingExcelImport={review:{file,plan,parsed,actor,profileId:status.profileId,generation}};
   showExcelRowReview(parsed);return;
  }
  account=await prepareAccountExcelImportCandidate({parsed,sheetIndex:plan?.index??0,fileBytes,verifiedActorUserId:actor,
   profileId:status.profileId,origin:window.location.origin,fetchImpl:window.fetch.bind(window),signal});
  if(signal.aborted||actor!==activeUserId||emailSession.userId!==actor||ui.view!=='settings'||
     (selectedFamily()?.profileId??accountResetStatus?.profileId)!==status.profileId||accountResetStatus?.generation!==generation)
   throw Error('Аккаунт или раздел изменился. Выберите файл ещё раз.');
 }
 if(review&&!$('#excel-import-dialog').open)throw Error('Предпросмотр Excel отменён');
 const diff=account?account.diff:previewImportChanges(parsed,state);
 let reservePreviews=[];
 let reserveHintWarning=null;
 try{
  if(!plan?.records)reservePreviews=previewXlsxReserves(data.rows,diff.entries.filter(entry=>/^I\d+$/.test(entry.source)&&entry.amountCents>0).map(entry=>({
   source:entry.source,title:entry.title,kind:entry.kind,amountCents:entry.amountCents
  })));
 }catch{
  // Suggestions are optional. Invalid spreadsheet metadata MUST NOT block
  // the existing expense import or silently reinterpret its recurrence.
  reserveHintWarning='Не удалось однозначно распознать накопления. Стандартный импорт сохранён без изменений.';
 }
 pendingExcelImport={parsed,remember:plan?.remember,name:file.name.slice(0,120),reservePreviews,account,generation};
 const summary=$('#excel-import-summary'),items=$('#excel-import-items'),warnings=$('#excel-import-warnings');
 summary.replaceChildren();items.replaceChildren();warnings.replaceChildren();
 const paragraph=document.createElement('p');
 paragraph.textContent='Лист «'+data.sheetName+'». Добавятся: '+diff.entries.length+' доходов и расходов, '+diff.loans.length+' кредитов. Пропущено повторов: '+diff.duplicates+'.';
 summary.append(paragraph);
 if(plan?.records){
  const accepted=new Set([...diff.entries,...diff.loans].map(r=>r.source));
  const excluded=plan.records.filter(r=>!accepted.has(r.source)).map(r=>r.source.slice(1));
  const note=document.createElement('p');note.textContent='Пропущено вручную: '+plan.skipped+'. '+(excluded.length?'Исключены совпадения в строках: '+excluded.join(', '):'')+' Фактических операций не будет.';
  summary.append(note);
 }
 const totals=document.createElement('p');
 totals.textContent='Плановые доходы: '+rubles(diff.incomeCents)+'. Плановые расходы: '+rubles(diff.expenseCents)+' (без обязательных платежей по кредитам).';
 summary.append(totals);
 if(diff.settlements?.length){const line=document.createElement('p');
  line.textContent='Подтверждённых исторических оплат: '+diff.settlements.length+' на '+rubles(diff.settlements.reduce((n,x)=>n+x.amountCents,0))+'. Без движения денег по счетам.';
  summary.append(line);}
 for(const period of parsed.reconciliation||[]){
  const line=document.createElement('p');line.className='small-hint';
  const balance=period.sourceBalanceCents===null?'не указан':rubles(period.sourceBalanceCents);
  const calculated=period.calculatedBalanceCents===null?'не рассчитан':rubles(period.calculatedBalanceCents);
  line.textContent=period.source+' · Остаток в Excel: '+balance+' · по числовым строкам: '+calculated+' · строк без суммы: '+period.unresolvedRows+'. Это сверка исходного периода, не прогноз аккаунта.';
  summary.append(line);
 }
 if(parsed.sourceTotalCents!==null){
  const line=document.createElement('p');line.className='small-hint';
  line.textContent='Общий остаток Excel: '+rubles(parsed.sourceTotalCents)+' · по числовым строкам: '+(parsed.calculatedTotalCents===null?'не рассчитан':rubles(parsed.calculatedTotalCents))+'.';
  summary.append(line);
 }
 if(reserveHintWarning){
  const warning=document.createElement('p');warning.className='small-hint';
  warning.textContent=reserveHintWarning;summary.append(warning);
 }
 if(reservePreviews.length){
  const notice=document.createElement('p');notice.className='small-hint';
  const suggested=reservePreviews.filter(preview=>preview.status==='suggestion').length;
  const invalid=reservePreviews.length-suggested;
  notice.textContent='Периодические расходы в XLSX: '+suggested+' возможных накоплений'+
   (invalid?' · '+invalid+' неоднозначных подсказок требуют проверки':'')+
   (onlineImport?'. Исходный план сохранится. После импорта откройте «Обязательства» → «Создать резерв», выберите предложение из Excel и подтвердите счёт, период и накопленную сумму.':
   '. Предложения не создаются автоматически. После локального импорта нужно отдельно подтвердить резерв, счёт и обработку прежнего расхода.');
  summary.append(notice);
 }
 const itemsList=document.createElement('ul');
 for(const record of [...diff.entries,...diff.loans].slice(0,onlineImport?diff.entries.length+diff.loans.length:50)){
  const li=document.createElement('li');
  li.textContent=(record.source||'')+' · '+record.title+' · '+rubles(record.amountCents??record.openingCents)+' · '+(record.kind?((record.kind==='income'?'доход':'расход')+' · '+record.date+' · '+(record.recurrence==='once'?'однократно':record.recurrence==='yearly'?(record.recurrenceEvery>1?'каждые '+record.recurrenceEvery+' г.':'ежегодно'):(record.recurrenceEvery>1?'каждые '+record.recurrenceEvery+' мес.':'ежемесячно'))+' · '+record.category):('кредит · остаток на '+record.asOfDate+' · '+record.apr+'% годовых · '+rubles(record.paymentCents)+' · платёж '+record.dueDay+'-го числа · приблизительно '+record.termMonths+' мес.'));
  if(record.category==='Кредитные лимиты'&&record.amountCents===0)li.textContent=record.source+' · '+record.title+' · справочная запись (не долг и не расход)';
  if(record.note){const details=document.createElement('p');details.className='small-hint';details.textContent=record.note;li.append(details);}
  itemsList.append(li);
 }
 if(!itemsList.childElementCount){const li=document.createElement('li');li.textContent='Новых записей нет.';itemsList.append(li);}
 items.append(itemsList);
 const list=document.createElement('ul');
 for(const warning of diff.warnings){const li=document.createElement('li');li.textContent=warning.source+': '+warning.message;list.append(li);}
 if(!list.childElementCount){const li=document.createElement('li');li.textContent='Нет замечаний.';list.append(li);}
 warnings.append(list);
 $('#excel-import-confirm').textContent='Добавить записи';
 $('#excel-import-confirm').disabled=onlineImport?!account?.prepared:!diff.entries.length&&!diff.loans.length;
 openDialog('#excel-import-dialog');
 }finally{if(onlineImport)busy=false;}
}
async function confirmAccountExcelImport(data){
 const prepared=data.account?.prepared,actor=activeUserId,signal=accountOnlyAbort.signal;
 if(!prepared||busy||cloudImportBusy||legacyReviewBusy||backgroundSyncRoot?.hasPending?.()||!canImportExcelToAccount())
  throw Error('Сначала подготовьте новый предпросмотр Excel');
 const dialog=$('#excel-import-dialog'),button=$('#excel-import-confirm');
 const cancelButtons=[...dialog.querySelectorAll('[data-action="cancel-excel-import"]')];
 let requested=false,completed=false;
 busy=true;excelImportSubmitting=true;button.disabled=true;
 for(const cancel of cancelButtons)cancel.disabled=true;
 window.addEventListener('beforeunload',guardExcelUnload);
 try{
  if(!await refreshEmailSession()||signal.aborted||actor!==activeUserId||!canImportExcelToAccount()||
     (selectedFamily()?.profileId??accountResetStatus?.profileId)!==prepared.profileId||accountResetStatus?.generation!==data.generation||
     (!selectedFamily()&&accountResetStatus?.revision!==prepared.revision))
   throw Error('Бюджет изменился после просмотра. Выберите файл ещё раз.');
  requested=true;
  const result=await executeAccountExcelImportCandidate({prepared,verifiedActorUserId:actor,
   profileId:selectedFamily()?.profileId??accountResetStatus.profileId,explicitConsent:true,fetchImpl:window.fetch.bind(window),signal});
  if(signal.aborted||actor!==activeUserId||emailSession.userId!==actor)throw Error('Сеанс аккаунта изменился');
  if(result.status!=='COMMITTED_AND_SOURCE_RESTORED')throw Error('Сервер не подтвердил импорт');
  pendingExcelImport=null;completed=true;dialog.close();
  ui.view='overview';render();
  window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));
  toast(data.remember?.()===false?'Данные сохранены, но запомнить колонки не удалось':'Данные из Excel сохранены в аккаунте');
  document.querySelector('[data-p3-receipt]')?.remove();const receipt=document.createElement('dialog');receipt.dataset.p3Receipt='';receipt.className='p3-dialog';
  const heading=document.createElement('h2');heading.textContent='Квитанция импорта Excel';
  const info=document.createElement('p'),diff=data.account.diff;
  info.textContent=(selectedFamily()?.name??'Личный бюджет')+' · Записей на сервере в партии: '+result.recordCount+
   '. Доходы по плану: '+rubles(diff.incomeCents)+'. Расходы по плану без кредитов: '+rubles(diff.expenseCents)+'. Кредитов: '+diff.loans.length+'. Повторов: '+diff.duplicates+'.';
  const close=document.createElement('button');close.className='button-secondary';close.textContent='Готово';close.onclick=()=>receipt.close();
  receipt.append(heading,info,close);document.body.append(receipt);receipt.onclose=()=>receipt.remove();receipt.show();
  signal.addEventListener('abort',()=>receipt.close(),{once:true});
 }catch(error){
  pendingExcelImport=null;
  if(dialog.isConnected&&dialog.open&&!signal.aborted){
   $('#excel-import-summary').textContent=requested?
    'Результат импорта не подтверждён. Проверьте бюджет и выберите этот файл заново для сверки. Автоматического повтора не будет.':
    'Импорт не отправлен. Подготовьте новый предпросмотр.';
  }
  throw error;
 }finally{
  busy=false;excelImportSubmitting=false;window.removeEventListener('beforeunload',guardExcelUnload);
  for(const cancel of cancelButtons)cancel.disabled=false;
  if(!completed)button.disabled=true;
 }
}
function onErrorNoStorage(error){if(accountOnlyMode){if(screenRoot){screenRoot.unmount();screenRoot=null;}if(backgroundSyncRoot){backgroundSyncRoot.unmount();backgroundSyncRoot=null;}if(backgroundSyncHost){backgroundSyncHost.remove();backgroundSyncHost=null;}const main=$('#main');main.style.display='';main.innerHTML=`<section class="surface empty-panel"><h1>Бюджет аккаунта недоступен</h1><p>${escapeHtml(error.message)}</p><button class="button-secondary" data-action="reload-account">Повторить</button> <a href="./account.html">Вход в аккаунт</a></section>`;return;}if(screenRoot){screenRoot.unmount();screenRoot=null;}$('#main').innerHTML=`<section class="surface empty-panel"><h1>Хранилище недоступно</h1><p>${escapeHtml(error.message)}</p><p>Финансовые данные не будут незаметно записаны в ненадёжное временное хранилище. Откройте приложение в обычном окне Safari или другого браузера и разрешите сохранение данных.</p></section>`;}
async function saveEntry(form){
 const id=formValue(form,'id'),title=formValue(form,'title').trim(),amountCents=cents(formValue(form,'amount'));
 const kind=formValue(form,'kind'),date=formValue(form,'date'),recurrence=formValue(form,'recurrence'),category=formValue(form,'category');
 if(!title||!/^\d{4}-\d{2}-\d{2}$/.test(date)||!['income','expense'].includes(kind)||!['monthly','once','yearly'].includes(recurrence)||amountCents<1)throw Error('Заполните корректные поля записи');
 if(!state.categories.includes(category))throw Error('Категория не найдена');
 if(state.entries.find(e=>e.id===id)?.paymentMethods?.length&&(kind!=='expense'||recurrence==='once'))
  throw Error('Сначала удалите способы оплаты, затем измените тип или периодичность расхода');
 await mutate(s=>applyEntry(s,{id,title,amountCents,kind,date,recurrence,category}),id?'Запись обновлена':'Запись добавлена',revisionForForm(form));
 $('#entry-dialog').close();
}
async function saveLoan(form){
 const id=formValue(form,'id'),title=formValue(form,'title').trim(),openingCents=cents(formValue(form,'opening')),
 paymentCents=cents(formValue(form,'payment')),apr=Number(formValue(form,'apr').replace(',','.')),
 termMonths=Number(formValue(form,'term')),dueDay=Number(formValue(form,'dueDay')),asOfDate=formValue(form,'asOfDate');
 if(!title||openingCents<1||paymentCents<1||!Number.isFinite(apr)||apr<0||apr>100||!Number.isInteger(termMonths)||termMonths<1||termMonths>1200||!Number.isInteger(dueDay)||dueDay<1||dueDay>31||!/^\d{4}-\d{2}-\d{2}$/.test(asOfDate))throw Error('Проверьте параметры кредита');
 if(paymentCents<=Math.round(openingCents*apr/1200))throw Error('Платёж не покрывает месячные проценты: срок не рассчитан');
 if(id&&state.loanPayments.some(p=>p.loanId===id&&!p.voidedAt)){
  if(!await requireConfirm('Изменить условия кредита?', 'У этого кредита уже есть фактические оплаты. Изменение исходных условий пересчитает прогноз, но не удалит историю операций.'))return;
 }
 await mutate(s=>{
  const loanId=applyLoan(s,{id,title,openingCents,paymentCents,apr,termMonths,dueDay,asOfDate});
  if(!id)ui.selectedLoan=loanId;
 },id?'Кредит обновлён':'Кредит добавлен',revisionForForm(form));
 $('#loan-dialog').close();
}
async function savePayment(form){
 const loanId=formValue(form,'loanId'),paymentId=formValue(form,'paymentId'),amountCents=cents(formValue(form,'amount')),date=formValue(form,'date'),strategy=form.querySelector('[name="strategy"]:checked')?.value;
 const loan=state.loans.find(l=>l.id===loanId&&isActive(l));if(!loan||!['term','amount'].includes(strategy))throw Error('Кредит недоступен');
 const paymentsExcludingOld=state.loanPayments.map(p=>p.id===paymentId?{...p,voidedAt:'EDIT_PREVIEW'}:p);
 const projection=previewLoanPayment(loan,paymentsExcludingOld,amountCents,date,strategy);
 if(!projection.canApply)throw Error('Сумма выше долга с процентами в расчётной модели');
 await mutate(s=>applyLoanPayment(s,{loanId,paymentId,amountCents,date,strategy}),paymentId?'Платёж исправлен, прогноз обновлён':'Фактический платёж сохранён и учтён в прогнозе',revisionForForm(form));
 $('#payment-dialog').close();ui.selectedLoan=loanId;
}
async function saveSettlement(form){
 const entryId=formValue(form,'entryId'),occurrence=formValue(form,'occurrence'),date=formValue(form,'date'),amountCents=cents(formValue(form,'amount')),
 id=form.dataset.paymentId;
 if(amountCents<=0||!/^\d{4}-\d{2}-\d{2}$/.test(date)||!/\d{4}-\d{2}/.test(occurrence)||!state.entries.find(e=>e.id===entryId&&isActive(e)))throw Error('Некорректная фактическая операция');
 await mutate(s=>applySettlement(s,{id,entryId,occurrence,date,amountCents}),'Фактическая сумма учтена',revisionForForm(form));
 $('#settlement-dialog').close();
}
async function performBackup(password){
 const assertCurrentScope=captureStateScope();
 const source=await readState();assertCurrentScope();
 const file=await encryptBackup(source,password);assertCurrentScope();
 const url=URL.createObjectURL(new Blob([file],{type:'application/json'}));
 const a=document.createElement('a');a.href=url;a.download=`finansovyi-gorizont-${today()}-encrypted.json`;a.click();setTimeout(()=>URL.revokeObjectURL(url),12000);toast('Шифрованная резервная копия подготовлена');
}
async function performVerifyBackup(password){
 if(!verifyBackupFile)throw Error('Выберите сохранённый зашифрованный файл');
 const assertCurrentScope=captureStateScope(),file=verifyBackupFile;
 const actor=activeUserId,wasGuest=guestMode;
 const original=await readState();
 assertCurrentScope();
 if(actor!==activeUserId||wasGuest!==guestMode||!state)
  throw Error('Сессия сменилась во время проверки копии');
 const backupText=await file.text();assertCurrentScope();
 const result=await verifySavedFinancialBackupReadOnly({
  backupText,password,currentSnapshot:original,
 });
 assertCurrentScope();
 if(actor!==activeUserId||wasGuest!==guestMode||!state)
  throw Error('Сессия сменилась во время проверки копии');
 const counts=result.recordCounts;
 const prefix='AES-GCM: файл расшифрован, финансовая схема проверена. '+
  'Записей: '+counts.entries+', кредитов: '+counts.loans+
  ', фактических оплат: '+counts.settlements+
  ', платежей по кредитам: '+counts.loanPayments+'. ';
 $('#backup-verify-status').textContent=prefix+
  (result.matchesCurrent
   ? 'Содержимое полностью совпадает с текущей локальной бухгалтерией. Данные не менялись.'
   : 'Содержимое отличается от текущей локальной бухгалтерии. Для переноса создайте и проверьте новую копию. Данные не менялись.');
}
async function performRestore(password){
 const assertCurrentScope=captureStateScope(),file=restoreFile;
 if(!file)throw Error('Выберите сохранённую резервную копию');
 const originalRevision=state?.revision;
 const backupText=await file.text();assertCurrentScope();
 const decrypted=await decryptBackup(backupText,password);assertCurrentScope();
 if(decrypted.guestGoals?.goals?.length&&!guestMode)throw Error('Гостевые цели можно восстановить только в гостевом режиме.');
 if(state?.guestGoals?.goals?.length||decrypted.guestGoals?.goals?.length)assertGuestGoalRestore(state,decrypted);
 const confirmed=await requireConfirm('Заменить локальные данные?', 'Импорт заменит всю текущую бухгалтерию данными из резервной копии. При необходимости сохраните текущую копию перед продолжением.');
 assertCurrentScope();
 if(!confirmed)return;
 await mutate(s=>{for(const key of Object.keys(s))delete s[key];Object.assign(s,structuredClone(decrypted));audit(s,'restore-backup','Восстановлена резервная копия');},'Данные восстановлены',originalRevision);
}

// Owner-only, dormant by default. Preview NEVER posts financial data.
async function startDirectAccountImport(){
 if(!accountOnlyMode||!canTransferLocalFinance()||cloudImportBusy||busy||legacyReviewBusy)return;
 if(!await requireConfirm('Перенести прежние записи?','Проверьте записи с этого устройства и выберите, какие добавить в аккаунт. До подтверждения ничего не изменится.'))return;
 directImportSource=true;cloudImportSourceKind='account';
 await prepareCloudImport(null);
 if(pendingCloudImport)openDialog('#cloud-import-dialog');
}
function withCurrentImportSource(prepared,operation){
 const signal=cloudImportController?.signal;
 if(accountOnlyMode&&prepared.preview.directAccountSource){
  if(prepared.profileId!==accountResetStatus?.profileId)throw Error('Финансовый профиль изменился');
  return withStableAccountOnlySource(prepared.actor,accountResetStatus,prepared.snapshot,operation,signal);
 }
 return withStableImportSnapshot(current=>sameFinancialJSON(current,prepared.snapshot),operation,
  {signal,...(prepared.guestSource?{guestSource:prepared.guestSource}:{})});
}
async function prepareCloudImport(password){
 const direct=accountOnlyMode&&directImportSource;
 if(cloudImportBusy||busy||!canTransferLocalFinance()||(!direct&&!cloudImportFile))
  throw Error('Перенос недоступен или уже выполняется');
 const actor=activeUserId,sourceKind=cloudImportSourceKind;
 if(!actor||emailSession.userId!==actor||!await refreshEmailSession()||!canTransferLocalFinance())
  throw Error('Сессия финансового аккаунта или право переноса не подтверждены');
 cloudImportBusy=true;
 cloudImportController?.abort();
 const controller=new AbortController();
 cloudImportController=controller;
 pendingCloudImport=null;
 try{
  const text=direct?'':await cloudImportFile.text();
  if(text.length>8_000_000)throw Error('Зашифрованный файл превышает 8 МБ');
  const prepared=await prepareLivePersonalImportCandidate({
   verifiedActorUserId:actor,backupText:text,backupPassword:password,
   fetchImpl:window.fetch.bind(window),origin:window.location.origin,
   signal:controller.signal,explicitConsent:true,sourceKind,
   explicitGuestTransfer:sourceKind==='guest',directAccountSource:direct,
   transitionStatus:direct?accountResetStatus:null,
  });
  if(controller.signal.aborted||guestMode||activeUserId!==actor||emailSession.userId!==actor)
   throw Error('Сессия изменилась во время проверки импорта');
  pendingCloudImport=prepared;
  if(direct){
   $('#cloud-import-source-note').textContent='Прежние записи остаются на устройстве до проверки результата. На сервере пока ничего не изменено.';
   $('#cloud-import-consent-note').textContent='Я проверил записи и разрешаю однократный перенос в свой аккаунт.';
  }
  if(prepared.bankComparison){
   if(prepared.preview.bankTransfer)renderCloudImportComparison(prepared);
   renderCloudBankHistory(prepared,Boolean(prepared.preview.bankTransfer));
   $('#cloud-import-heading').textContent='Сравнение банковской истории';
   $('#cloud-import-summary').textContent='Просмотр без записи: счетов '+prepared.bankComparison.sourceAccounts.length+
    ', операций '+prepared.bankComparison.operations.length+'. Совпадения требуют ручной проверки. '+
    (prepared.preview.bankTransfer?'Выберите действие для каждой записи, счёта и операции. Исходные данные сохранены.':
     'Перенос банковской истории ещё не доступен; исходные данные сохранены.');
   $('#cloud-import-final-consent').closest('label').hidden=true;
   $('#cloud-import-dialog [data-action="prepare-cloud-merge"]').hidden=!prepared.preview.bankTransfer;
   $('#cloud-import-preserve-row').hidden=true;$('#cloud-import-guest-row').hidden=!prepared.guestSource;
   $('#cloud-import-guest-consent').checked=false;
   cloudImportFile=null;return;
  }
  renderCloudImportComparison(prepared);
  const count=prepared.preview.counts;
  $('#cloud-import-heading').textContent=prepared.serverCounts ?
   'Проверка профилей' : 'Подтвердить перенос';
  $('#cloud-import-final-consent').closest('label').hidden=Boolean(prepared.serverCounts);
  $('#cloud-import-dialog [data-action="prepare-cloud-merge"]').hidden=!prepared.serverCounts;
  $('#cloud-import-summary').textContent=
   (prepared.guestSource ? 'Гостевая копия: ' : (prepared.serverCounts ? 'Локальная копия: ' : 'Готово к переносу: '))+
   count.entries+' обязательств, '+count.loans+' кредитов, '+
   count.settlements+' фактических оплат и '+count.loanPayments+' платежей по кредитам. '+
   'Серверная ревизия: '+prepared.revision+'. Пока ничего не загружено.'+
   (prepared.serverCounts ? ' На сервере: счетов '+prepared.serverCounts.account+
    ', обязательств '+prepared.serverCounts.obligation+', кредитов '+prepared.serverCounts.loan+
    ', резервов '+prepared.serverCounts.reserve+', операций '+prepared.serverCounts.transaction+
    ', фактических оплат '+prepared.serverCounts.settlement+
    ', платежей по кредитам '+prepared.serverCounts.loan_payment+', целей '+prepared.serverCounts.goal+
    '. Возможных совпадений: '+prepared.comparison.candidatePairs+
    '. Сходство не доказывает дубль. Выберите действие для каждой записи; данные пока не изменены.' : '')+
   (prepared.preservedZeroAccountId ? ' Существующий счёт «'+
    prepared.preservedZeroAccountName+'» с нулевым остатком останется на сервере без изменений.' : '');
  $('#cloud-import-preserve-row').hidden=!prepared.preservedZeroAccountId;
  $('#cloud-import-preserve-zero-account').checked=false;
  $('#cloud-import-guest-row').hidden=!prepared.guestSource;
  $('#cloud-import-guest-consent').checked=false;
  $('#cloud-import-final-consent').checked=false;
  // Never retain the original encrypted file or password in global state.
  cloudImportFile=null;
 }catch(error){
  pendingCloudImport=null;cloudImportFile=null;controller.abort();
  throw error;
 }finally{cloudImportBusy=false;}
}
function renderCloudBankHistory(prepared,editable=false){
 const root=$('#cloud-import-comparison');if(!editable)root.replaceChildren();
 const ledger=prepared.snapshot.bankStatements,entities=new Map(prepared.serverEntities.map(row=>[row.id,row]));
 const bankRows=new Map(prepared.bankHistory.rows.map(row=>[row.transaction_id,row]));
 const accounts=new Map(ledger.accounts.map(row=>[row.id,row]));
 const serverNumbers=new Map();
 for(const kind of ['account','transaction'])prepared.serverEntities.filter(x=>x.kind===kind).map(x=>x.id).sort()
  .forEach((id,index)=>serverNumbers.set(id,index+1));
 const kind=value=>({income:'доход',expense:'расход',transfer:'перевод'}[value]||'операция');
 const add=(title,lines,control)=>{
  const group=document.createElement('details'),summary=document.createElement('summary'),list=document.createElement('ul');
  summary.textContent=title;for(const [index,text] of lines.entries()){
   const item=document.createElement('li');item.textContent=text;
   if(control)item.append(control(index));list.append(item);
  }
  group.append(summary,list);root.append(group);
 };
 add('Локальные счета и текущие остатки',prepared.bankComparison.sourceAccounts.map((row,index)=>{
  const source=accounts.get(row.sourceId),matches=row.candidateIds.map(id=>entities.get(id)?.data?.name||'Счёт');
  return `Счёт №${index+1}: ${source.name} · начальный ${rubles(row.openingMinor)} · остаток ${rubles(row.balanceMinor)} · `+
   (matches.length?'Возможные серверные счета: '+matches.join(', '):'Похожих серверных счетов не найдено');
 }),editable?index=>{
  const row=prepared.bankComparison.sourceAccounts[index],source=accounts.get(row.sourceId);
  const select=document.createElement('select');select.dataset.bankAccount=row.sourceId;
  select.setAttribute('aria-label','Действие для счёта '+source.name);
  const option=(value,label)=>{const el=document.createElement('option');el.value=value;el.textContent=label;select.append(el);};
  option('','Выберите действие');
  for(const [type,label] of [['bank','банк'],['card','карта'],['cash','наличные'],['savings','накопительный'],['other','другой']])
   option('add:'+type,'Добавить: '+label);
  for(const id of row.candidateIds){
   const target=entities.get(id)?.data;
   if(target?.name===source.name&&target.opening_minor===source.openingMinor&&target.archived_at==null)
    option('link:'+id,'Связать с серверным счётом №'+serverNumbers.get(id)+' '+target.name+' · остаток '+rubles(target.balance_minor));
  }
  return select;
 }:null);
 const localOperations=new Map(ledger.operations.map(row=>[row.sourceKey,row]));
 let similarCount=0;
 add('Локальные банковские операции',prepared.bankComparison.operations.map((row,index)=>{
  const source=localOperations.get(row.sourceKey),target=accounts.get(source.targetAccountId);
  const matches=row.candidateIds.map(id=>bankRows.get(id)).filter(Boolean);
  const similar=editable?bankReviewMatches(prepared,source,null,null):[];
  similarCount+=similar.length;
  if(similar.length>100||similarCount>10000)throw Error('Слишком много похожих операций для безопасного просмотра');
  return `Операция №${index+1}: ${source.date} · ${source.description||'Без описания'} · ${kind(source.kind)} · ${rubles(source.amountCents)} · категория ${source.category||'нет'} · `+
   `${accounts.get(source.accountId)?.name||'Счёт'}${target?' → '+target.name:''} · `+
   `${row.status==='cancelled'?'отменена':'действует'} · `+
   (row.identityConflict?'конфликт идентичности; требуется проверка':`возможных банковских совпадений: ${matches.length}`)+
   (similar.length?' · Похожие серверные движения: '+similar.map(item=>
    `№${serverNumbers.get(item.id)} ${item.data.occurred_on} ${item.data.note||'без описания'} (${item.data.kind}; `+
    item.data.postings.map(p=>`счёт №${serverNumbers.get(p.account_id)} ${entities.get(p.account_id)?.data?.name||'Счёт'} ${rubles(p.signed_minor)}`).join(', ')+')').join('; '):'');
 }),editable?index=>{
  const row=prepared.bankComparison.operations[index],source=localOperations.get(row.sourceKey);
  const select=document.createElement('select');select.dataset.bankOperation=row.sourceKey;
  select.setAttribute('aria-label','Действие для операции '+(source.description||source.date));
  const option=(value,label)=>{const el=document.createElement('option');el.value=value;el.textContent=label;select.append(el);};
  option('','Выберите действие');option('add','Добавить отдельную операцию');
  if(!row.identityConflict)for(const id of row.candidateIds){
   const target=bankRows.get(id);if(target)option('link:'+id,'Связать с операцией №'+serverNumbers.get(id)+': '+target.occurred_on+' · '+
    (target.description||'Без описания')+' · '+rubles(target.amount_minor)+' · '+
    (entities.get(target.account_id)?.data?.name||'Счёт'));
  }
  return select;
 }:null);
 add('Серверная банковская история',prepared.bankHistory.rows.map(row=>
  `Операция №${serverNumbers.get(row.transaction_id)}: ${row.occurred_on} · ${row.description||'Без описания'} · ${kind(row.kind)} · ${rubles(row.amount_minor)} · категория ${row.category||'нет'} · `+
  `счёт №${serverNumbers.get(row.account_id)} ${entities.get(row.account_id)?.data?.name||'Счёт'}${row.target_account_id?' → счёт №'+serverNumbers.get(row.target_account_id)+' '+(entities.get(row.target_account_id)?.data?.name||'Счёт'):''} · ${prepared.bankComparison.serverStatuses[row.transaction_id]==='cancelled'?'отменена':'сохранена'}`));
}
function bankReviewMatches(prepared,source,accountId,targetId){
 const transactions=prepared.serverEntities.filter(x=>x.kind==='transaction');
 const reversed=new Set(transactions.map(x=>x.data.reversed_transaction_id).filter(Boolean));
 const signed=source.kind==='income'?source.amountCents:-source.amountCents;
 return transactions.filter(item=>{
  const d=item.data;
  if(d.kind==='reversal'||reversed.has(item.id)||d.occurred_on!==source.date||!Array.isArray(d.postings))return false;
  if(!d.postings.some(p=>(!accountId||p.account_id===accountId)&&p.signed_minor===signed))return false;
  if(source.kind==='transfer')return d.kind==='transfer'&&(!targetId||
   d.postings.some(p=>p.account_id===targetId&&p.signed_minor===source.amountCents));
  return true;
 });
}
function previewBankBalances(prepared,decisions){
 const ledger=prepared.snapshot.bankStatements,entities=new Map(prepared.serverEntities.map(x=>[x.id,x]));
 const operations=new Map(decisions.operations.map(x=>[x.sourceKey,x]));
 const batches=new Map(ledger.batches.map(x=>[x.batchKey,x]));
 const rows=new Map(decisions.accounts.map(choice=>{
  const source=ledger.accounts.find(x=>x.id===choice.sourceId),target=entities.get(choice.targetId)?.data;
  const before=choice.action==='link'?target?.balance_minor:source?.openingMinor;
  const reserved=choice.action==='link'?target?.reserved_minor:0;
  if(!source||!Number.isSafeInteger(before)||!Number.isSafeInteger(reserved))
   throw Error('Нельзя рассчитать итоговый остаток счёта');
  return [source.id,{name:source.name,action:choice.action,before,after:before,reserved}];
 }));
 for(const op of ledger.operations){
  if(operations.get(op.sourceKey)?.action!=='add'||batches.get(op.batchKey)?.cancelledStateRevision!==null)continue;
  const account=rows.get(op.accountId),target=op.targetAccountId?rows.get(op.targetAccountId):null;
  if(!account||(op.targetAccountId&&!target))throw Error('Не сопоставлены счета банковской операции');
  account.after+=op.kind==='income'?op.amountCents:-op.amountCents;
  if(target)target.after+=op.amountCents;
  if(!Number.isSafeInteger(account.after)||(target&&!Number.isSafeInteger(target.after)))
   throw Error('Превышен безопасный остаток счёта');
 }
 for(const row of rows.values())if(row.reserved>0&&row.after<row.reserved)
  throw Error('После переноса остаток меньше уже зарезервированной суммы');
 return [...rows.values()];
}
function renderCloudImportComparison(prepared){
 const root=$('#cloud-import-comparison');root.replaceChildren();
 if(!prepared.comparison)return;
 const labels={entries:'Обязательства',loans:'Кредиты',settlements:'Оплаты',loanPayments:'Платежи по кредитам'};
 const entities=new Map(prepared.serverEntities.map(item=>[item.id,item]));
 const serverNumbers=new Map();
 for(const kind of ['account','obligation','loan','reserve','transaction','settlement','loan_payment'])
  prepared.serverEntities.filter(item=>item.kind===kind).map(item=>item.id).sort()
   .forEach((id,index)=>serverNumbers.set(id,index+1));
 const parents={entries:new Map(prepared.snapshot.entries.map(item=>[item.id,item])),
  loans:new Map(prepared.snapshot.loans.map(item=>[item.id,item]))};
 const localNumbers={entries:new Map(prepared.comparison.groups.entries.local.map((row,index)=>[row.sourceId,index+1])),
  loans:new Map(prepared.comparison.groups.loans.local.map((row,index)=>[row.sourceId,index+1]))};
 const money=value=>Number.isSafeInteger(value)?rubles(value):'сумма не указана';
 const recurrence=value=>({once:'один раз',none:'один раз',monthly:'ежемесячно',month:'ежемесячно',yearly:'ежегодно',year:'ежегодно'}[value]||'не указана');
 const strategy=value=>({term:'уменьшение срока',amount:'уменьшение платежа'}[value]||'не указана');
 const schedule=rows=>Array.isArray(rows)?(rows.length?rows.map(row=>
  `${row.date}: платёж ${money(row.amountCents)}, остаток ${money(row.balanceCents)}, проценты ${money(row.interestCents)}, долг ${money(row.principalCents)}`).join('; '):'пустой'):'нет';
 const localText=(kind,row)=>{
  if(kind==='entries')return `${row.title} · ${row.kind==='income'?'доход':'расход'} · ${money(row.amountCents)} · ${row.date} · ${recurrence(row.recurrence)} · зона UTC · категория ${row.category||'нет'} · удалено ${row.deletedAt||'нет'}`;
  if(kind==='loans')return `${row.title} · долг ${money(row.openingCents)} · платёж ${money(row.paymentCents)} · ставка ${row.apr}% · срок ${row.termMonths} мес. · день ${row.dueDay} · на ${row.asOfDate} · версия расчёта 1 · удалено ${row.deletedAt||'нет'} · график: ${schedule(row.schedule)}`;
  const parent=kind==='settlements'?parents.entries.get(row.entryId):parents.loans.get(row.loanId);
  const number=kind==='settlements'?localNumbers.entries.get(row.entryId):localNumbers.loans.get(row.loanId);
  return `${parent?.title||'Связанная запись'} №${number||'—'} · ${money(row.amountCents)} · ${row.date} · ${kind==='settlements'?'период '+row.occurrence:'стратегия '+strategy(row.strategy)} · отменено ${row.voidedAt||'нет'}`;
 };
 const serverText=item=>{
  const d=item.data;
  if(item.kind==='account')return `${d.name} · ${{bank:'банк',cash:'наличные',savings:'накопительный'}[d.type]||'счёт'} · ${d.currency} · начальный ${money(d.opening_minor)} · остаток ${money(d.balance_minor)} · резерв ${money(d.reserved_minor)} · доступно ${money(d.available_minor)} · архив ${d.archived_at||'нет'}`;
  if(item.kind==='reserve')return `${d.title} · цель ${money(d.target_minor)} на ${d.target_on||'не указана'} · отложено ${money(d.allocated_minor)} · счёт №${serverNumbers.get(d.account_id)||'—'} ${entities.get(d.account_id)?.data?.name||'не указан'} · обязательство №${serverNumbers.get(d.obligation_id)||'—'} ${entities.get(d.obligation_id)?.data?.title||'не указано'} · архив ${d.archived_at||'нет'}`;
  if(item.kind==='transaction')return `${{income:'доход',expense:'расход',transfer:'перевод',adjustment:'корректировка',payment:'платёж',reversal:'отмена'}[d.kind]||'операция'} · ${d.occurred_on} · ${d.note||'без примечания'} · проведена ${d.posted_at||'нет'} · проводки: ${d.postings.map(posting=>`счёт №${serverNumbers.get(posting.account_id)} ${entities.get(posting.account_id).data.name}: ${money(posting.signed_minor)}`).join('; ')}`;
  if(item.kind==='obligation')return `${d.title} · ${d.direction==='income'?'доход':'расход'} · ${money(d.amount_minor)} · ${d.starts_on} · ${recurrence(d.recurrence_unit)}, интервал ${d.recurrence_every}, зона ${d.timezone} · категория ${d.category||'нет'} · удалено ${d.deleted_at||'нет'}`;
  if(item.kind==='loan')return `${d.title} · долг ${money(d.opening_minor)} · платёж ${money(d.payment_minor)} · ставка ${d.apr_basis_points/100}% · срок ${d.term_months} мес. · день ${d.due_day} · на ${d.as_of_date} · версия расчёта ${d.calculation_version} · удалено ${d.deleted_at||'нет'} · график: ${schedule(d.imported_schedule)}`;
  const parent=entities.get(item.kind==='settlement'?d.obligation_id:d.loan_id);
  return `${parent?.data?.title||'Связанная запись'} №${serverNumbers.get(parent?.id)||'—'} · ${money(d.amount_minor)} · ${d.paid_on} · ${item.kind==='settlement'?'период '+d.occurrence_on:'стратегия '+strategy(d.strategy)} · отменено ${d.voided_at||'нет'}`;
 };
 const shortServerText=item=>{
  const d=item.data,parent=entities.get(item.kind==='settlement'?d.obligation_id:d.loan_id);
  return `${d.title||parent?.data?.title||'Связанная запись'} · ${money(d.amount_minor??d.opening_minor)} · ${d.starts_on||d.as_of_date||d.paid_on||'дата не указана'}`;
 };
 const differences=(kind,row,item)=>{
  const d=item.data, fields=[];
  const field=(label,left,right)=>{if(JSON.stringify(left??null)!==JSON.stringify(right??null))fields.push(label);};
  if(kind==='entries'){
   field('название',row.title,d.title);field('направление',row.kind,d.direction);
   field('сумма',row.amountCents,d.amount_minor);field('дата',row.date,d.starts_on);
   field('повторение',recurrence(row.recurrence),recurrence(d.recurrence_unit));
   field('интервал',row.recurrenceEvery??1,d.recurrence_every);field('часовой пояс','UTC',d.timezone);
   field('категория',row.category,d.category);field('удаление',row.deletedAt,d.deleted_at);
  }else if(kind==='loans'){
   field('название',row.title,d.title);field('долг',row.openingCents,d.opening_minor);
   field('платёж',row.paymentCents,d.payment_minor);field('ставка',Math.round(row.apr*100),d.apr_basis_points);
   field('срок',row.termMonths,d.term_months);field('день платежа',row.dueDay,d.due_day);
   field('дата',row.asOfDate,d.as_of_date);field('версия расчёта',1,d.calculation_version);
   if(row.schedule!=null||d.imported_schedule!=null)fields.push('график требует сверки');
   field('удаление',row.deletedAt,d.deleted_at);
  }else{
   field('сумма',row.amountCents,d.amount_minor);field('дата',row.date,d.paid_on);
   if(kind==='settlements')field('период',row.occurrence+'-01',d.occurrence_on);
   else field('стратегия',row.strategy,d.strategy);
   field('отмена',row.voidedAt,d.voided_at);
   fields.push('связь с обязательством или кредитом нужно проверить');
  }
  return fields.length?'Различия или проверка: '+fields.join(', '):'Основные поля совпадают; дублирование не подтверждено';
 };
 let optionCount=0;
 for(const [kind,label] of Object.entries(labels)){
  const group=prepared.comparison.groups[kind];
  optionCount+=group.local.length*group.serverIds.length;
  if(optionCount>100000)throw Error('Слишком много вариантов для безопасного просмотра. Перенос остановлен.');
  if(!group.local.length&&!group.serverIds.length)continue;
  const details=document.createElement('details'),summary=document.createElement('summary');
  summary.textContent=`${label}: локально ${group.local.length}, на сервере ${group.serverIds.length}`;
  details.append(summary);
  details.addEventListener('toggle',()=>{
   if(!details.open||details.children.length>1)return;
   const list=document.createElement('ul'),rows=new Map(prepared.snapshot[kind].map(row=>[row.id,row]));
   for(const [index,entry] of group.local.entries()){
    const li=document.createElement('li');li.textContent='Локально №'+(index+1)+': '+localText(kind,rows.get(entry.sourceId));
    if(entry.candidateIds.length){
     const matches=document.createElement('ul');
     for(const id of entry.candidateIds){const candidate=document.createElement('li'),target=entities.get(id);candidate.textContent='Возможно совпадает с серверной №'+serverNumbers.get(id)+': '+shortServerText(target)+'. '+differences(kind,rows.get(entry.sourceId),target);matches.append(candidate);}
     li.append(matches);
    }else li.append(' — похожие записи по проверенным признакам не найдены');
    const decisionLabel=document.createElement('label');decisionLabel.textContent=' Решение: ';
    const select=document.createElement('select');select.dataset.mergeKind=kind;select.dataset.sourceId=entry.sourceId;
    const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='Выберите действие';select.append(placeholder);
    const add=document.createElement('option');add.value='add';add.textContent='Добавить отдельную запись';select.append(add);
    for(const id of group.serverIds){const option=document.createElement('option');option.value='link:'+id;option.textContent='Связать с серверной №'+serverNumbers.get(id)+': '+shortServerText(entities.get(id));select.append(option);}
    const comparison=document.createElement('p');
    select.addEventListener('change',()=>{comparison.textContent=select.value.startsWith('link:')?
     differences(kind,rows.get(entry.sourceId),entities.get(select.value.slice(5))):'';});
    decisionLabel.append(select,comparison);li.append(decisionLabel);
    list.append(li);
   }
   const remote=document.createElement('li');remote.textContent='Все серверные записи:';
   const remoteList=document.createElement('ul');
   for(const id of group.serverIds){const li=document.createElement('li');li.textContent='№'+serverNumbers.get(id)+': '+serverText(entities.get(id));remoteList.append(li);}
   remote.append(remoteList);list.append(remote);details.append(list);
  });
  root.append(details);
 }
 const other=prepared.serverEntities.filter(item=>['account','reserve','transaction'].includes(item.kind));
 if(other.length){
  const details=document.createElement('details'),summary=document.createElement('summary'),list=document.createElement('ul');
  summary.textContent=`Серверные счета, резервы и операции: ${other.length} — сохраняются`;
  for(const item of other){const li=document.createElement('li');li.textContent='№'+serverNumbers.get(item.id)+': '+serverText(item);list.append(li);}
  details.append(summary,list);root.append(details);
 }
}
async function prepareCloudMergeReview(){
 if(cloudImportBusy||!pendingCloudImport||pendingCloudImport.preview.status!=='NEEDS_CONFLICT_DECISION')
  throw Error('Сначала проверьте обе финансовые базы');
 const prepared=pendingCloudImport, actor=prepared.actor;
 const choices=[...$('#cloud-import-comparison').querySelectorAll('select[data-merge-kind]')];
 if(choices.length!==prepared.preview.recordCount||choices.some(select=>!select.value))
  throw Error('Откройте все разделы и выберите действие для каждой локальной записи');
 const decisions=choices.map(select=>({kind:select.dataset.mergeKind,sourceId:select.dataset.sourceId,
  action:select.value==='add'?'add':'link',...(select.value==='add'?{}:{targetId:select.value.slice(5)})}));
 const bankChoices=[...$('#cloud-import-comparison').querySelectorAll('select[data-bank-account],select[data-bank-operation]')];
 let bankDecisions=null,bankBalances=null;
 if(prepared.preview.bankTransfer){
  if(bankChoices.length!==prepared.snapshot.bankStatements.accounts.length+prepared.snapshot.bankStatements.operations.length||
     bankChoices.some(select=>!select.value))throw Error('Выберите действие для каждого счёта и банковской операции');
  const bankAccounts=bankChoices.filter(select=>select.dataset.bankAccount).map(select=>({
   sourceId:select.dataset.bankAccount,action:select.value.startsWith('add:')?'add':'link',
   ...(select.value.startsWith('add:')?{accountKind:select.value.slice(4)}:{targetId:select.value.slice(5)})}));
  const mapped=new Map(bankAccounts.map(x=>[x.sourceId,x.action==='link'?x.targetId:null]));
  const bankOperations=bankChoices.filter(select=>select.dataset.bankOperation).map(select=>{
   const source=prepared.snapshot.bankStatements.operations.find(x=>x.sourceKey===select.dataset.bankOperation);
   if(select.value.startsWith('link:'))return {sourceKey:source.sourceKey,action:'link',targetId:select.value.slice(5)};
   if(source.kind==='expense'||source.kind==='income'){
    const local=prepared.snapshot,entries=new Map(local.entries.map(x=>[x.id,x]));
    const same=x=>x.date===source.date&&x.amountCents===source.amountCents&&!x.voidedAt;
    const localPaid=(source.kind==='expense'&&local.loanPayments.some(same))||
     local.settlements.some(x=>same(x)&&entries.get(x.entryId)?.kind===source.kind);
    const remote=new Map(prepared.serverEntities.map(x=>[x.id,x]));
    const remotePaid=prepared.serverEntities.some(x=>['settlement','loan_payment'].includes(x.kind)&&
     !x.data.voided_at&&x.data.paid_on===source.date&&x.data.amount_minor===source.amountCents&&
     (x.kind==='loan_payment'?source.kind==='expense':remote.get(x.data.obligation_id)?.data?.direction===source.kind));
    if(localPaid||remotePaid)throw Error('Банковская операция совпадает с фактической записью. Сначала выполните ручную сверку.');
   }
   const account=mapped.get(source.accountId),target=source.targetAccountId?mapped.get(source.targetAccountId):null;
   if(prepared.bankHistory.rows.some(row=>row.source_key===source.sourceKey||
      (account&&source.externalId!==null&&row.account_id===account&&row.external_id===source.externalId)))
    throw Error('Эта банковская операция уже есть на сервере. Выберите связь или разрешите конфликт.');
   const matches=account&&(source.kind!=='transfer'||target)?bankReviewMatches(prepared,source,account,target):[];
   if(matches.length>32||matches.some(x=>x.data.kind==='payment'||x.data.payment_link)||
      (source.kind==='transfer'&&matches.length))
    throw Error('Похожие серверные платежи или переводы требуют ручной сверки до переноса');
   return {sourceKey:source.sourceKey,action:'add',reviewedTransactionIds:matches.map(x=>x.id)};
  });
  bankDecisions={accounts:bankAccounts,operations:bankOperations};
  bankBalances=previewBankBalances(prepared,bankDecisions);
 }
 for(const select of [...choices,...bankChoices])select.disabled=true;
 cloudImportBusy=true;
 let finished=false;
 try{
  if(guestMode||actor!==activeUserId||emailSession.userId!==actor||!await refreshEmailSession())
   throw Error('Сессия изменилась. Проверка остановлена.');
  const reviewed=await withCurrentImportSource(prepared,
   signal=>preparePersonalMergeReviewCandidate({prepared,verifiedActorUserId:actor,
    currentLocalSnapshotMatches:true,decisions,bankDecisions,signal}));
  if(cloudImportController?.signal.aborted||guestMode||activeUserId!==actor||emailSession.userId!==actor)
   throw Error('Сессия изменилась. Проверка остановлена.');
  pendingCloudImport=reviewed;
  for(const select of [...choices,...bankChoices]){
   const decision=document.createElement('p');decision.textContent=select.selectedOptions[0].textContent;
   select.hidden=true;select.after(decision);
  }
  if(bankBalances){
   const details=document.createElement('details'),summary=document.createElement('summary'),list=document.createElement('ul');
   summary.textContent='Итог после переноса по счетам';details.open=true;
   bankBalances.forEach((row,index)=>{const item=document.createElement('li');
    item.textContent=`Счёт №${index+1} ${row.name}: ${row.action==='link'?'серверный остаток':'начальный остаток'} ${rubles(row.before)} → итог ${rubles(row.after)} · резерв ${rubles(row.reserved)}`;
    list.append(item);});
   details.append(summary,list);$('#cloud-import-comparison').append(details);
  }
  $('#cloud-import-heading').textContent='Проверьте план переноса';
  $('#cloud-import-summary').textContent='План подготовлен. Добавить: '+
   Object.values(reviewed.mergeCounts.add).reduce((a,b)=>a+b,0)+', связать с сервером: '+
   Object.values(reviewed.mergeCounts.link).reduce((a,b)=>a+b,0)+
   (reviewed.bankCounts?'. Счета: добавить '+reviewed.bankCounts.accountsAdded+', связать '+reviewed.bankCounts.accountsLinked+
    '; банковские операции: добавить '+reviewed.bankCounts.operationsAdded+', связать '+reviewed.bankCounts.operationsLinked+
    '; проводок '+reviewed.bankCounts.postings:'')+
   '. Все существующие серверные счета, резервы, операции и цели сохраняются. '+
   (prepared.preview.directAccountSource?'Прежние записи останутся на устройстве до отдельного решения. Проверьте также способы оплаты и настройки. ':'Исходная копия сохраняется целиком; дополнительные поля из неё могут быть доступны только в архиве. ')+
   'Сервер повторно проверит связи и ревизию до записи. Пока ничего не отправлено.';
  $('#cloud-import-final-consent').closest('label').hidden=false;
  $('#cloud-import-final-consent').checked=false;
  $('#cloud-import-dialog [data-action="prepare-cloud-merge"]').hidden=true;
  $('#cloud-import-dialog [data-action="confirm-cloud-import"]').disabled=false;
  $('#cloud-import-dialog .dialog-body').scrollTop=0;
  finished=true;
 }finally{if(!finished)for(const select of [...choices,...bankChoices])select.disabled=false;cloudImportBusy=false;}
}
async function confirmCloudImport(){
 if(cloudImportBusy||busy||!canTransferLocalFinance()||!pendingCloudImport)
  throw Error(accountOnlyMode?'Сначала проверьте прежние записи.':'Нет подтверждённого переноса. Сначала проверьте резервную копию.');
 if($('#cloud-import-final-consent').checked!==true)
  throw Error(accountOnlyMode?'Подтвердите перенос записей.':'Требуется отдельное подтверждение сохранённой шифрованной копии');
 const prepared=pendingCloudImport, actor=prepared.actor;
 if(prepared.guestSource&&$('#cloud-import-guest-consent').checked!==true)
  throw Error('Отдельно подтвердите перенос гостевой копии в текущий аккаунт');
 if(prepared.preservedZeroAccountId&&$('#cloud-import-preserve-zero-account').checked!==true)
  throw Error('Отдельно подтвердите сохранение существующего пустого счёта');
 cloudImportBusy=true;
 const button=$('#cloud-import-dialog [data-action="confirm-cloud-import"]');
 button.disabled=true;
 let requested=false;
 try{
  if(guestMode||actor!==activeUserId||emailSession.userId!==actor||
     !await refreshEmailSession()||!canTransferLocalFinance())
   throw Error('Сессия изменилась или перенос недоступен. Перенос отменён.');
  const result=await withCurrentImportSource(prepared,
   signal=>{requested=true;return executeConfirmedPersonalImportCandidate({
    prepared,verifiedActorUserId:actor,currentLocalSnapshotMatches:true,
    explicitFinalConsent:true,
    explicitGuestTransfer:prepared.guestSource ? $('#cloud-import-guest-consent').checked===true : false,
    explicitPreserveZeroAccountConsent:prepared.preservedZeroAccountId ?
     $('#cloud-import-preserve-zero-account').checked===true : false,
    fetchImpl:window.fetch.bind(window),signal,
   });});
  let changedDuringTransfer;
  if(prepared.preview.directAccountSource){
   try{changedDuringTransfer=!sameFinancialJSON((await readAccountOnlySource(actor,accountResetStatus,cloudImportController.signal)).snapshot,prepared.snapshot);}
   catch{changedDuringTransfer=true;}
  }else if(prepared.guestSource){
   try{await withStableImportSnapshot(current=>sameFinancialJSON(current,prepared.snapshot),()=>true,
    {signal:cloudImportController?.signal,guestSource:prepared.guestSource});changedDuringTransfer=false;}
   catch{changedDuringTransfer=true;}
  }else changedDuringTransfer=!sameFinancialJSON(await readState(),prepared.snapshot);
  pendingCloudImport=null;cloudImportFile=null;
  $('#cloud-import-final-consent').checked=false;
  $('#cloud-import-guest-consent').checked=false;$('#cloud-import-guest-row').hidden=true;
  $('#cloud-import-preserve-zero-account').checked=false;
  $('#cloud-import-preserve-row').hidden=true;
  $('#cloud-import-summary').textContent=
   (result.mergeCounts?'Добавлено '+Object.values(result.mergeCounts.add).reduce((a,b)=>a+b,0)+
    ', сопоставлено '+Object.values(result.mergeCounts.link).reduce((a,b)=>a+b,0)+'. ':'Перенесено '+result.recordCount+' записей. ')+
   (result.bankCounts?'Банковские счета: добавлено '+result.bankCounts.accountsAdded+', сопоставлено '+
    result.bankCounts.accountsLinked+'; операции: добавлено '+result.bankCounts.operationsAdded+', сопоставлено '+
    result.bankCounts.operationsLinked+'; проводок '+result.bankCounts.postings+'. ':'')+
   'Сервер вернул точную копию исходных данных. '+
   (result.bankCounts?'Остатки и банковские операции сверены с сервером. ':'')+
   (prepared.preview.directAccountSource?'Записи сверены с аккаунтом. Проверьте настройки и способы оплаты, затем удалите прежние данные устройства.':canLinkAccount()&&!changedDuringTransfer?
    'Локальная бухгалтерия сохранена. Можно подключить устройство к объединённому бюджету.':
    'Локальная бухгалтерия не удалена. Пока синхронизация не включена, не ведите параллельные изменения на разных устройствах.')+
   (changedDuringTransfer?' Локальные данные изменились во время переноса: требуется новое сравнение.':'');
  if(prepared.preview.directAccountSource){
   if(!changedDuringTransfer){
    const next=document.createElement('button');
    next.type='button';next.className='button-primary';next.textContent='Проверить настройки и способы оплаты';
    next.addEventListener('click',()=>{$('#cloud-import-dialog').close();void reviewLegacyPreferences().catch(fail);});
    $('#cloud-import-comparison').append(next);
   }
   window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));
  }else if(canLinkAccount()&&!changedDuringTransfer&&!prepared.guestSource){
   const next=document.createElement('button');
   next.type='button';next.className='button-primary';next.dataset.action='link-after-cloud-import';
   next.textContent='Подключить к объединённому бюджету';$('#cloud-import-comparison').append(next);
  }
  toast(changedDuringTransfer?'Перенос выполнен; нужны повторное сравнение и проверка локальных изменений':'Перенос подтверждён сервером, исходные данные сохранены',changedDuringTransfer?'error':'success');
 }catch(error){
  // A network failure AFTER commit is UNKNOWN. Do not retry automatically.
  pendingCloudImport=null;cloudImportFile=null;cloudImportController?.abort();
  $('#cloud-import-final-consent').checked=false;
  $('#cloud-import-guest-consent').checked=false;$('#cloud-import-guest-row').hidden=true;
  $('#cloud-import-preserve-zero-account').checked=false;
  $('#cloud-import-preserve-row').hidden=true;
  $('#cloud-import-summary').textContent=requested?
   'Результат переноса неизвестен. Локальные данные сохранены. Не повторяйте импорт, '+
   'пока не проверите серверную копию и квитанцию.':
   'Перенос не отправлен. Локальные данные сохранены; проверьте их и подготовьте новый просмотр.';
  throw error;
 }finally{cloudImportBusy=false;button.disabled=true;}
}
async function onFormSubmit(event){
 if(accountOnlyMode)return;
 const form=event.target;
 // A dialog cancel button must use the browser's native method="dialog" close path.
 if(event.submitter?.value==='cancel'&&form.closest('dialog'))return;
 event.preventDefault();if(busy)return;
 try{
  if(form.getAttribute('id')==='entry-form')await saveEntry(form);
  if(form.getAttribute('id')==='payment-method-form')await savePaymentMethodForm(form);
  if(form.getAttribute('id')==='loan-form')await saveLoan(form);
  if(form.getAttribute('id')==='payment-form')await savePayment(form);
  if(form.getAttribute('id')==='settlement-form')await saveSettlement(form);
  if(form.getAttribute('id')==='rename-category-form'){const old=form.elements.old.value,newName=form.elements.newName.value.trim();if(!newName||newName.length>40)throw Error('Введите название категории');if(old.toLowerCase()!==newName.toLowerCase()&&state.categories.some(x=>x.toLowerCase()===newName.toLowerCase()))throw Error('Такая категория уже есть');await mutate(s=>{s.categories=s.categories.map(x=>x===old?newName:x);for(const e of s.entries)if(e.category===old)e.category=newName;audit(s,'category-rename',`Категория «${old}» переименована`);},'Категория обновлена');$('#category-dialog').close();}
  if(form.getAttribute('id')==='category-form'){
   const title=form.elements.namedItem('name').value.trim();if(!title||title.length>40)throw Error('Название категории должно быть от 1 до 40 символов');
   if(state.categories.some(x=>x.toLowerCase()===title.toLowerCase()))throw Error('Такая категория уже существует');
   await mutate(s=>{s.categories.push(title);audit(s,'category',`Добавлена категория: ${title}`);},'Категория добавлена');
   if(form.isConnected)form.reset();
  }
  if(form.getAttribute('id')==='password-form'){
   const passwordInput=form.elements.password,password=passwordInput.value;
   if(password.length<12)throw Error('Пароль должен содержать не менее 12 символов');
   try{
    if(passwordMode==='export')await performBackup(password);
    else if(passwordMode==='verify')await performVerifyBackup(password);
    else if(passwordMode==='cloud')await prepareCloudImport(password);
    else await performRestore(password);
   }finally{passwordInput.value='';}
   if(!form.isConnected)return;
   $('#password-dialog').close();
   if(passwordMode==='cloud'&&pendingCloudImport){
    $('#cloud-import-dialog [data-action="confirm-cloud-import"]').disabled=
     pendingCloudImport.preview.status!=='PREVIEW_ONLY';
    openDialog('#cloud-import-dialog');
   }
  }
 }catch(e){if(state)fail(e);}
}
function bindEvents(){
 window.addEventListener(FAMILY_ACCESS_REJECTED,event=>{
  const scope=selectedFamily();if(scope&&event.detail?.actor===scope.actor&&event.detail?.profileId===scope.profileId)suspendFamilySpace();
 });
 // Safari does not always focus clicked buttons; retain the actual dialog trigger.
 document.addEventListener('click',event=>{
  const button=event.target instanceof Element?event.target.closest('button,[role="button"]'):null;
  if(button)lastDialogActivator=button;
 },true);
 document.addEventListener('click',async event=>{
   if(event.target.closest('#menu-toggle')){
    event.preventDefault();$('.sidebar')?.classList.toggle('open');return;
   }
   if(event.target.closest('#theme-toggle')){
    event.preventDefault();themeSet(document.body.dataset.theme==='dark'?'light':'dark');render();return;
   }
   if(event.target.closest('#top-add')){
    event.preventDefault();if(usingAccountBudget())navigation('obligations');else if(lastStorageContext!==true)openEntry();return;
   }
  const nav=event.target.closest('[data-view]');if(nav){event.preventDefault();navigation(nav.dataset.view);return;}
  const actionEl=event.target.closest('[data-action]');if(actionEl){
   event.preventDefault();
   if(accountOnlyMode&&actionEl.dataset.action==='p5-setup'){
     if(selectedFamily()?.writable===false||!saveDisplay(displayScope(),{setup:'start'})){toast('Не удалось открыть настройку','error');return;}
     navigation('accounts-connected',{kind:'setup',token:++addIntentSequence});return;
   }
   if(accountOnlyMode&&actionEl.dataset.action==='edit-obligation'){
     if(selectedFamily()?.writable===false||!actionEl.dataset.id||!canLinkAccount())return;
     navigation('obligations',{kind:'edit-obligation',recordId:actionEl.dataset.id,token:++addIntentSequence,fromCalendar:ui.view==='calendar',date:actionEl.dataset.date});return;
   }
   if(accountOnlyMode&&actionEl.dataset.action==='show-journal'){
     navigation('accounts-connected',{kind:'journal',token:++addIntentSequence});
     return;
   }
   if(accountOnlyMode&&actionEl.dataset.action==='show-record'){
     navigation(actionEl.dataset.kind==='loan'?'loans':'obligations',{kind:'record',recordId:actionEl.dataset.id,token:++addIntentSequence});
     return;
   }
   if(actionEl.dataset.action==='open-reserves'){
    if(financeReservesEnabled&&!guestMode&&emailSession.userId===activeUserId){
     ui.obligationsSection='reserves';ui.focusReserveId=actionEl.dataset.id||null;
     navigation('obligations');
    }
    return;
   }
   try{await handleAction(actionEl);}catch(e){fail(e);}return;
  }
 });
 document.addEventListener('submit',onFormSubmit);
 $('#entry-form').addEventListener('change',syncEntryPaymentAccess);
 $('#payment-method-type').addEventListener('change',updateMethodType);
 $('#payment-form').addEventListener('input',updatePaymentPreview);
 $('#payment-form').addEventListener('change',updatePaymentPreview);
 $('#payment-loan').addEventListener('change',()=>{const l=state.loans.find(x=>x.id===$('#payment-loan').value);if(l){$('#payment-form').elements.amount.value=numberInput(loanLedger(l,state.loanPayments).monthlyCents);updatePaymentPreview();}});
 $('#password-dialog').addEventListener('close',()=>{
  verifyBackupFile=null;
  $('#verify-backup-file').value='';
 });
 $('#verify-backup-file').addEventListener('change',event=>{
  const file=event.target.files[0];if(!file)return;
  if(file.size>8_000_000){toast('Зашифрованная копия превышает 8 МБ','error');return;}
  verifyBackupFile=file;passwordMode='verify';
  $('#password-heading').textContent='Проверить копию без восстановления';
  $('#password-form').reset();openDialog('#password-dialog');
 });
 $('#restore-file').addEventListener('change',event=>{const file=event.target.files[0];if(!file)return;if(file.size>8_000_000){toast('Файл превышает предел 8 МБ','error');return;}restoreFile=file;passwordMode='import';$('#password-heading').textContent='Восстановить резервную копию';$('#password-form').reset();openDialog('#password-dialog');});
 $('#cloud-import-file').addEventListener('change',event=>{const file=event.target.files[0];if(!file)return;if(file.size>8_000_000){toast('Зашифрованная копия превышает 8 МБ','error');return;}cloudImportFile=file;passwordMode='cloud';$('#password-heading').textContent='Проверить шифрованную копию для переноса';$('#password-form').reset();openDialog('#password-dialog');});
 $('#cloud-import-dialog').addEventListener('close',()=>{
  cloudImportController?.abort();cloudImportController=null;
  pendingCloudImport=null;cloudImportFile=null;directImportSource=false;
  $('#cloud-import-comparison').replaceChildren();
  $('#cloud-import-dialog [data-action="prepare-cloud-merge"]').hidden=true;
  $('#cloud-import-final-consent').checked=false;
  $('#cloud-import-guest-consent').checked=false;$('#cloud-import-guest-row').hidden=true;
  $('#cloud-import-preserve-zero-account').checked=false;
  $('#cloud-import-preserve-row').hidden=true;
 });
 $('#excel-import-dialog').addEventListener('cancel',event=>{if(excelImportSubmitting)event.preventDefault();});
 $('#excel-import-dialog').addEventListener('close',()=>{
  pendingExcelImport=null;
  for(const id of ['#excel-import-summary','#excel-import-items','#excel-import-warnings'])$(id)?.replaceChildren();
 });
 $('#excel-file').addEventListener('change',async event=>{const file=event.target.files[0];if(!file)return;try{await previewExcelImport(file);}catch(e){pendingExcelImport=null;fail(e);}finally{event.target.value='';}});
 $('#schedule-file').addEventListener('change',async event=>{const file=event.target.files[0];if(!file)return;
  try{if(file.size>1_000_000)throw Error('График CSV превышает 1 МБ');const rows=parseSchedule(await file.text());const id=scheduleLoanId;
  await mutate(s=>{const loan=s.loans.find(x=>x.id===id);if(!loan)throw Error('Кредит не найден');loan.schedule=rows;loan.scheduleSource=file.name.slice(0,80);audit(s,'schedule',`Импортирован график из CSV: ${loan.title}, ${rows.length} строк`);},'График импортирован локально');}catch(e){fail(e);}
 });
 window.addEventListener('keydown',e=>{
  if((e.metaKey||e.ctrlKey)&&!['INPUT','TEXTAREA','SELECT'].includes(document.activeElement.tagName)){
   if(e.key.toLowerCase()==='n'){e.preventDefault();if(usingAccountBudget())navigation('obligations');else openEntry();}
   const nums=['overview','calendar','obligations','loans','settings'];if(/^[1-5]$/.test(e.key)){e.preventDefault();navigation(nums[Number(e.key)-1]);}
  }
 });
 window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();installPrompt=e;});
 window.addEventListener('storage',e=>{if(e.key==='fh-theme'&&e.newValue&&['light','dark'].includes(e.newValue)){themeSet(e.newValue);render();}});
 // Revoked sessions on other devices become invalid when this tab is revisited.
 // Concurrent focus/visibility checks share the same request.
 // Account validation remains mandatory BEFORE another read of scoped finance data.
 // Guest and verified account views both refresh on return from offline/other tab.
 let reminderRefresh=null;
 const refreshVisibleLedger=()=>{
  if(reminderRefresh||!state||document.visibilityState!=='visible')return;
  const actor=activeUserId;
  const pending=(async()=>{
   if(!guestMode&&actor&&!await refreshEmailSession())return;
   if(!state||actor!==activeUserId)return;
   if(accountOnlyMode){window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));return;}
   const updated=await readState(); // scopeEpoch protects logout and account switch
   if(!state||actor!==activeUserId)return;
   state=updated;render();
  })();
  reminderRefresh=pending;
  void pending.catch(error=>{if(state)fail(error);}).finally(()=>{
   if(reminderRefresh===pending)reminderRefresh=null;
  });
 };
 // #238: periodically refresh account views, not the independent legacy
 // planner. Revalidate session and reset generation before publishing.
 const foregroundRefresh=createVerifiedForegroundRefresh({
  getTarget:()=>{
   if(guestMode||!state||!activeUserId||emailSession.userId!==activeUserId||
      emailSession.busy||busy||accountResetInProgress||!lastStorageContext||
      navigator.onLine===false||document.visibilityState!=='visible')return null;
   const serverRead=!lastSyncContext&&['overview','calendar','accounts-connected'].includes(ui.view);
   const encryptedRead=lastSyncContext&&(usingAccountBudget()||['cashflow','analytics'].includes(ui.view));
   return serverRead||encryptedRead?activeUserId+':'+ui.view:null;
  },
  verify:()=>refreshEmailSession(),
  publish:()=>window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT)),
 });
 window.setInterval(()=>{void foregroundRefresh();},FOREGROUND_ACCOUNT_REFRESH_MS);
 window.addEventListener('focus',refreshVisibleLedger);
 window.addEventListener('online',refreshVisibleLedger);
 document.addEventListener('visibilitychange',()=>{
  if(document.visibilityState==='visible')refreshVisibleLedger();
 });
 window.addEventListener('pageshow',event=>{
  if(!event.persisted)return;
  if(accountOnlyMode){revokeDisplayedLedger();window.location.reload();return;}
  if(guestMode){
   let stillGuest=false;
   try{stillGuest=sessionStorage.getItem(GUEST_MODE_KEY)==='1';}catch{}
   if(!stillGuest){
    revokeDisplayedLedger();
    window.location.replace('./account.html');
   }
   return;
  }
  if(!activeUserId)return;
  // A restored page from back/forward cache must re-validate authorization
  // before it can show any finance records.
  state=null;
  if(screenRoot){screenRoot.unmount();screenRoot=null;}
  $('#main').textContent='Проверяем доступ к бухгалтерии…';
  void (async()=>{
   if(!await refreshEmailSession())return;
   state=await readState();
   render();
  })().catch(()=>window.location.replace('./account.html'));
 });
 try{channel=new BroadcastChannel('financial-horizon-updates');channel.onmessage=async()=>{if(!state)return;try{if(accountOnlyMode){if(await refreshEmailSession())window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));return;}if(!guestMode&&activeUserId&&!await refreshAccountLinkBoundary())return;state=await readState();render();}catch(e){fail(e);}};}catch{}
}
async function init(){
 try{themeSet(localStorage.getItem('fh-theme')||((window.matchMedia?.('(prefers-color-scheme: dark)').matches)?'dark':'light'));}catch{themeSet('light');}
 // Install native forms before attaching the unchanged delegated listeners.
 if(!financeFormRoots&&typeof createFinanceFormRoots==='function'&&$('#entry-dialog')){
  financeFormRoots=createFinanceFormRoots({
   entry:$('#entry-dialog'),loan:$('#loan-dialog'),payment:$('#payment-dialog'),
   settlement:$('#settlement-dialog'),password:$('#password-dialog'),
  });
  financeFormRoots.mount();
 }
 // Render the native-compatible auxiliary dialogs before binding delegated listeners.
 if(!auxiliaryDialogRoots&&typeof createAuxiliaryDialogRoots==='function'&&$('#payment-methods-dialog')){
  auxiliaryDialogRoots=createAuxiliaryDialogRoots({
   paymentMethods:$('#payment-methods-dialog'),
   excelImport:$('#excel-import-dialog'),
   cloudImport:$('#cloud-import-dialog'),accountOnly:accountOnlyMode,
  });
  auxiliaryDialogRoots.mount();
 }
 bindEvents();
 if('serviceWorker' in navigator&&location.protocol!=='file:')navigator.serviceWorker.register('./sw.js',{scope:'./'}).catch(()=>{});
 try{
  const url=new URL(window.location.href);
  // A successful OAuth callback replaces guest mode with the verified account.
  const oauthSessionChanged=url.searchParams.get('auth')==='success';
  if(oauthSessionChanged){
   forgetOfflineActor();
   try{sessionStorage.removeItem(GUEST_MODE_KEY);}catch{}
   url.searchParams.delete('auth');
   history.replaceState(null,'',url.pathname+url.search+url.hash);
  }
  if(accountOnlyMode){
   guestMode=false;forgetOfflineActor();
   try{sessionStorage.removeItem(GUEST_MODE_KEY);}catch{}
   if(url.searchParams.has('guest')){url.searchParams.delete('guest');history.replaceState(null,'',url.pathname+url.search+url.hash);}
  }else if(url.searchParams.get('guest')==='1'){
   guestMode=true;
   try{sessionStorage.setItem(GUEST_MODE_KEY,'1');}catch{}
   url.searchParams.delete('guest');
   history.replaceState(null,'',url.pathname+url.search+url.hash);
  }else{
   try{guestMode=sessionStorage.getItem(GUEST_MODE_KEY)==='1';}catch{}
  }
  if(guestMode){
   await selectStateScope(null);
  }else{
   // Validate the server session BEFORE reading any account ledger.
   const verified=await emailSession.refresh();
   if(!verified||!emailSession.userId){
    if(accountOnlyMode&&['network','unavailable'].includes(emailSession.lastRefreshFailure)){onErrorNoStorage(Error('Нет связи с сервером. Для работы с бюджетом нужен интернет.'));return;}
    const offlineActor=!accountOnlyMode&&financeSyncEnabled&&['network','unavailable'].includes(emailSession.lastRefreshFailure)?readOfflineActor():null;
    if(offlineActor){startOfflineSync(offlineActor);return;}
    if(!['network','unavailable'].includes(emailSession.lastRefreshFailure))forgetOfflineActor();
    window.location.replace('./account.html');
    return;
   }
   activeUserId=emailSession.userId;
   if(!accountOnlyMode){const previousOfflineActor=readOfflineActor();if(previousOfflineActor&&previousOfflineActor!==activeUserId)forgetOfflineActor(previousOfflineActor);}
   accountResetStatus=emailSession.financeResetEnabled?await readAccountResetStatus(activeUserId):null;
   if(accountOnlyMode){revokeStateScope();await inspectLegacyTransition();}
   else{await reconcileLocalAccountReset(activeUserId,accountResetStatus);await selectStateScope(activeUserId);accountSyncLink=await readAccountSyncLink(activeUserId);}
   try{
    authBroadcast=new BroadcastChannel('fh-auth-session-v2');
    authBroadcast.onmessage=event=>{
     if(event.data?.type==='account-reset'&&event.data.userId===activeUserId){reloadAfterObservedReset(activeUserId);return;}
     if(event.data?.type==='session-changed'||
        (event.data?.type==='logout'&&event.data.userId===activeUserId)){
      forgetOfflineActor(activeUserId);
      revokeDisplayedLedger();
      window.location.replace('./account.html');
     }
    };
    if(oauthSessionChanged)authBroadcast.postMessage({type:'session-changed'});
   }catch{}
  }
  state=accountOnlyMode?emptyState():await readState();
  ui.overviewSource=financeReservesEnabled&&!guestMode&&Boolean(activeUserId)&&emailSession.userId===activeUserId?'server':'local';
  if(accountOnlyMode&&activeUserId&&['payments','goals','budgets','cashflow'].includes(url.searchParams.get('reminder'))){const destination=url.searchParams.get('reminder');
   url.searchParams.delete('reminder');
   history.replaceState(null,'',url.pathname+url.search+url.hash);
   ui.view=destination==='payments'?'obligations':destination;
  }
  render();
  if(accountOnlyMode&&history.state?.fhView)restorePosition(history.state);
  if(!guestMode&&activeUserId){
   try{
    const notice=sessionStorage.getItem(resetNoticeKey(activeUserId));
    sessionStorage.removeItem(resetNoticeKey(activeUserId));
    if(notice==='verified')toast('Финансовые данные аккаунта сброшены');
    else if(notice==='snapshot-unverified')toast('Сервер подтвердил сброс, но новый снимок ещё не проверен','error');
   }catch{}
  }
  $('#save-indicator').textContent=accountOnlyMode?'Бюджет аккаунта':ui.overviewSource==='server'?'Серверный раздел':'Локальная база готова';
 }catch(e){onErrorNoStorage(e);return;}
 if(ui.view==='settings')renderStorageStatus();
}
init();
