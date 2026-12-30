import test from 'node:test';
import assert from 'node:assert/strict';
import {parseBudgetRows,previewImportChanges,readXlsxRows,applyExcelRowReview,applyExcelPaymentReview} from '../excel-import.js';
import {emptyState,getMonthEvents,monthTotals} from '../finance.js';
import {projectPayPeriods,readPayPeriod} from '../src/domain/planner/pay-periods.mjs';
import {projectEstimatedLoanOccurrences} from '../src/domain/cashflow/estimated-loans.ts';

function sampleRows(){
 const r=Array.from({length:30},()=>[]);
 r[0][0]='Кредитная нагрузка';r[0][8]='Зарплата, 15 число';
 r[1][8]='+';r[1][9]=82000;
 r[2][0]='Банк Карта';r[2][1]='Кредитная карта';r[2][2]=250000;r[2][4]=22.9;
 r[3][0]='Банк Дом';r[3][1]='Ипотека';r[3][2]=1700000;r[3][3]=21000;r[3][4]=8.5;r[3][6]=1300000;
 r[4][0]='ИТОГО';
 r[2][8]='Мобильная связь';r[2][9]=850;r[2][10]='22 число';
 r[3][8]='Ипотека';r[3][9]=21000;r[3][10]='24 число';
 r[4][8]='Отпуск';r[4][9]=4500;
 r[5][8]='Остаток:';r[5][9]=100;
 r[14][8]='Аванс, 30 число';r[15][8]='+';r[15][9]=83000;
 r[16][8]='ЖКХ';r[16][9]=7200;
 r[17][8]='Досрочная ипотека';r[17][9]=10000;r[17][10]='11 число';r[17][11]='Досрочный платёж';
 r[18][8]='Подписка';r[18][9]=500;r[18][10]='8-9 число';r[18][11]='Раз в 3 мес';
 r[19][8]='Остаток всего:';r[19][9]=10000;
 return r;
}
test('two-period spreadsheet, loans, income and expenses without duplicate mandatory loan payment',()=>{
 const p=parseBudgetRows(sampleRows(),'2026-11-05');
 assert.equal(p.loans.length,1);
 assert.equal(p.loans[0].openingCents,130000000);
 assert.equal(p.loans[0].paymentCents,2100000);
 assert.equal(p.loans[0].dueDay,24);
 assert.equal(p.entries.filter(x=>x.kind==='income').length,2);
 assert.equal(p.entries.filter(x=>x.kind==='expense').length,5);
 assert.equal(p.entries.find(x=>x.title==='Мобильная связь').date,'2026-11-22');
 assert.equal(p.entries.find(x=>x.title==='Досрочная ипотека').date,'2026-12-11');
 assert.equal(p.entries.find(x=>x.title==='Подписка').recurrence,'monthly');
 assert.equal(p.entries.find(x=>x.title==='Подписка').recurrenceEvery,3);
 assert.equal(p.entries.some(x=>x.title==='Ипотека'),false);
 assert.equal(p.entries.some(x=>x.title==='Остаток всего:'),false);
 assert.ok(p.warnings.some(x=>/лимит карты/i.test(x.message)));
 assert.equal(p.creditReferences.length,1);
 assert.equal(p.creditReferences[0].amountCents,0);
 assert.match(p.creditReferences[0].note,/Лимит, ₽: 250000/);
 assert.match(p.creditReferences[0].note,/Остаток долга, ₽: не указан/);
 assert.ok(p.warnings.some(x=>/двойной/i.test(x.message))===false);
});
test('append-only merge and duplicate detection are idempotent',()=>{
 const p=parseBudgetRows(sampleRows(),'2026-11-05');
 const state=emptyState();
 const diff=previewImportChanges(p,state);
 assert.equal(diff.entries.length,p.entries.length);
 assert.equal(diff.loans.length,1);
 state.entries=diff.entries.map((x,i)=>({...x,id:String(i)}));
 state.loans=diff.loans.map((x,i)=>({...x,id:String(i)}));
 const second=previewImportChanges(p,state);
 assert.equal(second.entries.length,0);
 assert.equal(second.loans.length,0);
 assert.equal(second.duplicates,p.entries.length+p.loans.length);
});
test('first advance import distinguishes a recurring day number from a fixed calendar date', () => {
 const rows = sampleRows();
 rows[16][10] = '10 число';
 rows[17][10] = '11 декабря 2026';
 const parsed = parseBudgetRows(rows, '2026-12-30');
 const payments = parsed.entries.filter(row => ['I17', 'I18'].includes(row.source));
 assert.deepEqual(payments.map(row => [row.source, readPayPeriod(row.note), row.date]), [
  ['I17', 'Аванс', '2027-01-10'],
  ['I18', 'Аванс', '2026-12-11'],
 ]);
});

