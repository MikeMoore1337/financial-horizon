// The selection exists only in RAM. Each transport captures its own immutable
// scope and cannot start another request after switching or losing access.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACTOR = /^[a-f0-9]{32}$/;
export const FAMILY_ACCESS_REJECTED = 'fh-family-access-rejected';
let current = null;

export function selectFinanceSpace(actor, space, session = null) {
  if (!ACTOR.test(actor) || !UUID.test(space?.profile_id) ||
      !['personal', 'family'].includes(space.type) ||
      !['owner', 'editor', 'viewer'].includes(space.role) ||
      (space.type === 'personal' && space.role !== 'owner')) {
    throw Error('Некорректное финансовое пространство');
  }
  // The already issued HttpOnly finance cookie is actor-bound, not
  // profile-bound. Reuse only its public capability metadata in RAM.
  if (session !== null && (session?.ok !== true || !UUID.test(session.profile_id) ||
      (space.type === 'personal' && session.profile_id !== space.profile_id)))
    throw Error('Финансовая сессия изменилась');
  const capabilities = session === null ? null : Object.freeze({
    ok:true, profile_id:session.profile_id,
    payment_guard_v1:session.payment_guard_v1 === true,
    sync_profile_fence_v1:session.sync_profile_fence_v1 === true,
    sync_cancel_fence_v1:session.sync_cancel_fence_v1 === true,
    sync_allowed_v1:session.sync_allowed_v1 === true,
    budget_commands_v1:session.budget_commands_v1 === true,
    goal_commands_v1:session.goal_commands_v1 === true,
    planner_commands_v1:session.planner_commands_v1 === true,
  });
  clearFinanceSpace();
  const controller = new AbortController();
  let pendingWrites = 0;
  current = Object.freeze({actor, profileId:space.profile_id, type:space.type,
    role:space.role, name:space.name || 'Личный бюджет', session:capabilities,
    writable:space.role !== 'viewer' && !space.archived_at,
    signal:controller.signal, abort:()=>controller.abort(),
    hasPendingWrite:()=>pendingWrites>0,
    beginWrite:()=>{pendingWrites++;}, endWrite:()=>{pendingWrites--;}});
  return current;
}

export function clearFinanceSpace() {
  current?.abort();
  current = null;
}

export function captureFinanceSpace() {
  return current;
}

export function requireActiveFinanceSpace(scope) {
  if (scope?.signal.aborted || (scope && scope !== current))
    throw Error('Финансовое пространство изменилось');
}

/** @param {typeof fetch} transport */
export function scopeFinanceTransport(transport, scope = captureFinanceSpace()) {
  if (!scope) return transport;
  /** @type {typeof fetch} */
  return async (input, init = {}) => {
    requireActiveFinanceSpace(scope);
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : input, globalThis.location?.origin || 'http://127.0.0.1');
    if (globalThis.location?.origin && url.origin !== globalThis.location.origin) throw Error('Недопустимый сервер');
    const headers = new Headers(init.headers ?? request?.headers);
    const method = (init.method ?? request?.method ?? 'GET').toUpperCase();
    const automation = method==='POST' && url.pathname==='/api/finance/v2/automation' &&
      typeof init.body==='string' ? JSON.parse(init.body)?.action : null;
    // Family reports use POST for the selected period, but carry no write to fence.
    const report = scope.type==='family' && automation==='familyActivity';
    const write = url.pathname.startsWith('/api/finance/') && !['GET','HEAD'].includes(method) && !report;
    if (url.pathname === '/api/auth/email/finance/session') {
      if (headers.has('X-FH-Expected-Actor') && headers.get('X-FH-Expected-Actor') !== scope.actor) throw Error('Аккаунт изменился');
      headers.set('X-FH-Expected-Actor', scope.actor);
    } else if (url.pathname.startsWith('/api/finance/')) {
      for (const [name, value] of [['X-FH-Expected-Actor',scope.actor],['X-FH-Expected-Profile',scope.profileId]]) {
        if (headers.has(name) && headers.get(name) !== value) throw Error('Финансовое пространство изменилось');
        headers.set(name,value);
      }
      if (scope.type === 'family') {
        if (headers.has('X-FH-Family-Profile') && headers.get('X-FH-Family-Profile') !== scope.profileId)
          throw Error('Финансовое пространство изменилось');
        headers.set('X-FH-Family-Profile',scope.profileId);
      } else if (headers.has('X-FH-Family-Profile')) throw Error('Финансовое пространство изменилось');
      const personalLayout = method === 'PUT' && ['/api/finance/v2/display/mobile','/api/finance/v2/display/desktop'].includes(url.pathname);
      const activity = ['familyActivity','uploadHistory','paymentOptions'].includes(automation);
      if (!scope.writable && write && !personalLayout && !activity) throw Error('Доступно только чтение');
    }
    const callerSignal = init.signal ?? request?.signal;
    const signal = callerSignal ? AbortSignal.any([callerSignal,scope.signal]) : scope.signal;
    if (write) scope.beginWrite();
    try {
      const response = await transport(input,{...init,headers,signal,cache:'no-store'});
      requireActiveFinanceSpace(scope);
      if (scope.type === 'family' && [401,403].includes(response.status)) {
        globalThis.dispatchEvent?.(new CustomEvent(FAMILY_ACCESS_REJECTED,{detail:{actor:scope.actor,profileId:scope.profileId}}));
        requireActiveFinanceSpace(scope);
      }
      return response;
    } finally {
      if (write) scope.endWrite();
    }
  };
}
