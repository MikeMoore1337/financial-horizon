import type {Ruleset,useDaily} from '../DailyTemplates';
import {selectedAt,targetFor} from '../../domain/analytics/condition.ts';
import {addMonthsAnchored} from '../../domain/cashflow/calendar.ts';
import {addCents} from '../../domain/cashflow/adapters.ts';
import {runway} from '../../domain/cashflow/planning.ts';
export function calculateCushion(b:Parameters<typeof runway>[0],rules:Ruleset,daily:ReturnType<typeof useDaily>,wallets:{id:string;available:number}[],assignments:{transaction_id:string;category_id:string}[],loans:Set<string>){
  const today=b.cashflow.asOfDate;
  const eligible=selectedAt(daily.value?.positions??[],today).filter(x=>x.liquid&&x.position_type!=='Долг');
  const approved=rules.cushion?.assets??[];
  const assets=eligible.filter(a=>approved.includes(a.id)).reduce((n,a)=>addCents(n,a.amount_minor),0);
  const sum = wallets
    .filter((w) => rules.liquid.includes(w.id))
    .reduce((s, w) => addCents(s, Math.max(0,w.available)), assets);
  const cushion=rules.cushion??{categories:[],excluded:[],credit:true,goal:0};
  const {categories,excluded:excluding,credit,goal}=cushion;
  const essentials=daily.value?.obligations??[];
  const selection={
    split:new Map(Object.entries(daily.value?.parts??{}).map(([id,shares])=>[id,shares.reduce((s,x)=>categories.includes(x.category)?addCents(s,x.amount):s,0)])),
    annual:new Map(essentials.filter(o=>!excluding.includes(o.id)&&o.starts_on<=today&&((o.recurrence_unit==='year'&&o.recurrence_every===1)||(o.recurrence_unit==='month'&&o.recurrence_every===12))).map(o=>[o.id,o.amount_minor])),
    skip:new Set(excluding),
    extra:new Set(assignments.filter(a=>categories.includes(a.category_id)).map(a=>a.transaction_id)),
    exclude:new Set((daily.value?.payments??[]).filter(a=>excluding.includes(a.obligation_id)).map(a=>a.transaction_id)),credit
  };
  let used:number=rules.months;
  while(used>0&&addMonthsAnchored(today.slice(0,7)+'-01',-used)<b.cashflow.openingDate)used--;
  const months=used?runway(b,sum,used,loans,selection):null;
  const progress=months?targetFor(months.required,used,Math.max(0,sum),goal):null;
  return {eligible,approved,sum,cushion,categories,excluding,credit,goal,used,months,progress};
}