test('an additional repayment equal to the mandatory instalment stays a separate plan', () => {
 const rows = sampleRows();
 rows[17][9] = rows[3][3];
 const parsed = parseBudgetRows(rows, '2026-12-30');
 assert.deepEqual(parsed.loans.map(row => [row.source, readPayPeriod(row.note), row.paymentCents]),
  [['A4', 'Зарплата', 2_100_000]]);
 assert.deepEqual(parsed.entries.filter(row => ['I4', 'I18'].includes(row.source))
  .map(row => [row.source, readPayPeriod(row.note), row.amountCents]),
  [['I18', 'Аванс', 2_100_000]]);
 assert.deepEqual(parsed.reconciliation.map(row => row.loanExpensesCents), [2_100_000, 0]);
});
test('file parser rejects oversized payload and unsupported workbook format safely',async()=>{
 await assert.rejects(readXlsxRows(new Uint8Array([1,2,3,4,5])));
 await assert.rejects(readXlsxRows(new Uint8Array(4_000_001)));
 assert.throws(()=>parseBudgetRows([['not a budget']],'2026-11-05'));
});
test('February day clamps without invalid calendar dates',()=>{
 const p=parseBudgetRows(sampleRows(),'2027-02-05');
 const second=p.entries.find(x=>x.title==='Аванс');
 assert.equal(second.date,'2027-02-28');
});

test('loan due date follows second pay period when day is absent',()=>{
 const rows=sampleRows();
 rows[4][0]='Условный кредитор';rows[4][1]='Рассрочка';rows[4][3]=3000;rows[4][4]=0;rows[4][6]=60000;
 rows[5][0]='ИТОГО';
 rows[19][8]='Долг условному кредитору';rows[19][9]=3000;
 rows[20]=[];rows[20][8]='Остаток всего:';
 const p=parseBudgetRows(rows,'2026-11-05');
 const mom=p.loans.find(l=>l.title.includes('Условный кредитор'));
 assert.ok(mom);
 assert.equal(mom.dueDay,30);
 assert.equal(p.entries.some(e=>e.title==='Долг условному кредитору'),false);
});

test('total forecast counts mandatory loan once and includes extra planned payment',()=>{
 const parsed=parseBudgetRows(sampleRows(),'2026-11-05');
 const state=emptyState();
 state.entries=parsed.entries.map((x,i)=>({...x,id:'e'+i}));
 state.loans=parsed.loans.map((x,i)=>({...x,id:'l'+i}));
 const totals=monthTotals(getMonthEvents(state,'2026-11'));
 assert.equal(totals.incomeCents,16500000);
 assert.equal(totals.expenseCents,1255000+2100000);
 assert.equal(totals.netPlanCents,13145000);
 const december=getMonthEvents(state,'2026-12');
 assert.equal(monthTotals(december).expenseCents,2305000+2100000);
 assert.deepEqual(december.filter(x=>x.date<'2026-12-15').map(x=>[x.title,x.date]),
  [['Подписка','2026-12-08'],['Досрочная ипотека','2026-12-11']]);
 const periods=projectPayPeriods(state,'2026-11','profile');
 assert.equal(periods.reduce((sum,row)=>sum+row.netCents,0),12095000);
 assert.deepEqual(periods.map(x=>[x.name,x.expenseCents]),[['Зарплата',2635000],['Аванс',1770000]]);
});

