import test from 'node:test';
import assert from 'node:assert/strict';
import {readAccountResetStatus,prepareAccountReset,executeAccountReset} from '../src/cloud/account-reset-client.mjs';

const actor='a'.repeat(32),profile='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  next='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',requestId='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const etag='"fh.1.7.0123456789abcdef"';
const before={profile_id:profile,reset_generation:0,last_reset_request_id:null,revision:7,etag,can_reset:true};
const after={profile_id:next,reset_generation:1,last_reset_request_id:requestId,revision:0,
  etag:'"fh.1.0.0123456789abcdef"',can_reset:true};
const json=(value,status=200,headers={})=>new Response(JSON.stringify(value),{
  status,headers:{'Content-Type':'application/json',...headers}});
const receipt={ok:true,profile_id:next,reset_generation:1,last_reset_request_id:requestId,replayed:false};
const snapshot=()=>json({schema_version:1,profile_id:next,revision:0,currency:'RUB',entities:[]},200,{etag:after.etag});
const preview={profileId:profile,generation:0,requestId:null,revision:7,etag,canReset:true};

test('prepare pins actor and revision without mutating financial records',async()=>{
 const seen=[];
 const result=await prepareAccountReset(actor,async(path,init)=>{
  seen.push([path,init]);
  return path.endsWith('/session')?json({ok:true,profile_id:profile}):json(before);
 });
 assert.deepEqual(result,preview);
 assert.equal(seen.length,2);
 for(const [,init] of seen){assert.equal(init.headers['X-FH-Expected-Actor'],actor);assert.equal(init.cache,'no-store');}
 assert.equal(seen[0][1].body,'{}');
});

test('confirmed reset sends a single owner-pinned request and checks empty snapshot',async()=>{
 const seen=[];
 const result=await executeAccountReset(actor,preview,requestId,async(path,init)=>{
  seen.push([path,init]);
  return path.endsWith('/reset')?json(receipt):snapshot();
 });
 assert.equal(result.emptyVerified,true);
 assert.equal(result.status.profileId,next);
 assert.equal(seen.length,2);
 assert.equal(seen[0][1].headers['If-Match'],etag);
 assert.equal(seen[0][1].headers['Idempotency-Key'],requestId);
 assert.equal(seen[0][1].headers['X-FH-Expected-Actor'],actor);
 assert.deepEqual(JSON.parse(seen[0][1].body),{profile_id:profile,revision:7,confirmation:'СБРОСИТЬ'});
 assert.equal(seen[1][1].headers['X-FH-Expected-Profile'],next);
});

test('lost response is reconciled read-only, not by resending destructive action',async()=>{
 const seen=[];
 const result=await executeAccountReset(actor,preview,requestId,async(path)=>{
  seen.push(path);
  if(path.endsWith('/reset'))throw Error('network');
  if(path.endsWith('/reset-status'))return json(after);
  return snapshot();
 });
 assert.equal(result.emptyVerified,true);
 assert.equal(seen.filter(path=>path.endsWith('/reset')).length,1);
});

test('stale or foreign receipt cannot authorize local deletion',async()=>{
 let count=0;
 await assert.rejects(()=>executeAccountReset(actor,preview,requestId,async()=>{
  count++;return json({code:'stale_revision'},412);
 }),/Данные изменились/);
 assert.equal(count,1);
 await assert.rejects(()=>executeAccountReset(actor,preview,requestId,async(path)=>
  path.endsWith('/reset')?json({...receipt,last_reset_request_id:next}):json(before)
 ),{code:'RESET_UNCONFIRMED'});
});

test('confirmed receipt does not imply an unobserved empty snapshot',async()=>{
 const result=await executeAccountReset(actor,preview,requestId,async(path)=>
  path.endsWith('/reset')?json(receipt):json({code:'service_unavailable'},503));
 assert.equal(result.status.generation,1);
 assert.equal(result.emptyVerified,false);
});

test('malformed reset status is rejected rather than clearing local data',async()=>{
 for(const bad of [{...before,reset_generation:-1},{...before,etag:'W/"old"'},{...before,can_reset:'true'}]){
  await assert.rejects(()=>readAccountResetStatus(actor,async()=>json(bad)));
 }
});
