import test from 'node:test';
import assert from 'node:assert/strict';
import {previewAccountExcelChanges,prepareAccountExcelImportCandidate,
  executeAccountExcelImportCandidate} from '../src/cloud/excel-account-import.mjs';

const actor='a'.repeat(32),profile='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const origin='https://example.invalid';
const sample=()=>({format:'two-paydays',asOfDate:'2026-12-13',warnings:[],
 entries:[
  {title:'Интернет',kind:'expense',amountCents:85000,date:'2026-12-22',recurrence:'monthly',category:'Связь',source:'I3'},
  {title:'Разово',kind:'expense',amountCents:15000,date:'2026-12-22',recurrence:'once',category:'Другое',source:'I4'},
 ],
 loans:[{title:'Банк - Кредит',openingCents:10000000,paymentCents:500000,apr:12,
  termMonths:24,asOfDate:'2026-12-13',dueDay:20,schedule:[],source:'A3'}],
});
const obligation=(title,recurrence_unit,starts_on,amount_minor,recurrence_every=1)=>({
 kind:'obligation',data:{title,direction:'expense',amount_minor,starts_on,recurrence_unit,
  recurrence_every,category:'Другое',deleted_at:null},
});
test('account Excel compares recurring dates against confirmed server records, not an empty local budget',()=>{
 const parsed=sample(),entities=[
  obligation('Интернет','month','2026-10-22',85000),
  obligation('Разово','none','2026-11-22',15000),
  {kind:'loan',data:{title:'Банк - Кредит',opening_minor:9000000,payment_minor:500000,apr_basis_points:1200,deleted_at:null}},
 ];
 const before=structuredClone({parsed,entities});
 const result=previewAccountExcelChanges(parsed,entities);
 assert.deepEqual(result.entries.map(x=>x.title),['Разово']);
 assert.equal(result.loans.length,0);
 assert.equal(result.duplicates,2);
 assert.deepEqual({parsed,entities},before);
 const different=previewAccountExcelChanges(parsed,[obligation('Интернет','month','2026-10-22',85000,2)]);
 assert.equal(different.entries.length,2);
});
test('duplicate loan rows in one XLSX cannot make an atomic import fail',()=>{
 const parsed=sample();
 parsed.loans.push({...parsed.loans[0],source:'A4'});
 const result=previewAccountExcelChanges(parsed,[]);
 assert.equal(result.loans.length,1);
 assert.equal(result.duplicates,1);
});
test('equal savings from different paydays survive preview while a second import adds neither', () => {
 const parsed = sample();
 parsed.loans = [];
 parsed.entries = ['Зарплата', 'Аванс'].map((period, index) => ({
  title:'Накопления', kind:'expense', category:'Накопления', amountCents:50_000,
  date:'2027-01-11', recurrence:'monthly', source:index ? 'I9' : 'I3',
  note:'Расчётный период: ' + period + '\nКомментарий: общая цель',
 }));
 const saved = parsed.entries.map((entry, index) => {
  const record = obligation(entry.title, 'month', entry.date, entry.amountCents);
  return {id:String(index), ...record, data:{...record.data, note:entry.note}};
 });
 const sources = records => previewAccountExcelChanges(parsed, records).entries.map(row => row.source);
 assert.deepEqual(sources([]), ['I3', 'I9']);
 assert.deepEqual(sources([saved[0]]), ['I9']);
 assert.deepEqual(sources([saved[1]]), ['I3']);
 assert.deepEqual(sources(saved), []);
});
function mockFetch(calls,serverProfile=profile){
 return async(url,init)=>{
  const path=new URL(url).pathname;
  calls.push({path,init});
  const reply=(value,headers={})=>new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json',...headers}});
  if(path==='/api/auth/email/me')return reply({authenticated:true,user:{id:actor}});
  if(path==='/api/auth/email/finance/session')return reply({ok:true,profile_id:serverProfile,
   sync_allowed_v1:true,payment_guard_v1:true,sync_profile_fence_v1:true,sync_cancel_fence_v1:true,planner_commands_v1:true});
  if(path==='/api/finance/v1/state')return reply({schema_version:1,profile_id:serverProfile,currency:'RUB',
   revision:0,entities:[],next_cursor:null},{ETag:'"fh.1.0.0123456789abcdef"'});
  throw Error('Unexpected request');
 };
}
test('Excel preparation pins file provenance, actor and profile without sending a financial mutation',async()=>{
 const signal=new AbortController().signal,calls=[];
 const options={parsed:sample(),fileBytes:new Uint8Array([1,2,3]).buffer,
  verifiedActorUserId:actor,profileId:profile,origin,fetchImpl:mockFetch(calls),signal};
 const {prepared,diff}=await prepareAccountExcelImportCandidate(options);
 assert.equal(diff.entries.length,2);
 assert.equal(diff.loans.length,1);
 assert.equal(prepared.preview.status,'MERGE_PREVIEW_ONLY');
 assert.equal(prepared.payload.manifest.schema_version,2);
 assert.equal(prepared.payload.manifest.external_encrypted_backup_checked,false);
 assert.equal(prepared.payload.manifest.source_retained_until_verified,true);
 assert.equal(prepared.payload.manifest.source_scope,'account:'+actor);
 assert.equal(prepared.payload.manifest.rows.length,3);
 assert(prepared.payload.manifest.rows.every(x=>x.decision==='add'&&/^xlsx:[a-f0-9]{64}:[AI]\d+$/.test(x.source_record_id)));
 assert(Object.isFrozen(prepared.payload.manifest.rows));
 assert(Object.isFrozen(prepared.snapshot));
 assert(calls.every(x=>!x.path.includes('/import/')));
 const again=await prepareAccountExcelImportCandidate(options);
 assert.deepEqual(again.prepared.payload.manifest,prepared.payload.manifest);
 const count=calls.length;
 await assert.rejects(executeAccountExcelImportCandidate({prepared,verifiedActorUserId:actor,
  profileId:profile,explicitConsent:false,fetchImpl:options.fetchImpl,signal}),/Подтвердите/);
 assert.equal(calls.length,count);
 await assert.rejects(prepareAccountExcelImportCandidate({...options,
  fetchImpl:mockFetch(calls,'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')}),/профиль изменился/);
});