test('monthly provisions remain monthly when the explicit bill and period agree',()=>{
 const rows=sampleRows();
 rows[18][9]=4800;rows[18][11]='14400 раз в 3 мес';
 rows[19][8]='Периодический расход';rows[19][9]=6100;rows[19][11]='12200 раз в 2-3 месяца';
 rows[20]=[];rows[20][8]='Остаток';rows[20][9]=54900;
 const p=parseBudgetRows(rows,'2026-11-05');
 assert.equal(p.entries.find(x=>x.title==='Подписка').recurrence,'monthly');
 assert.equal(p.entries.find(x=>x.title==='Периодический расход').recurrence,'monthly');
 assert.equal(p.entries.find(x=>x.title==='Периодический расход').amountCents,610000);
 assert.ok(p.warnings.some(x=>/подтверждения резерва/.test(x.message)));
});
test('source reconciliation exposes blank rows, loan allocations and inconsistent cached balances',()=>{
 const rows=sampleRows();
 rows[5][8]='Годовой расход';rows[5][10]='7 апреля';rows[5][11]='6000 в год';rows[5][12]='уже есть';rows[5][9]=null;
 rows[6][8]='Остаток';rows[6][9]=55500;
 const p=parseBudgetRows(rows,'2026-11-05');
 const first=p.reconciliation[0];
 assert.equal(first.incomeCents,8200000);
 assert.equal(first.sourceExpensesCents,2635000);
 assert.equal(first.loanExpensesCents,2100000);
 assert.equal(first.plannedExpensesCents,535000);
 assert.equal(first.calculatedBalanceCents,5565000);
 assert.equal(first.sourceBalanceCents,5550000);
 assert.equal(first.unresolvedRows,1);
 assert.ok(p.warnings.some(x=>x.source==='I6'&&/уже есть/.test(x.message)));
 assert.ok(p.warnings.some(x=>/Остаток XLSX отличается/.test(x.message)));
});

test('explicit calendar dates survive import, annual and multi-month schedules remain distinct',()=>{
 const rows=sampleRows();
 rows[2][10]='7 апреля';rows[2][11]='раз в год';
 rows[17][10]='9 января 2028';
 const p=parseBudgetRows(rows,'2026-11-05');
 const annual=p.entries.find(x=>x.title==='Мобильная связь');
 assert.equal(annual.date,'2027-04-07');
 assert.equal(annual.recurrence,'yearly');
 assert.equal(p.entries.find(x=>x.title==='Досрочная ипотека').date,'2028-01-09');
 const state=emptyState();state.entries=p.entries.map((x,i)=>({...x,id:'p'+i}));
 assert.equal(getMonthEvents(state,'2027-01').some(x=>x.title==='Подписка'),false);
 assert.equal(getMonthEvents(state,'2027-02').some(x=>x.title==='Подписка'),false);
 assert.equal(getMonthEvents(state,'2027-03').find(x=>x.title==='Подписка').date,'2027-03-08');
 assert.equal(getMonthEvents(state,'2027-04').some(x=>x.title==='Мобильная связь'),true);
});

test('blank annual allocation can be preserved with no cash effect or explicitly added to the plan',()=>{
 const rows=sampleRows();
 rows[5][8]='Годовой расход';rows[5][9]=null;rows[5][10]='7 апреля';
 rows[5][11]='8400 в год / 700 в мес';rows[5][12]='уже есть';
 rows[6][8]='Остаток';rows[6][9]=55650;
 rows[19][8]='Остаток';rows[19][9]=65300;
 rows[20][8]='Остаток всего';rows[20][9]=120950;
 const p=parseBudgetRows(rows,'2026-11-05');
 const draft=p.reviewRows[0];
 assert.equal(draft.source,'I6');
 assert.equal(draft.suggestedAmountCents,70000);
 assert.match(draft.note,/уже есть/);
 assert.equal(p.entries.some(e=>e.source==='I6'),false);
 assert.equal(p.sourceTotalCents,12095000);
 assert.equal(p.calculatedTotalCents,12095000);
 assert.throws(()=>applyExcelRowReview(p,[]));
 const choice={source:'I6',date:'2027-04-07',recurrence:'yearly',recurrenceEvery:1};
 const kept=applyExcelRowReview(p,[{...choice,action:'keep-note'}]);
 const added=applyExcelRowReview(p,[{...choice,action:'add',amountCents:840000}]);
 assert.equal(kept.entries.find(e=>e.source==='I6').amountCents,0);
 assert.equal(added.entries.find(e=>e.source==='I6').amountCents,840000);
 assert.match(kept.entries.find(e=>e.source==='I6').note,/уже есть/);
 assert.equal(kept.reviewRows.length,0);
 assert.equal(p.reviewRows.length,1);
 assert.throws(()=>applyExcelRowReview(p,[{...choice,action:'add',amountCents:-1}]));
});

