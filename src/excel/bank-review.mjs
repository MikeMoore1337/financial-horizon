export function bankReviewMatches(prepared,source,accountId,targetId){
 const transactions=prepared.serverEntities.filter(x=>x.kind==='transaction');
 const reversed=new Set(transactions.map(x=>x.data.reversed_transaction_id).filter(Boolean));
 const signed=source.kind==='income'?source.amountCents:-source.amountCents;
 return transactions.filter(item=>{
  const d=item.data;
  if(d.kind==='reversal'||reversed.has(item.id)||d.occurred_on!==source.date||!Array.isArray(d.postings))return false;
  if(!d.postings.some(p=>(!accountId||p.account_id===accountId)&&p.signed_minor===signed))return false;
  if(source.kind==='transfer')return d.kind==='transfer'&&(!targetId||
   d.postings.some(p=>p.account_id===targetId&&p.signed_minor===source.amountCents));
  return true;
 });
}
export function previewBankBalances(prepared,decisions){
 const ledger=prepared.snapshot.bankStatements,entities=new Map(prepared.serverEntities.map(x=>[x.id,x]));
 const operations=new Map(decisions.operations.map(x=>[x.sourceKey,x]));
 const batches=new Map(ledger.batches.map(x=>[x.batchKey,x]));
 const rows=new Map(decisions.accounts.map(choice=>{
  const source=ledger.accounts.find(x=>x.id===choice.sourceId),target=entities.get(choice.targetId)?.data;
  const before=choice.action==='link'?target?.balance_minor:source?.openingMinor;
  const reserved=choice.action==='link'?target?.reserved_minor:0;
  if(!source||!Number.isSafeInteger(before)||!Number.isSafeInteger(reserved))
   throw Error('Нельзя рассчитать итоговый остаток счёта');
  return [source.id,{name:source.name,action:choice.action,before,after:before,reserved}];
 }));
 for(const op of ledger.operations){
  if(operations.get(op.sourceKey)?.action!=='add'||batches.get(op.batchKey)?.cancelledStateRevision!==null)continue;
  const account=rows.get(op.accountId),target=op.targetAccountId?rows.get(op.targetAccountId):null;
  if(!account||(op.targetAccountId&&!target))throw Error('Не сопоставлены счета банковской операции');
  account.after+=op.kind==='income'?op.amountCents:-op.amountCents;
  if(target)target.after+=op.amountCents;
  if(!Number.isSafeInteger(account.after)||(target&&!Number.isSafeInteger(target.after)))
   throw Error('Превышен безопасный остаток счёта');
 }
 for(const row of rows.values())if(row.reserved>0&&row.after<row.reserved)
  throw Error('После переноса остаток меньше уже зарезервированной суммы');
 return [...rows.values()];
}
