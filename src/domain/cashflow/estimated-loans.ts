/** #36 approximate loan forecast using the existing version-1 loanLedger.
 * Simulated repayments are calculation-only, never actual postings or facts.
 * Monthly interest uses precisely the existing legacy model; no bank parity.
 */
import { firstLoanMonth, loanLedger } from '../../../finance.js';
import { addCents, cents } from './adapters.ts';
import { addMonthsAnchored, dayNumber } from './calendar.ts';

export interface EstimatedLoanInput {
  id:string; openingCents:number; paymentCents:number; apr:number;
  termMonths:number; dueDay:number; asOfDate:string;
}
export interface EstimatedLoanPayment {
  id:string; loanId:string; date:string; amountCents:number;
  strategy:string; createdAt:string; voidedAt?:string|null;
}
export interface EstimatedLoanOccurrence {
  loanId:string; date:string; plannedCents:number; paidCents:number; remainingCents:number;
}
const fail = ():never => {throw new RangeError('Недостаточно данных для безопасного приблизительного кредитного графика');};
const MAX_LOAN_MINOR=1_000_000_000_000;
const month = (d:string) => Number(d.slice(0,4))*12+Number(d.slice(5,7))-1;
type LegacyBalance = {outstandingCents:number; monthlyCents:number; unpaidInterestCents:number; history:{date:string}[]};
function balance(loan:EstimatedLoanInput,payments:readonly EstimatedLoanPayment[]):LegacyBalance {
  const b=loanLedger(loan,payments) as LegacyBalance;
  cents(b.outstandingCents,'loan.outstanding',true);
  cents(b.monthlyCents,'loan.monthly',true);
  cents(b.unpaidInterestCents,'loan.unpaidInterest',true);
  return b;
}
function debtAt(loan:EstimatedLoanInput,payments:readonly EstimatedLoanPayment[],on:string):number {
  const b=balance(loan,payments);
  const previous=b.history.at(-1)?.date;
  const elapsed=Math.max(0,month(on)-(previous?month(previous):month(loan.asOfDate)-1));
  const accrued=cents(elapsed*Math.round(b.outstandingCents*(loan.apr/1200)),'loan.accrued',true);
  return addCents(addCents(b.outstandingCents,b.unpaidInterestCents),accrued);
}

/** Preserve historical calendar totals, but cap all prospective outflows by
 * the approximate debt actually remaining. In particular a late full payoff
 * does not create a phantom overdue instalment from an older unpaid month.
 * Original posting dates/amounts are still consumed separately by #36.
 */
