/** #240: online-only finance transport. No browser storage, keysets, or
 * durable client-side commands. All durable financial facts belong to the
 * authenticated PostgreSQL profile. An uncertain request is pinned in RAM
 * until its exact UUID is confirmed, rejected, or explicitly fenced. */
import {captureFinanceSpace, scopeFinanceTransport, requireActiveFinanceSpace} from './family-space.mjs';
import {verifyFinanceSnapshotPagesCandidate} from './verified-delta-candidate.mjs';
import {prepareOnlineFinanceCommandCandidate, verifyOnlineFinanceReceiptCandidate}
  from './encrypted-command-outbox-candidate.mjs';

const USER = /^[a-f0-9]{32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_PAGES = 25;
const MAX_SNAPSHOT_BYTES = 10_000_000;
const META_LIMIT = 16_384;
const FINANCE_LIMIT = 2_000_000;

function hold(message, code = 'ACCOUNT_HOLD') {
  throw Object.assign(Error(message), {code});
}
function checkedTag(tag, revision) {
  const match = typeof tag === 'string' && /^"fh\.1\.(0|[1-9]\d*)\.[a-f0-9]{16}"$/.exec(tag);
  if (!match || match[1] !== String(revision)) hold('Версия ответа сервера не подтверждена');
  return tag;
}
async function boundedBody(response, limit) {
  if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
      !response.body?.getReader) hold('Некорректный финансовый ответ');
  const announced = response.headers.get('content-length');
  if (announced !== null && (!/^\d{1,10}$/.test(announced) || Number(announced) > limit))
    hold('Слишком большой финансовый ответ');
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (!ArrayBuffer.isView(part.value) || part.value.byteLength !== part.value.length ||
          (size += part.value.byteLength) > limit || chunks.length >= 8192)
        hold('Слишком большой или повреждённый финансовый ответ');
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return {body:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)), size};
  } catch {
    try { await reader.cancel(); } catch { /* Invalid stream must not be reused. */ }
    hold('Серверный ответ не подтверждён');
  } finally { reader.releaseLock(); }
}

export class AccountOnlineController {
  #space; #actor; #scope; #origin; #fetch; #onClose; #identity = null; #capabilities = null;
  #abort = new AbortController(); #closed = false; #busy = false; #channel = null;
  #cloud = null; #pending = null; #onlineVerified = false; #connectivity = 0;
  #usedMutations = new Set();