test('future monthly server obligation must not suppress a current-period Excel expense',()=>{
 const parsed=sample();
 const result=previewAccountExcelChanges(parsed,[obligation('Интернет','month','2027-01-22',85000)]);
 assert.equal(result.entries.length,2);
 assert.equal(result.duplicates,0);
 const current=previewAccountExcelChanges(parsed,[obligation('Интернет','month','2026-12-22',85000)]);
 assert.equal(current.entries.length,1);
 assert.equal(current.duplicates,1);
});

test('interval-aware matching detects active multi-month schedules, not other frequencies or phases',()=>{
 const parsed=sample();
 parsed.entries[0].recurrenceEvery=3;
 const same=previewAccountExcelChanges(parsed,[obligation('Интернет','month','2026-09-22',85000,3)]);
 assert.equal(same.entries.length,1);
 for(const [date,every] of [['2026-10-22',3],['2026-09-22',1],['2027-03-22',3]]){
  const diff=previewAccountExcelChanges(parsed,[obligation('Интернет','month',date,85000,every)]);
  assert.equal(diff.entries.length,2);
 }
});

test('credit reference stays noncash and is not duplicated on another date',()=>{
 const parsed=sample();
 const reference={title:'Synthetic credit limit',kind:'expense',amountCents:0,date:'2026-12-13',
  recurrence:'once',category:'Кредитные лимиты',note:'Synthetic limit',source:'A4'};
 parsed.creditReferences=[reference];
 const result=previewAccountExcelChanges(parsed,[]);
 assert.equal(result.entries.length,3);
 assert.equal(result.expenseCents,100000);
 const prior=obligation(reference.title,'none','2026-11-13',0);
 prior.data.category=reference.category;prior.data.note=reference.note;
 const repeat=previewAccountExcelChanges(parsed,[prior]);
 assert.equal(repeat.entries.length,2);
 assert.equal(repeat.duplicates,1);
});
test('confirmed historical payment is linked to the imported entry and never staged alone',async()=>{
 const parsed=sample();
 parsed.settlements=[{source:'I3',entrySource:'I3',occurrence:'2026-12',date:'2026-12-12',amountCents:15000}];
 const signal=new AbortController().signal,calls=[];
 const {prepared,diff}=await prepareAccountExcelImportCandidate({parsed,fileBytes:new Uint8Array([1,2,3]).buffer,
  verifiedActorUserId:actor,profileId:profile,origin,fetchImpl:mockFetch(calls),signal});
 assert.equal(diff.settlements.length,1);
 assert.equal(prepared.snapshot.settlements[0].entryId,prepared.snapshot.entries[0].id);
 assert.equal(prepared.snapshot.settlements[0].amountCents,15000);
 assert.equal(prepared.payload.manifest.rows.filter(x=>x.record_type==='settlements').length,1);
 const repeat=previewAccountExcelChanges(parsed,[obligation('Интернет','month','2026-12-22',85000)]);
 assert.equal(repeat.settlements.length,0);
 assert.ok(repeat.warnings.some(x=>/историю оплаты/.test(x.message)));
});