export function projectEstimatedLoanSchedule(loans:readonly EstimatedLoanInput[],
  facts:readonly EstimatedLoanPayment[],asOfDate:string,endDate:string,includeDebt=true):{
    occurrences:EstimatedLoanOccurrence[]; debts:{loanId:string;amountCents:number}[]; closingDebtCents:number|null
  } {
  const debts:{loanId:string;amountCents:number}[]=[];
  let unknown=false;
  dayNumber(asOfDate);dayNumber(endDate);
  if(endDate<asOfDate) return fail();
  const result:EstimatedLoanOccurrence[]=[];
  const ids=new Set<string>(),factIds=new Set<string>();
  const grouped=new Map<string,EstimatedLoanPayment[]>();
  for(const p of facts) {
    if(p.voidedAt) continue;
    if(!p.id||factIds.has(p.id)||!p.loanId||!['term','amount'].includes(p.strategy)||
      typeof p.createdAt!=='string'||!Number.isFinite(Date.parse(p.createdAt))) return fail();
    factIds.add(p.id); dayNumber(p.date);
    if(p.date>asOfDate||p.date<'0100-01-01'||cents(p.amountCents,'loan.payment',true)<=0||p.amountCents>MAX_LOAN_MINOR) return fail();
    const items=grouped.get(p.loanId)??[];
    items.push({...p,createdAt:new Date(p.createdAt).toISOString()});
    grouped.set(p.loanId,items);
  }
  let work=0;
  for(const loan of loans) {
    if(!loan.id||ids.has(loan.id)||!Number.isFinite(loan.apr)||loan.apr<0||loan.apr>1000||
      !Number.isSafeInteger(loan.termMonths)||loan.termMonths<1||loan.termMonths>1200||
      !Number.isSafeInteger(loan.dueDay)||loan.dueDay<1||loan.dueDay>31) return fail();
    ids.add(loan.id);dayNumber(loan.asOfDate);
    cents(loan.openingCents,'loan.opening',true); cents(loan.paymentCents,'loan.monthly',true);
    if(loan.asOfDate<'0100-01-01'||loan.openingCents>MAX_LOAN_MINOR||loan.paymentCents>MAX_LOAN_MINOR) return fail();
    const actual=grouped.get(loan.id)??[];
    if(actual.some(p=>month(p.date)<month(loan.asOfDate))) return fail();
    const sameDay=new Map<string,EstimatedLoanPayment[]>();
    for(const p of actual){const a=sameDay.get(p.date)??[];a.push(p);sameDay.set(p.date,a);}
    if([...sameDay.values()].some(a=>a.length>1&&a.some(p=>p.strategy==='amount')&&
        new Set(a.map(p=>p.createdAt)).size!==a.length)) return fail();
    const count=month(endDate)-month(loan.asOfDate)+1;
    if(count<=0) {unknown=true;continue;}
    work+=count*(actual.length+15);
    if(count>1200||work>10_000_000) return fail();
    const openingMonth=loan.asOfDate.slice(0,7)+'-01';
    const modeled=[...actual];
    let catchUp=0;
    let unpaid=month(asOfDate)>=month(loan.asOfDate)?debtAt(loan,actual,asOfDate):0;
    const append=(date:string,planned:number,paid:number,remaining:number)=>{
      if(result.length>=20_000||remaining<0||remaining>planned-paid) return fail();
      result.push({loanId:loan.id,date,plannedCents:planned,paidCents:paid,remainingCents:remaining});
    };
    const simulate=(on:string,amount:number)=>{
      if(amount>0) modeled.push({id:'forecast-only:'+loan.id+':'+on,loanId:loan.id,date:on,
        amountCents:amount,strategy:'term',createdAt:'9999-12-31T23:59:59.999Z'});
    };
    let catchUpApplied=false;
    const firstMonth=firstLoanMonth(loan);
    for(let i=0;i<count;i++){
      const due=addMonthsAnchored(openingMonth,i,loan.dueDay);
      if(due>endDate) break;
      if(due.slice(0,7)<firstMonth) continue;
      const thisMonth=month(due);
      const paid=actual.filter(p=>month(p.date)===thisMonth)
        .reduce((sum,p)=>addCents(sum,p.amountCents),0);
      const calendarBalance=balance(loan,actual.filter(p=>month(p.date)<thisMonth));
      if(due<=asOfDate){
        if(calendarBalance.outstandingCents===0) continue;
        if(calendarBalance.monthlyCents===0&&unpaid>0) return fail();
        const planned=calendarBalance.monthlyCents,covered=Math.min(planned,paid);
        const remaining=Math.min(planned-covered,unpaid);
        unpaid-=remaining;catchUp=addCents(catchUp,remaining);
        append(due,planned,covered,remaining);
        continue;
      }
      if(!catchUpApplied){simulate(asOfDate,catchUp);catchUpApplied=true;}
      const debt=debtAt(loan,modeled,due);
      if(debt===0) break;
      const b=balance(loan,modeled);
      if(b.monthlyCents===0) return fail();
      // Current month keeps the original calendar plan and actual monthly
      // coverage. Future months model the final, possibly smaller payment.
      const currentMonth=thisMonth===month(asOfDate);
      const planned=currentMonth?calendarBalance.monthlyCents:Math.min(b.monthlyCents,debt);
      const covered=currentMonth?Math.min(planned,paid):0;
      const remaining=Math.min(planned-covered,debt);
      append(due,planned,covered,remaining);
      simulate(due,remaining);
    }
    if(includeDebt){
      if(!catchUpApplied) simulate(asOfDate,catchUp);
      debts.push({loanId:loan.id,amountCents:debtAt(loan,modeled,endDate)});
    }
  }
  return {occurrences:result,debts,closingDebtCents:unknown||!includeDebt?null:debts.reduce((sum,d)=>addCents(sum,d.amountCents),0)};
}

export function projectEstimatedLoanOccurrences(loans:readonly EstimatedLoanInput[],
  facts:readonly EstimatedLoanPayment[],asOfDate:string,endDate:string):EstimatedLoanOccurrence[] {
  return projectEstimatedLoanSchedule(loans,facts,asOfDate,endDate,false).occurrences;
}

