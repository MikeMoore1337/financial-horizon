export const accountViews=new Set(['overview','calendar','obligations','loans','settings','budgets','goals','cashflow','analytics','accounts-connected','bank-import']);
export function addDestination(kind){
 return ['expense','income','transfer'].includes(kind)?'accounts-connected':kind==='loan'?'loans':['planned','recurring','monthly-expense'].includes(kind)?'obligations':null;
}
export function resetSpaceForms(){
 for(const dialog of document.querySelectorAll('dialog:not(.fh-family-dialog)')){
  if(dialog.open)dialog.close();
  for(const form of dialog.querySelectorAll('form'))form.reset();
 }
 for(const id of ['excel-import-summary','excel-import-items','excel-import-warnings','cloud-import-comparison','cloud-import-summary','payment-methods-list','payment-preview','settlement-description'])document.getElementById(id)?.replaceChildren();
 for(const id of ['excel-file','cloud-import-file','restore-file','verify-backup-file']){const field=document.getElementById(id);if(field)field.value='';}
}
