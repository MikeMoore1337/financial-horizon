import test from 'node:test'
import assert from 'node:assert/strict'
import {mapPlan} from '../src/excel/mapping.mjs'
import {suggestions} from '../src/excel/suggestions.mjs'
import {workbook} from '../src/excel/workbook.mjs'
import {previewAccountExcelChanges} from '../src/cloud/excel-account-import.mjs'
const row={title:'План',amount:'1250,50',kind:'Расход',date:'01.12.2026',repeat:'ежемесячно',period:'Аванс',category:'Дом'}
test('#259 no guessed fields, dates, partial loans or repeated plans',()=>{
 for(const patch of [{date:'03/04/26'},{date:'31.02.2026'},{amount:''},{amount:'1,000'},{rate:4},{kind:'Кредит'},{repeat:''},{kind:'Перевод'}])assert.throws(()=>mapPlan({...row,...patch},2))
 const item=mapPlan(row,2)
 assert.equal(item.amountCents,125050)
 assert.match(item.note,/Аванс/)
 const diff=previewAccountExcelChanges({asOfDate:'2026-12-01',entries:[item,{...item,source:'I3'}],loans:[],warnings:[]},[])
 assert.equal(diff.expenseCents,125050);assert.equal(diff.duplicates,1);assert.deepEqual(diff.settlements,[])
 const loan={title:'Кредит',kind:'кредит',date:'2026-01-01',payment:'1000',principal:'12000',rate:'0',months:'12',day:2}
 assert.equal(mapPlan(loan,4).apr,0)
 for(const key of ['rate','day','payment','months','principal'])assert.throws(()=>mapPlan({...loan,[key]:''},4))
})
test('#260 text remains inline even for formula prefixes',async()=>{
 const data=await workbook({'План':[['=1+2','@SUM(A1)','+3','-5','<f>1</f>',42.15]]}).text()
 assert.ok(!data.includes('<f>'))
 assert.equal(data.match(/inlineStr/g).length,5)
 assert.match(data,/<v>42.15<\/v>/)
})
test('#261 appears only for eligible expenses and retains competing reasons',()=>{
 const op={kind:'expense',description:'Магазин Дом'}
 const categories=[{id:'a',name:'Дом'},{id:'b',name:'Еда'},{id:'c',name:'Архив',archived:true}]
 const rule={pattern:'дом',match_type:'contains',category_id:'a'}
 const rules=[rule,{...rule,pattern:'магазин дом',match_type:'exact',category_id:'b'},{...rule,category_id:'c'},{...rule,archived:true}]
 assert.deepEqual(suggestions(op,rules,categories).map(x=>x.name),['Дом','Еда'])
 for(const patch of [{kind:'transfer'},{kind:'income'},{description:'Возврат Дом'},{description:'Кафе'}])assert.deepEqual(suggestions({...op,...patch},rules,categories),[])
})

test('#259 numeric percentage requires explicit confirmation',()=>{
 const loan={title:'Кредит',kind:'кредит',date:'2026-01-01',payment:'1000',principal:'12000',rate:0.12,months:'12',day:2}
 assert.throws(()=>mapPlan(loan,4),/процентах/)
 assert.equal(mapPlan({...loan,rate:'12'},4).apr,12)
})
test('#260 actual due dates and deleted plans',async()=>{
 const {inPeriod}=await import('../src/excel/export.mjs')
 const d={recurrence_unit:'month',recurrence_every:1,starts_on:'2026-01-25'}
 const july=patch=>inPeriod({...d,...patch},'2026-07-01','2026-07-31')
 assert.equal(july({}),true)
 assert.equal(july({recurrence_unit:'year'}),false)
 assert.equal(july({recurrence_every:4}),false)
 assert.equal(july({deleted_at:'2026-06-01'}),false)
 assert.equal(inPeriod(d,'2026-07-01','2026-07-10'),false)
 assert.equal(inPeriod(d,'2026-07-26','2026-08-25'),true)
})

test('#299 account snapshot in Excel matches the overview, including kopecks and overdrafts', async () => {
  const {exportBudget} = await import('../src/excel/export.mjs')
  const day = '2026-12-22'
  const snapshot = {name:'Тест', balance_minor:9450000, reserved_minor:2450000, available_minor:7000000}
  const book = (patch={}) => exportBudget([{kind:'account',id:'a',data:{...snapshot,...patch}}],[],day,day,day)
  const xml = await book().text()
  assert.ok(xml.includes(day))
  for (const header of ['Остаток на счёте, ₽','Зарезервировано, ₽','Доступно сейчас, ₽']) assert.ok(xml.includes(header))
  for (const [col, value] of [['B',94500],['C',24500],['D',70000]]) {
    assert.ok(xml.includes('r="'+col+'2" s="1"><v>'+value+'</v>'))
  }
  const negative = await book({balance_minor:-1,reserved_minor:0,available_minor:-1}).text()
  assert.ok(negative.includes('r="D2" s="1"><v>-0.01</v>'))
  for (const patch of [{available_minor:7000001},{reserved_minor:null},{balance_minor:undefined},
                       {reserved_minor:-1,available_minor:9450001}]) {
    assert.throws(()=>book(patch),/не сходятся/)
  }
})
