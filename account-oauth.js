import {mountAccountOAuth} from './auth-ui.js?rev=oauth-link-v2';

const section=document.querySelector('#oauth-login');
const linkSection=document.querySelector('#oauth-link');
function refreshOAuthLogin(){
 if(section?.isConnected)void mountAccountOAuth(section,{linkSection});
}
refreshOAuthLogin();
// A completed logout must restore the available sign-in methods without reload.
window.addEventListener('fh:auth-session-change',refreshOAuthLogin);