test('partial payment from Excel remains a note until exact amount and date are confirmed',()=>{
 const rows=sampleRows();
 rows[2][11]='150 оператор А (уже оплатил), 700 оператор Б';
 const parsed=parseBudgetRows(rows,'2026-11-05');
 assert.equal(parsed.paymentReviewRows.length,1);
 assert.equal(parsed.paymentReviewRows[0].suggestedAmountCents,15000);
 assert.equal(parsed.entries.find(x=>x.source==='I3').amountCents,85000);
 assert.throws(()=>applyExcelPaymentReview(parsed,[{source:'I3',action:'paid',amountCents:15000,date:''}]));
 assert.throws(()=>applyExcelPaymentReview(parsed,[{source:'I3',action:'paid',amountCents:15000,date:'2026-11-06'}]));
 const note=applyExcelPaymentReview(parsed,[{source:'I3',action:'note'}]);
 assert.deepEqual(note.settlements,[]);
 const paid=applyExcelPaymentReview(parsed,[{source:'I3',action:'paid',amountCents:15000,date:'2026-11-04'}]);
 assert.deepEqual(paid.settlements,[{source:'I3',entrySource:'I3',occurrence:'2026-11',date:'2026-11-04',amountCents:15000}]);
});

test('monthly allocation starts in import month even when the full bill is due later',()=>{
 const rows=sampleRows();
 rows[18][9]=4800;rows[18][10]='7 апреля';rows[18][11]='14400 раз в 3 мес';
 const parsed=parseBudgetRows(rows,'2026-12-14');
 const entry=parsed.entries.find(x=>x.title==='Подписка');
 assert.equal(entry.date,'2026-12-30');
 assert.equal(entry.recurrence,'monthly');
 assert.equal(entry.amountCents,480000);
 assert.match(entry.note,/Срок из Excel: 7 апреля/);
 const state=emptyState();state.entries=parsed.entries.map((x,i)=>({...x,id:'p'+i}));
 for(const month of ['2026-12','2027-01','2027-02','2027-03','2027-04']){
  const events=getMonthEvents(state,month).filter(x=>x.title==='Подписка');
  assert.equal(events.length,1);
  assert.equal(events[0].plannedCents,480000);
 }
});

test('advance loan starts with the referenced instalment, leaving debt and separate extra plan intact', () => {
 const rows=sampleRows();
 rows[3][8]='';
 rows[16][8]='Ипотека';
 rows[16][9]=21000;
 rows[16][10]='10 число';
 rows[16][11]='Комментарий из файла';
 const parsed=parseBudgetRows(rows,'2026-12-30');
 const planner={...emptyState(),entries:parsed.entries.map(e=>({...e,id:e.source})),
  loans:parsed.loans.map(l=>({...l,id:l.source}))};
 const loan=planner.loans[0];
 assert.equal(loan.asOfDate,'2026-12-30');
 assert.equal(loan.openingCents,130000000);
 assert.match(loan.note,/Комментарий из файла/);
 assert.equal(getMonthEvents(planner,'2026-12').some(e=>e.source==='loan'),false);
 const advance=projectPayPeriods(planner,'2026-12','A').find(row=>row.name==='Аванс');
 assert.deepEqual(advance.assignments.filter(e=>e.category==='Кредиты').map(e=>[e.source,e.id,e.date]),
  [['loan','A4','2027-01-10'],['entry','I18','2027-01-11']]);
 assert.deepEqual(projectEstimatedLoanOccurrences(planner.loans,[],loan.asOfDate,'2027-01-31')
   .map(e=>[e.loanId,e.date,e.remainingCents]),[['A4','2027-01-10',2100000]]);
 assert.deepEqual(planner.loanPayments,[]);
});

