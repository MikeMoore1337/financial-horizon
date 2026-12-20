import test from 'node:test';
import assert from 'node:assert/strict';
import {createEmailSession} from '../auth-session.js';

const actor='a'.repeat(32);
const reply=body=>new Response(JSON.stringify(body),{status:200});
test('owner import capability comes only from the verified current account and reset support', async()=>{
  let body={authenticated:true,user:{id:actor,email:null},finance_reset_v1:true,finance_owner_import_v1:true};
  const session=createEmailSession(async()=>reply(body));
  assert.equal(session.financeOwnerImportEnabled,false);
  assert.equal(await session.refresh(),true);
  assert.equal(session.financeOwnerImportEnabled,true);
  body={...body,user:{id:'b'.repeat(32),email:null},finance_owner_import_v1:false};
  await session.refresh();
  assert.equal(session.financeOwnerImportEnabled,false);
  body={...body,finance_owner_import_v1:true,finance_reset_v1:false};
  await session.refresh();
  assert.equal(session.financeOwnerImportEnabled,false);
  body={authenticated:false,user:null,finance_reset_v1:true,finance_owner_import_v1:true};
  await session.refresh();
  assert.equal(session.financeOwnerImportEnabled,false);
});

test('confirmed logout clears the owner import capability',async()=>{
  const session=createEmailSession(async(_url,init)=>reply(init.method==='POST'?{ok:true}:{
    authenticated:true,user:{id:actor,email:null},finance_reset_v1:true,finance_owner_import_v1:true,
  }));
  await session.refresh();
  assert.equal(session.financeOwnerImportEnabled,true);
  assert.equal(await session.logout(),true);
  assert.equal(session.userId,null);
  assert.equal(session.financeOwnerImportEnabled,false);
});


test('account linking capability follows the verified reset-aware actor, never the static UI',async()=>{
 let body={authenticated:true,user:{id:actor,email:null},finance_reset_v1:true,finance_planner_link_v1:true};
 const session=createEmailSession(async()=>reply(body));
 assert.equal(session.financePlannerLinkEnabled,false);
 await session.refresh();
 assert.equal(session.financePlannerLinkEnabled,true);
 body={...body,finance_reset_v1:false};
 await session.refresh();
 assert.equal(session.financePlannerLinkEnabled,false);
 body={authenticated:false,user:null,finance_reset_v1:true,finance_planner_link_v1:true};
 await session.refresh();
 assert.equal(session.financePlannerLinkEnabled,false);
});


test('static import UI cannot imply legacy server support; capability is revoked on change',async()=>{
 let body={authenticated:true,user:{id:actor,email:null}};
 const session=createEmailSession(async()=>reply(body));
 await session.refresh();
 assert.equal(session.financeLegacyImportEnabled,false);
 body={...body,finance_legacy_import_v1:true};
 await session.refresh();
 assert.equal(session.financeLegacyImportEnabled,true);
 body={...body,finance_reset_v1:true,finance_owner_import_v1:true};
 await session.refresh();
 assert.equal(session.financeOwnerImportEnabled,true);
 assert.equal(session.financeLegacyImportEnabled,false);
 body={authenticated:true,user:{id:'b'.repeat(32),email:null}};
 await session.refresh();
 assert.equal(session.financeLegacyImportEnabled,false);
 assert.equal(session.financeOwnerImportEnabled,false);
});

test('family UI capability is explicit, authenticated and cleared on logout',async()=>{
  let body={authenticated:true,user:{id:actor,email:null}};
  const session=createEmailSession(async(_url,init)=>reply(init.method==='POST'?{ok:true}:body));
  await session.refresh();
  assert.equal(session.financeFamilySpacesEnabled,false);
  body={...body,finance_family_spaces_v1:true};
  await session.refresh();
  assert.equal(session.financeFamilySpacesEnabled,true);
  body={authenticated:false,user:null,finance_family_spaces_v1:true};
  await session.refresh();
  assert.equal(session.financeFamilySpacesEnabled,false);
  body={authenticated:true,user:{id:actor,email:null},finance_family_spaces_v1:true};
  await session.refresh();
  assert.equal(session.financeFamilySpacesEnabled,true);
  await session.logout();
  assert.equal(session.financeFamilySpacesEnabled,false);
});
