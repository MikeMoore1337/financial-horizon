import {test,expect} from '@playwright/test';
import {build} from 'vite';
import {workbook} from '../../src/excel/workbook.mjs';
test('#366 local detection, isolation and cancellation',async({page})=>{
 const result=await build({configFile:false,logLevel:'error',build:{write:false,lib:{entry:'src/excel/unified.mjs',formats:['iife'],name:'unified'}}});
 await page.addScriptTag({content:result[0].output[0].code});
 const requests=[];page.on('request',r=>requests.push(r.url()));
 async function run(sheets,profile='mine'){
 const data=typeof sheets==='string'?Buffer.from(sheets):Buffer.from(await workbook(sheets).arrayBuffer());
 return page.evaluate(async({data,profile,csv})=>{
 const file=new File([Uint8Array.from(data)],csv?'x.csv':'x.xlsx');
 try{const kind=await window.unified.detect(file,profile);return profile==='sheet'?window.unified.statementSheet(file):kind}catch{return 'blocked'}
 },{data:[...data],profile,csv:typeof sheets==='string'})
 }
 const statement=[['Дата операции','Сумма'],['01.01.2026',1]];
 expect(await run({План:[['Справка']],Data:statement})).toBe('bank');
 expect(await run({План:[['Повтор','Сумма'],['Нет',1]],Data:statement})).toBe('ask');
 expect(await run({План:[['Справка']],Data:statement},'sheet')).toBe('Data');
 const meta={_FH:[['format','space'],['FH/2','mine']]};
 expect(await run(meta)).toBe('update');
 expect(await run(meta,'other')).toBe('blocked');
 expect(await run({_FH:[['format'],['FH/1']]})).toBe('blocked');
 expect(await run({Data:[['Дата','Сумма'],['01.01.2026',1]]})).toBe('ask');
 expect(await run({Data:[['Дата операции','Сумма','Описание'],['01.01.2026',1,'Тест']]})).toBe('bank');
 expect(await run('Дата;Сумма;Описание\n01.01.2026;100;Тест')).toBe('bank');
 expect(await run({Data:[['Название','Сумма','Повтор'],['Тест',1,'Нет']]})).toBe('budget');
 expect(await page.evaluate(async()=>{
 const c=new AbortController(),u=window.unified;
 u.stage('bank',new File([],'x'),'a','p',c.signal);
 const rejected=!u.take('bank','a','other')&&!u.take('bank','a','p');
 const answer=u.askKind(c.signal);c.abort();return rejected&&!(await answer)
 })).toBe(true);
 expect(requests).toEqual([]);
});