test('ambiguous loan references require a decision and cannot silently duplicate a payment',()=>{
 const rows=sampleRows();
 rows[4][0]='Второй банк';rows[4][1]='Ипотека';rows[4][3]=21000;rows[4][4]=0;rows[4][6]=350000;
 rows[5][0]='ИТОГО';
 const parsed=parseBudgetRows(rows,'2026-12-01');
 assert.deepEqual(parsed.loans.map(l=>readPayPeriod(l.note)),['','']);
 assert.equal(parsed.entries.some(row=>row.source==='I4'),false);
 assert.equal(parsed.reviewRows.find(row=>row.source==='I4').suggestedAmountCents,2100000);
 assert.throws(()=>applyExcelRowReview(parsed,[]));
 assert.equal(applyExcelRowReview(parsed,[{source:'I4',action:'skip'}]).reviewRows.length,0);
});

test('short first month retains the original paydays, debits and preview totals after import',()=>{
 for(const [year,end] of [['2027','28'],['2028','29']]){
  const rows=sampleRows();
  rows[16][10]='29 марта '+year;rows[16][11]='Разово';
  const parsed=parseBudgetRows(rows,year+'-02-01');
  const diff=previewImportChanges(parsed,emptyState());
  const state={...emptyState(),entries:diff.entries.map(e=>({...e,id:e.source}))};
  const get=month=>projectPayPeriods(state,year+'-'+month,'profile').find(e=>e.name==='Аванс');
  assert.equal(get('02').date,year+'-02-'+end);
  assert.equal(get('03').date,year+'-03-30');
  assert.deepEqual(get('02').assignments.filter(e=>e.title==='ЖКХ').map(e=>e.date),[year+'-03-29']);
  assert.ok(!get('03').assignments.some(e=>e.title==='ЖКХ'));
  assert.equal(diff.incomeCents,16500000);
  assert.equal(previewImportChanges(parsed,state).entries.length,0);
  const old=previewImportChanges(parseBudgetRows(rows,year+'-01-01'),emptyState());
  assert.equal(previewImportChanges(parsed,{...emptyState(),entries:old.entries})
   .entries.filter(e=>e.kind==='income').length,0);
 }
 const rows=sampleRows();
 rows[16][10]='29 число';
 const parsed=parseBudgetRows(rows,'2027-01-30');
 const planner={...emptyState(),entries:parsed.entries.map(e=>({...e,id:e.source}))};
 assert.deepEqual(['02','03','04'].map(m=>getMonthEvents(planner,'2027-'+m)
  .filter(e=>e.title==='ЖКХ').map(e=>e.date)),[['2027-02-28'],['2027-03-29'],['2027-04-29']]);
});

test('legacy guest schedules cover new first dates without adding another recurring expense',()=>{
 const rows=sampleRows();
 rows[16][10]='10 число';
 const parsed=parseBudgetRows(rows,'2026-12-30');
 const current=parsed.entries.find(e=>e.source==='I17');
 const saved={...current,id:'old',date:'2026-12-10'};
 const prior=structuredClone(saved);
 const diff=previewImportChanges(parsed,{...emptyState(),entries:[saved]});
 assert.ok(!diff.entries.some(e=>e.source==='I17'));
 assert.deepEqual(saved,prior);
});