  /** @param {{verifiedActorUserId: string, origin?: string, fetchImpl?: typeof fetch,
   * onClose?: () => void}} options */
  constructor({verifiedActorUserId, origin = globalThis.location?.origin,
    fetchImpl = globalThis.fetch, onClose = () => {}}) {
    if (!USER.test(verifiedActorUserId || '') || typeof origin !== 'string' ||
        typeof fetchImpl !== 'function' || typeof onClose !== 'function')
      hold('Войдите в аккаунт');
    const url = new URL(origin);
    if (url.origin !== origin || url.username || url.password || url.pathname !== '/' ||
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) ||
        (globalThis.location?.origin && globalThis.location.origin !== origin))
      hold('Недопустимый сервер');
    this.#actor = verifiedActorUserId;
    this.#scope = 'account:' + verifiedActorUserId;
    this.#origin = origin;
    this.#space = captureFinanceSpace();
    if (this.#space && this.#space.actor !== this.#actor) hold('Аккаунт изменился');
    this.#fetch = scopeFinanceTransport(fetchImpl.bind(globalThis), this.#space);
    this.#onClose = onClose;
    if (typeof globalThis.BroadcastChannel === 'function') {
      try {
        this.#channel = new BroadcastChannel('fh-auth-session-v2');
        this.#channel.onmessage = event => {
          if (event.data?.type === 'session-changed' ||
              (['logout','account-reset'].includes(event.data?.type) &&
               event.data.userId === this.#actor)) this.close();
        };
      } catch { this.#channel = null; }
    }
  }

  #active() {
    requireActiveFinanceSpace(this.#space);
    if (this.#closed || this.#abort.signal.aborted) hold('Войдите в аккаунт заново','ACCOUNT_AUTH');
  }
  #network() {
    this.#active();
    if (globalThis.navigator?.onLine === false) {
      this.#onlineVerified = false;
      hold('Нет сети. Изменения не сохранены на сервере','ACCOUNT_NETWORK');
    }
  }
  async #exclusive(run) {
    this.#network();
    if (this.#busy) hold('Дождитесь ответа сервера','ACCOUNT_BUSY');
    this.#busy = true;
    const connectivity = this.#connectivity;
    try {
      const result = await run(connectivity);
      this.#active();
      return result;
    } catch (error) {
      this.#onlineVerified = false;
      throw error;
    } finally { this.#busy = false; }
  }
  #assertConnectivity(connectivity) {
    this.#network();
    if (connectivity !== this.#connectivity) hold('Связь прервалась до подтверждения','ACCOUNT_NETWORK');
  }
  async #request(path, {method = 'GET', headers = {}, body, statuses = [200],
    snapshot = false, finance = false} = {}) {
    this.#network();
    let response;
    try {
      response = await this.#fetch(this.#origin + path, {method, credentials:'same-origin',
        mode:'same-origin', redirect:'error', cache:'no-store', referrerPolicy:'same-origin',
        signal:this.#abort.signal, headers:{Accept:'application/json', ...headers}, ...(body === undefined ? {} : {body})});
    } catch {
      this.#active();
      hold('Сервер не подтвердил результат. Проверьте связь','ACCOUNT_NETWORK');
    }
    this.#active();
    if (response.redirected || (response.url && new URL(response.url).origin !== this.#origin))
      hold('Ответ получен с другого сервера');
    if (response.status === 401 || response.status === 403) {
      this.close();
      hold('Сессия или финансовый профиль изменились','ACCOUNT_AUTH');
    }
    if (!statuses.includes(response.status)) {
      if (response.status === 429 || response.status >= 500)
        hold('Сервер временно недоступен. Результат не подтверждён','ACCOUNT_NETWORK');
      hold('Сервер не подтвердил запрос');
    }
    const limit = snapshot && response.headers.get('x-fh-state-payment-metadata') === '1'
      ? 8_000_000 : finance || snapshot ? FINANCE_LIMIT : META_LIMIT;
    const parsed = await boundedBody(response, limit);
    this.#active();
    return {...parsed, status:response.status, etag:response.headers.get('etag')};
  }
  async #assertActor() {
    const {body} = await this.#request('/api/auth/email/me');
    if (body?.authenticated !== true || body.user?.id !== this.#actor) {
      this.close();
      hold('Сменился аккаунт','ACCOUNT_AUTH');
    }
  }
  #profileHeaders() {
    if (!this.#identity) hold('Финансовый профиль не подтверждён');
    return {'X-FH-Expected-Profile':this.#identity.profileId};
  }
  async #pull(connectivity) {
    await this.#assertActor();
    const pages = [];
    let cursor = null, etag = null, total = 0;
    for (let i = 0; i < MAX_PAGES; i++) {
      const query = new URLSearchParams({limit_entities:'5000'});
      if (cursor !== null) query.set('cursor', cursor);
      const response = await this.#request('/api/finance/v1/state?' + query, {
        statuses:[200,206], headers:this.#profileHeaders(), snapshot:true,
      });
      if ((total += response.size) > MAX_SNAPSHOT_BYTES ||
          (etag !== null && etag !== response.etag)) hold('Снимок слишком большой или изменился');
      const body = response.body;
      etag = checkedTag(response.etag, body?.revision);
      const next = body?.next_cursor ?? null;
      if ((response.status === 206) !== (typeof next === 'string' && next.length > 0) ||
          (next !== null && typeof next !== 'string') || (next !== null && next === cursor))
        hold('Неполный финансовый снимок');
      pages.push({cursorSent:cursor,body});
      if (next === null) {
        const verified = verifyFinanceSnapshotPagesCandidate(pages,this.#identity);
        if (this.#cloud && (verified.revision < this.#cloud.revision ||
            (verified.revision === this.#cloud.revision && etag !== this.#cloud.serverEtag)))
          hold('Серверная версия не должна откатываться');
        await this.#assertActor();
        this.#assertConnectivity(connectivity);
        this.#cloud = {...verified,schemaVersion:1,serverEtag:etag,
          serverAt:typeof pages[0].body.server_at === 'string' ? pages[0].body.server_at : null};
        this.#onlineVerified = true;
        return this.read();
      }
      cursor = next;
    }
    hold('Сервер не предоставил полный финансовый снимок');
  }
  async open() {
    return this.#exclusive(async connectivity => {
      if (this.#identity) hold('Аккаунт уже открыт');
      await this.#assertActor();
      const body = this.#space?.session ?? (await this.#request('/api/auth/email/finance/session', {
        method:'POST', headers:{'Content-Type':'application/json','X-FH-Expected-Actor':this.#actor},body:'{}',
      })).body;
      if (body?.ok !== true || !UUID.test(body.profile_id || '') ||
          body.sync_allowed_v1 !== true || body.payment_guard_v1 !== true ||
          body.sync_profile_fence_v1 !== true || body.sync_cancel_fence_v1 !== true ||
          body.planner_commands_v1 !== true) hold('Сервер не подтвердил доступ к бюджету аккаунта');
      this.#identity = {scope:this.#scope, profileId:this.#space?.profileId ?? body.profile_id, generation:1,
        familyProfile:this.#space?.type === 'family',
        epoch:crypto.randomUUID().replaceAll('-',''),signal:this.#abort.signal};
      this.#capabilities = {canBudget:body.budget_commands_v1 === true,
        canGoal:body.goal_commands_v1 === true, canPlanner:true, canCancel:true,
        readOnly:this.#space?.writable === false};
      try { return await this.#pull(connectivity); }
      catch (error) {
        this.#identity = null; this.#capabilities = null;
        throw error;
      }
    });
  }
  read() {
    this.#active();
    if (!this.#cloud) hold('Получите актуальные данные аккаунта');
    return {cloud:structuredClone(this.#cloud), ...this.#capabilities,
      status:this.#pending ? 'UNCONFIRMED' : this.#onlineVerified ? 'SYNCHRONIZED' : 'UNAVAILABLE',
      onlineVerified:this.#onlineVerified && globalThis.navigator?.onLine !== false,
      pendingMutationId:this.#pending?.command.client_mutation_id ?? null,
      confirmedServerAt:this.#cloud.serverAt ?? null};
  }
  markOffline() {
    this.#connectivity++;
    this.#onlineVerified = false;
  }
  async refresh() {
    return this.#exclusive(connectivity => {
      if (this.#pending) hold('Сначала проверьте результат предыдущей операции');
      if (!this.#identity) hold('Откройте аккаунт');
      return this.#pull(connectivity);
    });
  }
  #commandHeaders(pending) {
    const command = pending.command;
    return {...this.#profileHeaders(), 'Content-Type':'application/json',
      'If-Match':pending.base.serverEtag, 'Idempotency-Key':command.client_mutation_id,
      'X-FH-Offline-Sync':'1',
      ...(command.action === 'planner.obligation.payment_methods' ? {'X-FH-Payment-Metadata':'1'} : {})};
  }
  #checkAction(command) {
    if (this.#capabilities?.readOnly) hold('Доступно только чтение');
    if ((command.action.startsWith('budget.') && !this.#capabilities?.canBudget) ||
        (command.action === 'goal.append' && !this.#capabilities?.canGoal))
      hold('Действие недоступно для аккаунта');
  }
  async #send(connectivity) {
    const pending = this.#pending;
    if (!pending) hold('Нет неподтверждённой операции');
    this.#checkAction(pending.command);
    await this.#assertActor();
    this.#assertConnectivity(connectivity);
    const command = pending.command;
    const response = await this.#request('/api/finance/v'+command.schema_version+'/commands',{
      method:'POST',headers:this.#commandHeaders(pending),body:JSON.stringify(command),
      finance:true,statuses:[200,201,409,412,422],
    });
    if (response.status === 412 && response.body?.code === 'stale_revision') {
      // The server checks its durable mutation receipt BEFORE the ETag. This
      // exact refusal is not an ambiguous write. Require fresh form input.
      this.#pending = null;
      this.#onlineVerified = false;
      throw Object.assign(Error('Данные изменились. Обновите бюджет и проверьте действие заново'),{code:'ACCOUNT_CONFLICT',staleRevision:true});
    }
    if ((response.status === 409 && ['command_cancelled','semantic_conflict'].includes(response.body?.code)) ||
        (response.status === 422 && response.body?.code === 'invalid_command')) {
      this.#pending = null;
      hold('Сервер отклонил операцию. Обновите данные','ACCOUNT_CONFLICT');
    }
    if (![200,201].includes(response.status)) hold('Результат операции требует сверки');
    const ack = response.body;
    const tag = checkedTag(response.etag, pending.base.revision+1);
    // This endpoint reads the committed change-log rows independently of the
    // stored receipt. It is profile-fenced and not a client-generated delta.
    const delta = await this.#request('/api/finance/v1/commands/'+command.client_mutation_id+'/changes',{
      finance:true,headers:this.#profileHeaders(),
    });
    if (checkedTag(delta.etag, pending.base.revision+1) !== tag)
      hold('Квитанция и журнал относятся к разным версиям');
    const checked = verifyOnlineFinanceReceiptCandidate({command,cloud:pending.base,
      identity:this.#identity,receipt:ack,deltaPage:delta.body,commandHttpStatus:response.status});
    await this.#assertActor();
    this.#assertConnectivity(connectivity);
    this.#cloud = {...checked,schemaVersion:1,serverEtag:tag,serverAt:null};
    this.#pending = null;
    this.#onlineVerified = true;
    return {status:'CONFIRMED',revision:checked.revision,mutationId:command.client_mutation_id};
  }
  async submit(command) {
    return this.#exclusive(async connectivity => {
      if (!this.#identity || !this.#cloud || !this.#onlineVerified)
        hold('Сначала обновите бюджет аккаунта');
      if (this.#pending) hold('Предыдущая операция ещё не подтверждена');
      const pinned = prepareOnlineFinanceCommandCandidate(command,this.#cloud,this.#identity);
      this.#checkAction(pinned);
      if (this.#usedMutations.has(pinned.client_mutation_id))
        hold('Идентификатор операции уже использован');
      if (this.#usedMutations.size >= 10000) hold('Обновите страницу для нового сеанса');
      this.#usedMutations.add(pinned.client_mutation_id);
      this.#pending = {command:pinned,base:structuredClone(this.#cloud)};
      return this.#send(connectivity);
    });
  }
  async retryPending() {
    return this.#exclusive(connectivity => this.#send(connectivity));
  }
  async cancelPending(explicitUserChoice) {
    return this.#exclusive(async connectivity => {
      const pending = this.#pending;
      if (explicitUserChoice !== true || !pending || !this.#capabilities?.canCancel)
        hold('Отмена не подтверждена');
      await this.#assertActor();
      this.#assertConnectivity(connectivity);
      const command = pending.command;
      const response = await this.#request('/api/finance/v'+command.schema_version+'/commands/cancel',{
        method:'POST',headers:this.#commandHeaders(pending),body:JSON.stringify(command),
        statuses:[200,409],finance:true,
      });
      if (response.status === 409 && response.body?.code === 'command_already_committed')
        hold('Операция уже проведена. Проверьте её исходный идентификатор');
      const ack = response.body;
      if (response.status !== 200 || ack?.code !== 'command_cancelled' ||
          ack.schema_version !== command.schema_version || ack.client_mutation_id !== command.client_mutation_id ||
          ack.base_revision !== command.base_revision) hold('Сервер не подтвердил отмену');
      this.#pending = null;
      this.#onlineVerified = false;
      return this.#pull(connectivity);
    });
  }
  close() {
    if (this.#closed) return;
    this.#closed = true; this.#abort.abort(); this.#cloud = null; this.#pending = null;
    this.#identity = null; this.#capabilities = null; this.#onlineVerified = false;
    this.#usedMutations.clear(); this.#channel?.close(); this.#channel = null;
    this.#onClose();
  }
}
