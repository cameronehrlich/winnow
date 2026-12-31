import { GogAdapter, normalizeGogMessage } from './adapters/gog.js';
import { emailBodyCache } from './email-body-cache.js';
import { getAccountConfig } from './config.js';
import { scan } from './scan.js';
import { discoverUnsubscribeMethods } from './unsubscribe-discovery.js';
import { syncSlackDeliveryForItem } from './reconcile.js';
import { backfillRecentSentMetadata, indexGmailMessageMetadata } from './gmail-metadata.js';
import {
  appendEmailEvent,
  deleteGmailMessageMetadata,
  findEmailItemByGmail,
  getGmailFullSyncAt,
  getGmailHistoryCursor,
  listTrackedInboxEmailItems,
  setGmailHistoryCursor,
  setGmailFullSyncAt,
  updateEmailItemState,
  upsertEmailItemFromResult,
} from './store.js';

const FULL_SYNC_LIMIT = 500;
const FULL_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;

function labelsFor(message) {
  return Array.isArray(message?.labelIds) ? message.labelIds : [];
}

function hasInboxLabels(message) {
  // normalizeGogMessage caps labels at 100. Never infer read from truncation.
  const labels = labelsFor(message);
  return labels.includes('INBOX') && labels.length < 100;
}

function mailboxStateFor(message) {
  return labelsFor(message).includes('INBOX') ? 'inbox' : 'archived';
}

function readStateFor(message) {
  return labelsFor(message).includes('UNREAD') ? 'unread' : 'read';
}

// Hydrated scans reuse this one read. Keep the fields needed by exact rules
// and unsubscribe discovery ahead of the general 100-header limit.
const TRIAGE_HEADERS = new Set(['from', 'subject', 'list-id', 'list-unsubscribe', 'list-unsubscribe-post']);

function triageHeaders(raw, normalized) {
  const priority = {};
  function keep(name, value) {
    if (typeof name !== 'string' || typeof value !== 'string') return;
    const key = name.toLowerCase();
    if (TRIAGE_HEADERS.has(key)) priority[key] = value.slice(0, 10_000);
  }
  for (const fields of [raw.message?.payload?.headers, raw.message?.headers, raw.payload?.headers, raw.headers]) {
    if (Array.isArray(fields)) {
      for (const field of fields) keep(field?.name, field?.value);
    } else if (fields && typeof fields === 'object') {
      for (const [name, value] of Object.entries(fields)) keep(name, value);
    }
  }

  // gog can return the header-derived URL separately. Keep only a validated
  // method in the private headers, never the raw response in the body cache.
  if (raw.unsubscribe || raw.message?.unsubscribe) {
    const { preferred } = discoverUnsubscribeMethods({
      headers: priority, unsubscribe: raw.unsubscribe, message: { unsubscribe: raw.message?.unsubscribe },
    });
    if (preferred && preferred.url.length <= 4096) priority['list-unsubscribe'] = `<${preferred.url}>`;
  }
  const rest = Object.entries(normalized).filter(([name]) => !Object.hasOwn(priority, name));
  return Object.fromEntries([...Object.entries(priority), ...rest].slice(0, 100));
}

function normalizeFetchedMessage(value, expectedId, includeHtml = false) {
  const message = normalizeGogMessage(value, { includeHtml });
  if (!message.id || message.id !== String(expectedId)) {
    throw new Error('Gmail returned an incomplete or mismatched message');
  }
  if (includeHtml) message.headers = triageHeaders(value, message.headers);
  return message;
}

function historyIdFrom(value) {
  return String(value?.historyId || value?.HistoryId || value?.message?.historyId || value?.message?.HistoryId || '');
}

function nextPageTokenFrom(value) {
  return String(value?.nextPageToken || value?.NextPageToken || '');
}

function messageTimestamp(message) {
  const milliseconds = Number(message?.internalDate);
  if (Number.isFinite(milliseconds) && milliseconds > 0) return new Date(milliseconds).toISOString();
  const parsed = new Date(message?.date || '').getTime();
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}

