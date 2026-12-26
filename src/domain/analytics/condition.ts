import {exact} from './insights.ts';

type Position={id:string;version:number;effective:string;amount_minor:number;archived:boolean;name:string;position_type:string;liquid:boolean};
export function selectedAt<T extends Position>(history:readonly T[],date:string){
 const latest=new Map<string,T>();
 for(const v of history) if(v.effective<=date && v.version>(latest.get(v.id)?.version??0)) latest.set(v.id,v);
 return [...latest.values()].filter(v=>!v.archived);
}
export function composition(history:readonly Position[], date:string, accounts:{name:string;value:number}[], loans:{name:string;value:number}[]|null){
 const items=accounts.filter(x=>x.value>=0);
 const debts=loans && [...loans,...accounts.filter(x=>x.value<0).map(x=>({...x,value:-x.value}))];
 for(const v of selectedAt(history,date)){
   (v.position_type==='Долг'?debts:items)?.push({name:v.name,value:v.amount_minor});
 }
 const total=(a:typeof items)=>exact(a.reduce((s,x)=>s+BigInt(x.value),0n));
 const assets=total(items),debt=debts?total(debts):null;
 return {items,debts,assets,debt,net:debt===null?null:exact(BigInt(assets)-BigInt(debt))};
}
export function ratio(n:number,d:number){
 if(d<=0)return null;
 const value=(BigInt(Math.abs(n))*1000n+BigInt(d)/2n)/BigInt(d);
 return Math.sign(n)*exact(value)/10;
}
export function targetFor(total:number,months:number,liquid:number,target:number){
 if(total<=0||months<=0||target<=0)return null;
 const div=(n:bigint)=>exact((n+BigInt(months)/2n)/BigInt(months));
 const goal=div(BigInt(total)*BigInt(target));
 return {average:div(BigInt(total)),goal,remaining:Math.max(0,goal-liquid),progress:ratio(liquid,goal)};
}
type Expense={id:string;date:string;account:string;category:string;note:string;amount:number};
export function warnings(rows:readonly Expense[],today:string){
 const months=Array.from({length:4},(_,i)=>new Date(Date.UTC(+today.slice(0,4),+today.slice(5,7)-1-i,1)).toISOString().slice(0,7));
 const day=Math.min(+today.slice(8),...months.map(m=>new Date(Date.UTC(+m.slice(0,4),+m.slice(5),0)).getUTCDate()));
 const groups=new Map<string,Expense[][]>(), seen=new Map<string,Expense>();
 const pairs:[Expense,Expense][]=[];
 for(const r of rows){
   if(r.amount<=0||r.date>today)continue;
   const i=months.indexOf(r.date.slice(0,7));
   if(i<0)continue;
   const note=r.note.toLowerCase().trim().replace(/\s+/g,' ');
   if(i===0&&note&&r.account&&r.category){
     const key=JSON.stringify([r.date,r.account,r.amount,note,r.category]);
     const prev=seen.get(key);
     if(prev&&prev.id!==r.id)pairs.push([prev,r]);
     seen.set(key,r);
   }
   if(+r.date.slice(8)>day||!r.category)continue;
   const g=groups.get(r.category)??[[],[],[],[]] as Expense[][];
   g[i]!.push(r);groups.set(r.category,g);
 }
 const signals=[...groups].flatMap(([category,g])=>{
   if(g.some(a=>a.length<3))return [];
   const [current,...past]=g.map(a=>exact(a.reduce((s,r)=>s+BigInt(r.amount),0n)));
   const base=past.sort((a,b)=>a-b)[1]!;
   const change=current!-base;
   if(change<100000||10n*BigInt(change)<3n*BigInt(base))return [];
   return [{category,current:current!,base,change,rows:g.flat()}];
 });
 return {pairs,signals,months,day};
}