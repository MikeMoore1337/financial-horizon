export type Parts=Record<string,{category:string;amount:number}[]>;

// Project into reports only. Cash balances, raw entries and journal IDs stay unchanged.
export function distribute<T extends {id:string;kind:string;signedMinor:number;reversedTransactionId?:string|null}>(rows:T[],parts?:Parts):T[]{
 if(!parts)return rows;
 return rows.flatMap(row=>{
   const original=row.reversedTransactionId;
   const shares=parts[original||row.id];
   if(!shares)return [row];
   if(shares.reduce((sum,p)=>sum+p.amount,0)!==Math.abs(row.signedMinor))throw Error('Проверьте распределение');
   return shares.map((p,i)=>({...row,id:row.id+':'+i,signedMinor:original?p.amount:-p.amount,
     categoryId:original?null:p.category,...(original?{reversedTransactionId:original+':'+i}:{})}));
 });
}
