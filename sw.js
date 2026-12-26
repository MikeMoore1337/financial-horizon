/* Кэшируем только неизменяемую оболочку приложения. Финансовые записи не попадают в CacheStorage. */
const CACHE='financial-horizon-shell-v25-theme-auth-oauth-link-v2-email-config-retry-v1-personal-login-v1';
const ACTIVE_CACHE=CACHE+'-schema-v2';
const ASSETS=['./','./index.html','./styles.css?rev=auth-theme-v28','./app.js?rev=auth-theme-v26','./auth-session.js?rev=auth-scopes-v18','./theme-bootstrap.js?rev=ios27-chrome-v17','./account.html','./account.css?rev=auth-theme-v26','./account.js?rev=auth-theme-v27','./account-oauth.js?rev=oauth-link-v2','./auth-ui.js?rev=oauth-link-v2','./excel-import.js','./finance.js','./state-migrations.js','./ledger-operations.js','./storage.js?rev=auth-scopes-v18','./backup.js','./schedule.js','./manifest.webmanifest','./assets/brand/logo-compact-light.svg','./assets/brand/logo-compact-dark.svg','./assets/brand/favicon.svg','./assets/brand/favicon.ico','./assets/brand/favicon-32.png','./assets/brand/apple-touch-icon-180.png','./assets/icons/log-out.svg','./assets/icons/user-round.svg','./assets/brand/symbol.svg','./assets/providers/google.svg','./assets/providers/yandex.webp','./assets/providers/vk.svg','./assets/providers/telegram.svg','./assets/brand/pwa-192.png','./assets/brand/pwa-512.png','./assets/brand/pwa-maskable-512.png'];
self.addEventListener('install',event=>{
 event.waitUntil(caches.open(ACTIVE_CACHE).then(cache=>cache.addAll(ASSETS.map(path=>new Request(path,{cache:'reload'})))).then(()=>self.skipWaiting()));
});
self.addEventListener('activate',event=>{
 event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key!==ACTIVE_CACHE&&key.startsWith('financial-horizon-shell-')).map(key=>caches.delete(key)))).then(()=>self.clients.claim()));
});
self.addEventListener('fetch',event=>{
 const request=event.request;
 const url=new URL(request.url);
 // Auth/session API must bypass CacheStorage and this service worker entirely.
 if(request.method!=='GET'||url.origin!==self.location.origin||url.pathname.startsWith('/api/'))return;
 if(request.mode==='navigate'){
  event.respondWith(fetch(request).catch(async()=>{
   // Never substitute the ledger for the sign-in screen when offline.
   const pathname=new URL(request.url).pathname;
   const fallback=pathname.endsWith('/account.html')?'./account.html':'./index.html';
   return (await (await caches.open(ACTIVE_CACHE)).match(fallback))||Response.error();
  }));
  return;
 }
 event.respondWith(caches.open(ACTIVE_CACHE).then(cache=>cache.match(request)).then(cached=>cached||fetch(request)));
});

async function revealAllowed(){
 const windows=await self.clients.matchAll({type:'window',includeUncontrolled:true});
 if(!windows.length)return false;
 const answers=await Promise.all(windows.map(client=>new Promise(resolve=>{
  const channel=new MessageChannel();
  const timer=setTimeout(()=>resolve(false),750);
  channel.port1.onmessage=e=>{clearTimeout(timer);resolve(e.data===true)};
  client.postMessage({type:'fh-push-privacy'},[channel.port2]);
 })));
 return answers.every(Boolean);
}
self.addEventListener('push',event=>{
 event.waitUntil((async()=>{
  const subscription=await self.registration.pushManager.getSubscription();
  if(!subscription)return;
  const response=await fetch('/api/finance/v2/reminders',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',
   headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'display',endpoint:subscription.endpoint,visible:await revealAllowed()})});
  if(!response.ok)return;const notice=await response.json();if(notice.show!==true)return;
  await self.registration.showNotification('Financial Horizon',{
  body:notice.body||'Проверьте предстоящие платежи.',tag:'fh-payments',icon:'./assets/brand/pwa-192.png'
 });
 })());
});
self.addEventListener('notificationclick',event=>{
 event.notification.close();
 event.waitUntil((async()=>{
  let route='overview';
  try{
   const sub=await self.registration.pushManager.getSubscription();
   if(sub){
    const res=await fetch('/api/finance/v2/reminders',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',
     headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'open',endpoint:sub.endpoint})});
    if(res.ok)route=(await res.json()).route;
   }
  }catch{route='overview'}
  const path=['payments','goals','budgets','cashflow'].includes(route)?'./?reminder='+route:'./';
  return self.clients.openWindow(new URL(path,self.registration.scope).href);
 })());
});