function importInboxMessage(account, message) {
  return upsertEmailItemFromResult({
    account,
    messageId: message.id,
    threadId: message.threadId,
    from: message.from,
    subject: message.subject,
    snippet: message.snippet,
    summary: '',
    action: '',
    deadline: '',
    impact: '',
    handling: 'keep',
    reason: 'Imported from the current Gmail inbox',
    confidence: null,
    archive: false,
    readState: readStateFor(message),
  }, {
    account,
    messageId: message.id,
    threadId: message.threadId,
    triageState: 'gmail_synced',
    mailboxState: 'inbox',
    readState: readStateFor(message),
    timestamp: messageTimestamp(message),
  });
}

async function applyExistingState(item, message, { source, syncSlackFn }) {
  const nextMailboxState = mailboxStateFor(message);
  const nextReadState = readStateFor(message);
  const mailboxChanged = nextMailboxState !== item.mailboxState;
  const readStateChanged = nextReadState !== item.readState;
  if (!mailboxChanged && !readStateChanged) return null;

  const updated = updateEmailItemState(item.id, {
    mailboxState: nextMailboxState,
    readState: nextReadState,
    ...(mailboxChanged && nextMailboxState === 'archived'
      ? { archivedSeenAt: new Date().toISOString() }
      : {}),
    triageState: mailboxChanged
      ? (nextMailboxState === 'archived' ? 'manual_archived' : 'restored')
      : item.triageState,
    reason: mailboxChanged ? `Gmail labels changed to ${nextMailboxState}` : item.reason,
  });

  const silentHydration = !mailboxChanged && item.readState === 'unknown';
  if (!silentHydration) {
    appendEmailEvent('mailbox.state_changed', updated, {
      source,
      reason: mailboxChanged ? `Gmail moved this message to ${nextMailboxState}` : `Gmail marked this message ${nextReadState}`,
      metadata: {
        previousMailboxState: item.mailboxState,
        previousReadState: item.readState,
        mailboxState: nextMailboxState,
        readState: nextReadState,
        labels: labelsFor(message),
      },
    });
  }
  if (mailboxChanged) await syncSlackFn(updated, 'Gmail synchronization');
  return updated;
}

async function currentHistoryHead(account, adapter) {
  const latest = (await adapter.searchMailbox(account, 'in:anywhere', 1)).messages[0];
  if (!latest?.id) return null;
  return normalizeFetchedMessage(await adapter.getMessage(account, latest.id), latest.id, true);
}

// Process successes even if one Gmail read or archive fails. Only commit the
// cursor after all work succeeds; retries find the successes in the store.
async function visitMessages(messages, visit, errors) {
  for (const message of messages) {
    try { await visit(message); }
    catch (error) { errors.push(error); }
  }
}

function checkFailures(errors) {
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Some Gmail messages could not be processed');
}

// Bound the number of decoded HTML bodies retained during large catch-ups.
function triageBatch(account, adapter, scanFn, errors) {
  const pending = [];
  let classified = 0;
  async function flush() {
    if (!pending.length) return;
    const messages = pending.splice(0);
    try {
      await scanFn(account, { adapter, messages, hydrated: true, searchQuery: 'in:inbox is:unread' });
      classified += messages.length;
    } catch (error) { errors.push(error); }
  }
  return {
    async add(message) {
      pending.push(message);
      if (pending.length >= 10) await flush();
    },
    async finish() {
      await flush();
      checkFailures(errors);
      return classified;
    },
  };
}

