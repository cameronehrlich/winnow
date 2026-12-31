import { randomUUID } from 'node:crypto';
import { emailBodyCache } from './email-body-cache.js';
import { execFile, exec as execRaw, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { GogAdapter, normalizeGogMessage } from './adapters/gog.js';
import { findMatchingAssistantRule } from './assistant-rules.js';
import { classifyEmail } from './classify.js';
import { DEFAULT_SCAN_QUERY, loadConfig, getAdapter, getScanSearchQuery, getAccountConfig } from './config.js';
import { loadAllRules } from './rules.js';
import { listEffectiveExactRules, listOperatorActionRules } from './user-rules.js';
import { ruleRevision } from './rule-revisions.js';
import { loadState, updateState, markProcessed, pruneScanState, claimProcessing, releaseProcessing, localDateString } from './state.js';
import { postEmailFeed } from './notify.js';
import { maybeSendPushForEmail } from './push.js';
import { appendEmailEvent, upsertEmailItemFromResult } from './store.js';
import { normalizeEmailHeaderText } from './email-metadata.js';
import { discoverUnsubscribeMethods } from './unsubscribe-discovery.js';

const execShellAsync = promisify(execRaw);

const execAsync = promisify(execFile);

const LABEL_MAP = {
  archived: 'winnow/archived',
  kept: 'winnow/kept',
};

const ADAPTERS = { gog: GogAdapter };
const LABEL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

function createAdapter() {
  const name = getAdapter();
  const Cls = ADAPTERS[name];
  if (!Cls) throw new Error(`Unknown adapter: ${name}`);
  return new Cls();
}

function shouldVerifyLabels(state, account) {
  const value = state.labelsVerified?.[account];
  if (!value || value === true) return true;
  const verifiedAt = new Date(value).getTime();
  return !Number.isFinite(verifiedAt) || (Date.now() - verifiedAt) > LABEL_VERIFICATION_TTL_MS;
}

function enrichMessageFromFull(msg, full) {
  const rawHeaders = [
    full.headers,
    full.payload?.headers,
    full.message?.headers,
    full.message?.payload?.headers,
    msg.headers,
  ].find(candidate => (
    (Array.isArray(candidate) && candidate.length > 0)
    || (candidate && typeof candidate === 'object' && Object.keys(candidate).length > 0)
  ));
  const headers = Array.isArray(rawHeaders)
    ? Object.fromEntries(rawHeaders
      .filter(header => typeof header?.name === 'string')
      .map(header => [header.name.toLowerCase(), String(header.value || '')]))
    : rawHeaders;
  return {
    ...msg,
    body: full.body || msg.body || msg.snippet || '',
    headers,
    from: normalizeEmailHeaderText(headers?.from || headers?.From || msg.from),
    to: normalizeEmailHeaderText(headers?.to || headers?.To || msg.to),
    subject: normalizeEmailHeaderText(headers?.subject || headers?.Subject || msg.subject),
    date: normalizeEmailHeaderText(headers?.date || headers?.Date || msg.date),
  };
}

function inferReadState(message, searchQuery = '') {
  const labels = Array.isArray(message?.labelIds) ? message.labelIds : [];
  if (labels.includes('UNREAD')) return 'unread';
  if (labels.length) return 'read';
  return /(?:^|\s)is:unread(?:\s|$)/i.test(searchQuery) ? 'unread' : 'unknown';
}

export function classificationForAssistantRule(rule) {
  const archive = rule.effect === 'archive';
  const matcher = `${rule.matcherKind} "${rule.matcherValue}"${rule.subjectMatchMode
    ? ` and subject ${rule.subjectMatchMode} "${rule.subjectMatchValue}"`
    : ''}`;
  return {
    archive,
    priority: archive ? 'low' : 'normal',
    confidence: 100,
    reason: `Matched confirmed assistant rule ${rule.id} for ${matcher}`,
    summary: `Confirmed future-mail rule ${archive ? 'archived this message' : 'kept this message in the inbox'} (${matcher}).`,
    action: archive ? 'No action needed' : 'Review email in inbox',
    deadline: 'No deadline set by assistant rule',
    impact: 'Mailbox handling only',
    handling: archive ? 'archive' : 'keep',
    ephemeral: false,
    extractedCode: null,
    decisionBasis: 'exact_rule',
    appliedRule: {
      id: rule.id,
      description: rule.description || `${rule.matcherKind} ${rule.matcherValue}`,
      scope: 'user',
      source: rule.source || 'assistant',
      editable: true,
      attribution: 'deterministic',
      effect: rule.effect,
      revision: ruleRevision(rule),
    },
  };
}

export async function scan(account, opts = {}) {
  if (getAccountConfig(account).read_only) throw new Error('This retired mailbox is read-only; scan the replacement mailbox instead.');
  const config = opts.config || loadConfig();
  const adapter = opts.adapter || createAdapter();
  const classify = opts.classifyEmailFn || classifyEmail;
  const postFeed = opts.postEmailFeedFn || postEmailFeed;
  const sendPush = opts.maybeSendPushFn || maybeSendPushForEmail;
  const runHooksFn = opts.runActionHooksFn || runActionHooks;
  const listAssistantRulesFn = opts.listAssistantRulesFn || (({ account }) => listEffectiveExactRules(account));
  const searchQuery = opts.searchQuery || getScanSearchQuery(config);
  const maxMessages = config.scan?.max_messages || 50;
  const dryRun = opts.dryRun || false;
  const skipProcessedCheck = opts.skipProcessedCheck || false;
  const shouldRunHooks = opts.runHooks ?? true;
  const shouldPostToFeed = opts.postToFeed ?? true;
  const shouldSendPush = opts.sendPush ?? true;
  const shouldRecordProcessing = opts.recordProcessing ?? true;
  const shouldClaimProcessing = !dryRun && shouldRecordProcessing;

  let totalProcessed = 0;
  const results = [];
  const errors = [];
  let processed;

  console.log(`[winnow] Scanning ${account}...`);

  // Ensure labels exist (skip if already verified in state)
  if (!dryRun) {
    const state = loadState();
    // Skip already-handled mail in memory. The locked claim below
    // remains authoritative for work another scan took after this snapshot.
    if (shouldClaimProcessing && !skipProcessedCheck) {
      processed = new Set(state.processedIds);
      for (const id of opts.excludeIds || []) processed.add(id);
    }
    if (shouldVerifyLabels(state, account)) {
      let verified = true;
      for (const label of Object.values(LABEL_MAP)) {
        const ok = await adapter.ensureLabel(account, label);
        if (!ok) verified = false;
      }
      if (verified) {
        updateState(latest => {
          if (!latest.labelsVerified) latest.labelsVerified = {};
          latest.labelsVerified[account] = new Date().toISOString();
        });
      }
    }
  }

  const suppliedMessages = Array.isArray(opts.messages) ? opts.messages : null;
  let messages = suppliedMessages;
  // A complete unread snapshot is a superset of the default 24-hour query.
  // If there is a gap, let Gmail enforce the time window, not local Date parsing.
  const unread = opts.unreadSnapshot;
  if (!messages && processed && unread && searchQuery === DEFAULT_SCAN_QUERY) {
    if (unread.every(m => processed.has(m.id))) {
      // Don't overwrite this tick's actual triage counts with an empty scan.
      if (opts.excludeIds?.size) return [];
      messages = unread;
    } else if (unread.length > maxMessages) {
      // Don't let an already processed first page starve older unread mail.
      const page = await adapter.searchAllMailbox(account, searchQuery);
      if (!page.complete) throw new Error('Incomplete Gmail scan');
      messages = page.messages.filter(m => !processed.has(m.id)).slice(0, maxMessages);
    }
  }
  messages ??= await adapter.fetchUnread(account, searchQuery, maxMessages);
  console.log(`[winnow] Found ${messages.length} ${suppliedMessages ? 'synchronized' : 'unread'} messages`);

  for (const msg of messages) {
    const messageKey = msg?.id;
    if (!messageKey) {
      errors.push(new Error('Missing Gmail message ID'));
      continue;
    }
    if (processed && (processed.has(messageKey) || !claimProcessing(messageKey))) continue;

    try {
      console.log(`[winnow] Classifying: ${msg.subject || '(no subject)'}`);

      const hydrated = suppliedMessages && opts.hydrated;
      const fullMessage = hydrated ? msg : await adapter.getMessage(account, messageKey);
      const source = hydrated ? msg : normalizeGogMessage(fullMessage, { includeHtml: true });
      // Retry a failed read on the next poll rather than archiving on the basis
      // of a search snippet or caching a different message under this ID.
      if (!source.id || source.id !== messageKey) throw new Error('Missing or mismatched Gmail message');
      // Reuse the Gmail read already needed for triage; never add provider work
      // or persist synthetic adapter fixtures in the production body cache.
      if (!dryRun && adapter instanceof GogAdapter && !source.labelIds.includes('DRAFT')) {
        await emailBodyCache.write(emailBodyCache.key(account, source.id), source);
      }
      const enrichedMsg = enrichMessageFromFull(msg, fullMessage);
      // Assistant-created rules are deterministic, confirmed user policy. Load
      // them only after full-message enrichment so sender and List-ID matching
      // uses the best available headers, and evaluate newest rules first.
      const assistantRules = listAssistantRulesFn({ account, enabledOnly: true });
      const matchedAssistantRule = findMatchingAssistantRule(
        assistantRules,
        { ...enrichedMsg, account },
      );
      const classification = matchedAssistantRule
        ? classificationForAssistantRule(matchedAssistantRule)
        : await classify(enrichedMsg, { account });
      const unsubscribeLink = discoverUnsubscribeMethods(fullMessage).preferred?.url
        || (!hydrated && discoverUnsubscribeMethods(enrichedMsg).preferred?.url) || null;

      const result = {
        ...classification,
        from: enrichedMsg.from,
        subject: enrichedMsg.subject,
        snippet: enrichedMsg.snippet,
        threadId: msg.threadId,
        unsubscribeLink,
        account,
        readState: inferReadState(enrichedMsg, searchQuery),
        attachments: source.attachments,
      };

      if (dryRun) {
        const action = result.archive ? 'ARCHIVE' : 'KEEP';
        console.log(`  → ${action} (${result.confidence}%) — ${result.summary}`);
      } else {
        if (result.archive) {
          // Archive + mark read + label
          await adapter.modifyMessageLabels(account, messageKey, {
            add: [LABEL_MAP.archived],
            remove: ['INBOX', 'UNREAD'],
          });
          result.readState = 'read';
        }
        // Non-archived emails: leave completely untouched in inbox

        // Ephemeral emails: local actions + auto-archive
        if (result.ephemeral) {
          if (result.extractedCode) {
            // OTP/2FA: copy code to clipboard + macOS notification
            await copyToClipboardAndNotify(result.extractedCode, result.from, result.subject);
          }
          // Ensure ephemeral emails are archived
          if (!result.archive) {
            console.log(`[winnow] Ephemeral email — auto-archiving`);
            await adapter.modifyMessageLabels(account, messageKey, {
              add: [LABEL_MAP.archived],
              remove: ['INBOX', 'UNREAD'],
            });
            result.archive = true;
            result.readState = 'read';
            result.handling = 'archive';
          }
        }

        let item = null;
        result.messageId = messageKey;
        if (shouldRecordProcessing) {
          const handledAt = new Date().toISOString();
          const decisionBasis = result.ephemeral ? 'ephemeral' : (result.decisionBasis || 'classifier');
          result.handlingDecision = {
            id: randomUUID(),
            effect: result.archive ? 'archive' : 'keep',
            basis: decisionBasis,
            explanation: result.reason || '',
            confidence: result.confidence,
            handledAt,
            ...(!result.ephemeral && result.appliedRule ? { appliedRule: result.appliedRule } : {}),
          };
          item = upsertEmailItemFromResult(result, {
            account,
            messageId: messageKey,
            threadId: msg.threadId,
            timestamp: handledAt,
          });
          markProcessed(messageKey, result);
          processed?.add(messageKey);
          result.emailItemId = item.id;
          appendEmailEvent('email.scanned', item, { source: 'scan', reason: result.reason });
          appendEmailEvent(result.archive ? 'email.auto_archived' : 'email.kept', item, {
            source: 'scan',
            reason: result.reason,
            metadata: { confidence: result.confidence, ephemeral: Boolean(result.ephemeral) },
          });
        }

        let hookResult = { suppressFeed: false, triggeredRules: [] };
        if (shouldRunHooks) {
          hookResult = await runHooksFn(enrichedMsg, result, account);
          for (const ruleId of hookResult.triggeredRules || []) {
            appendEmailEvent('email.action_hook_ran', item, {
              source: 'action_hook',
              reason: ruleId,
              metadata: { ruleId },
            });
          }
        }

        if (shouldSendPush) {
          await sendPush(item);
        }

        // Post to Slack feed (every email, regardless of action)
        if (!shouldPostToFeed) {
          console.log('[winnow] Feed posting disabled for this scan run');
        } else if (hookResult.suppressFeed) {
          console.log('[winnow] Action hook suppressed generic Slack feed for this email');
        } else {
          await postFeed(result);
        }
      }

      results.push(result);
      totalProcessed++;
    } catch (err) {
      if (processed && !processed.has(messageKey)) releaseProcessing(messageKey);
      errors.push(err);
    }
  }

  if (!dryRun) {
    // Track scan time + count for health checks and daily stats
    updateState(state => {
      pruneScanState(state);
      const now = new Date().toISOString();
      const today = localDateString(now);
      state.lastScanTime = now;
      if (!state.lastScanByAccount) state.lastScanByAccount = {};
      if (!state.lastScanCountsByAccount) state.lastScanCountsByAccount = {};
      state.lastScanByAccount[account] = now;
      state.lastScanCountsByAccount[account] = {
        scannedAt: now,
        unreadFound: messages.length,
        processed: totalProcessed,
        ...(errors.length ? { failed: errors.length } : {}),
      };
      if (!state.stats.daily) state.stats.daily = {};
      if (!state.stats.daily[today]) state.stats.daily[today] = {};
      if (!state.stats.daily[today].byPriority) state.stats.daily[today].byPriority = { low: 0, normal: 0, urgent: 0 };
      if (!state.stats.daily[today].rulesTriggered) state.stats.daily[today].rulesTriggered = {};
      state.stats.daily[today].processed = state.stats.daily[today].processed || 0;
      state.stats.daily[today].ephemeral = state.stats.daily[today].ephemeral || 0;
      state.stats.daily[today].bumped = state.stats.daily[today].bumped || 0;
      state.stats.daily[today].scansRun = (state.stats.daily[today].scansRun || 0) + 1;
    });
  }

  // Report failure only after giving independent messages their turn. Sync
  // must not commit its cursor past an unsuccessful Gmail write.
  if (errors.length) throw new AggregateError(errors, `${errors.length} message(s) failed during scan`);
  console.log(`[winnow] Scan complete. Processed ${totalProcessed} new emails.`);
  return results;
}

/**
 * Run shell action hooks for rules that have an `action` field.
 *
 * Rule schema:
 *   - id: testflight-removal-request
 *     match: "Someone asking to be removed from TestFlight beta"
 *     trigger:              # required unless always: true; keywords that must appear in from/subject/snippet
 *       - testflight
 *       - remove
 *     action: "/path/to/script.sh"   # shell command; email metadata passed as env vars
 *     suppress_feed: true             # optional: skip generic Slack feed when hook already posts its own message
 *     archive: true
 *
 * Env vars available in the action command:
 *   WINNOW_FROM, WINNOW_SUBJECT, WINNOW_SNIPPET, WINNOW_ACCOUNT, WINNOW_THREAD_ID
 */
async function runActionHooks(msg, result, account) {
  const actionRules = listOperatorActionRules(account).filter(rule => rule.action);

  if (actionRules.length === 0) return { suppressFeed: false };

  const searchable = [msg.from, msg.subject, msg.snippet].join(' ').toLowerCase();
  let suppressFeed = false;
  const triggeredRules = [];

  for (const rule of actionRules) {
    // Action hooks are allowed to mutate external systems, so require an
    // explicit deterministic trigger unless the rule opts into always running.
    if (rule.trigger && rule.trigger.length > 0) {
      const allMatch = rule.trigger.every(kw => searchable.includes(kw.toLowerCase()));
      if (!allMatch) continue;
    } else if (!rule.always) {
      console.warn(`[winnow] ⚠️ Skipping action hook "${rule.id}" because it has no trigger`);
      continue;
    }

    console.log(`[winnow] 🎯 Action hook triggered: ${rule.id}`);
    const ruleRequestsSuppress = Boolean(rule.suppress_feed || rule.suppressFeed);
    triggeredRules.push(rule.id);

    const env = {
      ...process.env,
      WINNOW_FROM: msg.from || '',
      WINNOW_SUBJECT: msg.subject || '',
      WINNOW_SNIPPET: msg.snippet || '',
      WINNOW_ACCOUNT: account || '',
      WINNOW_THREAD_ID: msg.threadId || '',
      WINNOW_MESSAGE_ID: msg.id || '',
    };

    try {
      const { stdout, stderr } = await execShellAsync(rule.action, { env, timeout: 30000 });
      if (stdout) console.log(`[winnow] Action stdout:\n${stdout.trim()}`);
      if (stderr) console.log(`[winnow] Action stderr:\n${stderr.trim()}`);
      if (ruleRequestsSuppress || (stdout && /WINNOW_SUPPRESS_FEED=1/.test(stdout))) suppressFeed = true;
    } catch (err) {
      console.error(`[winnow] ⚠️ Action hook "${rule.id}" failed: ${err.message}`);
    }
  }

  return { suppressFeed, triggeredRules };
}

async function copyToClipboardAndNotify(code, from, subject) {
  try {
    // Copy code to clipboard via pbcopy (macOS), without invoking a shell.
    await new Promise((resolve, reject) => {
      const child = spawn('pbcopy');
      child.on('error', reject);
      child.on('close', (exitCode) => {
        if (exitCode === 0) resolve();
        else reject(new Error(`pbcopy exited with code ${exitCode}`));
      });
      child.stdin.end(String(code));
    });

    // Send macOS notification
    const escapeAppleScript = (value) => String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const sender = (from || '').replace(/<.*>/, '').trim();
    const title = `🔑 Code copied: ${code}`;
    const body = `From: ${sender}`;
    await execAsync('osascript', [
      '-e', `display notification "${escapeAppleScript(body)}" with title "${escapeAppleScript(title)}" sound name "Glass"`,
    ]);

    console.log(`[winnow] 📋 Code "${code}" copied to clipboard + notification sent`);
  } catch (err) {
    // Non-fatal — clipboard/notification are nice-to-have
    console.log(`[winnow] ⚠️ Could not copy to clipboard: ${err.message}`);
  }
}
