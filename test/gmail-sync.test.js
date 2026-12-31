import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { scan } from '../src/scan.js';
import { fullSyncGmailInbox, reconcileTrackedInbox, syncGmailMailbox, synchronizeGmailMailbox } from '../src/gmail-sync.js';
import {
  closeStoreForTests,
  configureDatabaseForTests,
  findEmailItemByGmail,
  getGmailMessageMetadata,
  getGmailFullSyncAt,
  getGmailHistoryCursor,
  setGmailFullSyncAt,
  setGmailHistoryCursor,
  listSentThreadRepresentatives,
  upsertGmailMessageMetadata,
  upsertEmailItemFromResult,
} from '../src/store.js';

let tempDir;

beforeEach(() => {
  process.env.WINNOW_SKIP_LEGACY_IMPORT = '1';
  tempDir = mkdtempSync(join(tmpdir(), 'winnow-gmail-sync-'));
  process.env.WINNOW_STATE_PATH = join(tempDir, 'state.json');
  configureDatabaseForTests(join(tempDir, 'winnow.db'));
});

afterEach(() => {
  closeStoreForTests();
  rmSync(tempDir, { recursive: true, force: true });
  delete process.env.WINNOW_SKIP_LEGACY_IMPORT;
  delete process.env.WINNOW_STATE_PATH;
});

function fullMessage({ id, labels, historyId = '99', internalDate = '1720000000000' }) {
  return {
    body: 'Body is fetched but never persisted by the sync import.',
    headers: { from: 'Sender <sender@example.com>', subject: `Subject ${id}` },
    message: { id, threadId: `t-${id}`, labelIds: labels, historyId, internalDate, snippet: `Snippet ${id}` },
  };
}

