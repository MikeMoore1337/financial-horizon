/** Optional account area. Never sends IndexedDB data; guest mode is default. */
const PROVIDER_LABELS = Object.freeze({
  google: 'Войти через Google',
  yandex: 'Войти через Яндекс ID',
  vk: 'Войти через VK ID',
  telegram: 'Войти через Telegram',
});
const PROVIDER_ORDER = Object.keys(PROVIDER_LABELS);

export function allowedProviderIds(payload) {
  if (!payload || payload.enabled !== true || !Array.isArray(payload.providers)) return [];
  return PROVIDER_ORDER.filter(id => payload.providers.includes(id));
}

export function providerHref(id) {
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_LABELS,id)) throw Error('Неизвестный способ входа');
  return './api/auth/oauth/' + id + '/start';
}

export function providerLabel(id) {
  return PROVIDER_LABELS[id] ?? null;
}

export async function showCloudAuth(section, {fetcher=fetch}={}) {
  if (!section?.isConnected) return;
  try {
    const r=await fetcher('./api/auth/providers',{cache:'no-store',credentials:'same-origin'});
    if (!r.ok) return;
    const data=await r.json(), providers=allowedProviderIds(data);
    if (!providers.length||!section.isConnected) return;
    section.hidden=false;
    section.replaceChildren();
    const title=document.createElement('h2');
    title.textContent='Способы входа';
    const info=document.createElement('p');
    info.textContent='Вы можете войти через выбранный сервис. Без входа бухгалтерия продолжает работать локально на этом устройстве.';
    section.append(title,info);
    const me=await fetcher('./api/auth/email/me',{cache:'no-store',credentials:'same-origin'});
    if (!me.ok || !section.isConnected) return;
    const session=await me.json();
    const actions=document.createElement('div');
    actions.className='setting-actions oauth-actions';
    if(session.authenticated===true){
      const signed=document.createElement('p');
      signed.textContent='Вы вошли в аккаунт. Финансовые данные синхронизируются только после отдельного включения облачного режима.';
      const button=document.createElement('button');
      button.className='button-secondary';
      button.type='button';
      button.dataset.action='cloud-logout';
      button.textContent='Выйти из аккаунта';
      section.append(signed);
      actions.append(button);
    }else{
      for(const id of providers){
        const a=document.createElement('a');
        a.className='button-secondary oauth-button';
        a.href=providerHref(id);
        a.textContent=providerLabel(id);
        actions.append(a);
      }
    }
    section.append(actions);
  }catch{
    // Offline-first and local-only modes must not reveal remote errors as app errors.
    if(section?.isConnected) section.hidden=true;
  }
}

export async function cloudLogout({fetcher=fetch}={}) {
  const res=await fetcher('./api/auth/email/logout',{method:'POST',credentials:'same-origin',
    headers:{'Content-Type':'application/json'},body:'{}'});
  if(!res.ok) throw Error('Не удалось завершить сеанс');
}


/** Approved design C - fail-closed OAuth choices below the existing email form. */
const PROVIDER_ICONS=Object.freeze({
  google:'./assets/providers/google.svg',
  yandex:'./assets/providers/yandex.webp',
  vk:'./assets/providers/vk.svg',
  telegram:'./assets/providers/telegram.svg'
});


const LINK_AUTHORIZE=Object.freeze({
  google:'https://accounts.google.com/o/oauth2/v2/auth',
  yandex:'https://oauth.yandex.ru/authorize',
  vk:'https://id.vk.ru/authorize',
  telegram:'https://oauth.telegram.org/auth'
});
const mountVersions=new WeakMap();

function accountId(session){
  return session?.authenticated===true&&typeof session.user?.id==='string'&&
    /^[a-f0-9]{32}$/.test(session.user.id)?session.user.id:null;
}

export function linkAuthorizationURL(id,raw,origin){
  if(!Object.prototype.hasOwnProperty.call(LINK_AUTHORIZE,id)||typeof raw!=='string')throw Error('Invalid provider');
  const url=new URL(raw);
  if(url.origin+url.pathname!==LINK_AUTHORIZE[id]||url.username||url.password||url.hash||
     url.searchParams.getAll('redirect_uri').length!==1||
     url.searchParams.get('redirect_uri')!==origin+'/api/auth/oauth/'+id+'/callback'||
     url.searchParams.getAll('response_type').length!==1||
     url.searchParams.get('response_type')!=='code')throw Error('Invalid authorization URL');
  return url.href;
}