test('an abbreviated loan reference must not silently add an ordinary payment twice',()=>{
 const rows=sampleRows();
 rows[3][0]='Сбербанк';rows[3][1]='Потребительский кредит';rows[3][3]=2500;rows[3][6]=50000;rows[3][8]='';
 rows[16][8]='Кредит Сбер';rows[16][9]=2500;rows[16][10]='10 число';
 const parsed=parseBudgetRows(rows,'2026-12-30');
 assert.equal(parsed.loans.length,1);
 assert.ok(!parsed.entries.some(e=>e.source==='I17'));
 assert.deepEqual(parsed.reviewRows.map(e=>e.source),['I17']);
 assert.throws(()=>applyExcelRowReview(parsed,[]));
});

test('adding a comment before imported loan metadata cannot create an overdue instalment',()=>{
 const rows=sampleRows();
 rows[3][8]='';rows[16][8]='Ипотека';rows[16][9]=21000;rows[16][10]='10 число';
 const loan=parseBudgetRows(rows,'2026-12-30').loans[0];
 loan.note=loan.note.replace('Первый взнос','Моя заметка\nПервый взнос');
 const state={...emptyState(),loans:[{...loan,id:'saved'}]};
 assert.equal(getMonthEvents(state,'2026-12').length,0);
 assert.equal(getMonthEvents(state,'2027-01')[0].date,'2027-01-10');
});

test('a same-amount one-time service is not the loan of the same brand',()=>{
 const rows=sampleRows();
 rows[3][0]='МТС';rows[3][1]='Рассрочка';rows[3][3]=2500;rows[3][6]=50000;rows[3][8]='';
 for(const name of ['Связь МТС','Платёж за связь МТС','Взнос за связь МТС']){
  rows[16][8]=name;rows[16][9]=2500;rows[16][10]='10 число';rows[16][11]='Разово';
  const parsed=parseBudgetRows(rows,'2026-12-30');
  assert.equal(readPayPeriod(parsed.loans[0].note),'');
  assert.equal(parsed.entries.find(e=>e.source==='I17').recurrence,'once');
 }
});

test('a loan reference before the opening balance requires review on its actual date',()=>{
 const rows=sampleRows();
 rows[3][10]='10 ноября 2026';
 const parsed=parseBudgetRows(rows,'2026-12-30');
 assert.equal(readPayPeriod(parsed.loans[0].note),'');
 assert.equal(parsed.reviewRows.find(e=>e.source==='I4').date,'2026-11-10');
 assert.ok(parsed.warnings.some(w=>w.source==='I4'&&w.message.includes('раньше месяца')));
 assert.throws(()=>applyExcelRowReview(parsed,[]));
});

test('two equal expenses landing on February 28 retain both nominal days after preview and reimport',()=>{
 const rows=sampleRows();
 for(const [i,day] of [[16,29],[17,30]]){
  rows[i][8]='Взнос';rows[i][9]=2500;rows[i][10]=day+' число';rows[i][11]='';
 }
 rows[18]=[];
 const parsed=parseBudgetRows(rows,'2027-02-01');
 const diff=previewImportChanges(parsed,emptyState());
 const saved={...emptyState(),entries:diff.entries.map(({source,...row})=>({...row,id:source}))};
 const dates=m=>getMonthEvents(saved,'2027-'+m).filter(e=>e.title==='Взнос').map(e=>e.date);
 assert.deepEqual(dates('02'),['2027-02-28','2027-02-28']);
 assert.deepEqual(dates('03'),['2027-03-29','2027-03-30']);
 assert.equal(projectPayPeriods(saved,'2027-02','A').find(e=>e.name==='Аванс').expenseCents,750000);
 assert.equal(previewImportChanges(parsed,saved).entries.length,0);
 const old={...saved,entries:saved.entries.filter(e=>e.title!=='Взнос'||e.note.includes('29 число'))};
 assert.deepEqual(previewImportChanges(parsed,old).entries.map(e=>e.date),['2027-02-28','2027-03-30']);
 const prior={...saved,entries:[{...old.entries.find(e=>e.title==='Взнос'),recurrence:'monthly',
  date:'2027-01-28',note:'Расчётный период: Аванс\nСрок из Excel: 28 число'}]};
 assert.equal(previewImportChanges(parsed,prior).entries.filter(e=>e.title==='Взнос').length,4);
 rows[16][10]=29;rows[17][10]=30;
 const numeric=parseBudgetRows(rows,'2027-02-01');
 assert.equal(previewImportChanges(numeric,saved).entries.length,0);
 assert.deepEqual(previewImportChanges(numeric,old).entries.map(e=>e.date),['2027-02-28','2027-03-30']);
});

