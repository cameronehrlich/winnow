import { getActiveAccounts } from './config.js';
import { synchronizeGmailMailbox } from './gmail-sync.js';
import { sendBadgeSync } from './push.js';
import { scan } from './scan.js';

// One owner per account: background ticks and app refreshes join the same work.
export function createMailboxSync({ sync = synchronizeGmailMailbox, scanFn = scan,
  notify = sendBadgeSync, now = Date.now } = {}) {
  const states = new Map();

  function status(account) {
    const state = states.get(account);
    return {
      account,
      syncing: Boolean(state?.promise || state?.scan),
      lastSuccessAt: state?.lastSuccessAt || null,
      error: state?.error || null,
    };
  }

  function run(account, { force, scanQuery, scanOnly }) {
    let state = states.get(account);
    if (!state) { state = {}; states.set(account, state); }
    // A foreground refresh may already own this mailbox without a scan.
    // Queue one scan behind it, just as for a separate scan interval.
    if (scanOnly || (scanQuery && state.promise && !state.includesScan)) {
      if (state.scan) return state.scan;
      state.scan = Promise.resolve(state.promise)
        .then(() => scanFn(account, { searchQuery: scanQuery }))
        .catch(() => console.error(`[winnow/daemon] Scan failed for ${account}; will retry`))
        .finally(() => { state.scan = null; });
      return state.scan;
    }
    if (state.promise) return state.promise;
    // Coalesce adjacent iPhone/iPad refreshes, including failed attempts.
    if (!force && state.lastAttemptAt != null && now() - state.lastAttemptAt < 15_000) return Promise.resolve();
    state.lastAttemptAt = now();
    state.includesScan = Boolean(scanQuery);
    state.promise = Promise.resolve(state.scan).then(async () => {
      const changes = [];
      let result;
      try {
        result = await sync(account, { scanQuery, changes });
        state.lastSuccessAt = new Date(now()).toISOString();
        state.error = null;
      } catch {
        state.error = 'gmail_sync_failed';
        console.error(`[winnow/sync] Gmail sync failed for ${account}; will retry`);
        // Successfully committed label changes won't be repeated on retry.
        // Deliver their notification cleanup even if a sibling message failed.
        result = { changed: changes.length, changes };
      }
      if (result.changed || result.imported || result.classified) {
        // APNs is a hint, not part of the Gmail cursor transaction. A slow push
        // service must not block reading or syncing mail.
        void Promise.resolve().then(() => notify({
          clearNotifications: (result.changes || []).filter(item => (
            item.mailboxState === 'archived' || item.readState === 'read'
          )),
        })).catch(() => console.error('[winnow/sync] Notification update failed'));
      }
    }).finally(() => { state.promise = null; });
    return state.promise;
  }

  async function refresh(accounts, { waitMs = 4000, force = false, scanQuery, scanOnly = false } = {}) {
    let timer;
    try {
      await Promise.race([
        Promise.all(accounts.map(account => run(account, { force, scanQuery, scanOnly }))),
        new Promise(resolve => { timer = setTimeout(resolve, waitMs); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    const results = accounts.map(status);
    return {
      accounts: results,
      state: results.some(item => item.error) ? 'error'
        : results.some(item => item.syncing || !item.lastSuccessAt) ? 'syncing' : 'current',
    };
  }
  return { refresh, status };
}

export const mailboxSync = createMailboxSync();
export function refreshMailboxes(options) {
  return mailboxSync.refresh(getActiveAccounts().map(account => account.email), options);
}
