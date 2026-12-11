/** Bounded, non-cash payment instructions in the existing v2 command protocol. */
import {validatePaymentMethods, safePaymentUrl} from '../../../finance.js';

export const MAX_CLOUD_PAYMENT_BYTES = 24000;
const urlTypes = new Set(['payment_url','sbp_link']);
const fail = () => { throw Error('Некорректные или слишком большие способы оплаты'); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;
export function validateCloudPaymentMethods(methods) {
  if (!Array.isArray(methods) || methods.length > 6) fail();
  for (const method of methods) {
    if (!object(method)) fail();
    const field = method.type === 'qr_image' ? 'imageData' : 'value';
    const keys = ['id','type','label','primary',field];
    if (Object.keys(method).length !== keys.length || !keys.every(key=>Object.hasOwn(method,key)) ||
        typeof method[field] !== 'string' || typeof method.id !== 'string' ||
        /[\u0000-\u001f\u007f]/.test(method.id) || typeof method.label !== 'string' ||
        /[\u0000-\u001f\u007f]/.test(method.label) || method[field].includes('\0')) fail();
    if (urlTypes.has(method.type)) {
      const parsed = safePaymentUrl(method.value);
      // Use ordinary DNS names; keep the server and browser interpretation aligned.
      if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?(?:[/?#]|$)/i.test(method.value) ||
          !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*\.?$/i.test(parsed.hostname) ||
          new URL(method.value).port === '0' || method.value.includes('\\')) fail();
    }
  }
  validatePaymentMethods(methods,{strict:true});
  if (new TextEncoder().encode(JSON.stringify(methods)).byteLength > MAX_CLOUD_PAYMENT_BYTES)
    throw Error('Способы оплаты превышают 24 КБ. Крупные QR сохраните в локальном архиве.');
  return structuredClone(methods);
}

export function validateObligationPaymentMethods(data) {
  if (!Object.hasOwn(data,'payment_methods')) return [];
  const methods = validateCloudPaymentMethods(data.payment_methods);
  if (!methods.length || data.direction !== 'expense' || !['month','year'].includes(data.recurrence_unit))
    fail();
  return methods;
}
