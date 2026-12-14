// Human-readable, editable budget assignment. This is not a bank account
// or a claim that the actual calendar date belongs to that period.
const PREFIX='Расчётный период: ';
const periods=['Зарплата','Аванс'];
export function readPayPeriod(note){
 const matches=typeof note==='string'?note.split('\n').filter(line=>line.startsWith(PREFIX)):[];
 if(matches.length!==1)return '';
 const name=matches[0].slice(PREFIX.length).trim();
 return periods.includes(name)?name:'';
}
export function withoutPayPeriod(note){
 return typeof note==='string'?note.split('\n').filter(line=>!line.startsWith(PREFIX)).join('\n').trim():'';
}
export function withPayPeriod(note,period){
 if(period!==''&&!periods.includes(period))throw Error('Неизвестный расчётный период');
 const text=[period?PREFIX+period:'',withoutPayPeriod(note)].filter(Boolean).join('\n');
 if(Array.from(text).length>2000)throw Error('Примечание превышает 2000 символов');
 return text;
}
export function projectPayPeriods(events,entries,loans){
 const assignments=new Map([...entries.map(e=>['entry:'+e.id,readPayPeriod(e.note)]),
  ...loans.map(e=>['loan:'+e.id,readPayPeriod(e.note)])]);
 if(![...assignments.values()].some(Boolean))return [];
 const groups=[...periods,'Без распределения'].map(name=>({name,incomeCents:0,expenseCents:0,netCents:0}));
 for(const event of events){
  if(!Number.isSafeInteger(event.plannedCents)||event.plannedCents<0)throw Error('Некорректная сумма плана');
  const name=assignments.get(event.source+':'+event.id)||'Без распределения';
  const group=groups.find(g=>g.name===name);
  const field=event.kind==='income'?'incomeCents':'expenseCents';
  group[field]+=event.plannedCents;
  if(!Number.isSafeInteger(group[field]))throw Error('Сумма периода превышает предел');
  group.netCents=group.incomeCents-group.expenseCents;
 }
 return groups.filter(g=>g.name!=='Без распределения'||g.incomeCents||g.expenseCents);
}
