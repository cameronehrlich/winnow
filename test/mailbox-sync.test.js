import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createMailboxSync } from '../src/mailbox-sync.js';

describe('mailbox sync coordinator', () => {
  it('joins daemon and foreground work, and a blocked account does not block the next tick for others', async () => {
    let finish;
    const calls = [];
    const coordinator = createMailboxSync({ sync: async (account, { scanQuery }) => {
      calls.push([account, scanQuery]);
      if (account === 'slow') await new Promise(resolve => { finish = resolve; });
      return {};
    } });
    const tick = { scanQuery: 'is:unread', waitMs: 10, force: true };
    await Promise.all([
      coordinator.refresh(['slow','fast'], tick),
      coordinator.refresh(['slow','fast'], { force: true, waitMs: 10 }),
    ]);
    await coordinator.refresh(['slow','fast'], tick);
    assert.deepEqual(calls, [['slow','is:unread'], ['fast','is:unread'], ['fast','is:unread']]);
    finish();
    await coordinator.refresh(['slow']);
  });

  it('keeps a scheduled scan when the app started the refresh first', async () => {
    const events = [];
    const started = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const coordinator = createMailboxSync({
      sync: async (_account, { scanQuery }) => {
        events.push(['refresh', scanQuery]);
        started.resolve();
        await finished.promise;
        return {};
      },
      scanFn: async (account, { searchQuery }) => events.push([account, searchQuery]),
    });
    const app = coordinator.refresh(['a'], { force: true });
    await started.promise;
    const tick = () => coordinator.refresh(['a'], { force: true, scanQuery: 'is:unread' });
    const pending = [app, tick(), tick()];
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, [['refresh', undefined]]);
    finished.resolve();
    await Promise.all(pending);
    assert.deepEqual(events, [['refresh', undefined], ['a', 'is:unread']]);
    assert.equal(coordinator.status('a').syncing, false);
  });

  it('serializes a custom scan interval with the same mailbox only', async () => {
    let finish;
    const order = [];
    const coordinator = createMailboxSync({
      scanFn: async account => {
        order.push('scan ' + account);
        await new Promise(resolve => { finish = resolve; });
      },
      sync: async account => { order.push('sync ' + account); return {}; },
    });
    const scanning = coordinator.refresh(['a'], { scanOnly: true, scanQuery: 'label:custom' });
    const refresh = coordinator.refresh(['a','b']);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(order, ['scan a', 'sync b']);
    finish();
    await Promise.all([scanning, refresh]);
    assert.deepEqual(order, ['scan a', 'sync b', 'sync a']);
  });

  it('reports a partial failure but still clears notifications for committed label changes', async () => {
    const notifications = [];
    const coordinator = createMailboxSync({
      sync: async (_, { changes }) => {
        changes.push({ id: 'read', readState: 'read' });
        throw new Error('failed sibling');
      },
      notify: async payload => notifications.push(payload),
    });
    assert.equal((await coordinator.refresh(['a'])).state, 'error');
    assert.deepEqual(notifications, [{ clearNotifications: [{ id: 'read', readState: 'read' }] }]);
  });
  it('joins simultaneous refreshes and isolates slow accounts', async () => {
    let finish;
    const calls = [];
    const coordinator = createMailboxSync({ sync: async account => {
      calls.push(account);
      if (account === 'slow') await new Promise(resolve => { finish = resolve; });
      return {};
    } });
    const [a, b] = await Promise.all([
      coordinator.refresh(['slow', 'fast'], { waitMs: 5 }),
      coordinator.refresh(['slow', 'fast'], { waitMs: 5 }),
    ]);
    assert.deepEqual(calls, ['slow', 'fast']);
    assert.equal(a.state, 'syncing');
    assert.equal(b.accounts[1].syncing, false);
    assert.ok(b.accounts[1].lastSuccessAt);
    finish();
    assert.equal((await coordinator.refresh(['slow', 'fast'])).state, 'current');
  });

  it('throttles repeated attempts, exposes failure, and retries without losing last success', async () => {
    let time = 100_000, fails = false, calls = 0;
    const coordinator = createMailboxSync({ now: () => time, sync: async () => {
      calls++;
      if (fails) throw new Error('private provider details');
      return {};
    } });
    const first = await coordinator.refresh(['a']);
    await coordinator.refresh(['a']);
    assert.equal(calls, 1);
    time += 30_000; fails = true;
    const failed = await coordinator.refresh(['a']);
    assert.equal(failed.state, 'error');
    assert.equal(failed.accounts[0].lastSuccessAt, first.accounts[0].lastSuccessAt);
    assert.equal(failed.accounts[0].error, 'gmail_sync_failed');
    time += 30_000; fails = false;
    assert.equal((await coordinator.refresh(['a'])).state, 'current');
    assert.equal(calls, 3);
  });

  it('sends notification cleanup once and does not wait for push delivery', async () => {
    const notifications = [];
    const coordinator = createMailboxSync({
      sync: async () => ({ changed: 1, changes: [{ id: 'a', mailboxState: 'archived' }] }),
      notify: async payload => { notifications.push(payload); await new Promise(() => {}); },
    });
    assert.equal((await coordinator.refresh(['a'])).state, 'current');
    await coordinator.refresh(['a']);
    assert.deepEqual(notifications, [{ clearNotifications: [{ id: 'a', mailboxState: 'archived' }] }]);
  });

  it('an explicit refresh checks Gmail even just after a completed background check', async () => {
    let calls = 0;
    const coordinator = createMailboxSync({ sync: async () => { calls++; return {}; } });
    await coordinator.refresh(['a']);
    await coordinator.refresh(['a'], { force: true });
    assert.equal(calls, 2);
  });
});
