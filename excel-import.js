// Локальный импорт пользовательского XLSX без внешних библиотек и сетевых запросов.
// Поддерживается форма двух расчётных периодов с кредитной таблицей.
// Не выполняем формулы Excel: читаются только сохранённые значения ячеек.
import {cents, entryDueDate, payoffMonths, readPayPeriod, shiftMonth} from './finance.js';

const MAX_FILE=4_000_000, MAX_PART=4_000_000, MAX_TOTAL=12_000_000;
const encoder=new TextDecoder('utf-8',{fatal:true});
const clean=value=>String(value??'').replace(/\u00a0/g,' ').trim();
const key=value=>clean(value).toLocaleLowerCase('ru-RU').replace(/\s+/g,' ');
const get=(row,col)=>row?.[col]??null;
function read32(view,pos){return view.getUint32(pos,true);}
function bad(message){throw new Error(message);}
function zipEntries(bytes,limit=MAX_FILE){
 if(bytes.byteLength<22||bytes.byteLength>limit)bad('XLSX повреждён или превышает 4 МБ');
 const dv=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 let end=-1;
 for(let i=bytes.length-22;i>=Math.max(0,bytes.length-65557);i--){
  if(read32(dv,i)===0x06054b50){end=i;break;}
 }
 if(end<0)bad('Файл не является поддерживаемым XLSX (ZIP)');
 if(dv.getUint16(end+4,true)||dv.getUint16(end+6,true))bad('Многотомные ZIP не поддерживаются');
 const count=dv.getUint16(end+10,true);
 const offset=read32(dv,end+16);
 if(!count||count>200||offset===0xffffffff)bad('Неподдерживаемый или слишком большой XLSX');
 const entries=new Map();let pos=offset,total=0;
 for(let i=0;i<count;i++){
  if(pos+46>bytes.length||read32(dv,pos)!==0x02014b50)bad('Повреждён каталог XLSX');
  const flags=dv.getUint16(pos+8,true),method=dv.getUint16(pos+10,true);
  const crc=read32(dv,pos+16),compressed=read32(dv,pos+20),plain=read32(dv,pos+24);
  const len=dv.getUint16(pos+28,true),extra=dv.getUint16(pos+30,true),comment=dv.getUint16(pos+32,true);
  const local=read32(dv,pos+42);
  if(pos+46+len+extra+comment>bytes.length)bad('Повреждено имя файла XLSX');
  const name=encoder.decode(bytes.subarray(pos+46,pos+46+len));
  pos+=46+len+extra+comment;
  if(flags&1||!(method===0||method===8))bad('Зашифрованные и нестандартные XLSX не поддерживаются');
  if(!name||name.startsWith('/')||name.includes('\\')||name.split('/').includes('..'))bad('Недопустимый путь внутри XLSX');
  if(plain>MAX_PART||compressed>MAX_FILE)bad('Лист XLSX слишком большой');
  total+=plain;if(total>MAX_TOTAL)bad('Суммарный размер XLSX превышает лимит');
  if(entries.has(name))bad('Повторяющийся путь внутри XLSX');
  if(local+30>bytes.length||read32(dv,local)!==0x04034b50)bad('Повреждён заголовок XLSX');
  const localName=dv.getUint16(local+26,true),localExtra=dv.getUint16(local+28,true);
  const dataAt=local+30+localName+localExtra;
  if(dataAt+compressed>bytes.length)bad('Файл XLSX обрезан');
  entries.set(name,{method,plain,crc,compressed:bytes.subarray(dataAt,dataAt+compressed)});
 }
 return entries;
}
export function crc32(bytes){
 let crc=0xffffffff;
 for(const x of bytes){crc^=x;for(let i=0;i<8;i++)crc=(crc>>>1)^(crc&1?0xedb88320:0);}
 return (crc^0xffffffff)>>>0;
}
async function uncompress(entry){
 if(!entry)bad('В XLSX отсутствует обязательная часть');
 let out;
 if(entry.method===0){out=entry.compressed;}
 else {
  if(typeof DecompressionStream!=='function')bad('Этот браузер не поддерживает локальную распаковку XLSX');
  const reader=new Blob([entry.compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const chunks=[];let size=0;
  try {
   for(;;){const {value,done}=await reader.read();if(done)break;
    size+=value.byteLength;if(size>entry.plain||size>MAX_PART)bad('Превышен размер распакованной части XLSX');
    chunks.push(value);
   }
  }finally{reader.releaseLock();}
  out=new Uint8Array(size);let pos=0;for(const x of chunks){out.set(x,pos);pos+=x.byteLength;}
 }
 if(out.byteLength!==entry.plain||crc32(out)!==entry.crc)bad('Контрольная сумма XLSX не совпала');
 return out;
}
async function readXml(entries,name){
 const part=entries.get(name);
 if(!part)return null;
 const xml=encoder.decode(await uncompress(part));
 if(/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(xml))bad('Опасная XML-конструкция в XLSX');
 if(typeof DOMParser==='undefined')bad('В этом браузере недоступно чтение XML');
 const doc=new DOMParser().parseFromString(xml,'application/xml');
 if(doc.getElementsByTagName('parsererror').length)bad('Некорректный XML в XLSX');
 return doc;
}
const tag=(node,name)=>node?.getElementsByTagNameNS('*',name)[0]||null;
const tags=(node,name)=>Array.from(node?.getElementsByTagNameNS('*',name)||[]);
const text=node=>node?.textContent||'';
function sharedStrings(doc){
 if(!doc)return [];
 return tags(doc,'si').map(si=>tags(si,'t').map(text).join(''));
}
function parseCells(sheet,strings){
 const rows=[];let filled=0;
 for(const row of tags(sheet,'row')){
  const index=Number(row.getAttribute('r'))-1;
  if(!Number.isSafeInteger(index)||index<0||index>=500)bad('Слишком много строк XLSX');
  const cells=rows[index]||[];
  for(const cell of tags(row,'c')){
   const ref=cell.getAttribute('r')||'';
   const letters=/^([A-Z]{1,2})([0-9]+)$/.exec(ref);
   if(!letters||Number(letters[2])!==index+1)bad('Некорректная ссылка на ячейку XLSX');
   let column=0;for(const c of letters[1])column=column*26+c.charCodeAt(0)-64;
   column--;if(column>=40)continue;
   if(++filled>6000)bad('Слишком много ячеек XLSX');
   const type=cell.getAttribute('t');
   const raw=text(tag(cell,'v'));
   let value=null;
   if(type==='s') {const idx=Number(raw);if(!Number.isInteger(idx)||idx<0||idx>=strings.length)bad('Повреждён справочник строк XLSX');value=strings[idx];}
   else if(type==='inlineStr')value=tags(tag(cell,'is'),'t').map(text).join('');
   else if(type==='str'||type==='d')value=raw;
   else if(type==='e')value=null;
   else if(raw!==''){const n=Number(raw);value=Number.isFinite(n)?n:null;}
   if(value!==null&&value!=='')cells[column]=value;
  }
  rows[index]=cells;
 }
 return rows;
}
export async function readXlsxRows(arrayBuffer,index=null,listOnly=false,limit=MAX_FILE){
 const bytes=arrayBuffer instanceof Uint8Array?arrayBuffer:new Uint8Array(arrayBuffer);
 if(bytes.byteLength>Math.min(limit,10485760))bad('Файл Excel больше 4 МБ');
 const entries=zipEntries(bytes,limit);
 const workbook=await readXml(entries,'xl/workbook.xml');
 const relations=await readXml(entries,'xl/_rels/workbook.xml.rels');
 if(!workbook||!relations)bad('В XLSX не найдена структура книги');
 const sheets=tags(workbook,'sheet');
 const selected=index!==null?sheets[index]:sheets.find(s=>key(s.getAttribute('name'))==='расходы')||sheets[0];
 if(!selected)bad('В книге нет листов');
 const names=sheets.map(s=>s.getAttribute('name'))
 if(listOnly)return {sheets:names,index:sheets.indexOf(selected)}
 const id=selected.getAttribute('r:id')||selected.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships','id');
 const rel=tags(relations,'Relationship').find(r=>r.getAttribute('Id')===id);
 if(!rel||rel.getAttribute('TargetMode')==='External')bad('Неподдерживаемая ссылка на лист');
 let target=clean(rel.getAttribute('Target')).replace(/^\/+/,'');
 if(!target.startsWith('xl/'))target='xl/'+target.replace(/^(\.\/)+/,'');
 if(!/^xl\/worksheets\/[a-zA-Z0-9_.-]+\.xml$/.test(target))bad('Неподдерживаемое расположение листа');
 const strings=sharedStrings(await readXml(entries,'xl/sharedStrings.xml'));
 const sheet=await readXml(entries,target);
 if(!sheet)bad('Лист XLSX не найден');
 const epoch1904=['1','true'].includes(tag(workbook,'workbookPr')?.getAttribute('date1904'))
 return {...(index===null?{}:{epoch1904}),sheetName:selected.getAttribute('name')||'Лист',rows:parseCells(sheet,strings)};
}
function sumCents(raw){
 if(raw===null||raw===undefined||raw==='')return null;
 const n=typeof raw==='number'?raw:Number(clean(raw).replace(/\s/g,'').replace(',','.'));
 if(!Number.isFinite(n)||n<=0||n>1e12)return null;
 const amount=Math.round(n*100);
 return Number.isSafeInteger(amount)?amount:null;
}
function dateFromSerial(raw){
 if(typeof raw==='number'&&Number.isInteger(raw)&&raw>=1&&raw<100000){
  const iso=new Date(Date.UTC(1899,11,30)+raw*86400000).toISOString().slice(0,10);
  return iso;
 }
 const s=clean(raw);
 if(/^\d{4}-\d{2}-\d{2}$/.test(s))return s;
 return null;
}
function dueInfo(raw,fallback){
 const value=clean(raw);
 if(/^(?:[1-9]|[12]\d|3[01])$/.test(value))return {day:Number(value),ambiguous:false,source:value};
 const match=value.match(/\b([1-9]|[12]\d|3[01])\s*(?:[-–]\s*(?:[1-9]|[12]\d|3[01]))?\s*(?:числ[оа]|апрел[ья]|мая|июня|июля|августа|сентября|октября|ноября|декабря|января|февраля|марта)/i);
 if(match)return {day:Number(match[1]),ambiguous:/[-–]/.test(value),source:value};
 return {day:fallback,ambiguous:false,source:value,defaulted:true};
}
const MONTH_NAMES=['января','февраля','марта','апреля','мая','июня','июля','августа','сентября','октября','ноября','декабря'];
// Resolve explicit calendar dates rather than silently discarding their month.
// A missing year is the next occurrence on/after the import date.
function explicitDueDate(raw,asOf){
 const valid=date=>Number.isFinite(Date.parse(date+'T00:00:00Z'))&&new Date(date+'T00:00:00Z').toISOString().slice(0,10)===date;
 const serial=typeof raw==='number'&&raw<=31?null:dateFromSerial(raw);
 if(serial&&valid(serial))return {date:serial,assumedYear:false};
 const match=key(raw).match(/^(\d{1,2})\s+([а-яё]+)(?:\s+(\d{4})(?:\s*г\.?)?)?$/u);
 if(!match)return null;
 const month=MONTH_NAMES.indexOf(match[2])+1,day=Number(match[1]);
 if(!month||day<1||day>31)return null;
 const format=year=>String(year).padStart(4,'0')+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0');
 let year=match[3]?Number(match[3]):Number(asOf.slice(0,4)),date=format(year);
 if(!match[3]&&date<asOf)date=format(++year);
 if(year<1||year>9999||!valid(date))return null;
 return {date,assumedYear:!match[3]};
}
function makeDate(asOf,day){
 const month=asOf.slice(0,7);
 const [y,m]=month.split('-').map(Number);
 const last=new Date(Date.UTC(y,m,0)).getUTCDate();
 return month+'-'+String(Math.min(day,last)).padStart(2,'0');
}
// A day without a calendar month starts in the section's funding cycle.
// Never roll an explicit date or an already recorded repeat forward.
function firstDue(asOf, payday, day){
 const date=makeDate(asOf,day);
 return date<makeDate(asOf,payday)?makeDate(shiftMonth(asOf.slice(0,7),1),day):date;
}

// Both the ledger and the offline calendar use the start date as the
// permanent repeat anchor. Represent a short first month by dated one-offs
// until the series reaches its normal day, without backdating the schedule.
function firstDates(entry,anchor){
 if(entry.recurrence==='once'||Number(entry.date.slice(-2))>=anchor)return [entry.date];
 const dates=[entry.date],step=(entry.recurrenceEvery??1)*(entry.recurrence==='yearly'?12:1);
 let regular=0;
 // Month-of-year phases repeat in at most 12 steps. A February-only
 // schedule may reach the 29th after a non-leap century.
 for(let n=1;n<=12;n++){
  const date=makeDate(shiftMonth(entry.date.slice(0,7),n*step),anchor);
  dates.push(date);
  if(date.slice(-2)>dates[regular].slice(-2))regular=n;
  if(Number(date.slice(-2))===anchor)break;
 }
 return dates.slice(0,regular+1);
}
function scheduleRows(entry,anchor,notice){
 const dates=firstDates(entry,anchor);
 if(dates.length===1)return [entry];
 notice(entry.source,'В коротком месяце платёж приходится на последний день. С '+dates.at(-1)+' начинается обычный график. Более ранние даты добавлены разово.');
 return dates.map((date,index)=>({
  ...entry,date,source:index?entry.source+':'+index:entry.source,
  ...(index===dates.length-1?{}:{recurrence:'once',recurrenceEvery:1}),
 }));
}

// A section reference can consume one loan and one row only. Additional
// payments never substitute for the ordinary instalment, even for equal sums.
function loanReferences(rows,sections,loans,asOf,notice){
 const candidates=new Map(), byLoan=new Map(), matched=new Set(), ambiguous=new Set();
 let section=null;
 for(const [index,row] of rows.entries()){
  const label=key(get(row,8)),amount=sumCents(get(row,9));
  if(/^(остаток|итого)/i.test(label))section=null;
  if(/^(зарплата|аванс)(?:[\s,]|$)/.test(label))section=sections.find(s=>s.i===index);
  if(!section||index<section.i+2)continue;
  if(!label||!amount||/досрочн|дополнительн.*(?:плат[её]ж|взнос|погашен)/i.test([label,get(row,11),get(row,12)].join(' ')))continue;
  const credit=/кредит|долг|ипотек|рассрочк|за[её]м|займ/.test(label);
  const oneTime=/^(разово|однократно|разовый плат[её]ж)$/.test(key(get(row,11)));
  if(oneTime&&!credit)continue;
  const sameAmount=loans.filter(loan=>loan.paymentCents===amount);
  const options=sameAmount.filter(loan=>{
   const [bank,type]=key(loan.title).split(' - ');
   const words=bank.split(' ');
   return !oneTime&&(label.replace(/^(плат[её]ж|взнос) /,'')===bank||
    (credit&&(' '+label+' ').includes(' '+bank+' '))||(/ипотек/.test(label)&&/ипотек/.test(type))||
    (/долг/.test(label)&&words.length>1&&words.every(w=>w.length>=5&&label.includes(w.slice(0,5)))));
  });
  // Abbreviations and a loose substring used to be matched automatically.
  // Neither a second expense nor a link is safe without a decision.
  const uncertain=sameAmount.some(loan=>{
   const [bank]=key(loan.title).split(' - ');
   return (bank.length>=3&&label.includes(bank.slice(0,3)))||key(loan.title).includes(label);
  });
  if(!options.length&&!uncertain)continue;
  candidates.set(index,{options,section});
  for(const loan of options)byLoan.set(loan,(byLoan.get(loan)??0)+1);
 }
 for(const [i,{options,section}] of candidates){
  const loan=options[0];
  const raw=get(rows[i],10),explicit=explicitDueDate(raw,asOf);
  const historical=explicit&&explicit.date.slice(0,7)<asOf.slice(0,7);
  if(options.length!==1||byLoan.get(loan)!==1||historical){
   ambiguous.add(i);
   notice(sourceLabel('I',i),historical
    ?'Указанный срок раньше месяца остатка долга. Проверьте дату и назначение платежа.'
    :'Неоднозначная ссылка на кредит. Проверьте строки перед добавлением.');
   continue;
  }
  const advance=section.text.startsWith('аванс'),day=advance?30:15;
  loan.dueDay=explicit?Number(explicit.date.slice(-2)):dueInfo(raw,day).day;
  const first=explicit?.date??firstDue(asOf,day,loan.dueDay);
  const metadata=sourceNote([['Расчётный период',advance?'Аванс':'Зарплата'],
   ['Первый взнос из Excel',first.slice(0,7)>asOf.slice(0,7)?first:''],
   ['Срок из Excel',raw],['Комментарий',get(rows[i],11)],['Отметка',get(rows[i],12)]]);
  loan.note=[metadata.note,loan.note].filter(Boolean).join('\n');
  if(Array.from(loan.note).length>2000)bad('Примечание Excel превышает допустимый размер');
  matched.add(i);
 }
 return {matched,ambiguous};
}
function category(title){
 if(/отпуск|резерв|накоплен/i.test(title))return 'Накопления';
 if(/ипотек|кредит|долг|рассрочк/i.test(title))return 'Кредиты';
 if(/жкх|аренд|квартир|страхов/i.test(title))return 'Жильё';
 if(/интернет|связь|телефон|сот\./i.test(title))return 'Связь';
 if(/абонемент|зал|спорт|трениров/i.test(title))return 'Здоровье';
 if(/подпис|сервис|хостинг|сервер/i.test(title))return 'Подписки';
 if(/покупк|продукт|животн|корм/i.test(title))return 'Покупки';
 return 'Другое';
}
function monthsUntil(asOf,target){
 if(!target)return null;
 const [y,m]=asOf.split('-').map(Number),[Y,M]=target.split('-').map(Number);
 const diff=(Y-y)*12+M-m;
 return diff>0&&diff<=1200?diff:null;
}
function sourceLabel(col,row){return col+String(row+1);}
function sourceNote(parts){
 const note=parts.map(([label,value])=>{const s=clean(value);return s?label+': '+s:'';}).filter(Boolean).join('\n');
 if(Array.from(note).length>2000||note.includes('\0'))bad('Примечание Excel превышает допустимый размер или содержит недопустимые символы');
 return note?{note}:{};
}
// Recognize only a leading explicit bill amount and period that agree with
// the numeric monthly allocation; never invent a future payment.
function monthlyProvision(amount,raw){
 const match=key(raw).match(/^(\d+(?:[ \u00a0]\d{3})*(?:[.,]\d{1,2})?)\s*(?:₽|руб\.?)?\s*(?:раз\s+)?в\s+(\d{1,2})(?:\s*[-–]\s*(\d{1,2}))?\s*мес/i);
 if(!match)return false;
 const bill=sumCents(match[1]),min=Number(match[2]),max=Number(match[3]||match[2]);
 if(!bill||min<2||max<min||max>12)return false;
 return Array.from({length:max-min+1},(_,i)=>min+i).some(n=>Math.abs(amount*n-bill)<=Math.max(100,Math.round(bill/100)));
}
function signedCents(raw){
 if(raw==null||raw==='')return null;
 const value=typeof raw==='number'?raw:Number(clean(raw).replace(/\s/g,'').replace(',','.'));
 const cents=Math.round(value*100);
 return Number.isFinite(value)&&Number.isSafeInteger(cents)&&Math.abs(value)<=1e12?cents:null;
}
export function parseBudgetRows(rows,asOfDate=new Date().toISOString().slice(0,10)){
 if(!/^\d{4}-\d{2}-\d{2}$/.test(asOfDate))bad('Некорректная дата импорта');
 if(!Array.isArray(rows)||!rows.length)bad('Пустая таблица');
 const first=key(get(rows[0],0)),incomeHead=key(get(rows[0],8));
 const sectionHeads=rows.map((row,i)=>({i,text:key(get(row,8))})).filter(x=>/^(зарплата|аванс)[\s,]/.test(x.text)||/^(зарплата|аванс)$/.test(x.text));
 if(!first.includes('кредитная нагрузка')||!incomeHead.includes('зарплата')||!sectionHeads.length)bad('Формат таблицы не распознан: нужен поддерживаемый шаблон с кредитами и двумя блоками доходов');
 const warnings=[],entries=[],loans=[],reconciliation=[],reviewRows=[],creditReferences=[],paymentReviewRows=[];
 const notice=(src,msg)=>warnings.push({source:src,message:msg});
 // Preview only. Earlier versions started a day-only row in the import
 // month and used its clamped date as the anchor of the entire series.
 const previousSchedules={};
 function addSchedule(entry,anchor,{fixed,previouslyMonthly,fallback}={}){
  previousSchedules[entry.source]={anchor:fixed?null:anchor,fallback,
   recurrence:previouslyMonthly?'monthly':entry.recurrence,every:entry.recurrenceEvery??1};
  entries.push(...scheduleRows(entry,anchor,notice));
 }
 for(let i=2;i<Math.min(rows.length,40);i++){
  const bank=clean(get(rows[i],0)),type=clean(get(rows[i],1));
  if(/итого/i.test(bank))break;
  if(!bank||!type)continue;
  const opening=sumCents(get(rows[i],6)),payment=sumCents(get(rows[i],3));
  const src=sourceLabel('A',i);
  if(!opening||!payment){
   if(/кредитн.*карт/i.test(type)&&sumCents(get(rows[i],2))){
    creditReferences.push({title:(bank+' - кредитный лимит').slice(0,100),kind:'expense',
     category:'Кредитные лимиты',amountCents:0,date:asOfDate,recurrence:'once',source:src,
     ...sourceNote([['Тип','Справочная запись: не денежное обязательство'],['Лимит, ₽',get(rows[i],2)],
      ['Остаток долга, ₽',get(rows[i],6)??'не указан'],['Платёж, ₽',get(rows[i],3)??'не указан'],
      ['Ставка, %',get(rows[i],4)],['Срок',dateFromSerial(get(rows[i],5))]])});
    notice(src,'Лимит карты сохранится как справочная запись в аккаунте без суммы расхода. Лимит карты не считается задолженностью.');
   }else notice(src,'Обязательство пропущено: нет остатка долга или ежемесячного платежа. Лимит карты не считается задолженностью.');
   continue;
  }
  const apr=Number(get(rows[i],4)??0);
  if(!Number.isFinite(apr)||apr<0||apr>100){notice(src,'Неверная процентная ставка; кредит не импортирован.');continue;}
  const target=dateFromSerial(get(rows[i],5));
  const termMonths=monthsUntil(asOfDate,target)||payoffMonths(opening,payment,apr);
  if(!termMonths||termMonths>1200){notice(src,'Не удалось надёжно рассчитать срок; кредит пропущен.');continue;}
  loans.push({title:(bank+' - '+type).slice(0,100),openingCents:opening,paymentCents:payment,apr,termMonths,asOfDate,dueDay:15,schedule:[],source:src,
   ...sourceNote([['Исходная сумма/лимит',get(rows[i],2)],['Дата погашения',target]])});
  notice(src,'Дата актуальности остатка долга принята равной дате импорта. Проверьте условия кредита и день платежа.');
 }
 const references=loanReferences(rows,sectionHeads,loans,asOfDate,notice);
 for(let h=0;h<sectionHeads.length;h++){
  const {i,text:heading}=sectionHeads[h];
  const income=sumCents(get(rows[i+1],9));
  const day=/зарплата/.test(heading)?15:30,payPeriod=day===15?'Зарплата':'Аванс';
  if(income){
   addSchedule({title:payPeriod,kind:'income',amountCents:income,date:makeDate(asOfDate,day),recurrence:'monthly',category:'Работа',source:sourceLabel('I',i+1),
    ...sourceNote([['Расчётный период',payPeriod]])},day);
  }else notice(sourceLabel('J',i+1),'Не найден размер поступления.');
  const end=h+1<sectionHeads.length?sectionHeads[h+1].i:Math.min(rows.length,200);
  let sourceExpenses=0,plannedExpenses=0,loanExpenses=0,sourceBalance=null,unresolvedRows=0;
  for(let row=i+2;row<end;row++){
   const title=clean(get(rows[row],8));
   if(/^(остаток|итого)/i.test(title)){
    if(!/всего/i.test(title))sourceBalance=signedCents(get(rows[row],9));
    break;
   }
   if(!title||title==='+')continue;
   const amount=sumCents(get(rows[row],9));
   if(!amount||references.ambiguous.has(row)){
    if(amount)sourceExpenses+=amount;
    unresolvedRows++;
    const rawComment=clean(get(rows[row],11));
    const suggestion=key(rawComment).match(/(?:^|\/)\s*(\d+(?:[ \u00a0]\d{3})*(?:[.,]\d{1,2})?)\s*(?:₽|руб\.?)?\s*в\s*мес(?:\.|яц)?(?:\s|$)/u);
    const suggestedAmountCents=amount??(suggestion?sumCents(suggestion[1]):null);
    const due=explicitDueDate(get(rows[row],10),asOfDate);
    const fallback=dueInfo(get(rows[row],10),day);
    const draftDate=suggestion&&!amount?makeDate(asOfDate,day):(due?.date??firstDue(asOfDate,day,fallback.day));
    reviewRows.push({source:sourceLabel('I',row),title:title.slice(0,100),kind:'expense',
     category:category(title),date:draftDate,recurrence:suggestedAmountCents?'monthly':(due&&/в\s*год|ежегод/i.test(rawComment)?'yearly':'monthly'),
     suggestedAmountCents,...sourceNote([['Расчётный период',payPeriod],['Исходная сумма J',get(rows[row],9)],['Срок из Excel',get(rows[row],10)],['Комментарий',get(rows[row],11)],['Отметка',get(rows[row],12)]])});
    const details=[get(rows[row],10),get(rows[row],11),get(rows[row],12)].map(clean).filter(Boolean).join(' · ').slice(0,300);
    if(!amount)notice(sourceLabel('I',row),'Строка требует уточнения: '+title.slice(0,100)+'. Нет положительной суммы в J.'+(details?' Исходные данные: '+details:''));
    continue;
   }
   sourceExpenses+=amount;
   if(references.matched.has(row)){loanExpenses+=amount;notice(sourceLabel('I',row),'Обязательный кредитный платёж учтён в карточке кредита; повторный расход не создан.');continue;}
   const info=dueInfo(get(rows[row],10),day),comment=key(get(rows[row],11));
   let recurrence='monthly',recurrenceEvery=1,previouslyMonthly=false;
   const provision=monthlyProvision(amount,comment);
   if(provision){
    notice(sourceLabel('I',row),'Сохранена ежемесячная сумма из J, а не полный периодический платёж. Условия будущего платежа требуют подтверждения резерва: '+clean(get(rows[row],11)).slice(0,200));
   }else if(/^(?:раз\s+в|каждые)\s+(\d{1,3})\s*мес(?:\.|яц(?:а|ев)?)?$/u.test(comment)){
    const every=Number(comment.match(/\d+/)[0]);
    if(every>=1&&every<=120){
     recurrenceEvery=every;
     notice(sourceLabel('I',row),'Сумма J принята за платёж каждые '+every+' мес., а не за ежемесячный взнос. Проверьте сумму и дату начала.');
    }else{
     recurrence='once';notice(sourceLabel('I',row),'Неподдерживаемый период; требуется уточнение.');
    }
   }else if(/^(?:разово|однократно|разовый плат[её]ж)$/u.test(comment)){
    recurrence='once';previouslyMonthly=true;
   }else if(/^(?:раз\s+в\s+год|ежегодно|каждый\s+год)$/u.test(comment)){
    recurrence='yearly';
   }else if(/раз\s*в|[23456]\s*мес|каждые\s*[23456]/.test(comment)){
    recurrence='once';notice(sourceLabel('I',row),'Периодичность из комментария неоднозначна; проверьте разовую запись.');
   }
   if(/уже\s+(?:оплат|есть)|оплачено/i.test([comment,clean(get(rows[row],12))].join(' ')))
    notice(sourceLabel('I',row),'Есть отметка об оплате или накоплении; фактическое движение денег не создано без подтверждения.');
   const explicit=explicitDueDate(get(rows[row],10),asOfDate);
   const date=provision&&explicit?makeDate(asOfDate,day):(explicit?.date??firstDue(asOfDate,day,info.day));
   if(provision&&explicit)notice(sourceLabel('K',row),'Ежемесячное отчисление начинается в текущем расчётном периоде. Срок полного платежа '+explicit.date+' сохранён в примечании для резерва.');
   if(explicit?.assumedYear)notice(sourceLabel('K',row),'Год в Excel не указан; выбрана ближайшая дата '+explicit.date+'. Проверьте срок.');
   if(!explicit&&/\d+\s*(?:апрел[ья]|мая|июня|июля|августа|сентября|октября|ноября|декабря|января|февраля|марта)/i.test(info.source))
    notice(sourceLabel('K',row),'Не удалось точно определить календарную дату: '+info.source.slice(0,100)+'. Проверьте дату начала.');
   if(info.ambiguous)notice(sourceLabel('K',row),'Указан диапазон дней: выбран первый. При необходимости исправьте.');
   if(info.defaulted&&!explicit)notice(sourceLabel('K',row),'Нет точного дня: использована дата соответствующего поступления.');
   if(/досрочн|ипотек/i.test(title))notice(sourceLabel('I',row),'Дополнительный платёж пока является только планом расходов и не уменьшает долг до подтверждения в карточке кредита.');
   if(/отпуск|накоплен/i.test(title))notice(sourceLabel('I',row),'Накопления учитываются в бюджете как плановая сумма, не как перевод между счетами.');
   plannedExpenses+=amount;
   const anchor=explicit?(provision?day:Number(date.slice(-2))):info.day;
   const rawDay=get(rows[row],10);
   const fallback=typeof rawDay==='string'&&/^\d{1,2}$/.test(clean(rawDay))?day:null;
   addSchedule({title:title.slice(0,100),kind:'expense',amountCents:amount,date,recurrence,...(recurrenceEvery!==1?{recurrenceEvery}:{}),category:category(title),source:sourceLabel('I',row),
    ...sourceNote([['Расчётный период',payPeriod],['Срок из Excel',rawDay],['Комментарий',get(rows[row],11)],['Отметка',get(rows[row],12)]])},anchor,{fixed:!!explicit&&!provision,previouslyMonthly,fallback});
   const paidText=[clean(get(rows[row],11)),clean(get(rows[row],12))].join(' · ');
   if(/уже\s+оплат|оплачено|оплачена|оплачен\b/iu.test(paidText)){
    const hints=[...paidText.matchAll(/(?:^|[,;])\s*(\d+(?:[ \u00a0]\d{3})*(?:[.,]\d{1,2})?)\s*(?:₽|руб\.?)?\s*[^,;()\d]{0,80}\(\s*уже\s+оплат[^)]*\)/giu)];
    const suggested=hints.length===1?sumCents(hints[0][1]):null;
    paymentReviewRows.push({source:sourceLabel('I',row),title:title.slice(0,100),
     amountCents:amount,occurrence:date.slice(0,7),
     suggestedAmountCents:suggested&&suggested<=amount?suggested:null,note:paidText});
   }
  }
  const calculatedBalance=income==null?null:income-sourceExpenses;
  reconciliation.push({source:sourceLabel('I',i),incomeCents:income,sourceExpensesCents:sourceExpenses,plannedExpensesCents:plannedExpenses,loanExpensesCents:loanExpenses,sourceBalanceCents:sourceBalance,calculatedBalanceCents:calculatedBalance,unresolvedRows});
  if(sourceBalance!==null&&calculatedBalance!==null&&sourceBalance!==calculatedBalance)
   notice(sourceLabel('I',i),'Остаток XLSX отличается от суммы числовых строк периода. Проверьте ссылки формул и пропущенные суммы.');
 }
 const totalRow=rows.find(row=>/^остаток\s+всего/i.test(key(get(row,8))));
 const sourceTotalCents=totalRow?signedCents(get(totalRow,9)):null;
 const calculatedTotalCents=reconciliation.every(row=>row.calculatedBalanceCents!==null)?reconciliation.reduce((sum,row)=>sum+row.calculatedBalanceCents,0):null;
 if(sourceTotalCents!==null&&calculatedTotalCents!==null&&sourceTotalCents!==calculatedTotalCents)
  notice('Итог','Общий остаток Excel отличается от суммы числовых строк расчётных периодов.');
 if(!entries.length&&!loans.length&&!reviewRows.length&&!creditReferences.length)bad('Подходящих записей для импорта не найдено');
 return {format:'two-paydays',asOfDate,entries,loans,warnings,reconciliation,reviewRows,creditReferences,paymentReviewRows,sourceTotalCents,calculatedTotalCents,previousSchedules};
}
// An unresolved amount is not a paid or planned amount.
// A zero-value note is an explicit choice, not a financial transaction.
export function applyExcelRowReview(parsed,decisions){
 if(!Array.isArray(parsed?.reviewRows)||!Array.isArray(decisions)||decisions.length!==parsed.reviewRows.length)
  bad('Подтвердите каждую строку Excel без суммы');
 const entries=[...parsed.entries],warnings=[...parsed.warnings];
 const choices=new Map(decisions.map(row=>[row.source,row]));
 if(choices.size!==decisions.length)bad('Повторяющееся решение по строке Excel');
 for(const draft of parsed.reviewRows){
  const choice=choices.get(draft.source);
  if(!choice||!['add','keep-note','skip'].includes(choice.action))bad('Выберите действие для '+draft.source);
  if(choice.action==='skip'){warnings.push({source:draft.source,message:'Строка исключена по вашему решению.'});continue;}
  const recurrence=choice.recurrence,date=choice.date,every=choice.recurrenceEvery;
  if(!['once','monthly','yearly'].includes(recurrence)||typeof date!=='string'||
     !/^\d{4}-\d{2}-\d{2}$/.test(date)||date.startsWith('0000')||!Number.isFinite(Date.parse(date+'T00:00:00Z'))||
     new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date||
     !Number.isSafeInteger(every)||every<1||every>120||(recurrence==='once'&&every!==1))
   bad('Проверьте дату и периодичность '+draft.source);
  const amountCents=choice.action==='keep-note'?0:choice.amountCents;
  if(!Number.isSafeInteger(amountCents)||amountCents<0||amountCents>1_000_000_000_000||
     (choice.action==='add'&&amountCents===0))bad('Проверьте сумму '+draft.source);
  const {suggestedAmountCents,...original}=draft;
  void suggestedAmountCents;
  entries.push({...original,amountCents,date,recurrence,recurrenceEvery:every});
  warnings.push({source:draft.source,message:choice.action==='keep-note'?'По вашему решению сохранена запись с нулевой плановой суммой и исходным примечанием.':'Сумма и период подтверждены в предпросмотре; фактическая оплата не создаётся.'});
 }
 return {...parsed,entries,warnings,reviewRows:[]};
}
// An explicit historical payment fact has no account posting. Excel does
// not establish the funding account or its opening balance.
export function applyExcelPaymentReview(parsed,decisions){
 const rows=parsed.paymentReviewRows??[];
 if(!Array.isArray(decisions)||decisions.length!==rows.length)bad('Проверьте отметки об оплате Excel');
 const choices=new Map(decisions.map(row=>[row.source,row]));
 if(choices.size!==decisions.length)bad('Повторяющееся решение по оплате');
 const settlements=[],warnings=[...parsed.warnings];
 for(const row of rows){
  const choice=choices.get(row.source);
  if(!choice||!['note','paid'].includes(choice.action))bad('Выберите действие по оплате '+row.source);
  if(choice.action==='note')continue;
  const entry=parsed.entries.find(x=>x.source===row.source);
  const date=choice.date,amountCents=choice.amountCents;
  if(!entry||!Number.isSafeInteger(amountCents)||amountCents<=0||amountCents>entry.amountCents||
     typeof date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(date)||date.startsWith('0000')||
     !Number.isFinite(Date.parse(date+'T00:00:00Z'))||new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date||
     date>parsed.asOfDate)bad('Подтвердите действительную сумму и дату оплаты '+row.source);
  settlements.push({source:row.source,entrySource:row.source,occurrence:entry.date.slice(0,7),date,amountCents});
  warnings.push({source:row.source,message:'Подтверждённая историческая оплата будет сохранена без движения денег по счёту.'});
 }
 return {...parsed,paymentReviewRows:[],settlements,warnings};
}
function entryKey(item){
 return JSON.stringify([key(item.title),item.kind,item.amountCents]);
}
const sourceRow=entry=>entry.source?.replace(/^(I\d+):\d+$/,'$1');
function sameOccurrence(saved,schedule,date){
 if(saved.recurrence!==schedule.recurrence||(saved.recurrenceEvery??1)!==(schedule.recurrenceEvery??1))return false;
 if(saved.recurrence==='once'){
  if(saved.date!==date)return false;
  // Two distinct workbook days may clamp to the very same one-off date.
  const due=entry=>dueInfo(entry.note?.match(/^Срок из Excel: (.+)$/m)?.[1],null).day;
  const a=due(saved),b=due(schedule);
  return !a||!b||a===b;
 }
 if(saved.recurrence!=='weekly'&&saved.date.slice(-2)!==schedule.date.slice(-2))return false;
 return saved.date===date||entryDueDate(saved,date.slice(0,7))===date;
}
function matchesPreviousSchedule(matches,entry,previous){
 const {anchor,recurrence,every,fallback}=previous;
 const same=matches.filter(saved=>saved.category===entry.category&&saved.note===entry.note);
 const starts=new Set(same.filter(saved=>saved.recurrence===recurrence&&
  (saved.recurrenceEvery??1)===every).map(saved=>saved.date));
 if(!starts.size)return false;
 if(anchor===null)return starts.has(entry.date);
 for(const date of starts){
  if(date<=entry.date&&(makeDate(date,anchor)===date||(fallback&&makeDate(date,fallback)===date)))return true;
 }
 // A reimport can fall between a short first occurrence and the regular
 // series (e.g. February and May). Require both parts of that schedule.
 return same.some(saved=>{
  if(saved.recurrence!=='once'||saved.date>=entry.date||makeDate(saved.date,anchor)!==saved.date)return false;
  const dates=firstDates({date:saved.date,recurrence,recurrenceEvery:every},anchor);
  return dates.length>1&&starts.has(dates.at(-1));
 });
}
export function previewImportChanges(parsed,state){
 const inEntries=new Map();
 function remember(entry){
  const k=entryKey(entry);
  if(!inEntries.has(k))inEntries.set(k,[]);
  inEntries.get(k).push(entry);
 }
 for(const entry of state.entries||[])if(!entry.deletedAt)remember(entry);
 const inLoans=(state.loans||[]).filter(x=>!x.deletedAt);
 const entries=[],loans=[],warnings=[...(parsed.warnings??[])];let duplicates=0;
 // A split row has at most one recurring tail. The same schedule already
 // in the account or on this device can cover the first short month too.
 const tails=new Map(parsed.entries.filter(e=>sourceRow(e)!==e.source&&e.recurrence!=='once')
  .map(e=>[sourceRow(e),e]));
 const covered=new Set();
 for(const entry of parsed.entries){
  const source=sourceRow(entry),period=readPayPeriod(entry.note);
  const matches=(inEntries.get(entryKey(entry))??[]).filter(saved=>{
   const prior=readPayPeriod(saved.note);
   return !period||!prior||period===prior;
  });
  const recurs=schedule=>matches.some(saved=>sameOccurrence(saved,schedule,entry.date));
  if(tails.has(source)&&recurs(tails.get(source)))covered.add(source);
  if(covered.has(source)||recurs(entry)){duplicates++;continue;}
  const previous=parsed.previousSchedules?.[entry.source];
  if(previous&&period&&matchesPreviousSchedule(matches,entry,previous)){
   covered.add(source);duplicates++;
   warnings.push({source,message:'Сохранён прежний график строки «'+entry.title+'». Проверьте даты в обязательствах. Второй график не добавлен.'});
   continue;
  }
  remember(entry);entries.push(entry);
 }
 for(const loan of parsed.loans){
  if(inLoans.some(x=>key(x.title)===key(loan.title)||(
    x.openingCents===loan.openingCents&&Math.abs(x.apr-loan.apr)<.0001&&x.paymentCents===loan.paymentCents
  ))){duplicates++;continue;}
  loans.push(loan);
 }
 const categories=[...new Set(entries.map(x=>x.category).filter(x=>!(state.categories||[]).includes(x)))];
 const counted=new Set();
 const allocations=entries.filter(e=>{
  const source=sourceRow(e);
  if(!tails.has(source))return true;
  if(counted.has(source))return false;
  counted.add(source);
  return true;
 });
 const incomeCents=allocations.filter(x=>x.kind==='income').reduce((sum,x)=>sum+x.amountCents,0);
 const expenseCents=allocations.filter(x=>x.kind==='expense').reduce((sum,x)=>sum+x.amountCents,0);
 return {entries,loans,categories,duplicates,incomeCents,expenseCents,warnings};
}