function collectHistoryChanges(data) {
  const changes = new Map();
  const records = data?.history || data?.History || [];
  const remember = (entry, flags = {}) => {
    const message = entry?.message || entry?.Message || entry;
    const id = typeof message === 'string' || typeof message === 'number'
      ? String(message)
      : String(message?.id || message?.Id || '');
    if (!id) return;
    changes.set(id, { ...(changes.get(id) || {}), id, ...flags });
  };

  // gog's JSON response is intentionally compact and returns changed IDs in a
  // top-level `messages` array. Keep support for the raw Gmail history record
  // shape as well so alternate adapters and older fixtures remain compatible.
  for (const entry of data?.messages || data?.Messages || []) remember(entry);
  for (const record of Array.isArray(records) ? records : []) {
    for (const entry of record.messages || record.Messages || []) remember(entry);
    for (const entry of record.messagesAdded || record.MessagesAdded || []) remember(entry, { added: true });
    for (const entry of record.messagesDeleted || record.MessagesDeleted || []) remember(entry, { deleted: true });
    for (const entry of record.labelsAdded || record.LabelsAdded || []) remember(entry, {
      inboxAdded: (entry.labelIds || entry.LabelIds || []).includes('INBOX'),
    });
    for (const entry of record.labelsRemoved || record.LabelsRemoved || []) remember(entry, {
      inboxRemoved: (entry.labelIds || entry.LabelIds || []).includes('INBOX'),
    });
  }
  return [...changes.values()];
}

export function isExpiredHistoryError(error) {
  const message = String(error?.stderr || error?.message || error || '');
  return /(?:\b404\b|startHistoryId|historyId.*(?:invalid|not found|too old)|failedPrecondition)/i.test(message);
}

function isMissingMessageError(error) {
  const message = String(error?.stderr || error?.message || error || '');
  return /(?:\b404\b|notFound|message.*(?:not found|does not exist)|requested entity was not found)/i.test(message);
}

export async function fullSyncGmailInbox(account, {
  adapter = new GogAdapter(),
  scanFn = scan,
  syncSlackFn = syncSlackDeliveryForItem,
  changes: changed = [],
} = {}) {
  // Capture the cursor before listing. Replaying a change that also appears in
  // the snapshot is harmless; capturing it afterward could skip mail arriving
  // while the full sync is in progress.
  const head = await currentHistoryHead(account, adapter);
  const historyId = historyIdFrom(head);
  const snapshot = await adapter.searchAllMailbox(account, 'in:inbox', FULL_SYNC_LIMIT);
  if (!snapshot.complete) throw new Error(`Gmail inbox snapshot was incomplete for ${account}`);

  const remoteIds = new Set(snapshot.messages.map(message => message.id));
  let imported = 0;
  const errors = [];
  const triage = triageBatch(account, adapter, scanFn, errors);

  await visitMessages(listTrackedInboxEmailItems({ account, limit: 1000 }), async item => {
    if (remoteIds.has(item.messageId)) return;
    let current;
    try {
      current = normalizeFetchedMessage(await adapter.getMessage(account, item.messageId), item.messageId);
    } catch (error) {
      if (!isMissingMessageError(error)) throw error;
      if (adapter instanceof GogAdapter) await emailBodyCache.markMissing(account, item.messageId);
      current = { labelIds: [] };
    }
    const updated = await applyExistingState(item, current, {
      source: 'gmail_full_sync', syncSlackFn,
    });
    if (updated) changed.push(updated);
  }, errors);

  await visitMessages(snapshot.messages, async summary => {
    const existing = findEmailItemByGmail({ account, messageId: summary.id, threadId: summary.threadId });
    // A labelled inbox search already establishes both Inbox and unread
    // membership. Do not re-download every previously tracked message daily.
    let full;
    if (existing && hasInboxLabels(summary)) full = summary;
    else if (head?.id === summary.id && hasInboxLabels(summary)) {
      // Trust the newer snapshot for mutable labels, reuse immutable content.
      full = { ...head, labelIds: summary.labelIds };
    } else {
      full = normalizeFetchedMessage(await adapter.getMessage(account, summary.id), summary.id, !existing);
    }
    indexGmailMessageMetadata(account, full);
    if (existing) {
      const updated = await applyExistingState(existing, full, {
        source: 'gmail_full_sync', syncSlackFn,
      });
      if (updated) changed.push(updated);
      return;
    }

    if (mailboxStateFor(full) !== 'inbox') return;
    if (readStateFor(full) === 'unread') await triage.add(full);
    else {
      importInboxMessage(account, full);
      imported++;
    }
  }, errors);
  const classified = await triage.finish();

  const sent = await backfillRecentSentMetadata({
    account,
    limit: 50,
    adapter,
    strict: true,
  });

  if (historyId) setGmailHistoryCursor(account, historyId);
  setGmailFullSyncAt(account);
  return {
    mode: 'full',
    checked: snapshot.messages.length,
    imported,
    classified,
    changed: changed.length,
    changes: changed,
    sentIndexed: sent.searched,
    historyId,
  };
}

