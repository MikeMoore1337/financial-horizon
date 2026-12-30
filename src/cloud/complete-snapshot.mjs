import {verifyFinanceSnapshotPagesCandidate} from './verified-delta-candidate.mjs';

const PAGE_SIZE = 5_000;
const MAX_PAGES = 25;
const MAX_SNAPSHOT_BYTES = 10_000_000;
const TAG = /^"fh\.1\.(0|[1-9]\d*)\.[a-f0-9]{16}"$/;

export class SnapshotError extends Error {
  constructor(code = 'invalid_snapshot') {
    super(code);
    this.code = code;
  }
}

export function snapshotErrorCode(error) {
  return error?.serverCode ?? error?.kind ?? error?.code;
}

export function snapshotMessage(error) {
  switch (snapshotErrorCode(error)) {
    case 'locked': return 'Доступ к бюджету изменился. Проверьте аккаунт и профиль.';
    case 'offline': return 'Нет связи с сервером. Проверьте подключение и повторите попытку.';
    case 'stale_revision':
    case 'conflict': return 'Бюджет изменился во время загрузки. Обновите данные.';
    case 'snapshot_too_large': return 'Бюджет слишком большой для загрузки целиком.';
    default: return 'Не удалось получить весь бюджет. Обновите данные.';
  }
}

// Only successful /state pages can carry the server's extra allowance for
// payment metadata. Bank rows, history and command responses keep the base cap.
export function financeResponseLimit(response, state) {
  return state && [200,206].includes(response.status) &&
    response.headers.get('x-fh-state-payment-metadata') === '1' ? 8_000_000 : 2_000_000;
}

// Keep the journal's byte and chunk limits even for chunked responses. Never
// buffer the full body first or measure decoded UTF-16 characters as bytes.
export async function boundedJson(response, limit) {
  if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
      !response.body?.getReader) throw new SnapshotError();
  const announced = response.headers.get('content-length');
  if (announced !== null && (!/^\d{1,10}$/.test(announced) || Number(announced) > limit))
    throw new SnapshotError('snapshot_too_large');
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (!ArrayBuffer.isView(part.value) || part.value.byteLength !== part.value.length)
        throw new SnapshotError();
      if ((size += part.value.byteLength) > limit || chunks.length >= 8192)
        throw new SnapshotError('snapshot_too_large');
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return {body:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)), size};
  } catch (error) {
    try { await reader.cancel(); } catch { /* Invalid stream must not be reused. */ }
    throw error instanceof SnapshotError ? error : new SnapshotError();
  } finally { reader.releaseLock(); }
}

export async function snapshotLimitExceeded(response) {
  if (response.status !== 503) return false;
  const parsed = await boundedJson(response,16_384).catch(() => null);
  return parsed?.body?.code === 'snapshot_too_large';
}

// One retry budget for the complete read, including any revision-bound bank
// history. This helper is never used for a mutation or a session bootstrap.
export async function recoverSnapshot(read) {
  try { return await read(); }
  catch (error) {
    if (error?.code !== 'stale_revision') throw error;
    return read();
  }
}

export function snapshotIdentity(actor, profileId, familyProfile, signal = new AbortController().signal) {
  if (!/^[a-f0-9]{32}$/.test(actor) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(profileId))
    throw new SnapshotError('locked');
  return {scope:'account:' + actor, profileId, familyProfile, signal, generation:1,
    epoch:crypto.randomUUID().replaceAll('-','')};
}

/** Reconstruct exactly one revision. Only a terminal HTTP 200 can publish it. */
export async function readSnapshotPages(identity, assertActive, getPage, maxEntities = 100_000) {
  const {scope,profileId,familyProfile,signal} = identity;
  const actor = scope.slice('account:'.length);
  const headers = {'X-FH-Expected-Actor':actor,'X-FH-Expected-Profile':profileId,'X-FH-Expense-Links':'1'};
  const pages = [], seen = new Set();
  let cursor = null, total = 0, count = 0, etag = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    assertActive();
    if (signal.aborted) throw new SnapshotError('locked');
    const query = new URLSearchParams({limit_entities:String(PAGE_SIZE)});
    if (cursor !== null) query.set('cursor', cursor);
    const page = await getPage('/api/finance/v1/state?' + query, headers);
    assertActive();
    if (signal.aborted) throw new SnapshotError('locked');
    if (page.status === 412 || (page.status === 409 && page.body?.code === 'stale_revision'))
      throw new SnapshotError('stale_revision');
    const {body, status, size} = page;
    if (![200,206].includes(status) || !Number.isSafeInteger(size) || size <= 0 ||
        body?.schema_version !== 1 || body.currency !== 'RUB' || !Array.isArray(body.entities) ||
        !Number.isSafeInteger(body.revision) || body.revision < 0 ||
        TAG.exec(page.etag)?.[1] !== String(body.revision)) throw new SnapshotError();
    if (body.profile_id !== profileId ||
        (body.actor_user_id !== undefined && body.actor_user_id !== actor))
      throw new SnapshotError('locked');
    if ((total += size) > MAX_SNAPSHOT_BYTES || body.entities.length > PAGE_SIZE ||
        (count += body.entities.length) > maxEntities) throw new SnapshotError('snapshot_too_large');
    if (i && body.revision !== pages[0].body.revision) throw new SnapshotError('stale_revision');
    if (i && page.etag !== etag) throw new SnapshotError();
    etag = page.etag;
    pages.push({cursorSent:cursor,body});
    const next = body.next_cursor ?? null;
    if (status === 200) {
      if (next !== null || body.entities.length === PAGE_SIZE) throw new SnapshotError();
      let verified;
      try { verified = verifyFinanceSnapshotPagesCandidate(pages,identity); }
      catch { throw new SnapshotError(); }
      const {server_at} = pages[0].body;
      return {verified, etag, body:{schema_version:1,profile_id:profileId,currency:'RUB',
        revision:verified.revision,entities:verified.entities,server_at}};
    }
    const last = body.entities.at(-1);
    const prefix = familyProfile ? profileId + ':' : '';
    if (!last || typeof next !== 'string' || next.length > 150 || seen.has(next) ||
        next !== prefix + body.revision + ':' + last.kind + ':' + last.id)
      throw new SnapshotError();
    seen.add(next);
    cursor = next;
  }
  throw new SnapshotError('snapshot_too_large');
}
