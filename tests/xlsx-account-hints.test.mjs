import test from 'node:test';
import assert from 'node:assert/strict';
import {importedReserveHints} from '../src/domain/reserves/xlsx-account-hints.mjs';
const date='2026-12-14';
const obligation=(id,note,amount=0)=>({id,kind:'obligation',data:{title:'Synthetic '+id,
 note,direction:'expense',deleted_at:null,amount_minor:amount,recurrence_unit:'month',recurrence_every:1}});
test('recover reserve drafts after a reload using only server notes',()=>{
 const rows=[
  obligation('annual','Срок из Excel: 7 апреля\nКомментарий: 8400 в год / 700 в мес\nОтметка: уже есть'),
  obligation('exact','Комментарий: 9600 раз в 3 мес',320000),
  obligation('range','Комментарий: 12000 раз в 2-3 месяца',600000),
  obligation('complex','Срок из Excel: 8 мая\nКомментарий: В год 8200 + 500 справка / 750 в мес'),
  obligation('ordinary','Комментарий: Домашний интернет',70000),
 ];
 const [annual,exact,range,complex]=importedReserveHints(rows,date);
 assert.equal(annual.periodMonths,12);assert.equal(annual.targetCents,840000);
 assert.equal(annual.monthlyCents,70000);assert.equal(annual.firstDueOn,'2027-04-07');
 assert.equal(annual.openingCents,null);
 assert.equal(exact.periodMonths,3);assert.equal(exact.monthlyCents,320000);
 assert.equal(range.periodMonths,null);assert.equal(range.targetCents,1200000);
 assert.equal(range.monthlyCents,600000);
 assert.equal(complex.periodMonths,12);assert.equal(complex.targetCents,null);
 assert.equal(complex.monthlyCents,75000);assert.equal(complex.firstDueOn,'2027-05-08');
 assert.equal(importedReserveHints(rows,date).length,4);
 assert.equal(importedReserveHints([...rows,{kind:'reserve',data:{obligation_id:'annual'}},
  {kind:'settlement',data:{obligation_id:'exact'}}],date).length,2);
});
test('a whole periodic bill is not assumed to be a monthly contribution',()=>{
 const x=obligation('bill','Комментарий: 9000 раз в 3 мес',900000);
 assert.equal(importedReserveHints([x],date)[0].monthlyCents,null);
});