export async function syncGmailMailbox(account, {
  adapter = new GogAdapter(),
  scanFn = scan,
  syncSlackFn = syncSlackDeliveryForItem,
  changes: changed = [],
} = {}) {
  if (getAccountConfig(account).read_only) throw new Error('This retired mailbox is read-only; sync the replacement mailbox instead.');
  const cursor = getGmailHistoryCursor(account);
  const lastFullSyncAt = new Date(getGmailFullSyncAt(account)).getTime();
  const fullSyncIsStale = !Number.isFinite(lastFullSyncAt)
    || (Date.now() - lastFullSyncAt) >= FULL_SYNC_INTERVAL_MS;
  const fullSync = () => fullSyncGmailInbox(account, { adapter, scanFn, syncSlackFn, changes: changed });
  if (!cursor || fullSyncIsStale) return fullSync();

  let history;
  try {
    history = await adapter.getHistory(account, cursor, FULL_SYNC_LIMIT);
  } catch (error) {
    if (!isExpiredHistoryError(error)) throw error;
    return fullSync();
  }

  // getHistory requests every page. A residual token means gog stopped at the
  // safety limit, so a current inbox snapshot is safer than skipping unseen
  // changes by accepting the response's final history ID.
  if (nextPageTokenFrom(history)) {
    return fullSync();
  }

  let imported = 0;
  const errors = [];
  const triage = triageBatch(account, adapter, scanFn, errors);
  const historyChanges = collectHistoryChanges(history);
  await visitMessages(historyChanges, async change => {
    const existing = findEmailItemByGmail({ account, messageId: change.id });
    if (change.deleted) {
      if (adapter instanceof GogAdapter) await emailBodyCache.markMissing(account, change.id);
      deleteGmailMessageMetadata(account, change.id);
      if (existing) {
        const updated = await applyExistingState(existing, {
          labelIds: existing.readState === 'unread' ? ['UNREAD'] : [],
        }, {
          source: 'gmail_history', syncSlackFn,
        });
        if (updated) changed.push(updated);
      }
      return;
    }
    let full;
    try {
      full = normalizeFetchedMessage(await adapter.getMessage(account, change.id), change.id, !existing);
    } catch (error) {
      if (isMissingMessageError(error)) {
        if (adapter instanceof GogAdapter) await emailBodyCache.markMissing(account, change.id);
        deleteGmailMessageMetadata(account, change.id);
        if (existing) {
          const updated = await applyExistingState(existing, {
            labelIds: existing.readState === 'unread' ? ['UNREAD'] : [],
          }, {
            source: 'gmail_history', syncSlackFn,
          });
          if (updated) changed.push(updated);
        }
        return;
      }
      throw error;
    }

    indexGmailMessageMetadata(account, full);

    if (mailboxStateFor(full) === 'inbox') {
      if (existing) {
        const updated = await applyExistingState(existing, full, {
          source: 'gmail_history', syncSlackFn,
        });
        if (updated) changed.push(updated);
      } else if (readStateFor(full) === 'unread') {
        await triage.add(full);
      } else {
        importInboxMessage(account, full);
        imported++;
      }
    } else if (existing) {
      const updated = await applyExistingState(existing, full, {
        source: 'gmail_history', syncSlackFn,
      });
      if (updated) changed.push(updated);
    }
  }, errors);
  const classified = await triage.finish();

  const nextHistoryId = historyIdFrom(history) || cursor;
  setGmailHistoryCursor(account, nextHistoryId);
  return {
    mode: 'history',
    checked: historyChanges.length,
    imported,
    classified,
    changed: changed.length,
    changes: changed,
    historyId: nextHistoryId,
  };
}

