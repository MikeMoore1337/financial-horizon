/** Canonical non-cash planner preferences shared by snapshot, queue and UI. */
const fail=()=>{throw Error('Некорректные настройки планировщика');};
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&
  (Object.getPrototypeOf(x)===Object.prototype||Object.getPrototypeOf(x)===null);
const exact=(x,fields)=>object(x)&&Object.keys(x).length===fields.length&&fields.every(k=>Object.hasOwn(x,k));
export const DEFAULT_PLANNER_CATEGORIES=Object.freeze(['Жильё','Кредиты','Работа','Связь','Покупки','Подписки','Здоровье','Другое']);
export function validatePlannerPreferences(data){
  if(!exact(data,['categories','payment_reminders'])||!Array.isArray(data.categories)||
     data.categories.length>100||data.categories.some(x=>typeof x!=='string'||x.length<1||x.length>100||
       x!==x.trim()||/[\u0000-\u001f\u007f]/.test(x))||
     new Set(data.categories.map(x=>x.toLowerCase())).size!==data.categories.length)fail();
  const r=data.payment_reminders;
  if(!exact(r,['enabled','daysBefore'])||typeof r.enabled!=='boolean'||!Array.isArray(r.daysBefore)||
     r.daysBefore.length>3||r.daysBefore.some((x,i)=>![1,3,7].includes(x)||(i>0&&x<=r.daysBefore[i-1])))fail();
  return {categories:[...data.categories],payment_reminders:{enabled:r.enabled,daysBefore:[...r.daysBefore]}};
}
export function readPlannerPreferences(entities){
  if(!Array.isArray(entities))fail();
  const rows=entities.filter(x=>x?.kind==='planner_preferences');
  if(rows.length>1)fail();
  if(!rows.length)return {entity:null,data:{categories:[...DEFAULT_PLANNER_CATEGORIES],
    payment_reminders:{enabled:true,daysBefore:[1,3,7]}}};
  const entity=rows[0];
  if(typeof entity.id!=='string'||!Number.isSafeInteger(entity.entity_revision)||entity.entity_revision<1)fail();
  return {entity,data:validatePlannerPreferences(entity.data)};
}
