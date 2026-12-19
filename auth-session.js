/* Only the auth API controls session state. Financial records stay in IndexedDB. */
export function createEmailSession(request=fetch){
 let email=null,userId=null,revision=0,busy=false,lastRefreshFailure=null,financeResetEnabled=false,financeOwnerImportEnabled=false,financeLegacyImportEnabled=false,financePlannerLinkEnabled=false,financeFamilySpacesEnabled=false;
 return {
  get email(){return email;},
  get userId(){return userId;},
  get busy(){return busy;},
  get lastRefreshFailure(){return lastRefreshFailure;},
  get financeResetEnabled(){return financeResetEnabled;},
  get financeOwnerImportEnabled(){return financeOwnerImportEnabled;},
  get financeLegacyImportEnabled(){return financeLegacyImportEnabled;},
  get financePlannerLinkEnabled(){return financePlannerLinkEnabled;},
  get financeFamilySpacesEnabled(){return financeFamilySpacesEnabled;},
  async refresh(){
   if(busy)return false;
   const current=++revision;
   let response;
   try{
    response=await request('./api/auth/email/me',{credentials:'same-origin',cache:'no-store'});
   }catch{
    if(current===revision)lastRefreshFailure='network';
    return false;
   }
   try{
    if(!response.ok){if(current===revision)lastRefreshFailure=(response.status===429||response.status>=500&&response.status<=599)?'unavailable':'http';return false;}
    const result=await response.json();
    if(current!==revision)return false;
    lastRefreshFailure=null;
    const valid=result?.authenticated===true&&typeof result.user?.id==='string'&&/^[a-f0-9]{32}$/.test(result.user.id)&&(result.user.email===null||typeof result.user.email==='string');
    email=valid?result.user.email:null;
    userId=valid?result.user.id:null;
    financeResetEnabled=valid&&result.finance_reset_v1===true;
    financeOwnerImportEnabled=valid&&financeResetEnabled&&result.finance_owner_import_v1===true;
    financeLegacyImportEnabled=valid&&result.finance_legacy_import_v1===true&&!financeOwnerImportEnabled;
    financePlannerLinkEnabled=valid&&financeResetEnabled&&result.finance_planner_link_v1===true;
    financeFamilySpacesEnabled=valid&&result.finance_family_spaces_v1===true;
    return true;
   }catch{
    if(current===revision)lastRefreshFailure='invalid';
    return false;
   }
  },
  async logout(){
   if(busy||!userId)return false;
   busy=true;
   ++revision; // Invalidate any previously started /me request.
   try{
    const response=await request('./api/auth/email/logout',{
     method:'POST',credentials:'same-origin',cache:'no-store',
     headers:{'Content-Type':'application/json'},body:'{}'
    });
    if(!response.ok)throw Error('Не удалось выйти из аккаунта. Повторите попытку.');
    const result=await response.json();
    if(result?.ok!==true)throw Error('Сервер не подтвердил выход. Повторите попытку.');
    email=null;
    userId=null;
    financeResetEnabled=false;
    financeOwnerImportEnabled=false;
    financeLegacyImportEnabled=false;
    financePlannerLinkEnabled=false;
    financeFamilySpacesEnabled=false;
    return true;
   }finally{busy=false;}
  }
 };
}
