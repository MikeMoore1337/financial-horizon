import { cents,numberInput } from '../../finance.js';
const $=sel=>document.querySelector(sel);
export function showExcelRowReview(parsed,openDialog){
 const summary=$('#excel-import-summary'),items=$('#excel-import-items'),warnings=$('#excel-import-warnings');
 summary.replaceChildren();items.replaceChildren();warnings.replaceChildren();
 const message=document.createElement('p');
 message.textContent='Проверьте строки без суммы и отметки об оплате. Для фактической оплаты требуется точная дата и сумма. Ни одна запись пока не сохранена.';
 summary.append(message);
 for(const draft of parsed.reviewRows){
  const fieldset=document.createElement('fieldset');fieldset.dataset.excelReviewSource=draft.source;
  const legend=document.createElement('legend');legend.textContent=draft.source+' · '+draft.title;fieldset.append(legend);
  if(draft.note){const details=document.createElement('p');details.className='small-hint';details.textContent=draft.note;fieldset.append(details);}
  const field=(title,input,name)=>{const label=document.createElement('label');label.className='field';
   const span=document.createElement('span');span.textContent=title;input.dataset.field=name;
   label.append(span,input);fieldset.append(label);return input;};
  const select=(options,value)=>{const control=document.createElement('select');
   for(const [key,text] of options){const option=document.createElement('option');option.value=key;option.textContent=text;control.append(option);}
   control.value=value;return control;};
  field('Действие',select([['','Выберите'],['keep-note','Сохранить с нулевой суммой и примечанием'],['add','Включить сумму в план'],['skip','Не импортировать']],''),
   'action');
  const amount=document.createElement('input');amount.inputMode='decimal';amount.value=draft.suggestedAmountCents?numberInput(draft.suggestedAmountCents):'';
  field('Сумма платежа, ₽',amount,'amount');
  const date=document.createElement('input');date.type='date';date.value=draft.date;field('Дата начала',date,'date');
  field('Повторение',select([['monthly','Ежемесячно'],['yearly','Ежегодно'],['once','Один раз']],draft.recurrence),'recurrence');
  const every=document.createElement('input');every.type='number';every.min='1';every.max='120';every.value='1';field('Интервал',every,'every');
  items.append(fieldset);
 }
 for(const row of parsed.paymentReviewRows??[]){
  const fieldset=document.createElement('fieldset');fieldset.dataset.excelPaymentSource=row.source;
  const legend=document.createElement('legend');legend.textContent=row.source+' · '+row.title+' · ранее оплачено?';fieldset.append(legend);
  const details=document.createElement('p');details.className='small-hint';
  details.textContent=row.note+' · Период '+row.occurrence+'. Оплата будет сохранена без банковской проводки.';fieldset.append(details);
  const field=(title,input,name)=>{const label=document.createElement('label');label.className='field';
   const span=document.createElement('span');span.textContent=title;input.dataset.field=name;
   label.append(span,input);fieldset.append(label);};
  const action=document.createElement('select');
  for(const [key,text] of [['note','Оставить только примечание'],['paid','Подтвердить историческую оплату']]){
   const option=document.createElement('option');option.value=key;option.textContent=text;action.append(option);}
  field('Отметка об оплате',action,'action');
  const amount=document.createElement('input');amount.inputMode='decimal';amount.value=row.suggestedAmountCents?numberInput(row.suggestedAmountCents):'';
  field('Оплачено, ₽',amount,'amount');
  const date=document.createElement('input');date.type='date';date.max=parsed.asOfDate;field('Фактическая дата оплаты',date,'date');
  items.append(fieldset);
 }
 const button=$('#excel-import-confirm');button.textContent='Подготовить предпросмотр';button.disabled=false;
 openDialog('#excel-import-dialog');
}
export function readExcelRowReview(parsed){
 const rows=parsed.reviewRows.map(draft=>{
  const fieldset=[...$('#excel-import-items').querySelectorAll('[data-excel-review-source]')].find(el=>el.dataset.excelReviewSource===draft.source);
  if(!fieldset)throw Error('Строка предпросмотра недоступна');
  const value=name=>fieldset.querySelector('[data-field="'+name+'"]').value;
  const action=value('action');
  return {source:draft.source,action,amountCents:action==='add'?cents(value('amount')):0,
   date:value('date'),recurrence:value('recurrence'),recurrenceEvery:Number(value('every'))};
 });
 const payments=(parsed.paymentReviewRows??[]).map(row=>{
  const fieldset=[...$('#excel-import-items').querySelectorAll('[data-excel-payment-source]')].find(el=>el.dataset.excelPaymentSource===row.source);
  if(!fieldset)throw Error('Строка оплаты недоступна');
  const value=name=>fieldset.querySelector('[data-field="'+name+'"]').value;
  const action=value('action');
  return {source:row.source,action,date:value('date'),amountCents:action==='paid'?cents(value('amount')):0};
 });
 return {rows,payments};
}
