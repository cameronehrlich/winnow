import { mkdirSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import {
  HANDLING_UNDO_LEASE_MS,
  handlingDecisionKey,
  handlingUndoAction,
  handlingUndoDesiredAction,
  handlingUndoTargetReached,
  normalizeHandlingDecision,
} from './handling-decisions.js';
import { normalizeEmailHeaderText, splitEmailSender } from './email-metadata.js';
import { normalizeAttachmentList } from './email-attachments.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DB_PATH = join(__dirname, '..', 'data', 'winnow.db');
const LEGACY_STATE_PATH = join(__dirname, '..', 'data', 'state.json');
const LA_TIME_ZONE = 'America/Los_Angeles';
const EVENT_JOIN_SELECT = `
  e.id AS event_id,
  e.event_type AS event_type,
  e.source AS event_source,
  e.account AS event_account,
  e.email_item_id AS event_email_item_id,
  e.gmail_message_id AS event_gmail_message_id,
  e.gmail_thread_id AS event_gmail_thread_id,
  e.timestamp AS event_timestamp,
  e.reason AS event_reason,
  e.metadata_json AS event_metadata_json,
  i.id AS item_id,
  i.account AS item_account,
  i.gmail_message_id AS item_gmail_message_id,
  i.gmail_thread_id AS item_gmail_thread_id,
  i.from_name AS item_from_name,
  i.from_email AS item_from_email,
  i.subject AS item_subject,
  i.snippet AS item_snippet,
  i.summary AS item_summary,
  i.action AS item_action,
  i.deadline AS item_deadline,
  i.impact AS item_impact,
  i.handling AS item_handling,
  i.reason AS item_reason,
  i.confidence AS item_confidence,
  i.ephemeral AS item_ephemeral,
  i.low_confidence_kept AS item_low_confidence_kept,
  i.triage_state AS item_triage_state,
  i.mailbox_state AS item_mailbox_state,
  i.read_state AS item_read_state,
  i.unsubscribe_url AS item_unsubscribe_url,
  i.handling_decision_json AS item_handling_decision_json,
  i.created_at AS item_created_at,
  i.processed_at AS item_processed_at,
  i.updated_at AS item_updated_at
`;

let db;
let dbPath = process.env.WINNOW_DB_PATH || DEFAULT_DB_PATH;
export const storeEvents = new EventEmitter();

function nowIso() {
  return new Date().toISOString();
}

function safeJson(value) {
  return JSON.stringify(value || {});
}

function parseJson(value, fallback = {}) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function getDb() {
  if (db) return db;
  mkdirSync(dirname(dbPath), { recursive: true });
  db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  migrate();
  importLegacyStateOnce();
  return db;
}

export function runImmediateTransaction(callback) {
  const database = getDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = callback();
    database.exec('COMMIT');
    return result;
  } catch (err) {
    try { database.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    throw err;
  }
}

export function configureDatabaseForTests(path) {
  if (db) {
    db.close();
    db = null;
  }
  dbPath = path;
}

export function closeStoreForTests() {
  if (db) {
    db.close();
    db = null;
  }
}

function migrate() {
  const database = db;
  database.exec(`
    CREATE TABLE IF NOT EXISTS gmail_draft_operations (
      operation_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      account TEXT NOT NULL,
      target_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      result_json TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(kind, account, target_id)
    );

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS email_items (
      id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      gmail_message_id TEXT,
      gmail_thread_id TEXT,
      from_name TEXT,
      from_email TEXT,
      subject TEXT,
      snippet TEXT,
      summary TEXT,
      action TEXT,
      deadline TEXT,
      impact TEXT,
      handling TEXT,
      reason TEXT,
      confidence INTEGER,
      ephemeral INTEGER NOT NULL DEFAULT 0,
      low_confidence_kept INTEGER NOT NULL DEFAULT 0,
      triage_state TEXT NOT NULL DEFAULT 'kept',
      mailbox_state TEXT NOT NULL DEFAULT 'unknown',
      read_state TEXT NOT NULL DEFAULT 'unknown',
      archived_seen_at TEXT,
      unsubscribe_url TEXT,
      attachments_json TEXT,
      handling_decision_json TEXT,
      handling_undo_decision_id TEXT,
      handling_undo_status TEXT,
      handling_undo_claim_token TEXT,
      handling_undo_updated_at TEXT,
      created_at TEXT NOT NULL,
      processed_at TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(account, gmail_message_id)
    );

    CREATE INDEX IF NOT EXISTS idx_email_items_account_processed
      ON email_items(account, processed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_email_items_thread
      ON email_items(account, gmail_thread_id);
    CREATE INDEX IF NOT EXISTS idx_email_items_mailbox
      ON email_items(mailbox_state, processed_at DESC);

    CREATE TABLE IF NOT EXISTS gmail_message_index (
      account TEXT NOT NULL,
      gmail_message_id TEXT NOT NULL,
      gmail_thread_id TEXT NOT NULL,
      label_ids_json TEXT NOT NULL DEFAULT '[]',
      direction TEXT NOT NULL CHECK(direction IN ('sent', 'received')),
      from_header TEXT,
      to_header TEXT,
      cc_header TEXT,
      bcc_header TEXT,
      subject TEXT,
      snippet TEXT,
      internal_date TEXT,
      date_header TEXT,
      timestamp TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(account, gmail_message_id)
    );

    CREATE INDEX IF NOT EXISTS idx_gmail_message_index_thread
      ON gmail_message_index(account, gmail_thread_id, timestamp, gmail_message_id);
    CREATE INDEX IF NOT EXISTS idx_gmail_message_index_sent
      ON gmail_message_index(account, direction, timestamp DESC, gmail_message_id DESC);

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL,
      source TEXT NOT NULL,
      account TEXT,
      email_item_id TEXT,
      gmail_message_id TEXT,
      gmail_thread_id TEXT,
      timestamp TEXT NOT NULL,
      reason TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      FOREIGN KEY(email_item_id) REFERENCES email_items(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events(timestamp);
    CREATE INDEX IF NOT EXISTS idx_events_type ON events(event_type);
    CREATE INDEX IF NOT EXISTS idx_events_email ON events(email_item_id, id);

    CREATE TABLE IF NOT EXISTS delivery_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email_item_id TEXT NOT NULL,
      sink TEXT NOT NULL,
      channel_id TEXT,
      message_ts TEXT,
      delivery_state TEXT NOT NULL DEFAULT 'sent',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      FOREIGN KEY(email_item_id) REFERENCES email_items(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_delivery_email_sink
      ON delivery_records(email_item_id, sink);

    DELETE FROM delivery_records
    WHERE sink = 'slack'
      AND id NOT IN (
        SELECT MAX(id)
        FROM delivery_records
        WHERE sink = 'slack'
        GROUP BY email_item_id, sink
      );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_slack_email_sink_unique
      ON delivery_records(email_item_id, sink)
      WHERE sink = 'slack';

    CREATE TABLE IF NOT EXISTS push_devices (
      id TEXT PRIMARY KEY,
      device_token TEXT NOT NULL UNIQUE,
      platform TEXT NOT NULL DEFAULT 'ios',
      installation_id TEXT,
      environment TEXT NOT NULL DEFAULT 'production',
      bundle_id TEXT,
      app_version TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_error TEXT,
      last_success_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS assistant_conversations (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL CHECK(scope IN ('email', 'mailbox')),
      account TEXT,
      email_item_id TEXT,
      title TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(email_item_id) REFERENCES email_items(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_assistant_conversations_updated
      ON assistant_conversations(updated_at DESC);

    CREATE TABLE IF NOT EXISTS assistant_email_conversations (
      email_item_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL UNIQUE,
      FOREIGN KEY(email_item_id) REFERENCES email_items(id) ON DELETE CASCADE,
      FOREIGN KEY(conversation_id) REFERENCES assistant_conversations(id) ON DELETE CASCADE
    );

    INSERT INTO assistant_email_conversations (email_item_id, conversation_id)
    SELECT conversation.email_item_id, conversation.id
    FROM assistant_conversations conversation
    WHERE conversation.scope = 'email'
      AND conversation.email_item_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM assistant_conversations newer
        WHERE newer.scope = 'email'
          AND newer.email_item_id = conversation.email_item_id
          AND (
            newer.updated_at > conversation.updated_at
            OR (newer.updated_at = conversation.updated_at AND newer.rowid > conversation.rowid)
          )
      )
    ON CONFLICT(email_item_id) DO NOTHING;

    CREATE TABLE IF NOT EXISTS assistant_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
      text TEXT NOT NULL DEFAULT '',
      evidence_json TEXT NOT NULL DEFAULT '[]',
      draft_json TEXT,
      proposal_id TEXT,
      run_id TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(conversation_id) REFERENCES assistant_conversations(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_assistant_messages_conversation
      ON assistant_messages(conversation_id, created_at, id);

    CREATE TABLE IF NOT EXISTS assistant_runs (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      user_message_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed')),
      idempotency_key TEXT,
      request_fingerprint TEXT,
      lease_token TEXT,
      lease_updated_at TEXT,
      error_code TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY(conversation_id) REFERENCES assistant_conversations(id) ON DELETE CASCADE,
      UNIQUE(conversation_id, idempotency_key)
    );

    CREATE INDEX IF NOT EXISTS idx_assistant_runs_conversation
      ON assistant_runs(conversation_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS assistant_run_aliases (
      conversation_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      run_id TEXT NOT NULL REFERENCES assistant_runs(id) ON DELETE CASCADE,
      PRIMARY KEY (conversation_id, idempotency_key)
    );

    CREATE TABLE IF NOT EXISTS assistant_proposals (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      risk TEXT NOT NULL CHECK(risk IN ('reversible', 'persistent', 'outbound')),
      summary TEXT NOT NULL,
      arguments_json TEXT NOT NULL,
      confirmation_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'executing', 'completed', 'cancelled', 'expired', 'failed')),
      expires_at TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      result_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(conversation_id) REFERENCES assistant_conversations(id) ON DELETE CASCADE,
      FOREIGN KEY(run_id) REFERENCES assistant_runs(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_assistant_proposals_conversation
      ON assistant_proposals(conversation_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS assistant_tool_calls (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      proposal_id TEXT,
      tool TEXT NOT NULL,
      risk TEXT NOT NULL,
      arguments_json TEXT NOT NULL,
      result_json TEXT,
      status TEXT NOT NULL CHECK(status IN ('started', 'proposed', 'completed', 'failed')),
      created_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY(run_id) REFERENCES assistant_runs(id) ON DELETE CASCADE,
      FOREIGN KEY(proposal_id) REFERENCES assistant_proposals(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS assistant_rules (
      id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      effect TEXT NOT NULL CHECK(effect IN ('archive', 'keep')),
      matcher_kind TEXT NOT NULL CHECK(matcher_kind IN ('sender', 'domain', 'list_id')),
      matcher_value TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      source_email_item_id TEXT,
      created_by TEXT NOT NULL DEFAULT 'assistant',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(source_email_item_id) REFERENCES email_items(id) ON DELETE SET NULL,
      UNIQUE(account, effect, matcher_kind, matcher_value)
    );

    CREATE INDEX IF NOT EXISTS idx_assistant_rules_account_enabled
      ON assistant_rules(account, enabled, created_at);

    CREATE TABLE IF NOT EXISTS user_rules (
      id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      rule_type TEXT NOT NULL CHECK(rule_type IN ('exact', 'semantic')),
      effect TEXT NOT NULL CHECK(effect IN ('archive', 'keep')),
      match_text TEXT,
      matcher_kind TEXT CHECK(matcher_kind IS NULL OR matcher_kind IN ('sender', 'domain', 'list_id')),
      matcher_value TEXT,
      subject_match_mode TEXT CHECK(subject_match_mode IS NULL OR subject_match_mode IN ('exact', 'prefix')),
      subject_match_value TEXT,
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL CHECK(source IN ('assistant', 'api', 'import')),
      baseline_rule_id TEXT,
      source_email_item_id TEXT,
      conflict_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(source_email_item_id) REFERENCES email_items(id) ON DELETE SET NULL,
      UNIQUE(account, conflict_key)
    );

    CREATE INDEX IF NOT EXISTS idx_user_rules_account_enabled
      ON user_rules(account, enabled, updated_at DESC);

    INSERT OR IGNORE INTO user_rules (
      id, account, rule_type, effect, matcher_kind, matcher_value, description,
      enabled, source, source_email_item_id, conflict_key, created_at, updated_at
    )
    SELECT
      id, account, 'exact', effect, matcher_kind, matcher_value, description,
      enabled, CASE WHEN created_by = 'assistant' THEN 'assistant' ELSE 'import' END,
      source_email_item_id, 'exact:' || matcher_kind || ':' || lower(matcher_value),
      created_at, updated_at
    FROM assistant_rules
    WHERE NOT EXISTS (
      SELECT 1 FROM meta WHERE key = 'assistant_rules_to_user_rules_v1'
    )
    ORDER BY updated_at DESC, id DESC;

    INSERT INTO meta (key, value)
    VALUES ('assistant_rules_to_user_rules_v1', 'complete')
    ON CONFLICT(key) DO NOTHING;
  `);

  const userRuleColumns = database.prepare('PRAGMA table_info(user_rules)').all();
  if (!userRuleColumns.some(column => column.name === 'subject_match_mode')) {
    database.exec("ALTER TABLE user_rules ADD COLUMN subject_match_mode TEXT CHECK(subject_match_mode IS NULL OR subject_match_mode IN ('exact', 'prefix'))");
  }
  if (!userRuleColumns.some(column => column.name === 'subject_match_value')) {
    database.exec('ALTER TABLE user_rules ADD COLUMN subject_match_value TEXT');
  }

  // Older personal databases predate native-client read state. This additive
  // migration lets a normal daemon restart upgrade them in place.
  const emailColumns = database.prepare('PRAGMA table_info(email_items)').all();
  if (!emailColumns.some(column => column.name === 'read_state')) {
    database.exec("ALTER TABLE email_items ADD COLUMN read_state TEXT NOT NULL DEFAULT 'unknown'");
  }
  if (!emailColumns.some(column => column.name === 'archived_seen_at')) {
    database.exec('ALTER TABLE email_items ADD COLUMN archived_seen_at TEXT');
    // Existing archives predate shared view receipts. Treat them as already
    // seen so the upgrade cannot create a badge containing the full history.
    database.prepare(`
      UPDATE email_items
      SET archived_seen_at = ?
      WHERE mailbox_state = 'archived'
    `).run(nowIso());
  }
  if (!emailColumns.some(column => column.name === 'handling_decision_json')) {
    database.exec('ALTER TABLE email_items ADD COLUMN handling_decision_json TEXT');
  }
  if (!emailColumns.some(column => column.name === 'attachments_json')) {
    database.exec('ALTER TABLE email_items ADD COLUMN attachments_json TEXT');
  }
  for (const [name, definition] of [
    ['handling_undo_decision_id', 'TEXT'],
    ['handling_undo_status', 'TEXT'],
    ['handling_undo_claim_token', 'TEXT'],
    ['handling_undo_updated_at', 'TEXT'],
  ]) {
    if (!emailColumns.some(column => column.name === name)) {
      database.exec(`ALTER TABLE email_items ADD COLUMN ${name} ${definition}`);
    }
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_email_items_archived_seen
    ON email_items(mailbox_state, archived_seen_at, processed_at DESC);

    CREATE INDEX IF NOT EXISTS idx_email_items_rule_activity
    ON email_items(
      account,
      json_extract(handling_decision_json, '$.appliedRule.id'),
      json_extract(handling_decision_json, '$.handledAt') DESC
    )
    WHERE handling_decision_json IS NOT NULL
  `);
  const pushColumns = database.prepare('PRAGMA table_info(push_devices)').all();
  for (const [name, definition] of [
    ['installation_id', 'TEXT'],
    ['environment', "TEXT NOT NULL DEFAULT 'production'"],
    ['bundle_id', 'TEXT'],
    ['last_error', 'TEXT'],
    ['last_success_at', 'TEXT'],
  ]) {
    if (!pushColumns.some(column => column.name === name)) {
      database.exec(`ALTER TABLE push_devices ADD COLUMN ${name} ${definition}`);
    }
  }
  const assistantRunColumns = database.prepare('PRAGMA table_info(assistant_runs)').all();
  for (const column of ['request_fingerprint', 'lease_token', 'lease_updated_at']) {
    if (!assistantRunColumns.some(existing => existing.name === column)) {
      database.exec(`ALTER TABLE assistant_runs ADD COLUMN ${column} TEXT`);
    }
  }
  const assistantMessageColumns = database.prepare('PRAGMA table_info(assistant_messages)').all();
  if (!assistantMessageColumns.some(column => column.name === 'run_id')) {
    database.exec('ALTER TABLE assistant_messages ADD COLUMN run_id TEXT');
  }
}

function getMeta(key) {
  const row = getDb().prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row?.value || null;
}

function setMeta(key, value) {
  getDb().prepare(`
    INSERT INTO meta (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

function gmailHistoryMetaKey(account) {
  return `gmail_history:${String(account || '').trim().toLowerCase()}`;
}

function gmailFullSyncMetaKey(account) {
  return `gmail_full_sync:${String(account || '').trim().toLowerCase()}`;
}

export function getGmailHistoryCursor(account) {
  return getMeta(gmailHistoryMetaKey(account)) || '';
}

export function setGmailHistoryCursor(account, historyId) {
  const normalized = String(historyId || '').trim();
  if (!/^\d+$/.test(normalized)) throw new TypeError('historyId must be numeric');
  setMeta(gmailHistoryMetaKey(account), normalized);
  return normalized;
}

export function getGmailFullSyncAt(account) {
  return getMeta(gmailFullSyncMetaKey(account)) || '';
}

export function setGmailFullSyncAt(account, timestamp = new Date().toISOString()) {
  const normalized = new Date(timestamp).toISOString();
  setMeta(gmailFullSyncMetaKey(account), normalized);
  return normalized;
}

export function makeEmailItemId(account, messageId = '', threadId = '') {
  return Buffer.from(`${account || ''}\0${messageId || ''}\0${threadId || ''}`).toString('base64url');
}

export function resultToEmailItem(result, opts = {}) {
  const account = opts.account || result.account || '';
  const messageId = opts.messageId || result.messageId || '';
  const threadId = opts.threadId || result.threadId || '';
  const id = opts.id || result.emailItemId || makeEmailItemId(account, messageId, threadId);
  const sender = splitEmailSender(result.from);
  const archived = Boolean(result.archive);
  const triageState = opts.triageState || (archived ? 'auto_archived' : 'kept');
  const mailboxState = opts.mailboxState || (archived ? 'archived' : 'inbox');
  const requestedReadState = opts.readState || result.readState;
  const readState = ['read', 'unread', 'unknown'].includes(requestedReadState)
    ? requestedReadState
    : (archived ? 'read' : 'unknown');
  const confidence = Number.isFinite(Number(result.confidence)) ? Number(result.confidence) : null;
  const lowConfidenceKept = !archived && confidence !== null && confidence < 70;
  const timestamp = opts.timestamp || result.processedAt || nowIso();
  const handlingDecision = normalizeHandlingDecision(result.handlingDecision);

  return {
    id,
    account,
    gmailMessageId: messageId || null,
    gmailThreadId: threadId || null,
    fromName: sender.fromName,
    fromEmail: sender.fromEmail,
    subject: normalizeEmailHeaderText(result.subject) || '(no subject)',
    snippet: result.snippet || '',
    summary: result.summary || '',
    action: result.action || '',
    deadline: result.deadline || '',
    impact: result.impact || '',
    handling: result.handling || '',
    reason: result.reason || '',
    confidence,
    ephemeral: result.ephemeral ? 1 : 0,
    lowConfidenceKept: lowConfidenceKept ? 1 : 0,
    triageState,
    mailboxState,
    readState,
    archivedSeenAt: opts.archivedSeenAt || null,
    unsubscribeUrl: result.unsubscribeLink || result.unsubscribe_url || '',
    attachmentsJson: Array.isArray(result.attachments)
      ? JSON.stringify(normalizeAttachmentList(result.attachments))
      : null,
    handlingDecisionJson: handlingDecision ? safeJson(handlingDecision) : null,
    createdAt: timestamp,
    processedAt: timestamp,
    updatedAt: nowIso(),
  };
}

function rowToEmailItem(row) {
  if (!row) return null;
  const sender = splitEmailSender(
    row.from_email ? `${row.from_name || ''} <${row.from_email}>` : row.from_name,
  );
  return {
    id: row.id,
    account: row.account,
    messageId: row.gmail_message_id || '',
    threadId: row.gmail_thread_id || '',
    fromName: sender.fromName,
    fromEmail: sender.fromEmail,
    from: sender.fromEmail ? `${sender.fromName} <${sender.fromEmail}>` : sender.fromName,
    subject: normalizeEmailHeaderText(row.subject) || '(no subject)',
    snippet: row.snippet || '',
    summary: row.summary || '',
    action: row.action || '',
    deadline: row.deadline || '',
    impact: row.impact || '',
    handling: row.handling || '',
    reason: row.reason || '',
    confidence: row.confidence,
    ephemeral: Boolean(row.ephemeral),
    lowConfidenceKept: Boolean(row.low_confidence_kept),
    triageState: row.triage_state,
    mailboxState: row.mailbox_state,
    readState: row.read_state || 'unknown',
    archivedSeenAt: row.archived_seen_at || null,
    isRead: row.read_state === 'read' ? true : row.read_state === 'unread' ? false : null,
    archive: row.mailbox_state === 'archived' || row.triage_state === 'auto_archived' || row.triage_state === 'manual_archived',
    unsubscribeLink: row.unsubscribe_url || '',
    attachments: normalizeAttachmentList(parseJson(row.attachments_json, [])),
    handlingDecision: normalizeHandlingDecision(parseJson(row.handling_decision_json, null)),
    handlingUndoDecisionId: row.handling_undo_decision_id || '',
    handlingUndoStatus: row.handling_undo_status || '',
    handlingUndoUpdatedAt: row.handling_undo_updated_at || '',
    createdAt: row.created_at,
    processedAt: row.processed_at,
    updatedAt: row.updated_at,
    trackedThreadMessageCount: Math.max(1, Number(row.tracked_thread_message_count) || 1),
    unreadThreadMessageCount: Math.max(
      0,
      row.unread_thread_message_count == null
        ? (row.read_state === 'unread' ? 1 : 0)
        : Number(row.unread_thread_message_count) || 0,
    ),
  };
}

export function upsertEmailItem(item) {
  const database = getDb();
  database.prepare(`
    INSERT INTO email_items (
      id, account, gmail_message_id, gmail_thread_id, from_name, from_email, subject, snippet,
      summary, action, deadline, impact, handling, reason, confidence, ephemeral, low_confidence_kept,
      triage_state, mailbox_state, read_state, archived_seen_at, unsubscribe_url, attachments_json, handling_decision_json,
      created_at, processed_at, updated_at
    )
    VALUES (
      @id, @account, @gmailMessageId, @gmailThreadId, @fromName, @fromEmail, @subject, @snippet,
      @summary, @action, @deadline, @impact, @handling, @reason, @confidence, @ephemeral, @lowConfidenceKept,
      @triageState, @mailboxState, @readState, @archivedSeenAt, @unsubscribeUrl, @attachmentsJson, @handlingDecisionJson,
      @createdAt, @processedAt, @updatedAt
    )
    ON CONFLICT(id) DO UPDATE SET
      gmail_message_id = COALESCE(excluded.gmail_message_id, email_items.gmail_message_id),
      gmail_thread_id = COALESCE(excluded.gmail_thread_id, email_items.gmail_thread_id),
      from_name = excluded.from_name,
      from_email = excluded.from_email,
      subject = excluded.subject,
      snippet = excluded.snippet,
      summary = excluded.summary,
      action = excluded.action,
      deadline = excluded.deadline,
      impact = excluded.impact,
      handling = excluded.handling,
      reason = excluded.reason,
      confidence = excluded.confidence,
      ephemeral = excluded.ephemeral,
      low_confidence_kept = excluded.low_confidence_kept,
      triage_state = excluded.triage_state,
      archived_seen_at = CASE
        WHEN email_items.mailbox_state != 'archived' AND excluded.mailbox_state = 'archived'
          THEN excluded.archived_seen_at
        ELSE COALESCE(email_items.archived_seen_at, excluded.archived_seen_at)
      END,
      mailbox_state = excluded.mailbox_state,
      read_state = excluded.read_state,
      unsubscribe_url = excluded.unsubscribe_url,
      attachments_json = COALESCE(excluded.attachments_json, email_items.attachments_json),
      handling_decision_json = COALESCE(excluded.handling_decision_json, email_items.handling_decision_json),
      processed_at = COALESCE(excluded.processed_at, email_items.processed_at),
      updated_at = excluded.updated_at
  `).run(item);
  return getEmailItem(item.id);
}

export function upsertEmailItemFromResult(result, opts = {}) {
  return upsertEmailItem(resultToEmailItem(result, opts));
}

export function getEmailItem(id) {
  return rowToEmailItem(getDb().prepare('SELECT * FROM email_items WHERE id = ?').get(id));
}

function gmailMessageTimestamp(internalDate, date) {
  const milliseconds = Number(internalDate);
  const internal = new Date(milliseconds);
  if (Number.isFinite(milliseconds) && milliseconds > 0 && Number.isFinite(internal.getTime())) {
    return internal.toISOString();
  }
  const parsed = Date.parse(String(date || ''));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date(0).toISOString();
}

function boundedMetadata(value, maxLength) {
  return String(value || '').replace(/\0/g, '').slice(0, maxLength);
}

function rowToGmailMessageMetadata(row) {
  if (!row) return null;
  return {
    account: row.account,
    messageId: row.gmail_message_id,
    threadId: row.gmail_thread_id,
    labelIds: parseJson(row.label_ids_json, []),
    direction: row.direction,
    from: row.from_header || '',
    to: row.to_header || '',
    cc: row.cc_header || '',
    bcc: row.bcc_header || '',
    subject: row.subject || '',
    snippet: row.snippet || '',
    internalDate: row.internal_date || '',
    date: row.date_header || '',
    timestamp: row.timestamp,
    updatedAt: row.updated_at,
  };
}

/**
 * Persist only mailbox-list metadata. Complete Gmail bodies and attachment
 * bytes deliberately remain provider-owned and are fetched on demand.
 */
export function upsertGmailMessageMetadata(account, message) {
  const normalizedAccount = boundedMetadata(account, 320).trim().toLowerCase();
  const messageId = boundedMetadata(message?.messageId || message?.id, 256).trim();
  const threadId = boundedMetadata(message?.threadId || messageId, 256).trim();
  if (!normalizedAccount || !messageId || !threadId) {
    throw new TypeError('Gmail metadata requires account, messageId, and threadId');
  }
  const labelIds = Array.from(new Set(
    (Array.isArray(message?.labelIds) ? message.labelIds : [])
      .slice(0, 100)
      .map(label => boundedMetadata(label, 200).trim())
      .filter(Boolean),
  ));
  const direction = labelIds.includes('SENT') && !labelIds.includes('DRAFT')
    ? 'sent'
    : 'received';
  const internalDate = boundedMetadata(message?.internalDate, 64).trim();
  const date = boundedMetadata(message?.date, 200).trim();
  const record = {
    account: normalizedAccount,
    messageId,
    threadId,
    labelIdsJson: JSON.stringify(labelIds),
    direction,
    from: boundedMetadata(message?.from, 2_000),
    to: boundedMetadata(message?.to, 4_000),
    cc: boundedMetadata(message?.cc, 4_000),
    bcc: boundedMetadata(message?.bcc, 4_000),
    subject: boundedMetadata(message?.subject, 2_000),
    snippet: boundedMetadata(message?.snippet, 10_000),
    internalDate,
    date,
    timestamp: gmailMessageTimestamp(internalDate, date),
    updatedAt: nowIso(),
  };
  getDb().prepare(`
    INSERT INTO gmail_message_index (
      account, gmail_message_id, gmail_thread_id, label_ids_json, direction,
      from_header, to_header, cc_header, bcc_header, subject, snippet,
      internal_date, date_header, timestamp, updated_at
    ) VALUES (
      @account, @messageId, @threadId, @labelIdsJson, @direction,
      @from, @to, @cc, @bcc, @subject, @snippet,
      @internalDate, @date, @timestamp, @updatedAt
    )
    ON CONFLICT(account, gmail_message_id) DO UPDATE SET
      gmail_thread_id = excluded.gmail_thread_id,
      label_ids_json = excluded.label_ids_json,
      direction = excluded.direction,
      from_header = CASE WHEN excluded.from_header = '' THEN gmail_message_index.from_header ELSE excluded.from_header END,
      to_header = CASE WHEN excluded.to_header = '' THEN gmail_message_index.to_header ELSE excluded.to_header END,
      cc_header = CASE WHEN excluded.cc_header = '' THEN gmail_message_index.cc_header ELSE excluded.cc_header END,
      bcc_header = CASE WHEN excluded.bcc_header = '' THEN gmail_message_index.bcc_header ELSE excluded.bcc_header END,
      subject = CASE WHEN excluded.subject = '' THEN gmail_message_index.subject ELSE excluded.subject END,
      snippet = CASE WHEN excluded.snippet = '' THEN gmail_message_index.snippet ELSE excluded.snippet END,
      internal_date = CASE WHEN excluded.internal_date = '' THEN gmail_message_index.internal_date ELSE excluded.internal_date END,
      date_header = CASE WHEN excluded.date_header = '' THEN gmail_message_index.date_header ELSE excluded.date_header END,
      timestamp = CASE
        WHEN excluded.internal_date = '' AND excluded.date_header = '' THEN gmail_message_index.timestamp
        ELSE excluded.timestamp
      END,
      updated_at = excluded.updated_at
  `).run(record);
  return getGmailMessageMetadata(normalizedAccount, messageId);
}

export function getGmailMessageMetadata(account, messageId) {
  return rowToGmailMessageMetadata(getDb().prepare(`
    SELECT * FROM gmail_message_index
    WHERE account = ? AND gmail_message_id = ?
  `).get(String(account || '').trim().toLowerCase(), String(messageId || '')));
}

export function deleteGmailMessageMetadata(account, messageId) {
  return getDb().prepare(`
    DELETE FROM gmail_message_index
    WHERE account = ? AND gmail_message_id = ?
  `).run(String(account || '').trim().toLowerCase(), String(messageId || '')).changes === 1;
}

export function listCorrespondentMessages({ accounts = [], limit = 10000 } = {}) {
  const params = { limit: Math.max(1, Math.min(10000, Number(limit) || 10000)) };
  const scope = accountScopeSql(accounts, params);
  return getDb().prepare(`
    SELECT * FROM (
      SELECT account, gmail_message_id AS messageId, from_header AS fromHeader,
        to_header AS toHeader, cc_header AS ccHeader, bcc_header AS bccHeader,
        '' AS fromName, '' AS fromEmail, direction, timestamp
      FROM gmail_message_index
      WHERE ${scope}
        AND label_ids_json NOT LIKE '%"TRASH"%'
        AND label_ids_json NOT LIKE '%"SPAM"%'
        AND label_ids_json NOT LIKE '%"DRAFT"%'
      UNION ALL
      SELECT account, gmail_message_id AS messageId, '' AS fromHeader,
        '' AS toHeader, '' AS ccHeader, '' AS bccHeader,
        from_name AS fromName, from_email AS fromEmail, 'received' AS direction,
        processed_at AS timestamp
      FROM email_items
      WHERE ${scope}
    )
    ORDER BY timestamp DESC, account, messageId
    LIMIT @limit
  `).all(params);
}

export function listSentThreadRepresentatives({ accounts = [], limit = 50 } = {}) {
  const normalizedAccounts = Array.from(new Set(accounts
    .map(account => String(account || '').trim().toLowerCase())
    .filter(Boolean)));
  if (!normalizedAccounts.length) return [];
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const placeholders = normalizedAccounts.map(() => '?').join(', ');
  const rows = getDb().prepare(`
    WITH sent_rows AS (
      SELECT *,
        ROW_NUMBER() OVER (
          PARTITION BY account, gmail_thread_id
          ORDER BY timestamp DESC, gmail_message_id DESC
        ) AS representative_rank,
        COUNT(*) OVER (PARTITION BY account, gmail_thread_id) AS sent_message_count
      FROM gmail_message_index
      WHERE direction = 'sent' AND account IN (${placeholders})
    )
    SELECT sent_rows.*,
      (
        SELECT COUNT(*) FROM gmail_message_index AS indexed_row
        WHERE indexed_row.account = sent_rows.account
          AND indexed_row.gmail_thread_id = sent_rows.gmail_thread_id
      ) AS indexed_thread_message_count
    FROM sent_rows
    WHERE sent_rows.representative_rank = 1
    ORDER BY sent_rows.timestamp DESC, sent_rows.account ASC,
      sent_rows.gmail_thread_id ASC, sent_rows.gmail_message_id DESC
    LIMIT ?
  `).all(...normalizedAccounts, safeLimit);
  return rows.map(row => ({
    ...rowToGmailMessageMetadata(row),
    indexedSentMessageCount: Number(row.sent_message_count) || 1,
    indexedThreadMessageCount: Number(row.indexed_thread_message_count) || 1,
    messageCountsComplete: false,
  }));
}

export function updateEmailItemAttachments(id, attachments) {
  const normalized = normalizeAttachmentList(attachments);
  const result = getDb().prepare(`
    UPDATE email_items
    SET attachments_json = ?, updated_at = ?
    WHERE id = ?
  `).run(JSON.stringify(normalized), nowIso(), id);
  return result.changes === 1 ? getEmailItem(id) : null;
}

export function setEmailItemUnsubscribeLinkIfMissing(id, unsubscribeLink) {
  const normalized = String(unsubscribeLink || '').trim();
  if (!normalized) return getEmailItem(id);
  getDb().prepare(`
    UPDATE email_items
    SET unsubscribe_url = ?, updated_at = ?
    WHERE id = ? AND COALESCE(TRIM(unsubscribe_url), '') = ''
  `).run(normalized, nowIso(), id);
  return getEmailItem(id);
}

export function findEmailItemByGmail({ account, messageId, threadId }) {
  const database = getDb();
  const row = messageId
    ? database.prepare('SELECT * FROM email_items WHERE account = ? AND gmail_message_id = ?').get(account, messageId)
    : database.prepare('SELECT * FROM email_items WHERE account = ? AND gmail_thread_id = ? ORDER BY processed_at DESC LIMIT 1').get(account, threadId);
  return rowToEmailItem(row);
}

export function updateEmailItemState(id, opts = {}) {
  const existing = getEmailItem(id);
  if (!existing) return null;
  const { triageState, mailboxState, readState, reason } = opts;
  const normalizedReadState = ['read', 'unread', 'unknown'].includes(readState)
    ? readState
    : existing.readState;
  const archivedSeenAt = Object.hasOwn(opts, 'archivedSeenAt')
    ? (opts.archivedSeenAt || null)
    : existing.archivedSeenAt;
  const updates = {
    id,
    triageState: triageState || existing.triageState,
    mailboxState: mailboxState || existing.mailboxState,
    readState: normalizedReadState,
    archivedSeenAt,
    reason: reason || existing.reason,
    updatedAt: nowIso(),
  };
  getDb().prepare(`
    UPDATE email_items
    SET triage_state = @triageState, mailbox_state = @mailboxState, read_state = @readState,
        archived_seen_at = @archivedSeenAt, reason = @reason, updated_at = @updatedAt
    WHERE id = @id
  `).run(updates);
  return getEmailItem(id);
}

export function updateEmailThreadState(id, opts = {}) {
  const existing = getEmailItem(id);
  if (!existing) return null;
  const { triageState, mailboxState, readState, reason } = opts;

  const assignments = ['updated_at = @updatedAt'];
  const params = { updatedAt: nowIso() };
  if (triageState) {
    assignments.push('triage_state = @triageState');
    params.triageState = triageState;
  }
  if (mailboxState) {
    assignments.push('mailbox_state = @mailboxState');
    params.mailboxState = mailboxState;
  }
  if (['read', 'unread', 'unknown'].includes(readState)) {
    assignments.push('read_state = @readState');
    params.readState = readState;
  }
  if (Object.hasOwn(opts, 'archivedSeenAt')) {
    assignments.push('archived_seen_at = @archivedSeenAt');
    params.archivedSeenAt = opts.archivedSeenAt || null;
  }
  if (reason) {
    assignments.push('reason = @reason');
    params.reason = reason;
  }

  const threadWhere = existing.threadId
    ? 'account = @account AND gmail_thread_id = @threadId'
    : 'id = @id';
  if (existing.threadId) {
    params.account = existing.account;
    params.threadId = existing.threadId;
  } else {
    params.id = id;
  }
  getDb().prepare(`
    UPDATE email_items
    SET ${assignments.join(', ')}
    WHERE ${threadWhere}
  `).run(params);
  return getEmailItem(id);
}

export function markArchivedEmailItemsSeen(emailIds, timestamp = nowIso()) {
  const ids = [...new Set((Array.isArray(emailIds) ? emailIds : [])
    .map(id => String(id || '').trim())
    .filter(Boolean))];
  if (!ids.length) return { updated: 0, archivedUnseenCount: getMailboxCounts().archivedUnseen };

  const updated = runImmediateTransaction(() => {
    const statement = getDb().prepare(`
      UPDATE email_items
      SET archived_seen_at = COALESCE(archived_seen_at, ?), updated_at = ?
      WHERE id = ? AND mailbox_state = 'archived' AND archived_seen_at IS NULL
    `);
    let changes = 0;
    for (const id of ids) changes += statement.run(timestamp, timestamp, id).changes;
    return changes;
  });
  return { updated, archivedUnseenCount: getMailboxCounts().archivedUnseen };
}

export function claimHandlingUndo(emailItemId, decisionId, claimToken, {
  now = new Date(),
  leaseMs = HANDLING_UNDO_LEASE_MS,
} = {}) {
  const database = getDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    const item = rowToEmailItem(database.prepare('SELECT * FROM email_items WHERE id = ?').get(emailItemId));
    if (!item || handlingDecisionKey(item) !== decisionId) {
      database.exec('ROLLBACK');
      return { claimed: false, reason: 'not_undoable', item };
    }
    const timestamp = now.toISOString();
    const desiredAction = handlingUndoDesiredAction(item);
    const sameDecision = item.handlingUndoDecisionId === decisionId;
    const claimedAt = Date.parse(item.handlingUndoUpdatedAt || '');
    const freshExecutingClaim = sameDecision
      && item.handlingUndoStatus === 'executing'
      && Number.isFinite(claimedAt)
      && now.getTime() - claimedAt < leaseMs;
    if (sameDecision && item.handlingUndoStatus === 'completed') {
      database.exec('ROLLBACK');
      return { claimed: false, reason: 'already_completed', item };
    }
    if (freshExecutingClaim) {
      database.exec('ROLLBACK');
      return { claimed: false, reason: 'already_claimed', item };
    }
    if (
      sameDecision
      && item.handlingUndoStatus === 'executing'
      && handlingUndoTargetReached(item, desiredAction)
    ) {
      database.prepare(`
        UPDATE email_items
        SET handling_undo_status = 'completed', handling_undo_claim_token = NULL,
            handling_undo_updated_at = @timestamp, updated_at = @timestamp
        WHERE id = @emailItemId
          AND handling_undo_decision_id = @decisionId
          AND handling_undo_status = 'executing'
      `).run({ emailItemId, decisionId, timestamp });
      database.exec('COMMIT');
      return { claimed: false, completed: true, reason: 'already_completed', item: getEmailItem(emailItemId) };
    }
    const action = handlingUndoAction(item, { nowMs: now.getTime(), leaseMs });
    if (!action) {
      database.exec('ROLLBACK');
      return { claimed: false, reason: 'not_undoable', item };
    }
    const result = database.prepare(`
      UPDATE email_items
      SET handling_undo_decision_id = @decisionId,
          handling_undo_status = 'executing',
          handling_undo_claim_token = @claimToken,
          handling_undo_updated_at = @timestamp,
          updated_at = @timestamp
      WHERE id = @emailItemId
        AND (
          handling_undo_decision_id IS NULL
          OR handling_undo_decision_id != @decisionId
          OR handling_undo_status != 'executing'
          OR handling_undo_updated_at IS NULL
          OR handling_undo_updated_at = ''
          OR handling_undo_updated_at = @previousUpdatedAt
        )
    `).run({
      emailItemId,
      decisionId,
      claimToken,
      timestamp,
      previousUpdatedAt: item.handlingUndoUpdatedAt,
    });
    if (result.changes !== 1) {
      database.exec('ROLLBACK');
      return { claimed: false, reason: 'already_claimed', item: getEmailItem(emailItemId) };
    }
    database.exec('COMMIT');
    return { claimed: true, action, item: getEmailItem(emailItemId) };
  } catch (err) {
    try { database.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    throw err;
  }
}

export function finishHandlingUndo(emailItemId, decisionId, claimToken, { completed }) {
  const timestamp = nowIso();
  if (completed) {
    getDb().prepare(`
      UPDATE email_items
      SET handling_undo_status = 'completed', handling_undo_claim_token = NULL,
          handling_undo_updated_at = @timestamp, updated_at = @timestamp
      WHERE id = @emailItemId
        AND handling_undo_decision_id = @decisionId
        AND handling_undo_claim_token = @claimToken
        AND handling_undo_status = 'executing'
    `).run({ emailItemId, decisionId, claimToken, timestamp });
  } else {
    getDb().prepare(`
      UPDATE email_items
      SET handling_undo_decision_id = NULL, handling_undo_status = NULL,
          handling_undo_claim_token = NULL, handling_undo_updated_at = @timestamp,
          updated_at = @timestamp
      WHERE id = @emailItemId
        AND handling_undo_decision_id = @decisionId
        AND handling_undo_claim_token = @claimToken
        AND handling_undo_status = 'executing'
    `).run({ emailItemId, decisionId, claimToken, timestamp });
  }
  return getEmailItem(emailItemId);
}

// Optional scopes keep operational/API views limited to configured mailboxes
// without deleting historical rows or coupling the store to runtime config.
function accountScopeSql(accounts, params, column = 'account') {
  if (accounts === undefined) return '';
  const unique = [...new Set(accounts)];
  if (!unique.length) return '0';
  const placeholders = unique.map((account, index) => {
    const key = `scopedAccount${index}`;
    params[key] = account;
    return `@${key}`;
  });
  return `${column} IN (${placeholders.join(', ')})`;
}

export function listEmailItems({ state = 'all', account = '', accounts, cursor = '', limit = 50 } = {}) {
  const boundedLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const sourceFilters = [];
  const pageFilters = ['thread_rank = 1'];
  const params = {};
  const scope = accountScopeSql(accounts, params);
  if (scope) sourceFilters.push(scope);

  if (account) {
    sourceFilters.push('account = @account');
    params.account = account;
  }
  if (state === 'inbox') pageFilters.push("mailbox_state = 'inbox'");
  else if (state === 'archived') pageFilters.push("mailbox_state = 'archived'");
  if (cursor) {
    pageFilters.push('processed_at < @cursor');
    params.cursor = cursor;
  }

  const sourceWhere = sourceFilters.length ? `WHERE ${sourceFilters.join(' AND ')}` : '';
  const pageWhere = `WHERE ${pageFilters.join(' AND ')}`;
  const rows = getDb().prepare(`
    WITH ranked_threads AS (
      SELECT id, processed_at, mailbox_state,
        COUNT(*) OVER (
          PARTITION BY account,
            CASE
              WHEN gmail_thread_id IS NULL OR gmail_thread_id = '' THEN 'message:' || id
              ELSE 'thread:' || gmail_thread_id
            END
        ) AS tracked_thread_message_count,
        SUM(CASE WHEN mailbox_state = 'inbox' AND read_state = 'unread' THEN 1 ELSE 0 END) OVER (
          PARTITION BY account,
            CASE
              WHEN gmail_thread_id IS NULL OR gmail_thread_id = '' THEN 'message:' || id
              ELSE 'thread:' || gmail_thread_id
            END
        ) AS unread_thread_message_count,
        ROW_NUMBER() OVER (
          PARTITION BY account,
            CASE
              WHEN gmail_thread_id IS NULL OR gmail_thread_id = '' THEN 'message:' || id
              ELSE 'thread:' || gmail_thread_id
            END
          ORDER BY processed_at DESC, id DESC
        ) AS thread_rank
      FROM email_items
      ${sourceWhere}
    ), page AS (
      SELECT * FROM ranked_threads
      ${pageWhere}
      ORDER BY processed_at DESC, id DESC
      LIMIT @limit
    )
    SELECT e.*, p.tracked_thread_message_count, p.unread_thread_message_count
    FROM page p JOIN email_items e ON e.id = p.id
    ORDER BY p.processed_at DESC, p.id DESC
  `).all({ ...params, limit: boundedLimit + 1 });

  const hasMore = rows.length > boundedLimit;
  const pageRows = hasMore ? rows.slice(0, boundedLimit) : rows;
  const items = pageRows.map(rowToEmailItem);
  return {
    items,
    nextCursor: hasMore ? items.at(-1)?.processedAt || null : null,
  };
}

export function listRecentTrackedEmailItems({ account = '', accounts, days = 7, limit = 100 } = {}) {
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  const params = { cutoff, limit };
  const accountSql = account ? 'AND account = @account' : '';
  const scope = accountScopeSql(accounts, params);
  if (account) params.account = account;
  return getDb().prepare(`
    SELECT * FROM email_items
    WHERE (processed_at >= @cutoff OR mailbox_state = 'inbox')
      AND gmail_message_id IS NOT NULL
      AND gmail_message_id != ''
      ${accountSql}
      ${scope ? `AND ${scope}` : ''}
    -- Inbox rows must be reconciled regardless of age so archiving directly in
    -- Gmail cannot leave a stale actionable card in Winnow. Recent archived
    -- rows still fill the remaining batch for restore/read-state detection.
    ORDER BY CASE WHEN mailbox_state = 'inbox' THEN 0 ELSE 1 END, processed_at DESC
    LIMIT @limit
  `).all(params).map(rowToEmailItem);
}

export function listTrackedInboxEmailItems({ account = '', limit = 500 } = {}) {
  const boundedLimit = Math.min(Math.max(Number(limit) || 500, 1), 1000);
  const params = { limit: boundedLimit };
  const accountSql = account ? 'AND account = @account' : '';
  if (account) params.account = account;
  return getDb().prepare(`
    SELECT * FROM email_items
    WHERE mailbox_state = 'inbox'
      AND gmail_message_id IS NOT NULL
      AND gmail_message_id != ''
      ${accountSql}
    ORDER BY processed_at DESC
    LIMIT @limit
  `).all(params).map(rowToEmailItem);
}

function compactRuleApplication(item) {
  return {
    emailItemId: item.id,
    account: item.account,
    messageId: item.messageId,
    threadId: item.threadId,
    from: item.from,
    subject: item.subject,
    date: item.handlingDecision?.handledAt || item.processedAt,
    snippet: item.snippet,
  };
}

export function getRuleActivity(account, ruleId, {
  now = new Date(),
  effect = '',
  revision = '',
} = {}) {
  if (!account || !ruleId) {
    return { appliedCount30Days: 0, lastAppliedAt: null, recent: [] };
  }
  const database = getDb();
  const cutoff = new Date(now.getTime() - 30 * 86400000).toISOString();
  const currentRevisionSql = effect && revision ? `
      AND json_extract(handling_decision_json, '$.appliedRule.effect') = @effect
      AND json_extract(handling_decision_json, '$.appliedRule.revision') = @revision
  ` : '';
  const activityParams = {
    account, ruleId,
    ...(effect && revision ? { effect, revision } : {}),
  };
  const summary = database.prepare(`
    SELECT
      COUNT(CASE
        WHEN json_extract(handling_decision_json, '$.handledAt') >= @cutoff THEN 1
      END) AS applied_count_30_days,
      MAX(json_extract(handling_decision_json, '$.handledAt')) AS last_applied_at
    FROM email_items
    WHERE account = @account
      AND handling_decision_json IS NOT NULL
      AND json_extract(handling_decision_json, '$.appliedRule.id') = @ruleId
      ${currentRevisionSql}
  `).get({ ...activityParams, cutoff });
  const recent = database.prepare(`
    SELECT * FROM email_items
    WHERE account = @account
      AND handling_decision_json IS NOT NULL
      AND json_extract(handling_decision_json, '$.appliedRule.id') = @ruleId
      ${currentRevisionSql}
    ORDER BY json_extract(handling_decision_json, '$.handledAt') DESC, id DESC
    LIMIT 3
  `).all(activityParams).map(rowToEmailItem);
  return {
    appliedCount30Days: Number(summary.applied_count_30_days) || 0,
    lastAppliedAt: summary.last_applied_at || null,
    recent: recent.map(compactRuleApplication),
  };
}

function rowToEvent(row) {
  if (!row) return null;
  return {
    id: row.event_id,
    eventType: row.event_type,
    source: row.event_source,
    account: row.event_account || '',
    emailItemId: row.event_email_item_id || '',
    messageId: row.event_gmail_message_id || '',
    threadId: row.event_gmail_thread_id || '',
    timestamp: row.event_timestamp,
    reason: row.event_reason || '',
    metadata: parseJson(row.event_metadata_json),
    email: row.item_id ? rowToEmailItem({
      id: row.item_id,
      account: row.item_account,
      gmail_message_id: row.item_gmail_message_id,
      gmail_thread_id: row.item_gmail_thread_id,
      from_name: row.item_from_name,
      from_email: row.item_from_email,
      subject: row.item_subject,
      snippet: row.item_snippet,
      summary: row.item_summary,
      action: row.item_action,
      deadline: row.item_deadline,
      impact: row.item_impact,
      handling: row.item_handling,
      reason: row.item_reason,
      confidence: row.item_confidence,
      ephemeral: row.item_ephemeral,
      low_confidence_kept: row.item_low_confidence_kept,
      triage_state: row.item_triage_state,
      mailbox_state: row.item_mailbox_state,
      read_state: row.item_read_state,
      unsubscribe_url: row.item_unsubscribe_url,
      handling_decision_json: row.item_handling_decision_json,
      created_at: row.item_created_at,
      processed_at: row.item_processed_at,
      updated_at: row.item_updated_at,
    }) : null,
  };
}

export function appendEvent({
  eventType,
  source = 'system',
  account = '',
  emailItemId = '',
  messageId = '',
  threadId = '',
  reason = '',
  metadata = {},
  timestamp = nowIso(),
}) {
  const result = getDb().prepare(`
    INSERT INTO events (
      event_type, source, account, email_item_id, gmail_message_id, gmail_thread_id, timestamp, reason, metadata_json
    )
    VALUES (@eventType, @source, @account, @emailItemId, @messageId, @threadId, @timestamp, @reason, @metadataJson)
  `).run({
    eventType,
    source,
    account,
    emailItemId: emailItemId || null,
    messageId: messageId || null,
    threadId: threadId || null,
    timestamp,
    reason,
    metadataJson: safeJson(metadata),
  });
  const event = getEvent(Number(result.lastInsertRowid));
  storeEvents.emit('event', event);
  return event;
}

export function appendEmailEvent(eventType, item, opts = {}) {
  return appendEvent({
    eventType,
    source: opts.source || 'scan',
    account: opts.account || item?.account || '',
    emailItemId: opts.emailItemId || item?.id || '',
    messageId: opts.messageId || item?.messageId || '',
    threadId: opts.threadId || item?.threadId || '',
    reason: opts.reason || item?.reason || '',
    metadata: opts.metadata || {},
    timestamp: opts.timestamp,
  });
}

export function getEvent(id) {
  const row = getDb().prepare(`
    SELECT ${EVENT_JOIN_SELECT}
    FROM events e
    LEFT JOIN email_items i ON i.id = e.email_item_id
    WHERE e.id = ?
  `).get(id);
  return rowToEvent(row);
}

export function listEvents({ since = 0, accounts, limit = 100 } = {}) {
  const boundedLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const params = { since: Number(since) || 0, limit: boundedLimit };
  const scope = accountScopeSql(accounts, params, 'e.account');
  return getDb().prepare(`
    SELECT ${EVENT_JOIN_SELECT}
    FROM events e
    LEFT JOIN email_items i ON i.id = e.email_item_id
    WHERE e.id > @since
      ${scope ? `AND ${scope}` : ''}
    ORDER BY e.id ASC
    LIMIT @limit
  `).all(params).map(rowToEvent);
}

export function getLatestEventsByAccount({ accounts = [], eventTypes = [] } = {}) {
  const result = {};
  const typeClause = eventTypes.length
    ? `AND e.event_type IN (${eventTypes.map(() => '?').join(', ')})`
    : '';
  const sql = `
    SELECT ${EVENT_JOIN_SELECT}
    FROM events e
    LEFT JOIN email_items i ON i.id = e.email_item_id
    WHERE e.account = ?
      ${typeClause}
    ORDER BY e.id DESC
    LIMIT 1
  `;
  const stmt = getDb().prepare(sql);

  for (const account of accounts) {
    const row = stmt.get(account, ...eventTypes);
    result[account] = rowToEvent(row);
  }

  return result;
}

export function recordDelivery({
  emailItemId,
  sink,
  channelId = '',
  messageTs = '',
  deliveryState = 'sent',
  metadata = {},
}) {
  const timestamp = nowIso();
  const params = {
    emailItemId,
    sink,
    channelId,
    messageTs,
    deliveryState,
    timestamp,
    metadataJson: safeJson(metadata),
  };

  if (sink === 'slack') {
    getDb().prepare(`
      INSERT INTO delivery_records (
        email_item_id, sink, channel_id, message_ts, delivery_state, created_at, updated_at, metadata_json
      )
      VALUES (@emailItemId, @sink, @channelId, @messageTs, @deliveryState, @timestamp, @timestamp, @metadataJson)
      ON CONFLICT(email_item_id, sink) WHERE sink = 'slack' DO UPDATE SET
        channel_id = excluded.channel_id,
        message_ts = excluded.message_ts,
        delivery_state = excluded.delivery_state,
        updated_at = excluded.updated_at,
        metadata_json = excluded.metadata_json
    `).run(params);
    return listDeliveryRecords(emailItemId, sink)[0];
  }

  const result = getDb().prepare(`
    INSERT INTO delivery_records (
      email_item_id, sink, channel_id, message_ts, delivery_state, created_at, updated_at, metadata_json
    )
    VALUES (@emailItemId, @sink, @channelId, @messageTs, @deliveryState, @timestamp, @timestamp, @metadataJson)
  `).run(params);
  return { id: Number(result.lastInsertRowid), emailItemId, sink, channelId, messageTs, deliveryState };
}

export function listDeliveryRecords(emailItemId, sink = '') {
  const sql = sink
    ? 'SELECT * FROM delivery_records WHERE email_item_id = ? AND sink = ? ORDER BY id DESC'
    : 'SELECT * FROM delivery_records WHERE email_item_id = ? ORDER BY id DESC';
  const rows = sink ? getDb().prepare(sql).all(emailItemId, sink) : getDb().prepare(sql).all(emailItemId);
  return rows.map(row => ({
    id: row.id,
    emailItemId: row.email_item_id,
    sink: row.sink,
    channelId: row.channel_id || '',
    messageTs: row.message_ts || '',
    deliveryState: row.delivery_state,
    metadata: parseJson(row.metadata_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

export function registerPushDevice({
  deviceToken,
  platform = 'ios',
  installationId = '',
  environment = 'production',
  bundleId = '',
  appVersion = '',
}) {
  const stableKey = installationId || deviceToken;
  const id = Buffer.from(`${platform}\0${stableKey}`).toString('base64url');
  const timestamp = nowIso();
  getDb().prepare('DELETE FROM push_devices WHERE device_token = ? AND id != ?').run(deviceToken, id);
  getDb().prepare(`
    INSERT INTO push_devices (
      id, device_token, platform, installation_id, environment, bundle_id,
      app_version, enabled, last_error, created_at, updated_at
    )
    VALUES (
      @id, @deviceToken, @platform, @installationId, @environment, @bundleId,
      @appVersion, 1, NULL, @timestamp, @timestamp
    )
    ON CONFLICT(id) DO UPDATE SET
      device_token = excluded.device_token,
      platform = excluded.platform,
      installation_id = excluded.installation_id,
      environment = excluded.environment,
      bundle_id = excluded.bundle_id,
      app_version = excluded.app_version,
      enabled = 1,
      last_error = NULL,
      updated_at = excluded.updated_at
  `).run({ id, deviceToken, platform, installationId, environment, bundleId, appVersion, timestamp });
  return { id, platform, installationId, environment, bundleId, appVersion, enabled: true };
}

export function deletePushDevice(id) {
  const result = getDb().prepare('UPDATE push_devices SET enabled = 0, updated_at = ? WHERE id = ?').run(nowIso(), id);
  return result.changes > 0;
}

export function disablePushDevice(id, error = '') {
  const result = getDb().prepare(`
    UPDATE push_devices SET enabled = 0, last_error = ?, updated_at = ? WHERE id = ?
  `).run(error, nowIso(), id);
  return result.changes > 0;
}

export function recordPushDelivery(id, result) {
  const success = Boolean(result?.ok);
  getDb().prepare(`
    UPDATE push_devices SET
      last_error = @lastError,
      last_success_at = CASE WHEN @success = 1 THEN @timestamp ELSE last_success_at END,
      updated_at = @timestamp
    WHERE id = @id
  `).run({
    id,
    success: success ? 1 : 0,
    lastError: success ? null : String(result?.reason || `APNs ${result?.status || 'error'}`),
    timestamp: nowIso(),
  });
}

export function listPushDevices() {
  return getDb().prepare('SELECT * FROM push_devices WHERE enabled = 1 ORDER BY updated_at DESC').all().map(row => ({
    id: row.id,
    deviceToken: row.device_token,
    platform: row.platform,
    installationId: row.installation_id || '',
    environment: row.environment || 'production',
    bundleId: row.bundle_id || '',
    appVersion: row.app_version || '',
    enabled: Boolean(row.enabled),
    lastError: row.last_error || '',
    lastSuccessAt: row.last_success_at || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

export function getMailboxCounts({ accounts } = {}) {
  const params = {};
  const scope = accountScopeSql(accounts, params);
  const rows = getDb().prepare(`
    WITH ranked_threads AS (
      SELECT mailbox_state, read_state, archived_seen_at,
        ROW_NUMBER() OVER (
          PARTITION BY account,
            CASE
              WHEN gmail_thread_id IS NULL OR gmail_thread_id = '' THEN 'message:' || id
              ELSE 'thread:' || gmail_thread_id
            END
          ORDER BY processed_at DESC, id DESC
        ) AS thread_rank
      FROM email_items
      ${scope ? `WHERE ${scope}` : ''}
    )
    SELECT
      SUM(CASE WHEN mailbox_state = 'inbox' AND read_state = 'unread' THEN 1 ELSE 0 END) AS inbox,
      SUM(CASE WHEN mailbox_state = 'archived' THEN 1 ELSE 0 END) AS archived,
      SUM(CASE WHEN mailbox_state = 'archived' AND archived_seen_at IS NULL THEN 1 ELSE 0 END) AS archived_unseen
    FROM ranked_threads
    WHERE thread_rank = 1
  `).get(params);
  return {
    inbox: Number(rows?.inbox) || 0,
    archived: Number(rows?.archived) || 0,
    archivedUnseen: Number(rows?.archived_unseen) || 0,
  };
}

export function setSyncState(key, value) {
  getDb().prepare(`
    INSERT INTO sync_state (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, JSON.stringify(value), nowIso());
}

export function getSyncState(key, fallback = null) {
  const row = getDb().prepare('SELECT value FROM sync_state WHERE key = ?').get(key);
  return row ? parseJson(row.value, fallback) : fallback;
}

function localDateString(dateLike, timeZone = LA_TIME_ZONE) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(dateLike));
  const get = (type) => parts.find(p => p.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function summaryItem(event) {
  const email = event.email || {};
  return {
    eventId: event.id,
    emailItemId: event.emailItemId || email.id || '',
    timestamp: event.timestamp,
    account: event.account,
    threadId: event.threadId || email.threadId || '',
    messageId: event.messageId || email.messageId || '',
    from: email.from || '',
    subject: email.subject || '',
    summary: email.summary || '',
    actionType: event.eventType,
    source: event.source,
    reason: event.reason || email.reason || '',
    confidence: email.confidence,
  };
}

function listActionSummaryEvents({ account = '', accounts, date = '', timeZone = LA_TIME_ZONE } = {}) {
  const params = {};
  const scope = accountScopeSql(accounts, params, 'e.account');
  return getDb().prepare(`
    SELECT ${EVENT_JOIN_SELECT}
    FROM events e
    LEFT JOIN email_items i ON i.id = e.email_item_id
    ${scope ? `WHERE ${scope}` : ''}
    ORDER BY e.id ASC
  `).all(params).map(rowToEvent).filter(event => {
    if (account && event.account !== account) return false;
    return !date || localDateString(event.timestamp, timeZone) === date;
  });
}

function summarizeActionEvents(events, { date, account, timeZone }) {
  const summary = {
    date,
    timeZone,
    account: account || 'all',
    counters: {
      processed: 0,
      kept: 0,
      autoArchived: 0,
      manualArchived: 0,
      restoredToInbox: 0,
      unsubscribedSucceeded: 0,
      unsubscribedFailed: 0,
      unsubscribedAttempted: 0,
      ephemeral: 0,
      lowConfidenceKept: 0,
    },
    lists: {
      actedOn: [],
      archived: [],
      kept: [],
      restored: [],
      unsubscribed: [],
    },
  };

  const seenActedOn = new Set();
  for (const event of events) {
    const item = summaryItem(event);
    if (!seenActedOn.has(event.id)) {
      summary.lists.actedOn.push(item);
      seenActedOn.add(event.id);
    }

    if (event.eventType === 'email.scanned') summary.counters.processed++;
    if (event.eventType === 'email.kept') {
      summary.counters.kept++;
      summary.lists.kept.push(item);
      if (event.email?.lowConfidenceKept) summary.counters.lowConfidenceKept++;
    }
    if (event.eventType === 'email.auto_archived') {
      summary.counters.autoArchived++;
      summary.lists.archived.push(item);
      if (event.email?.ephemeral) summary.counters.ephemeral++;
    }
    if (event.eventType === 'email.manual_archived') {
      summary.counters.manualArchived++;
      summary.lists.archived.push(item);
    }
    if (event.eventType === 'email.restored_to_inbox') {
      summary.counters.restoredToInbox++;
      summary.lists.restored.push(item);
    }
    if (event.eventType === 'email.unsubscribed') {
      summary.counters.unsubscribedSucceeded++;
      summary.lists.unsubscribed.push(item);
    }
    if (event.eventType === 'email.unsubscribe_failed') {
      summary.counters.unsubscribedFailed++;
      summary.lists.unsubscribed.push(item);
    }
    if (event.eventType === 'email.unsubscribe_attempted') {
      summary.counters.unsubscribedAttempted++;
      summary.lists.unsubscribed.push(item);
    }
  }

  return summary;
}

export function getDailyActionSummary({ date = localDateString(Date.now()), account = '', accounts, timeZone = LA_TIME_ZONE } = {}) {
  const events = listActionSummaryEvents({ account, accounts, date, timeZone });
  return summarizeActionEvents(events, { date, account, timeZone });
}

export function getLifetimeActionSummary({ account = '', accounts, timeZone = LA_TIME_ZONE, recentLimit = 25 } = {}) {
  const boundedRecentLimit = Math.min(Math.max(Number(recentLimit) || 25, 1), 100);
  const events = listActionSummaryEvents({ account, accounts, timeZone });
  const summary = summarizeActionEvents(events, { date: 'lifetime', account, timeZone });
  const recentActivityTypes = new Set([
    'email.kept',
    'email.auto_archived',
    'email.manual_archived',
    'email.restored_to_inbox',
    'email.unsubscribed',
    'email.unsubscribe_attempted',
    'email.unsubscribe_failed',
  ]);
  return {
    scope: 'lifetime',
    timeZone,
    account: account || 'all',
    counters: summary.counters,
    recentActivity: summary.lists.actedOn
      .filter(item => recentActivityTypes.has(item.actionType))
      .slice(-boundedRecentLimit)
      .reverse(),
  };
}

function rowToAssistantConversation(row) {
  if (!row) return null;
  return {
    id: row.id,
    scope: row.scope,
    account: row.account || null,
    emailItemId: row.email_item_id || null,
    title: row.title || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const MAX_ASSISTANT_ENVELOPE_BYTES = 8 * 1024 * 1024;

function sanitizeAssistantEvidence(evidence = []) {
  if (!Array.isArray(evidence)) return [];
  const clip = (value, max) => String(value || '').slice(0, max);
  return evidence.slice(0, 25).map(item => ({
    account: clip(item?.account, 320),
    messageId: clip(item?.messageId || item?.id, 300),
    threadId: clip(item?.threadId, 300),
    subject: clip(item?.subject, 500),
    from: clip(item?.from, 500),
    date: clip(item?.date, 100),
    snippet: clip(item?.snippet, 500),
  }));
}

function rowToAssistantProposal(row) {
  if (!row) return null;
  return {
    id: row.id,
    conversationId: row.conversation_id,
    runId: row.run_id,
    tool: row.tool,
    risk: row.risk,
    summary: row.summary,
    arguments: parseJson(row.arguments_json),
    confirmationDigest: row.confirmation_digest,
    status: row.status,
    expiresAt: row.expires_at,
    result: parseJson(row.result_json, null),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToAssistantMessage(row) {
  if (!row) return null;
  const message = {
    id: row.id,
    conversationId: row.conversation_id,
    ...(row.run_id ? { runId: row.run_id } : {}),
    role: row.role,
    text: row.text,
    createdAt: row.created_at,
  };
  const evidence = parseJson(row.evidence_json, []);
  if (evidence.length) message.evidence = evidence;
  const draft = parseJson(row.draft_json, null);
  if (draft) {
    message.draft = draft;
    const savedDraft = getDb().prepare("SELECT * FROM gmail_draft_operations WHERE kind = 'create' AND target_id = ? AND status = 'succeeded'")
      .get(`assistant:${row.id}`);
    if (savedDraft?.status === 'succeeded') {
      const result = parseJson(savedDraft.result_json, null);
      if (result?.draftId) message.savedDraft = { account: savedDraft.account, draftId: result.draftId };
    }
  }
  if (row.proposal_id) {
    message.proposal = row.proposal_tool ? rowToAssistantProposal({
      id: row.proposal_id,
      conversation_id: row.proposal_conversation_id,
      run_id: row.proposal_run_id,
      tool: row.proposal_tool,
      risk: row.proposal_risk,
      summary: row.proposal_summary,
      arguments_json: row.proposal_arguments_json,
      confirmation_digest: row.proposal_confirmation_digest,
      status: row.proposal_status,
      expires_at: row.proposal_expires_at,
      result_json: row.proposal_result_json,
      created_at: row.proposal_created_at,
      updated_at: row.proposal_updated_at,
    }) : { id: row.proposal_id };
  }
  return message;
}

const ASSISTANT_MESSAGE_SELECT = `
  m.*,
  p.conversation_id AS proposal_conversation_id,
  p.run_id AS proposal_run_id,
  p.tool AS proposal_tool,
  p.risk AS proposal_risk,
  p.summary AS proposal_summary,
  p.arguments_json AS proposal_arguments_json,
  p.confirmation_digest AS proposal_confirmation_digest,
  p.status AS proposal_status,
  p.expires_at AS proposal_expires_at,
  p.result_json AS proposal_result_json,
  p.created_at AS proposal_created_at,
  p.updated_at AS proposal_updated_at
`;

export function createAssistantConversation({ id, scope, account = '', emailItemId = '', title = '' }) {
  const timestamp = nowIso();
  getDb().prepare(`
    INSERT INTO assistant_conversations (id, scope, account, email_item_id, title, created_at, updated_at)
    VALUES (@id, @scope, @account, @emailItemId, @title, @createdAt, @updatedAt)
  `).run({
    id,
    scope,
    account: account || null,
    emailItemId: emailItemId || null,
    title: String(title || '').slice(0, 300),
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  return getAssistantConversation(id);
}

export function getOrCreateAssistantEmailConversation({ id, account, emailItemId, title = '' }) {
  const database = getDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    let conversation = rowToAssistantConversation(database.prepare(`
      SELECT conversation.*
      FROM assistant_email_conversations canonical
      JOIN assistant_conversations conversation ON conversation.id = canonical.conversation_id
      WHERE canonical.email_item_id = ?
    `).get(emailItemId));

    if (!conversation) {
      conversation = rowToAssistantConversation(database.prepare(`
        SELECT *
        FROM assistant_conversations
        WHERE scope = 'email' AND email_item_id = ?
        ORDER BY updated_at DESC, rowid DESC
        LIMIT 1
      `).get(emailItemId));
    }

    if (!conversation) {
      const timestamp = nowIso();
      database.prepare(`
        INSERT INTO assistant_conversations (id, scope, account, email_item_id, title, created_at, updated_at)
        VALUES (@id, 'email', @account, @emailItemId, @title, @createdAt, @updatedAt)
      `).run({
        id,
        account,
        emailItemId,
        title: String(title || '').slice(0, 300),
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      conversation = getAssistantConversation(id);
    }

    database.prepare(`
      INSERT INTO assistant_email_conversations (email_item_id, conversation_id)
      VALUES (?, ?)
      ON CONFLICT(email_item_id) DO NOTHING
    `).run(emailItemId, conversation.id);
    database.exec('COMMIT');
    return conversation;
  } catch (err) {
    database.exec('ROLLBACK');
    throw err;
  }
}

export function getAssistantConversation(id) {
  return rowToAssistantConversation(
    getDb().prepare('SELECT * FROM assistant_conversations WHERE id = ?').get(id)
  );
}

export function addAssistantMessage({
  id, conversationId, role, text = '', evidence = [], draft = null,
  proposalId = '', runId = '', createdAt = nowIso(),
}) {
  const database = getDb();
  database.prepare(`
    INSERT INTO assistant_messages (
      id, conversation_id, role, text, evidence_json, draft_json, proposal_id, run_id, created_at
    ) VALUES (
      @id, @conversationId, @role, @text, @evidenceJson, @draftJson, @proposalId, @runId, @createdAt
    )
  `).run({
    id,
    conversationId,
    role,
    text: String(text || '').slice(0, 12000),
    evidenceJson: JSON.stringify(sanitizeAssistantEvidence(evidence)),
    draftJson: draft ? JSON.stringify(draft) : null,
    proposalId: proposalId || null,
    runId: runId || null,
    createdAt,
  });
  database.prepare('UPDATE assistant_conversations SET updated_at = ? WHERE id = ?')
    .run(createdAt, conversationId);
  return getAssistantMessage(id);
}

export function getAssistantMessage(id) {
  return rowToAssistantMessage(getDb().prepare(`
    SELECT ${ASSISTANT_MESSAGE_SELECT}
    FROM assistant_messages m
    LEFT JOIN assistant_proposals p ON p.id = m.proposal_id
    WHERE m.id = ?
  `).get(id));
}

export function listAssistantMessages(conversationId, limit = 200) {
  const boundedLimit = Math.min(Math.max(Number(limit) || 200, 1), 500);
  return getDb().prepare(`
    SELECT *
    FROM (
      SELECT ${ASSISTANT_MESSAGE_SELECT}, m.rowid AS message_rowid
      FROM assistant_messages m
      LEFT JOIN assistant_proposals p ON p.id = m.proposal_id
      WHERE m.conversation_id = ?
      ORDER BY m.created_at DESC, m.rowid DESC
      LIMIT ?
    ) recent
    ORDER BY created_at, message_rowid
  `).all(conversationId, boundedLimit).map(rowToAssistantMessage);
}

export function getAssistantConversationEnvelope(id) {
  const conversation = getAssistantConversation(id);
  if (!conversation) return null;
  const messages = listAssistantMessages(id);
  const envelope = { conversation, messages };
  const encodedBytes = value => Buffer.byteLength(JSON.stringify(value));
  if (encodedBytes(envelope) <= MAX_ASSISTANT_ENVELOPE_BYTES) return envelope;

  // Preserve the largest newest suffix that fits the shared sync/stream wire
  // budget. Normal writes are already field-bounded; the minimal fallback is
  // for pathological data imported from an older database.
  let low = 0;
  let high = messages.length - 1;
  let firstIncluded = messages.length - 1;
  while (low <= high) {
    const candidate = Math.floor((low + high) / 2);
    if (encodedBytes({ conversation, messages: messages.slice(candidate) }) <= MAX_ASSISTANT_ENVELOPE_BYTES) {
      firstIncluded = candidate;
      high = candidate - 1;
    } else {
      low = candidate + 1;
    }
  }
  const bounded = { conversation, messages: messages.slice(firstIncluded) };
  if (encodedBytes(bounded) <= MAX_ASSISTANT_ENVELOPE_BYTES) return bounded;

  const newest = messages.at(-1);
  const minimalNewest = newest ? {
    id: newest.id,
    conversationId: newest.conversationId,
    ...(newest.runId ? { runId: newest.runId } : {}),
    role: newest.role,
    text: String(newest.text || '').slice(0, 12000),
    createdAt: newest.createdAt,
  } : null;
  return { conversation, messages: minimalNewest ? [minimalNewest] : [] };
}

export function createAssistantRun({ id, conversationId, userMessageId, idempotencyKey = '' }) {
  const timestamp = nowIso();
  const database = getDb();
  try {
    database.prepare(`
      INSERT INTO assistant_runs (
        id, conversation_id, user_message_id, status, idempotency_key, created_at
      ) VALUES (?, ?, ?, 'running', ?, ?)
    `).run(id, conversationId, userMessageId, idempotencyKey || null, timestamp);
    return { id, conversationId, userMessageId, status: 'running', idempotencyKey: idempotencyKey || null, createdAt: timestamp };
  } catch (err) {
    if (!idempotencyKey || !String(err.message).includes('UNIQUE constraint failed')) throw err;
    return getAssistantRunByIdempotencyKey(conversationId, idempotencyKey);
  }
}

export function createAssistantRunWithUserMessage({
  id,
  conversationId,
  userMessageId,
  idempotencyKey = '',
  requestFingerprint,
  leaseToken,
  text,
}) {
  const timestamp = nowIso();
  const database = getDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    if (idempotencyKey) {
      const existing = getAssistantRunByIdempotencyKey(conversationId, idempotencyKey);
      if (existing) {
        database.exec('ROLLBACK');
        return existing;
      }
    }
    // Reopening chat can generate a new client key while the first request is
    // still running. Coalesce only the identical, actively leased request;
    // completed requests and different user intentions remain independent.
    const pending = idempotencyKey && database.prepare(`
      SELECT idempotency_key FROM assistant_runs
      WHERE conversation_id = ? AND request_fingerprint = ? AND status = 'running'
        AND idempotency_key IS NOT NULL
        AND COALESCE(lease_updated_at, created_at) > ?
        AND user_message_id = (
          SELECT id FROM assistant_messages WHERE conversation_id = ? AND role = 'user'
          ORDER BY created_at DESC, rowid DESC LIMIT 1
        )
      ORDER BY created_at DESC LIMIT 1
    `).get(conversationId, requestFingerprint, new Date(Date.now() - 2 * 60 * 1000).toISOString(), conversationId);
    if (pending) {
      const existing = getAssistantRunByIdempotencyKey(conversationId, pending.idempotency_key);
      // Remember the new key too: a disconnected second device must still
      // retrieve this run after it completes, not silently start another one.
      database.prepare(`
        INSERT INTO assistant_run_aliases (conversation_id, idempotency_key, run_id)
        VALUES (?, ?, ?)
      `).run(conversationId, idempotencyKey, existing.id);
      database.exec('COMMIT');
      return existing;
    }
    database.prepare(`
      INSERT INTO assistant_runs (
        id, conversation_id, user_message_id, status, idempotency_key,
        request_fingerprint, lease_token, lease_updated_at, created_at
      ) VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?)
    `).run(
      id,
      conversationId,
      userMessageId,
      idempotencyKey || null,
      requestFingerprint,
      leaseToken,
      timestamp,
      timestamp,
    );
    addAssistantMessage({
      id: userMessageId,
      conversationId,
      role: 'user',
      text,
      runId: id,
      createdAt: timestamp,
    });
    database.exec('COMMIT');
    return {
      id,
      conversationId,
      userMessageId,
      status: 'running',
      idempotencyKey: idempotencyKey || null,
      requestFingerprint,
      leaseToken,
      leaseUpdatedAt: timestamp,
      createdAt: timestamp,
    };
  } catch (err) {
    try { database.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    throw err;
  }
}

export function getAssistantRunByIdempotencyKey(conversationId, idempotencyKey) {
  const row = getDb().prepare(`
    SELECT * FROM assistant_runs WHERE conversation_id = ? AND (
      idempotency_key = ? OR id = (
        SELECT run_id FROM assistant_run_aliases WHERE conversation_id = ? AND idempotency_key = ?
      )
    )
  `).get(conversationId, idempotencyKey, conversationId, idempotencyKey);
  if (!row) return null;
  return {
    id: row.id,
    conversationId: row.conversation_id,
    userMessageId: row.user_message_id,
    status: row.status,
    idempotencyKey: row.idempotency_key,
    requestFingerprint: row.request_fingerprint || null,
    leaseToken: row.lease_token || null,
    leaseUpdatedAt: row.lease_updated_at || null,
    errorCode: row.error_code || null,
    createdAt: row.created_at,
    completedAt: row.completed_at || null,
  };
}

export function claimStaleAssistantRun(id, leaseToken, {
  now = new Date(),
  leaseMs = 2 * 60 * 1000,
} = {}) {
  const database = getDb();
  const timestamp = now.toISOString();
  const cutoff = new Date(now.getTime() - leaseMs).toISOString();
  const result = database.prepare(`
    UPDATE assistant_runs
    SET lease_token = @leaseToken, lease_updated_at = @timestamp
    WHERE id = @id
      AND status = 'running'
      AND COALESCE(lease_updated_at, created_at) <= @cutoff
  `).run({ id, leaseToken, timestamp, cutoff });
  const row = database.prepare('SELECT * FROM assistant_runs WHERE id = ?').get(id);
  if (!row) return { claimed: false, run: null };
  const run = {
    id: row.id,
    conversationId: row.conversation_id,
    userMessageId: row.user_message_id,
    status: row.status,
    idempotencyKey: row.idempotency_key,
    requestFingerprint: row.request_fingerprint || null,
    leaseToken: row.lease_token || null,
    leaseUpdatedAt: row.lease_updated_at || null,
    errorCode: row.error_code || null,
    createdAt: row.created_at,
    completedAt: row.completed_at || null,
  };
  return { claimed: result.changes === 1, run };
}

export function touchAssistantRunLease(id, leaseToken, timestamp = nowIso()) {
  return getDb().prepare(`
    UPDATE assistant_runs
    SET lease_updated_at = ?
    WHERE id = ? AND status = 'running' AND lease_token = ?
  `).run(timestamp, id, leaseToken).changes === 1;
}

export function assistantRunHasTerminalOutput(runId) {
  return Boolean(getDb().prepare(`
    SELECT 1
    FROM assistant_messages
    WHERE run_id = ? AND role = 'assistant'
    LIMIT 1
  `).get(runId));
}

export function finishAssistantRunWithMessage({
  runId,
  leaseToken,
  status = 'completed',
  errorCode = '',
  message,
}) {
  const database = getDb();
  const completedAt = nowIso();
  database.exec('BEGIN IMMEDIATE');
  try {
    const updated = database.prepare(`
      UPDATE assistant_runs
      SET status = ?, error_code = ?, completed_at = ?, lease_token = NULL
      WHERE id = ? AND status = 'running' AND lease_token = ?
    `).run(status, errorCode || null, completedAt, runId, leaseToken);
    if (updated.changes !== 1) {
      database.exec('ROLLBACK');
      return false;
    }
    addAssistantMessage({ ...message, runId });
    database.exec('COMMIT');
    return true;
  } catch (err) {
    try { database.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    throw err;
  }
}

export function finishAssistantRunWithProposal({
  runId,
  leaseToken,
  proposal,
  toolCall,
  message,
}) {
  const database = getDb();
  const completedAt = nowIso();
  database.exec('BEGIN IMMEDIATE');
  try {
    const updated = database.prepare(`
      UPDATE assistant_runs
      SET status = 'completed', error_code = NULL, completed_at = ?, lease_token = NULL
      WHERE id = ? AND status = 'running' AND lease_token = ?
    `).run(completedAt, runId, leaseToken);
    if (updated.changes !== 1) {
      database.exec('ROLLBACK');
      return false;
    }
    if (proposal.tool === 'rules.upsert' || proposal.tool === 'rules.create') {
      database.prepare(`
        UPDATE assistant_proposals
        SET status = 'cancelled', updated_at = ?
        WHERE conversation_id = ?
          AND status = 'pending'
          AND tool IN ('rules.upsert', 'rules.create')
      `).run(completedAt, proposal.conversationId);
    }
    createAssistantProposal({ ...proposal, runId });
    recordAssistantToolCall({ ...toolCall, runId, proposalId: proposal.id });
    addAssistantMessage({ ...message, runId, proposalId: proposal.id });
    database.exec('COMMIT');
    return true;
  } catch (err) {
    try { database.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    throw err;
  }
}

export function completeAssistantRun(id, {
  status = 'completed',
  errorCode = '',
  leaseToken = '',
} = {}) {
  const completedAt = nowIso();
  const leaseSql = leaseToken ? 'AND lease_token = ?' : '';
  const params = [status, errorCode || null, completedAt, id, ...(leaseToken ? [leaseToken] : [])];
  return getDb().prepare(`
    UPDATE assistant_runs
    SET status = ?, error_code = ?, completed_at = ?, lease_token = NULL
    WHERE id = ? AND status = 'running' ${leaseSql}
  `).run(...params).changes === 1;
}

export function createAssistantProposal({
  id, conversationId, runId, tool, risk, summary, arguments: args,
  confirmationDigest, expiresAt, idempotencyKey,
}) {
  const timestamp = nowIso();
  getDb().prepare(`
    INSERT INTO assistant_proposals (
      id, conversation_id, run_id, tool, risk, summary, arguments_json,
      confirmation_digest, status, expires_at, idempotency_key, created_at, updated_at
    ) VALUES (
      @id, @conversationId, @runId, @tool, @risk, @summary, @argumentsJson,
      @confirmationDigest, 'pending', @expiresAt, @idempotencyKey, @createdAt, @updatedAt
    )
  `).run({
    id,
    conversationId,
    runId,
    tool,
    risk,
    summary: String(summary || '').slice(0, 1000),
    argumentsJson: JSON.stringify(args || {}),
    confirmationDigest,
    expiresAt,
    idempotencyKey,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  return getAssistantProposal(id);
}

export function getAssistantProposal(id) {
  return rowToAssistantProposal(
    getDb().prepare('SELECT * FROM assistant_proposals WHERE id = ?').get(id)
  );
}

export function getLatestPendingAssistantProposal(conversationId, { tools = [] } = {}) {
  const normalizedTools = Array.isArray(tools)
    ? tools.map(tool => String(tool || '')).filter(Boolean)
    : [];
  if (!normalizedTools.length) {
    return rowToAssistantProposal(getDb().prepare(`
      SELECT * FROM assistant_proposals
      WHERE conversation_id = ? AND status = 'pending' AND expires_at > ?
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(conversationId, nowIso()));
  }
  const placeholders = normalizedTools.map(() => '?').join(', ');
  return rowToAssistantProposal(getDb().prepare(`
    SELECT * FROM assistant_proposals
    WHERE conversation_id = ? AND status = 'pending' AND expires_at > ?
      AND tool IN (${placeholders})
    ORDER BY created_at DESC, id DESC LIMIT 1
  `).get(conversationId, nowIso(), ...normalizedTools));
}

export function claimAssistantProposal(id, confirmationDigest) {
  const database = getDb();
  const timestamp = nowIso();
  const result = database.prepare(`
    UPDATE assistant_proposals
    SET status = 'executing', updated_at = @timestamp
    WHERE id = @id
      AND confirmation_digest = @confirmationDigest
      AND status = 'pending'
      AND expires_at > @timestamp
  `).run({ id, confirmationDigest, timestamp });
  if (result.changes === 1) return { claimed: true, proposal: getAssistantProposal(id) };

  const proposal = getAssistantProposal(id);
  if (!proposal) return { claimed: false, reason: 'not_found', proposal: null };
  if (proposal.confirmationDigest !== confirmationDigest) return { claimed: false, reason: 'digest_mismatch', proposal };
  if (proposal.status !== 'pending') return { claimed: false, reason: proposal.status, proposal };
  database.prepare(`
    UPDATE assistant_proposals SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'
  `).run(timestamp, id);
  return { claimed: false, reason: 'expired', proposal: getAssistantProposal(id) };
}

export function finishAssistantProposal(id, { status, result = null }) {
  const timestamp = nowIso();
  getDb().prepare(`
    UPDATE assistant_proposals SET status = ?, result_json = ?, updated_at = ? WHERE id = ?
  `).run(status, result ? JSON.stringify(result) : null, timestamp, id);
  return getAssistantProposal(id);
}

export function cancelAssistantProposal(id) {
  const timestamp = nowIso();
  const result = getDb().prepare(`
    UPDATE assistant_proposals
    SET status = 'cancelled', updated_at = ?
    WHERE id = ? AND status = 'pending'
  `).run(timestamp, id);
  return { changed: result.changes === 1, proposal: getAssistantProposal(id) };
}

export function recordAssistantToolCall({
  id, runId, proposalId = '', tool, risk, arguments: args,
  result = null, status,
}) {
  const timestamp = nowIso();
  getDb().prepare(`
    INSERT INTO assistant_tool_calls (
      id, run_id, proposal_id, tool, risk, arguments_json, result_json, status, created_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, runId, proposalId || null, tool, risk, JSON.stringify(args || {}),
    result ? JSON.stringify(result) : null, status, timestamp,
    ['completed', 'failed', 'proposed'].includes(status) ? timestamp : null
  );
}

function rowToAssistantRule(row) {
  if (!row) return null;
  return {
    id: row.id,
    account: row.account,
    effect: row.effect,
    matcherKind: row.matcher_kind,
    matcherValue: row.matcher_value,
    description: row.description || '',
    enabled: Boolean(row.enabled),
    sourceEmailItemId: row.source_email_item_id || null,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToUserRule(row) {
  if (!row) return null;
  return {
    id: row.id,
    account: row.account,
    type: row.rule_type,
    effect: row.effect,
    match: row.match_text || '',
    matcherKind: row.matcher_kind || null,
    matcherValue: row.matcher_value || null,
    subjectMatchMode: row.subject_match_mode || null,
    subjectMatchValue: row.subject_match_value || null,
    description: row.description || '',
    enabled: Boolean(row.enabled),
    source: row.source,
    baselineRuleId: row.baseline_rule_id || null,
    sourceEmailItemId: row.source_email_item_id || null,
    conflictKey: row.conflict_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function upsertUserRuleRecord({
  id,
  account,
  type,
  effect,
  match = '',
  matcherKind = null,
  matcherValue = null,
  subjectMatchMode = null,
  subjectMatchValue = null,
  description = '',
  enabled = true,
  source = 'api',
  baselineRuleId = null,
  sourceEmailItemId = null,
  conflictKey,
  createdAt = nowIso(),
  updatedAt = nowIso(),
}) {
  const database = getDb();
  database.prepare(`
    INSERT INTO user_rules (
      id, account, rule_type, effect, match_text, matcher_kind, matcher_value,
      subject_match_mode, subject_match_value,
      description, enabled, source, baseline_rule_id, source_email_item_id,
      conflict_key, created_at, updated_at
    ) VALUES (
      @id, @account, @type, @effect, @match, @matcherKind, @matcherValue,
      @subjectMatchMode, @subjectMatchValue,
      @description, @enabled, @source, @baselineRuleId, @sourceEmailItemId,
      @conflictKey, @createdAt, @updatedAt
    )
    ON CONFLICT(account, conflict_key) DO UPDATE SET
      rule_type = excluded.rule_type,
      effect = excluded.effect,
      match_text = excluded.match_text,
      matcher_kind = excluded.matcher_kind,
      matcher_value = excluded.matcher_value,
      subject_match_mode = excluded.subject_match_mode,
      subject_match_value = excluded.subject_match_value,
      description = excluded.description,
      enabled = excluded.enabled,
      source = excluded.source,
      baseline_rule_id = excluded.baseline_rule_id,
      source_email_item_id = COALESCE(excluded.source_email_item_id, user_rules.source_email_item_id),
      updated_at = excluded.updated_at
  `).run({
    id,
    account,
    type,
    effect,
    match: match || null,
    matcherKind,
    matcherValue,
    subjectMatchMode,
    subjectMatchValue,
    description: String(description || '').slice(0, 1000),
    enabled: enabled ? 1 : 0,
    source,
    baselineRuleId,
    sourceEmailItemId,
    conflictKey,
    createdAt,
    updatedAt,
  });
  return rowToUserRule(database.prepare(`
    SELECT * FROM user_rules WHERE account = ? AND conflict_key = ?
  `).get(account, conflictKey));
}

export function updateUserRuleRecordById({
  id,
  account,
  type,
  effect,
  match = '',
  matcherKind = null,
  matcherValue = null,
  subjectMatchMode = null,
  subjectMatchValue = null,
  description = '',
  enabled = true,
  source = 'api',
  baselineRuleId = null,
  sourceEmailItemId = null,
  conflictKey,
  updatedAt = nowIso(),
}) {
  const database = getDb();
  const result = database.prepare(`
    UPDATE user_rules
    SET account = @account,
        rule_type = @type,
        effect = @effect,
        match_text = @match,
        matcher_kind = @matcherKind,
        matcher_value = @matcherValue,
        subject_match_mode = @subjectMatchMode,
        subject_match_value = @subjectMatchValue,
        description = @description,
        enabled = @enabled,
        source = @source,
        baseline_rule_id = @baselineRuleId,
        source_email_item_id = @sourceEmailItemId,
        conflict_key = @conflictKey,
        updated_at = @updatedAt
    WHERE id = @id
  `).run({
    id,
    account,
    type,
    effect,
    match: match || null,
    matcherKind,
    matcherValue,
    subjectMatchMode,
    subjectMatchValue,
    description: String(description || '').slice(0, 1000),
    enabled: enabled ? 1 : 0,
    source,
    baselineRuleId,
    sourceEmailItemId,
    conflictKey,
    updatedAt,
  });
  return result.changes === 1 ? getUserRuleRecord(id) : null;
}

export function getUserRuleRecord(id) {
  return rowToUserRule(getDb().prepare('SELECT * FROM user_rules WHERE id = ?').get(id));
}

export function listUserRuleRecords({ account = '', enabledOnly = false } = {}) {
  const filters = [];
  const params = {};
  if (account) {
    filters.push('account = @account');
    params.account = account;
  }
  if (enabledOnly) filters.push('enabled = 1');
  const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  return getDb().prepare(`
    SELECT * FROM user_rules ${where} ORDER BY updated_at DESC, id DESC
  `).all(params).map(rowToUserRule);
}

export function setUserRuleEnabled(id, enabled) {
  getDb().prepare('UPDATE user_rules SET enabled = ?, updated_at = ? WHERE id = ?')
    .run(enabled ? 1 : 0, nowIso(), id);
  return getUserRuleRecord(id);
}

export function deleteUserRuleRecord(id) {
  return getDb().prepare('DELETE FROM user_rules WHERE id = ?').run(id).changes === 1;
}

export function createAssistantRule({
  id,
  account,
  effect,
  matcherKind,
  matcherValue,
  description = '',
  enabled = true,
  sourceEmailItemId = '',
  createdBy = 'assistant',
}) {
  const rule = upsertUserRuleRecord({
    id,
    account,
    type: 'exact',
    effect,
    matcherKind,
    matcherValue,
    description,
    enabled,
    source: createdBy === 'assistant' ? 'assistant' : 'import',
    sourceEmailItemId: sourceEmailItemId || null,
    conflictKey: `exact:${matcherKind}:${String(matcherValue).toLowerCase()}`,
  });
  return { ...rule, createdBy };
}

export function getAssistantRule(id) {
  const rule = getUserRuleRecord(id);
  return rule?.type === 'exact' ? { ...rule, createdBy: rule.source } : null;
}

export function listAssistantRules({ account = '', enabledOnly = false } = {}) {
  return listUserRuleRecords({ account, enabledOnly })
    .filter(rule => rule.type === 'exact')
    .reverse()
    .map(rule => ({ ...rule, createdBy: rule.source }));
}

export function setAssistantRuleEnabled(id, enabled) {
  const rule = setUserRuleEnabled(id, enabled);
  return rule?.type === 'exact' ? { ...rule, createdBy: rule.source } : null;
}

function importLegacyStateOnce() {
  if (process.env.WINNOW_SKIP_LEGACY_IMPORT === '1') {
    setMeta('legacy_state_import_v1', 'done');
    return;
  }
  if (getMeta('legacy_state_import_v1') === 'done') return;
  if (!existsSync(LEGACY_STATE_PATH)) {
    setMeta('legacy_state_import_v1', 'done');
    return;
  }

  try {
    const legacy = JSON.parse(readFileSync(LEGACY_STATE_PATH, 'utf8'));
    const results = Array.isArray(legacy.scanResults) ? legacy.scanResults : [];
    const unsubscribes = legacy.stats?.unsubscribes?.entries || [];
    const database = getDb();
    database.exec('BEGIN');
    try {
      for (const result of results) {
        const item = upsertEmailItemFromResult(result, {
          messageId: result.messageId,
          threadId: result.threadId,
          account: result.account,
          timestamp: result.processedAt,
        });
        appendEmailEvent('email.scanned', item, { source: 'legacy_import', timestamp: result.processedAt, reason: result.reason });
        appendEmailEvent(result.archive ? 'email.auto_archived' : 'email.kept', item, {
          source: 'legacy_import',
          timestamp: result.processedAt,
          reason: result.reason,
        });
      }

      for (const entry of unsubscribes) {
        const existing = findEmailItemByGmail({ account: entry.account, threadId: entry.threadId });
        const eventType = entry.status === 'failed' ? 'email.unsubscribe_failed' : 'email.unsubscribed';
        appendEvent({
          eventType,
          source: entry.source || 'legacy_import',
          account: entry.account || existing?.account || '',
          emailItemId: existing?.id || '',
          messageId: existing?.messageId || '',
          threadId: entry.threadId || existing?.threadId || '',
          timestamp: entry.timestamp || nowIso(),
          reason: entry.note || entry.status || '',
          metadata: entry,
        });
      }
      setMeta('legacy_state_import_v1', 'done');
      database.exec('COMMIT');
    } catch (err) {
      database.exec('ROLLBACK');
      throw err;
    }
  } catch (err) {
    console.error(`[winnow/store] Legacy state import failed: ${err.message}`);
    setMeta('legacy_state_import_v1', 'failed');
  }
}

export function ensureStore() {
  getDb();
  return { ok: true, path: dbPath };
}

// Durable fences survive client disconnects and backend restarts. An uncertain
// outbound operation is never automatically retried with a new client key.
export function getGmailDraftOperation(kind, account, targetId) {
  return getDb().prepare('SELECT * FROM gmail_draft_operations WHERE kind = ? AND account = ? AND target_id = ?')
    .get(kind, account, targetId) || null;
}

export function claimGmailDraftOperation({ key, kind, account, targetId, digest }) {
  return runImmediateTransaction(() => {
    const existing = getDb().prepare(`SELECT * FROM gmail_draft_operations
      WHERE operation_key = ? OR (kind = ? AND account = ? AND target_id = ?)`)
      .get(key, kind, account, targetId);
    if (existing) return { claimed: false, operation: existing };
    getDb().prepare(`INSERT INTO gmail_draft_operations
      (operation_key,kind,account,target_id,digest,status,updated_at) VALUES (?,?,?,?,?,'pending',?)`)
      .run(key, kind, account, targetId, digest, nowIso());
    return { claimed: true, operation: getGmailDraftOperation(kind, account, targetId) };
  });
}

export function finishGmailDraftOperation(key, status, result = null) {
  getDb().prepare('UPDATE gmail_draft_operations SET status = ?, result_json = ?, updated_at = ? WHERE operation_key = ?')
    .run(status, result ? JSON.stringify(result) : null, nowIso(), key);
}

export function gmailDraftOrigin(account, draftId) {
  const rows = getDb().prepare("SELECT result_json FROM gmail_draft_operations WHERE kind = 'create' AND account = ? AND status = 'succeeded'").all(account);
  return rows.map(row => parseJson(row.result_json, null)).find(result => result?.draftId === draftId) || null;
}

export function assistantDraftSaveBlocked(conversationId, createdAt) {
  return Boolean(getDb().prepare(`
    SELECT 1 FROM assistant_proposals
      WHERE conversation_id = ? AND tool = 'mail.send_reply' AND created_at >= ?
        AND status NOT IN ('cancelled', 'expired', 'failed')
        AND (status != 'pending' OR expires_at > ?)
    UNION ALL
    SELECT 1 FROM assistant_runs WHERE conversation_id = ? AND status = 'running'
      AND COALESCE(lease_updated_at, created_at) > ?
    LIMIT 1
  `).get(conversationId, createdAt, nowIso(), conversationId, new Date(Date.now() - 120000).toISOString()));
}