// Gmail's compact history can omit a label-only change. Compare the current
// Inbox and unread sets on every sync, then fetch only messages that left Inbox.
// A partial snapshot must never be treated as evidence that mail was archived.
export async function reconcileTrackedInbox(account, {
  adapter = new GogAdapter(), syncSlackFn = syncSlackDeliveryForItem,
  changes: changed = [],
} = {}) {
  const inbox = await adapter.searchAllMailbox(account, 'in:inbox', FULL_SYNC_LIMIT);
  if (!inbox.complete) throw new Error('Gmail label snapshot incomplete');
  // gog includes system labels in message search. Older adapters may omit
  // them; keep an explicit unread query in that case, never assume "read".
  const labelled = inbox.messages.every(hasInboxLabels);
  const unread = labelled
    ? { complete: true, messages: inbox.messages.filter(m => labelsFor(m).includes('UNREAD')) }
    : await adapter.searchAllMailbox(account, 'in:inbox is:unread', FULL_SYNC_LIMIT);
  if (!unread.complete) throw new Error('Gmail label snapshot incomplete');
  const inboxIds = new Set(inbox.messages.map(message => message.id));
  const unreadIds = new Set(unread.messages.map(message => message.id));
  const errors = [];
  await visitMessages(listTrackedInboxEmailItems({ account, limit: 1000 }), async item => {
    let current;
    if (inboxIds.has(item.messageId)) {
      current = { labelIds: unreadIds.has(item.messageId) ? ['INBOX', 'UNREAD'] : ['INBOX'] };
    } else {
      try {
        current = normalizeFetchedMessage(await adapter.getMessage(account, item.messageId), item.messageId);
      } catch (error) {
        if (!isMissingMessageError(error)) throw error;
        if (adapter instanceof GogAdapter) await emailBodyCache.markMissing(account, item.messageId);
        current = { labelIds: [] };
      }
    }
    const updated = await applyExistingState(item, current, {
      source: 'gmail_snapshot', syncSlackFn,
    });
    if (updated) changed.push(updated);
  }, errors);
  checkFailures(errors);
  return { checked: inboxIds.size, changed: changed.length, changes: changed, unread: unread.messages };
}

export async function synchronizeGmailMailbox(account, options = {}) {
  if (getAccountConfig(account).read_only) throw new Error('This retired mailbox is read-only; sync the replacement mailbox instead.');
  const { scanQuery, scanFn = scan, adapter = new GogAdapter(), changes = [] } = options;
  let history, snapshot;
  const attempted = new Set();
  const errors = [];
  try {
    history = await syncGmailMailbox(account, {
      ...options, adapter, changes,
      scanFn: (mailbox, batch) => {
        for (const message of batch.messages) attempted.add(message.id);
        return scanFn(mailbox, batch);
      },
    });
  } catch (error) { errors.push(error); }
  // A broken history cursor or failed message must not disable snapshot
  // reconciliation or the configured unread safety net for this account.
  try {
    snapshot = await reconcileTrackedInbox(account, { ...options, adapter, changes });
  } catch (error) { errors.push(error); }
  const results = scanQuery ? await scanFn(account, {
    adapter, searchQuery: scanQuery, unreadSnapshot: snapshot?.unread, excludeIds: attempted,
  }) : [];
  checkFailures(errors);
  return {
    ...history,
    checked: history.checked + snapshot.checked,
    classified: history.classified + results.length,
    changed: changes.length,
    changes,
  };
}