describe('durable Gmail synchronization', () => {
  it('keeps a late List-ID rule ahead of a sender archive rule during history triage', async () => {
    const account = 'me@example.com';
    setGmailHistoryCursor(account, '10');
    setGmailFullSyncAt(account);
    const calls = [];
    const adapter = {
      ensureLabel: async () => true,
      getHistory: async () => ({ historyId: '11', messages: ['m'] }),
      getMessage: async (_, id) => {
        calls.push(id);
        const { headers, ...raw } = fullMessage({ id, labels: ['INBOX', 'UNREAD'] });
        raw.message.payload = { headers: [
          { name: 'From', value: headers.from },
          ...Array.from({ length: 99 }, (_, i) => ({ name: `X-Trace-${i}`, value: 'test' })),
          { name: 'List-ID', value: '<important.example.com>' },
        ] };
        return raw;
      },
      modifyMessageLabels: async () => assert.fail('Keep rule must prevent archiving'),
    };
    await syncGmailMailbox(account, {
      adapter,
      scanFn: (user, opts) => scan(user, { ...opts, runHooks: false, sendPush: false, postToFeed: false,
        listAssistantRulesFn: () => [
          { id: 'keep-list', account, effect: 'keep', matcherKind: 'list_id', matcherValue: 'important.example.com' },
          { id: 'archive-sender', account, effect: 'archive', matcherKind: 'sender', matcherValue: 'sender@example.com' },
        ],
        classifyEmailFn: async () => assert.fail('Exact rules must bypass classification'),
      }),
    });
    assert.deepEqual(calls, ['m']);
    const item = findEmailItemByGmail({ account, messageId: 'm' });
    assert.equal(item.mailboxState, 'inbox');
    assert.equal(item.handlingDecision.appliedRule.id, 'keep-list');
  });

  for (const location of ['top-level', 'nested']) {
    it(`retains a ${location} gog unsubscribe URL from one history read`, async () => {
      const account = 'me@example.com';
      setGmailHistoryCursor(account, '10');
      setGmailFullSyncAt(account);
      const url = 'https://example.com/leave';
      const calls = [];
      const adapter = {
        ensureLabel: async () => true,
        getHistory: async () => ({ historyId: '11', messages: ['m'] }),
        getMessage: async (_, id) => {
          calls.push(id);
          const raw = fullMessage({ id, labels: ['INBOX', 'UNREAD'] });
          const source = location === 'nested' ? raw.message : raw;
          source.unsubscribe = url;
          return raw;
        },
      };
      await syncGmailMailbox(account, {
        adapter,
        scanFn: (user, opts) => {
          assert.equal(Object.hasOwn(opts.messages[0], 'unsubscribe'), false);
          assert.equal(Object.hasOwn(opts.messages[0], 'message'), false);
          return scan(user, { ...opts, runHooks: false, sendPush: false, postToFeed: false,
            classifyEmailFn: async () => ({ archive: false }) });
        },
      });
      assert.deepEqual(calls, ['m']);
      assert.equal(findEmailItemByGmail({ account, messageId: 'm' }).unsubscribeLink, url);
    });
  }

  it('shares a single exact message and one labelled snapshot across history, scan and reconciliation', async () => {
    const account = 'me@example.com';
    setGmailHistoryCursor(account, '10');
    setGmailFullSyncAt(account);
    const calls = [];
    const labels = ['INBOX','UNREAD'];
    const adapter = {
      ensureLabel: async () => true,
      getHistory: async () => ({ historyId: '11', messages: ['m'] }),
      getMessage: async () => {
        calls.push('get');
        return { ...fullMessage({ id: 'm', labels }),
          htmlBody: '<a href="https://example.com/leave">Unsubscribe</a>' };
      },
      searchAllMailbox: async (_, query) => {
        calls.push(query);
        return { complete: true, messages: [{ id: 'm', labelIds: labels }] };
      },
    };
    const result = await synchronizeGmailMailbox(account, {
      adapter, scanQuery: 'in:inbox is:unread newer_than:1d',
      scanFn: (user, opts) => scan(user, { ...opts, runHooks: false, sendPush: false, postToFeed: false,
        classifyEmailFn: async message => {
          assert.match(message.body, /Body is fetched/);
          return { archive: false };
        },
      }),
    });
    assert.equal(result.classified, 1);
    assert.deepEqual(calls, ['get', 'in:inbox']);
    assert.equal(findEmailItemByGmail({ account, messageId: 'm' }).unsubscribeLink, 'https://example.com/leave');
  });

  it('archives only the classified message when an unread sibling crosses the batch boundary', async () => {
    const account = 'me@example.com';
    setGmailHistoryCursor(account, '10');
    setGmailFullSyncAt(account);
    const ids = Array.from({ length: 11 }, (_, i) => 'm' + i);
    const thread = id => id === 'm10' ? 't-m0' : 't-' + id;
    const archived = new Set();
    const adapter = {
      ensureLabel: async () => true,
      getHistory: async () => ({ historyId: '11', messages: ids }),
      getMessage: async (_, id) => {
        const data = fullMessage({ id, labels: archived.has(id) ? [] : ['INBOX', 'UNREAD'] });
        data.message.threadId = thread(id);
        return data;
      },
      modifyLabels: async (_, threadId) => {
        for (const id of ids) if (thread(id) === threadId) archived.add(id);
      },
      modifyMessageLabels: async (_, id) => { archived.add(id); },
    };
    const result = await syncGmailMailbox(account, {
      adapter,
      scanFn: (user, opts) => scan(user, { ...opts, runHooks: false, sendPush: false, postToFeed: false,
        classifyEmailFn: async msg => ({ archive: msg.id === 'm0' }) }),
    });
    assert.equal(result.classified, 11);
    assert.deepEqual([...archived], ['m0']);
    const sibling = findEmailItemByGmail({ account, messageId: 'm10' });
    assert.equal(sibling.mailboxState, 'inbox');
    assert.equal(sibling.readState, 'unread');
    assert.equal(getGmailHistoryCursor(account), '11');
  });

  it('keeps the cursor on partial failure, processes later messages, and does not retry an archive in the same tick', async () => {
    const account = 'me@example.com';
    setGmailHistoryCursor(account, '10');
    setGmailFullSyncAt(account);
    const writes = [];
    const adapter = {
      ensureLabel: async () => true,
      getHistory: async () => ({ historyId: '11', messages: ['broken', 'a', 'b'] }),
      getMessage: async (_, id) => {
        if (id === 'broken') throw new Error('temporary read failure');
        return fullMessage({ id, labels: ['INBOX', 'UNREAD'] });
      },
      modifyMessageLabels: async (_, id) => {
        writes.push(id);
        if (id === 'a') throw new Error('temporary write failure');
      },
      searchAllMailbox: async () => ({ complete: true, messages: [{ id: 'a', labelIds: ['INBOX', 'UNREAD'] }] }),
    };
    await assert.rejects(synchronizeGmailMailbox(account, {
      adapter, scanQuery: 'in:inbox is:unread newer_than:1d',
      scanFn: (user, opts) => scan(user, { ...opts, runHooks: false, sendPush: false, postToFeed: false,
        classifyEmailFn: async () => ({ archive: true }) }),
    }));
    assert.deepEqual(writes, ['a', 'b']);
    assert.equal(findEmailItemByGmail({ account, messageId: 'b' }).mailboxState, 'archived');
    assert.equal(getGmailHistoryCursor(account), '10');
  });

  it('imports read inbox mail conservatively and classifies missed unread mail', async () => {
    const classified = [];
    const adapter = {
      searchAllMailbox: async () => ({
        complete: true,
        messages: [
          { id: 'm-read', threadId: 't-m-read', labelIds: ['INBOX'] },
          { id: 'm-unread', threadId: 't-m-unread', labelIds: ['INBOX', 'UNREAD'] },
        ],
      }),
      searchMailbox: async () => ({ messages: [{ id: 'm-unread', threadId: 't-m-unread' }] }),
      getMessage: async (_account, id) => fullMessage({
        id,
        labels: id === 'm-unread' ? ['INBOX', 'UNREAD'] : ['INBOX'],
      }),
    };

    const result = await fullSyncGmailInbox('me@example.com', {
      adapter,
      scanFn: async (_account, options) => { classified.push(...options.messages); return []; },
      syncSlackFn: async () => ({ updated: 0 }),
    });

    assert.equal(result.imported, 1);
    assert.equal(result.classified, 1);
    assert.deepEqual(classified.map(message => message.id), ['m-unread']);
    assert.equal(findEmailItemByGmail({ account: 'me@example.com', messageId: 'm-read' }).readState, 'read');
    assert.equal(findEmailItemByGmail({ account: 'me@example.com', messageId: 'm-unread' }), null);
    assert.equal(getGmailHistoryCursor('me@example.com'), '99');
    assert.ok(getGmailFullSyncAt('me@example.com'));
  });

  it('uses Gmail history after seeding and imports newly discovered read mail', async () => {
    setGmailHistoryCursor('me@example.com', '10');
    setGmailFullSyncAt('me@example.com');
    const adapter = {
      getHistory: async (_account, since) => {
        assert.equal(since, '10');
        return {
          history: [{ id: '12', messagesAdded: [{ message: { id: 'm-new', threadId: 't-m-new' } }] }],
          historyId: '12',
        };
      },
      getMessage: async () => fullMessage({ id: 'm-new', labels: ['INBOX'], historyId: '12' }),
    };

    const result = await syncGmailMailbox('me@example.com', {
      adapter,
      scanFn: async () => { throw new Error('read messages should not be classified'); },
      syncSlackFn: async () => ({ updated: 0 }),
    });

    assert.equal(result.mode, 'history');
    assert.equal(result.imported, 1);
    assert.equal(findEmailItemByGmail({ account: 'me@example.com', messageId: 'm-new' }).mailboxState, 'inbox');
    assert.equal(getGmailHistoryCursor('me@example.com'), '12');
  });

  it('indexes external Sent history idempotently without creating triage records', async () => {
    setGmailHistoryCursor('me@example.com', '10');
    setGmailFullSyncAt('me@example.com');
    const adapter = {
      getHistory: async () => ({ historyId: '12', messages: ['m-sent'] }),
      getMessage: async () => fullMessage({ id: 'm-sent', labels: ['SENT'], historyId: '12' }),
    };

    const first = await syncGmailMailbox('me@example.com', {
      adapter, scanFn: async () => [], syncSlackFn: async () => ({ updated: 0 }),
    });
    const second = await syncGmailMailbox('me@example.com', {
      adapter, scanFn: async () => [], syncSlackFn: async () => ({ updated: 0 }),
    });

    assert.equal(first.imported, 0);
    assert.equal(first.classified, 0);
    assert.equal(second.imported, 0);
    assert.equal(findEmailItemByGmail({ account: 'me@example.com', messageId: 'm-sent' }), null);
    assert.equal(getGmailMessageMetadata('me@example.com', 'm-sent').direction, 'sent');
    assert.deepEqual(listSentThreadRepresentatives({ accounts: ['me@example.com'] })
      .map(item => item.messageId), ['m-sent']);
    assert.equal(getGmailHistoryCursor('me@example.com'), '12');
  });

  it('keeps the existing Inbox flow for a self-sent SENT plus INBOX message', async () => {
    setGmailHistoryCursor('me@example.com', '10');
    setGmailFullSyncAt('me@example.com');
    const adapter = {
      getHistory: async () => ({ historyId: '12', messages: ['m-self'] }),
      getMessage: async () => fullMessage({ id: 'm-self', labels: ['SENT', 'INBOX'], historyId: '12' }),
    };
    const result = await syncGmailMailbox('me@example.com', {
      adapter, scanFn: async () => [], syncSlackFn: async () => ({ updated: 0 }),
    });

    assert.equal(result.imported, 1);
    assert.equal(findEmailItemByGmail({ account: 'me@example.com', messageId: 'm-self' }).mailboxState, 'inbox');
    assert.equal(getGmailMessageMetadata('me@example.com', 'm-self').direction, 'sent');
  });

  it('hides a cached Sent row when history reports that SENT was removed', async () => {
    upsertGmailMessageMetadata('me@example.com', {
      id: 'm-unsent', threadId: 't-m-unsent', labelIds: ['SENT'], internalDate: '1720000000000',
    });
    setGmailHistoryCursor('me@example.com', '10');
    setGmailFullSyncAt('me@example.com');
    const adapter = {
      getHistory: async () => ({ historyId: '12', messages: ['m-unsent'] }),
      getMessage: async () => fullMessage({ id: 'm-unsent', labels: [], historyId: '12' }),
    };
    await syncGmailMailbox('me@example.com', {
      adapter, scanFn: async () => [], syncSlackFn: async () => ({ updated: 0 }),
    });
    assert.equal(getGmailMessageMetadata('me@example.com', 'm-unsent').direction, 'received');
    assert.deepEqual(listSentThreadRepresentatives({ accounts: ['me@example.com'] }), []);
  });

  it('processes the compact message ID array returned by gog history', async () => {
    setGmailHistoryCursor('me@example.com', '10');
    setGmailFullSyncAt('me@example.com');
    const fetched = [];
    const adapter = {
      getHistory: async () => ({
        historyId: '13',
        messages: ['m-read', 'm-unread'],
        nextPageToken: '',
      }),
      getMessage: async (_account, id) => {
        fetched.push(id);
        return fullMessage({
          id,
          labels: id === 'm-unread' ? ['INBOX', 'UNREAD'] : ['INBOX'],
          historyId: '13',
        });
      },
    };
    const classified = [];

    const result = await syncGmailMailbox('me@example.com', {
      adapter,
      scanFn: async (_account, options) => { classified.push(...options.messages); return []; },
      syncSlackFn: async () => ({ updated: 0 }),
    });

    assert.deepEqual(fetched, ['m-read', 'm-unread']);
    assert.equal(result.checked, 2);
    assert.equal(result.imported, 1);
    assert.equal(result.classified, 1);
    assert.deepEqual(classified.map(message => message.id), ['m-unread']);
    assert.equal(findEmailItemByGmail({ account: 'me@example.com', messageId: 'm-read' }).mailboxState, 'inbox');
    assert.equal(getGmailHistoryCursor('me@example.com'), '13');
  });

  it('applies an external Gmail archive reported by the compact history response', async () => {
    upsertEmailItemFromResult({
      account: 'me@example.com', messageId: 'm-archived', threadId: 't-m-archived', archive: false,
      readState: 'unread',
    });
    setGmailHistoryCursor('me@example.com', '10');
    setGmailFullSyncAt('me@example.com');
    const adapter = {
      getHistory: async () => ({ historyId: '14', messages: ['m-archived'] }),
      getMessage: async () => fullMessage({ id: 'm-archived', labels: [], historyId: '14' }),
    };

    const result = await syncGmailMailbox('me@example.com', {
      adapter,
      scanFn: async () => [],
      syncSlackFn: async () => ({ updated: 0 }),
    });

    const item = findEmailItemByGmail({ account: 'me@example.com', messageId: 'm-archived' });
    assert.equal(item.mailboxState, 'archived');
    assert.equal(item.readState, 'read');
    assert.ok(item.archivedSeenAt);
    assert.equal(result.changed, 1);
    assert.deepEqual(result.changes.map(change => change.id), [item.id]);
    assert.equal(getGmailHistoryCursor('me@example.com'), '14');
  });

  it('does not advance the history cursor when a changed message cannot be fetched', async () => {
    setGmailHistoryCursor('me@example.com', '10');
    setGmailFullSyncAt('me@example.com');
    const adapter = {
      getHistory: async () => ({ historyId: '13', messages: ['m-ok', 'm-failed'] }),
      getMessage: async (_account, id) => {
        if (id === 'm-failed') throw new Error('Gmail temporarily unavailable');
        return fullMessage({ id, labels: ['INBOX'], historyId: '13' });
      },
    };

    await assert.rejects(
      syncGmailMailbox('me@example.com', {
        adapter,
        scanFn: async () => [],
        syncSlackFn: async () => ({ updated: 0 }),
      }),
      /temporarily unavailable/,
    );

    assert.equal(getGmailHistoryCursor('me@example.com'), '10');
    assert.equal(findEmailItemByGmail({ account: 'me@example.com', messageId: 'm-ok' }).mailboxState, 'inbox');
  });

  it('does not advance the history cursor for an incomplete message response', async () => {
    setGmailHistoryCursor('me@example.com', '10');
    setGmailFullSyncAt('me@example.com');
    const adapter = {
      getHistory: async () => ({ historyId: '13', messages: ['m-incomplete'] }),
      getMessage: async () => ({}),
    };

    await assert.rejects(
      syncGmailMailbox('me@example.com', {
        adapter,
        scanFn: async () => [],
        syncSlackFn: async () => ({ updated: 0 }),
      }),
      /incomplete or mismatched/,
    );

    assert.equal(getGmailHistoryCursor('me@example.com'), '10');
  });

  it('treats a missing compact-history message as deleted and advances safely', async () => {
    upsertEmailItemFromResult({
      account: 'me@example.com', messageId: 'm-gone', threadId: 't-m-gone', archive: false,
    });
    setGmailHistoryCursor('me@example.com', '10');
    setGmailFullSyncAt('me@example.com');
    const adapter = {
      getHistory: async () => ({ historyId: '12', messages: ['m-gone'] }),
      getMessage: async () => { throw new Error('HTTP 404: message not found'); },
    };

    const result = await syncGmailMailbox('me@example.com', {
      adapter,
      scanFn: async () => [],
      syncSlackFn: async () => ({ updated: 0 }),
    });

    assert.equal(result.checked, 1);
    assert.equal(result.changed, 1);
    assert.equal(findEmailItemByGmail({ account: 'me@example.com', messageId: 'm-gone' }).mailboxState, 'archived');
    assert.equal(getGmailHistoryCursor('me@example.com'), '12');
  });

  it('falls back to a full snapshot rather than accepting truncated history', async () => {
    setGmailHistoryCursor('me@example.com', '10');
    setGmailFullSyncAt('me@example.com');
    let historyMessageFetches = 0;
    const adapter = {
      getHistory: async () => ({
        historyId: '20',
        messages: ['m-not-complete'],
        nextPageToken: 'more-results',
      }),
      searchMailbox: async () => ({ messages: [{ id: 'latest', threadId: 't-latest' }] }),
      searchAllMailbox: async () => ({ complete: true, messages: [] }),
      getMessage: async (_account, id) => {
        if (id === 'm-not-complete') historyMessageFetches++;
        return fullMessage({ id, labels: [], historyId: '21' });
      },
    };

    const result = await syncGmailMailbox('me@example.com', {
      adapter,
      scanFn: async () => [],
      syncSlackFn: async () => ({ updated: 0 }),
    });

    assert.equal(result.mode, 'full');
    assert.equal(historyMessageFetches, 0);
    assert.equal(getGmailHistoryCursor('me@example.com'), '21');
  });

  it('falls back to a full sync when Gmail expires the history cursor', async () => {
    setGmailHistoryCursor('me@example.com', '10');
    setGmailFullSyncAt('me@example.com');
    const adapter = {
      getHistory: async () => { throw new Error('HTTP 404: startHistoryId is too old'); },
      searchMailbox: async () => ({ messages: [{ id: 'latest', threadId: 't-latest' }] }),
      searchAllMailbox: async () => ({ complete: true, messages: [] }),
      getMessage: async () => fullMessage({ id: 'latest', labels: [], historyId: '20' }),
    };

    const result = await syncGmailMailbox('me@example.com', {
      adapter,
      scanFn: async () => [],
      syncSlackFn: async () => ({ updated: 0 }),
    });

    assert.equal(result.mode, 'full');
    assert.equal(getGmailHistoryCursor('me@example.com'), '20');
  });

  it('performs a bounded recent-Sent catch-up during an expired-history fallback', async () => {
    setGmailHistoryCursor('me@example.com', '10');
    setGmailFullSyncAt('me@example.com');
    const searches = [];
    const adapter = {
      getHistory: async () => { throw new Error('HTTP 404: startHistoryId is too old'); },
      searchMailbox: async (_account, query, limit) => {
        searches.push({ query, limit });
        return query === 'in:anywhere'
          ? { messages: [{ id: 'latest', threadId: 't-latest' }] }
          : { messages: [{ id: 'recent-sent', threadId: 't-recent-sent', labelIds: ['SENT'] }] };
      },
      searchAllMailbox: async () => ({ complete: true, messages: [] }),
      getMessage: async (_account, id) => id === 'latest'
        ? fullMessage({ id, labels: [], historyId: '20' })
        : {
            ...fullMessage({ id, labels: ['SENT'], historyId: '20' }),
            headers: {
              from: 'Me <me@example.com>', to: 'Recipient <recipient@example.com>', subject: 'Recent sent',
            },
          },
    };

    const result = await syncGmailMailbox('me@example.com', {
      adapter, scanFn: async () => [], syncSlackFn: async () => ({ updated: 0 }),
    });
    assert.equal(result.mode, 'full');
    assert.deepEqual(searches, [
      { query: 'in:anywhere', limit: 1 },
      { query: 'in:sent', limit: 50 },
    ]);
    assert.equal(getGmailMessageMetadata('me@example.com', 'recent-sent').direction, 'sent');
    assert.equal(findEmailItemByGmail({ account: 'me@example.com', messageId: 'recent-sent' }), null);
    assert.equal(getGmailHistoryCursor('me@example.com'), '20');
  });

  it('keeps the cursor unchanged when strict Sent catch-up fails during full fallback', async () => {
    setGmailHistoryCursor('me@example.com', '10');
    setGmailFullSyncAt('me@example.com');
    const adapter = {
      getHistory: async () => { throw new Error('HTTP 404: startHistoryId is too old'); },
      searchMailbox: async (_account, query) => query === 'in:anywhere'
        ? { messages: [{ id: 'latest', threadId: 't-latest' }] }
        : { messages: [{ id: 'sent-fails', threadId: 't-sent-fails', labelIds: ['SENT'] }] },
      searchAllMailbox: async () => ({ complete: true, messages: [] }),
      getMessage: async (_account, id) => {
        if (id === 'sent-fails') throw new Error('Gmail temporarily unavailable');
        return fullMessage({ id: 'latest', labels: [], historyId: '20' });
      },
    };

    await assert.rejects(syncGmailMailbox('me@example.com', {
      adapter, scanFn: async () => [], syncSlackFn: async () => ({ updated: 0 }),
    }), /temporarily unavailable/);
    assert.equal(getGmailHistoryCursor('me@example.com'), '10');
  });

  it('advances past an untracked deleted history message', async () => {
    upsertGmailMessageMetadata('me@example.com', {
      id: 'gone', threadId: 't-gone', labelIds: ['SENT'], internalDate: '1720000000000',
    });
    setGmailHistoryCursor('me@example.com', '10');
    setGmailFullSyncAt('me@example.com');
    const adapter = {
      getHistory: async () => ({
        history: [{ id: '12', messagesDeleted: [{ message: { id: 'gone', threadId: 't-gone' } }] }],
        historyId: '12',
      }),
      getMessage: async () => { throw new Error('message not found'); },
    };

    const result = await syncGmailMailbox('me@example.com', {
      adapter,
      scanFn: async () => [],
      syncSlackFn: async () => ({ updated: 0 }),
    });

    assert.equal(result.checked, 1);
    assert.equal(getGmailMessageMetadata('me@example.com', 'gone'), null);
    assert.equal(getGmailHistoryCursor('me@example.com'), '12');
  });

  it('removes stale local inbox membership during a complete fallback sync', async () => {
    const stale = upsertEmailItemFromResult({
      account: 'me@example.com', messageId: 'm-stale', threadId: 't-stale', archive: false,
    });
    const slackUpdates = [];
    const adapter = {
      searchAllMailbox: async () => ({ complete: true, messages: [] }),
      searchMailbox: async () => ({ messages: [] }),
      getMessage: async () => fullMessage({ id: 'm-stale', labels: [], historyId: '20' }),
    };

    const result = await fullSyncGmailInbox('me@example.com', {
      adapter,
      scanFn: async () => [],
      syncSlackFn: async item => { slackUpdates.push(item.id); return { updated: 1 }; },
    });

    assert.equal(result.changed, 1);
    assert.equal(findEmailItemByGmail({ account: 'me@example.com', messageId: 'm-stale' }).mailboxState, 'archived');
    assert.deepEqual(slackUpdates, [stale.id]);
  });

  it('repairs an external archive and read even when compact history omitted the label change', async () => {
    upsertEmailItemFromResult({ account: 'me@example.com', messageId: 'm-archived',
      threadId: 't-archived', archive: false, readState: 'unread' });
    upsertEmailItemFromResult({ account: 'me@example.com', messageId: 'm-read',
      threadId: 't-read', archive: false, readState: 'unread' });
    setGmailHistoryCursor('me@example.com', '10');
    setGmailFullSyncAt('me@example.com');
    const calls = [];
    const adapter = {
      getHistory: async () => ({ historyId: '12', messages: [] }),
      searchAllMailbox: async (_account, query) => ({ complete: true,
        messages: query === 'in:inbox' ? [{ id: 'm-read' }] : [] }),
      getMessage: async (_account, id) => { calls.push(id); return fullMessage({ id, labels: [], historyId: '11' }); },
    };
    const result = await synchronizeGmailMailbox('me@example.com', {
      adapter, syncSlackFn: async () => ({ updated: 0 }),
    });
    assert.deepEqual(calls, ['m-archived'], 'only messages missing from Inbox need a full fetch');
    assert.equal(result.changed, 2);
    assert.equal(findEmailItemByGmail({ account: 'me@example.com', messageId: 'm-archived' }).mailboxState, 'archived');
    assert.equal(findEmailItemByGmail({ account: 'me@example.com', messageId: 'm-archived' }).readState, 'read');
    assert.equal(findEmailItemByGmail({ account: 'me@example.com', messageId: 'm-read' }).readState, 'read');
    assert.equal(getGmailHistoryCursor('me@example.com'), '12');
  });

  it('does not infer archives or reads from an incomplete label snapshot', async () => {
    upsertEmailItemFromResult({ account: 'me@example.com', messageId: 'm-1',
      threadId: 't-1', archive: false, readState: 'unread' });
    await assert.rejects(reconcileTrackedInbox('me@example.com', {
      adapter: { searchAllMailbox: async () => ({ complete: false, messages: [] }) },
    }), /snapshot incomplete/);
    const item = findEmailItemByGmail({ account: 'me@example.com', messageId: 'm-1' });
    assert.equal(item.mailboxState, 'inbox');
    assert.equal(item.readState, 'unread');
  });
});
