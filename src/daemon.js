import { getActiveAccounts, getScanSearchQuery, loadConfig } from './config.js';
import { startActionListener, stopActionListener } from './slack-actions.js';
import { startApiServer } from './api.js';
import { refreshMailboxes } from './mailbox-sync.js';
import { ensureStore } from './store.js';

const DEFAULT_SCAN_INTERVAL_SEC = 30;

function interval(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveDaemonIntervals(opts = {}, config = {}) {
  return {
    scanIntervalSec: interval(opts.interval ?? config.daemon?.scan_interval_seconds, DEFAULT_SCAN_INTERVAL_SEC),
    syncIntervalSec: interval(config.daemon?.sync_interval_seconds, 30),
  };
}

function startSlackActionsInBackground() {
  startActionListener().catch(err => {
    console.error(`[winnow/daemon] Slack action listener failed: ${err.message}`);
  });
}

export async function startDaemon(opts = {}) {
  ensureStore();
  const config = loadConfig();
  const accounts = getActiveAccounts().map(a => a.email);
  const { scanIntervalSec, syncIntervalSec } = resolveDaemonIntervals(opts, config);
  const scanSearchQuery = getScanSearchQuery(config);

  if (!accounts.length) throw new Error('No accounts configured');

  console.log(`[winnow/daemon] Starting daemon for accounts: ${accounts.join(', ')}`);
  const apiServer = await startApiServer();
  startSlackActionsInBackground();

  // One snapshot normally serves both jobs. MailboxSync owns the in-flight
  // work per account, including explicit app refreshes.
  const combined = scanIntervalSec === syncIntervalSec;
  const poll = options => refreshMailboxes(options).catch(() => {
    console.error('[winnow/daemon] Mailbox poll failed; will retry');
  });
  const syncTimer = setInterval(() => poll({
    force: true, scanQuery: combined ? scanSearchQuery : undefined,
  }), syncIntervalSec * 1000);
  const scanTimer = combined ? null : setInterval(() => poll({
    scanOnly: true, scanQuery: scanSearchQuery,
  }), scanIntervalSec * 1000);
  void poll({ force: true, scanQuery: scanSearchQuery });

  const shutdown = async (sig) => {
    console.log(`\n[winnow/daemon] ${sig} received — stopping daemon`);
    clearInterval(scanTimer);
    clearInterval(syncTimer);
    await stopActionListener();
    await new Promise(resolve => apiServer.close(resolve));
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
