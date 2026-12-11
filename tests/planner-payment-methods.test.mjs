import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateCloudPaymentMethods,validateObligationPaymentMethods} from '../src/domain/planner/payment-methods.mjs';
const methods=[
 {id:'m1',type:'requisites',label:'Synthetic reference',primary:true,value:'Synthetic reference 123'},
 {id:'m2',type:'qr_image',label:'Synthetic image',primary:false,imageData:'data:image/png;base64,iVBORw0KGgo='},
];
test('bounded account payment metadata accepts typed text and image, preserving identity',()=>{
 assert.deepEqual(validateCloudPaymentMethods(methods),methods);
 assert.notEqual(validateCloudPaymentMethods(methods),methods);
 assert.deepEqual(validateObligationPaymentMethods({direction:'expense',recurrence_unit:'month',payment_methods:methods}),methods);
 assert.deepEqual(validateObligationPaymentMethods({direction:'income'}),[]);
});
test('reject invalid shape, nonregular expenses, oversize images and secret-bearing metadata',()=>{
 for(const bad of [
  [{...methods[0],extra:'unexpected'}],
  [{...methods[0],primary:false}],
  [{...methods[0],type:'payment_url',value:'http://example.invalid/pay'}],
  [{...methods[0],label:'password'}],
  [{...methods[1],primary:true,imageData:'data:image/svg+xml;base64,AAAA'}],
  [{...methods[1],primary:true,imageData:'data:image/png;base64,'+Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.alloc(192*1024-7)]).toString('base64')}],
 ])assert.throws(()=>validateCloudPaymentMethods(bad));
 assert.throws(()=>validateObligationPaymentMethods({direction:'income',recurrence_unit:'month',payment_methods:methods}));
 assert.throws(()=>validateObligationPaymentMethods({direction:'expense',recurrence_unit:'none',payment_methods:methods}));
});

test('six legacy-sized QR images fit one bounded payment command',()=>{
 const image=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.alloc(192*1024-8)]);
 const full=Array.from({length:6},(_,i)=>({id:'qr'+i,type:'qr_image',label:'Synthetic QR '+i,
  primary:i===0,imageData:'data:image/png;base64,'+image.toString('base64')}));
 assert.deepEqual(validateCloudPaymentMethods(full),full);
});
