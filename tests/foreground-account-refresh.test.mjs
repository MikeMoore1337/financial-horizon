import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createVerifiedForegroundRefresh,
  FOREGROUND_ACCOUNT_REFRESH_MS,
} from '../src/cloud/foreground-account-refresh.mjs';

test('foreground polling has a bounded cadence and does nothing without an eligible target', async () => {
  assert.equal(FOREGROUND_ACCOUNT_REFRESH_MS, 30_000);
  let verifies = 0, publications = 0;
  const tick = createVerifiedForegroundRefresh({
    getTarget: () => null,
    verify: () => { verifies++; return true; },
    publish: () => publications++,
  });
  assert.equal(await tick(), false);
  assert.equal(verifies, 0);
  assert.equal(publications, 0);
});

test('overlapping foreground ticks do not start concurrent verification', async () => {
  let release, verifies = 0, publications = 0;
  const tick = createVerifiedForegroundRefresh({
    getTarget: () => 'account-a:overview',
    verify: () => { verifies++; return new Promise(resolve => { release = resolve; }); },
    publish: () => publications++,
  });
  const first = tick();
  assert.equal(await tick(), false);
  assert.equal(verifies, 1);
  release(true);
  assert.equal(await first, true);
  assert.equal(publications, 1);
});

for (const next of [null, 'account-b:overview', 'account-a:calendar']) {
  test('a changed account, hidden page or changed view cannot publish an old verification: ' + next, async () => {
    let target = 'account-a:overview', release, publications = 0;
    const tick = createVerifiedForegroundRefresh({
      getTarget: () => target,
      verify: () => new Promise(resolve => { release = resolve; }),
      publish: () => publications++,
    });
    const first = tick();
    target = next;
    release(true);
    assert.equal(await first, false);
    assert.equal(publications, 0);
  });
}

test('failed or rejected verification never publishes; the next valid tick can recover', async () => {
  let attempt = 0, publications = 0;
  const tick = createVerifiedForegroundRefresh({
    getTarget: () => 'account-a:analytics',
    verify: async () => {
      attempt++;
      if (attempt === 1) return false;
      if (attempt === 2) throw Error('Synthetic transport failure');
      return true;
    },
    publish: () => publications++,
  });
  assert.equal(await tick(), false);
  assert.equal(await tick(), false);
  assert.equal(publications, 0);
  assert.equal(await tick(), true);
  assert.equal(publications, 1);
});