test('an annual day 29 imported for a short February recovers leap day and the correct advance',()=>{
 const rows=sampleRows();
 rows[16][10]='29 число';rows[16][11]='Раз в год';
 const parsed=parseBudgetRows(rows,'2027-01-30');
 const snapshot={...emptyState(),entries:previewImportChanges(parsed,emptyState()).entries.map(e=>({...e,id:e.source}))};
 for(const [year,day] of [['2027','28'],['2028','29'],['2029','28'],['2032','29']]){
  const months=['01','02'].map(m=>projectPayPeriods(snapshot,year+'-'+m,'p')
   .find(e=>e.name==='Аванс').assignments.filter(e=>e.title==='ЖКХ').map(e=>e.date));
  assert.deepEqual(months,[[],[year+'-02-'+day]]);
 }
 assert.equal(previewImportChanges(parsed,snapshot).entries.length,0);
});

test('legacy payroll import retains old February income and interval phase without a second plan',()=>{
 for(const [year,last] of [['2027','28'],['2028','29']]){
  const rows=sampleRows();
  const saved={...emptyState(),entries:[{id:'advance',title:'Аванс',kind:'income',
   amountCents:8300000,category:'Работа',date:year+'-02-'+last,recurrence:'monthly',
   note:'Расчётный период: Аванс'}]};
  const before=structuredClone(saved);
  for(const month of ['02','03']){
   const diff=previewImportChanges(parseBudgetRows(rows,year+'-'+month+'-05'),saved);
   assert.ok(!diff.entries.some(e=>e.title==='Аванс'));
   assert.ok(diff.warnings.some(w=>w.source==='I16'&&w.message.includes('график')));
  }
  assert.deepEqual(saved,before);
 }
 const rows=sampleRows();
 rows[18][10]='10 число';
 const parsed=parseBudgetRows(rows,'2027-01-30');
 const old={...emptyState(),entries:[{id:'bill',title:'Подписка',kind:'expense',
  amountCents:50000,category:'Подписки',date:'2027-01-10',recurrence:'monthly',recurrenceEvery:3,
  note:'Расчётный период: Аванс\nСрок из Excel: 10 число\nКомментарий: Раз в 3 мес'}]};
 const before=structuredClone(old);
 assert.ok(!previewImportChanges(parsed,old).entries.some(e=>e.title==='Подписка'));
 assert.deepEqual(old,before);
 const other={...old,entries:[{...old.entries[0],note:old.entries[0].note.replace('Аванс','Зарплата')}]};
 assert.ok(previewImportChanges(parsed,other).entries.some(e=>e.title==='Подписка'));
});

test('preview recognises a split schedule before its next quarterly date and numeric text from old imports',()=>{
 const rows=sampleRows();
 rows[18][10]='29';
 const feb=parseBudgetRows(rows,'2027-02-05');
 const initial=previewImportChanges(feb,emptyState()).entries.filter(e=>e.source.startsWith('I19'));
 assert.deepEqual(initial.map(e=>e.date),['2027-02-28','2027-05-29']);
 const saved={...emptyState(),entries:initial.map(({source,...e})=>({...e,id:source}))};
 const march=parseBudgetRows(rows,'2027-03-05');
 const next=state=>previewImportChanges(march,state).entries.filter(e=>e.title==='Подписка');
 assert.deepEqual(next(saved),[]);
 const old={...saved,entries:[{...saved.entries[1],date:'2027-01-30'}]};
 assert.deepEqual(next(old),[]);
 assert.deepEqual(next({...saved,entries:[saved.entries[1]]}).map(e=>e.date),['2027-04-29']);
});