function renderAccountLink(section,providers,current,{fetcher,documentRef,confirmLink,navigate,origin,isCurrent}){
  const options=section.querySelector('#oauth-link-options');
  const status=section.querySelector('#oauth-link-status');
  const expected=accountId(current);
  if(!options||!status||!expected||!isCurrent())return;
  const buttons=[];
  let pending=false;
  for(const id of providers){
    const button=documentRef.createElement('button');
    button.type='button';
    button.className='button-secondary';
    button.textContent=providerLabel(id).replace('Войти через','Привязать');
    button.addEventListener('click',async()=>{
      if(pending||!isCurrent()||section.hidden||!section.isConnected)return;
      if(!confirmLink('Привязать '+providerLabel(id).replace('Войти через ','')+' к текущему аккаунту?'))return;
      pending=true;
      for(const item of buttons)item.disabled=true;
      status.textContent='';
      try{
        const me=await fetcher('./api/auth/email/me',{credentials:'same-origin',cache:'no-store',redirect:'error'});
        if(!me.ok||accountId(await me.json())!==expected||!isCurrent())throw Error('Session changed');
        const res=await fetcher('./api/auth/oauth/'+id+'/link/start',{
          method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',
          headers:{'Content-Type':'application/json'},body:JSON.stringify({confirm:true})
        });
        if(!res.ok)throw Error('Link rejected');
        const target=linkAuthorizationURL(id,(await res.json()).authorization_url,origin);
        if(!isCurrent())return;
        navigate(target);
      }catch{
        if(isCurrent())status.textContent='Не удалось начать привязку. Проверьте текущий сеанс и повторите попытку.';
      }finally{
        pending=false;
        for(const item of buttons)item.disabled=false;
      }
    });
    buttons.push(button);
  }
  options.replaceChildren(...buttons);
  section.hidden=false;
}

/**
 * Reveal only server-advertised, configured providers to signed-out users.
 * Never reads financial data or stores provider tokens in browser storage.
 */
export async function mountAccountOAuth(section,{fetcher=fetch,documentRef=document,linkSection=null,
  confirmLink=message=>window.confirm(message),navigate=url=>window.location.assign(url),
  origin=typeof window==='undefined'?'':window.location.origin}={}){
  if(!section?.isConnected)return false;
  const version={};
  mountVersions.set(section,version);
  const isCurrent=()=>section.isConnected&&mountVersions.get(section)===version;
  if(linkSection){
    linkSection.hidden=true;
    linkSection.querySelector('#oauth-link-options')?.replaceChildren();
    const status=linkSection.querySelector('#oauth-link-status');
    if(status)status.textContent='';
  }
  section.hidden=true;
  section.dataset.ready='false';
  const buttons=section.querySelector('#oauth-options');
  if(!buttons)return false;
  buttons.replaceChildren();
  try{
    const response=await fetcher('./api/auth/providers',{
      credentials:'same-origin',cache:'no-store'
    });
    if(!response.ok)return false;
    const providers=allowedProviderIds(await response.json());
    if(!providers.length||!isCurrent())return false;
    // A live email/OAuth session must not be shown another login menu.
    const me=await fetcher('./api/auth/email/me',{
      credentials:'same-origin',cache:'no-store'
    });
    if(!me.ok||!isCurrent())return false;
    const current=await me.json();
    if(!isCurrent())return false;
    if(accountId(current)&&linkSection?.isConnected){
      renderAccountLink(linkSection,providers,current,{fetcher,documentRef,confirmLink,navigate,origin,isCurrent});
    }
    if(current?.authenticated!==false)return false;
    const fragment=documentRef.createDocumentFragment();
    for(const id of providers){
      const link=documentRef.createElement('a');
      link.href=providerHref(id);
      link.className='oauth-provider-link';
      const img=documentRef.createElement('img');
      img.className='oauth-provider-icon';
      img.src=PROVIDER_ICONS[id];
      img.alt='';
      img.width=24;img.height=24;
      const label=documentRef.createElement('span');
      label.className='oauth-provider-label';
      label.textContent=providerLabel(id);
      const chevron=documentRef.createElement('span');
      chevron.className='oauth-provider-chevron';
      chevron.textContent='›';
      chevron.setAttribute('aria-hidden','true');
      link.append(img,label,chevron);
      fragment.append(link);
    }
    buttons.replaceChildren(fragment);
    section.dataset.ready='true';
    const selected=documentRef.querySelector('.auth-modes [data-mode="login"]');
    section.hidden=selected?.getAttribute('aria-current')!=='page';
    return !section.hidden;
  }catch{
    // Staged, disabled, offline or malformed OAuth configuration stays hidden.
    if(!isCurrent())return false;
    if(linkSection)linkSection.hidden=true;
    section.hidden=true;
    section.dataset.ready='false';
    buttons.replaceChildren();
    return false;
  }
}
