// Suggestions from source notes in a verified account. No storage or writes.
const MAX_MINOR=1_000_000_000_000;
const money=raw=>{
 if(typeof raw!=='string')return null;
 const n=Number(raw.replace(/\s/g,'').replace(',','.'));
 const cents=Math.round(n*100);
 return Number.isSafeInteger(cents)&&cents>0&&cents<=MAX_MINOR?cents:null;
};
const months=['января','февраля','марта','апреля','мая','июня','июля','августа','сентября','октября','ноября','декабря'];
function exactDate(raw,today){
 const valid=d=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
 if(valid(raw))return raw>=today?raw:null;
 const m=raw.match(/^(\d{1,2})\s+([а-яё]+)(?:\s+(\d{4}))?$/u);
 if(!m)return null;
 const month=months.indexOf(m[2])+1,day=Number(m[1]);
 if(!month||day<1||day>31)return null;
 const date=y=>String(y).padStart(4,'0')+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0');
 let year=Number(m[3]??today.slice(0,4)),due=date(year);
 if(!m[3]&&due<today)due=date(++year);
 return valid(due)&&due>=today?due:null;
}
export function importedReserveHints(entities,today){
 if(!Array.isArray(entities)||typeof today!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(today))return [];
 const blocked=new Set(entities.filter(e=>e.kind==='reserve'||e.kind==='settlement').map(e=>e.data?.obligation_id));
 const result=[];
 for(const entity of entities){
  const d=entity.data;
  if(entity.kind!=='obligation'||!d||d.deleted_at!==null||d.direction!=='expense'||
     blocked.has(entity.id)||typeof d.note!=='string'||typeof d.title!=='string')continue;
  const comment=d.note.split('\n').find(line=>line.startsWith('Комментарий: '))?.slice('Комментарий: '.length).trim().toLocaleLowerCase('ru-RU');
  if(!comment)continue;
  const period=comment.match(/(?:^|\s)(?:раз\s+)?в\s+(\d{1,2})(?:\s*[-–—]\s*(\d{1,2}))?\s*мес/u);
  const annual=/(?:^|\s)(?:в\s+год|ежегодно)(?:\s|$)/u.test(comment);
  if(!period&&!annual)continue;
  let periodMonths=annual&&!period?12:null;
  if(period&&!period[2]&&!annual&&Number(period[1])>=2&&Number(period[1])<=60)periodMonths=Number(period[1]);
  // Explicit range: never select an interval based on an approximate ratio.
  const targetMatch=comment.match(/^(\d+(?:[ \u00a0]\d{3})*(?:[.,]\d{1,2})?)\s*(?:₽|руб\.?)?\s*(?:раз\s+)?в\s+(?:год|\d{1,2}(?:\s*[-–—]\s*\d{1,2})?\s*мес)/u);
  const targetCents=targetMatch?money(targetMatch[1]):null;
  const monthly=comment.match(/(?:^|\/)\s*(\d+(?:[ \u00a0]\d{3})*(?:[.,]\d{1,2})?)\s*(?:₽|руб\.?)?\s*в\s*мес(?:\.|яц)?(?:\s|$)/u);
  const explicitMonthly=monthly?money(monthly[1]):null;
  const currentMonthly=d.recurrence_unit==='month'&&d.recurrence_every===1&&Number.isSafeInteger(d.amount_minor)&&d.amount_minor>0?d.amount_minor:null;
  // Do not turn a full periodic bill into a monthly allocation.
  const ratioAgrees=targetCents&&currentMonthly&&periodMonths&&Math.abs(currentMonthly*periodMonths-targetCents)<=Math.max(100,Math.round(targetCents/100));
  const rangeAgrees=targetCents&&currentMonthly&&period?.[2]&&[Number(period[1]),Number(period[2])].some(n=>Math.abs(currentMonthly*n-targetCents)<=Math.max(100,Math.round(targetCents/100)));
  const monthlyCents=explicitMonthly??(ratioAgrees||rangeAgrees?currentMonthly:null);
  const originalDate=d.note.split('\n').find(line=>line.startsWith('Срок из Excel: '))?.slice('Срок из Excel: '.length).trim().toLocaleLowerCase('ru-RU')??'';
  result.push({obligationId:entity.id,title:d.title,note:d.note,periodMonths,targetCents,monthlyCents,
   firstDueOn:exactDate(originalDate,today),openingCents:null});
 }
 return result;
}
