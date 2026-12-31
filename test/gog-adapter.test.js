import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { GogAdapter, normalizeGogMessage } from '../src/adapters/gog.js';

function fakeAdapter(responses) {
  const calls = [];
  const adapter = new GogAdapter({
    command: '/fake/gog',
    execute: async (command, args, options) => {
      calls.push({ command, args, options });
      const response = typeof responses === 'function' ? responses(args) : responses.shift();
      return { stdout: JSON.stringify(response ?? {}) };
    },
  });
  return { adapter, calls };
}

describe('GogAdapter assistant primitives', () => {
  it('targets one message for triage and keeps manual archive thread-scoped', async () => {
    const { adapter, calls } = fakeAdapter([{}, {}]);
    await adapter.modifyMessageLabels('me@example.com', 'm1', {
      add: ['winnow/archived'], remove: ['INBOX', 'UNREAD'],
    });
    assert.deepEqual(calls[0].args, [
      'gmail', 'batch', 'modify', '--account', 'me@example.com',
      '--add', 'winnow/archived', '--remove', 'INBOX,UNREAD',
      '--json', '--no-input', '--force', '--', 'm1',
    ]);
    await adapter.archive('me@example.com', 't1');
    assert.deepEqual(calls[1].args.slice(0, 4), ['gmail', 'labels', 'modify', 't1']);
    await assert.rejects(adapter.modifyMessageLabels('me@example.com', '', {}), /messageId/);
    assert.equal(calls.length, 2);
  });

  it('does not report malformed, truncated, or unidentified snapshots as complete', async () => {
    const { adapter } = fakeAdapter([{}, { messages: [{}] }, { messages: 'bad' },
      { messages: [], nextPageToken: 'more' }, { messages: [] }]);
    for (const complete of [false, false, false, false, true]) {
      assert.equal((await adapter.searchAllMailbox('me@example.com', 'in:inbox')).complete, complete);
    }
  });
  it('uses native Gmail draft commands and binds all composed text to flags', async () => {
    const { adapter, calls } = fakeAdapter([
      { drafts: [{ id: 'r-1', messageId: 'm1' }], nextPageToken: 'next' },
      { draft: { id: 'r-1', message: { id: 'm1', payload: {} } } },
      { draftId: 'r-1' },
      { messageId: 'sent-1', threadId: 'thread-1' },
    ]);
    assert.equal((await adapter.listDrafts('me@example.com', { limit: 20, pageToken: '-opaque-token' })).nextPageToken, 'next');
    assert.equal((await adapter.getDraft('me@example.com', 'r-1')).id, 'r-1');
    await adapter.saveDraft('me@example.com', { from: 'alias@example.com', to: [], cc: [], bcc: [], subject: '--subject-looking text', body: '--body-looking text' }, { draftId: 'r-1', replyMessageId: 'original-1' });
    assert.deepEqual(await adapter.sendDraft('me@example.com', 'r-1'), { messageId: 'sent-1', threadId: 'thread-1' });
    assert.ok(calls[0].args.includes('--page=-opaque-token'));
    assert.ok(calls[2].args.includes('--subject=--subject-looking text'));
    assert.ok(calls[2].args.includes('--body=--body-looking text'));
    assert.ok(calls[2].args.includes('--to=')); assert.ok(calls[2].args.includes('--cc=')); assert.ok(calls[2].args.includes('--bcc='));
    assert.ok(calls[2].args.includes('--reply-to-message-id'));
    assert.deepEqual(calls[3].args, ['gmail', 'drafts', 'send', '--account', 'me@example.com', '--json', '--no-input', '--', 'r-1']);
    await assert.rejects(adapter.getDraft('me@example.com', 'bad id'), /draftId/);
    assert.equal(calls.length, 4);
  });

  it('treats signed legacy Gmail draft IDs as literal arguments, never options', async () => {
    const { adapter, calls } = fakeAdapter([{ draft: { id: '-123456789', message: { id: 'm1' } } }, { draft: { id: 's:123456789', message: { id: 'm2' } } }]);
    assert.equal((await adapter.getDraft('me@example.com', '-123456789')).id, '-123456789');
    assert.deepEqual(calls[0].args.slice(-2), ['--', '-123456789']);
    assert.ok(calls[0].args.indexOf('--json') < calls[0].args.indexOf('--'));
    assert.equal((await adapter.getDraft('me@example.com', 's:123456789')).id, 's:123456789');
  });

  it('normalizes bounded mailbox search results without fetching bodies', async () => {
    const { adapter, calls } = fakeAdapter([{
      messages: [{
        id: 'm1',
        threadId: 't1',
        snippet: 'Your order shipped',
        labelIds: ['INBOX'],
        payload: { headers: [
          { name: 'Subject', value: 'Order 123' },
          { name: 'From', value: 'Store <orders@example.com>' },
          { name: 'To', value: 'me@example.com' },
        ] },
        body: 'must not be returned by metadata search',
      }],
      nextPageToken: 'next-1',
    }]);

    const result = await adapter.searchMailbox('me@example.com', 'order 123', 10);
    assert.equal(result.nextPageToken, 'next-1');
    assert.deepEqual(result.messages[0], {
      id: 'm1',
      messageId: 'm1',
      threadId: 't1',
      snippet: 'Your order shipped',
      subject: 'Order 123',
      from: 'Store <orders@example.com>',
      to: 'me@example.com',
      cc: '',
      bcc: '',
      date: '',
      labelIds: ['INBOX'],
      historyId: '',
      internalDate: '',
      headers: {
        subject: 'Order 123',
        from: 'Store <orders@example.com>',
        to: 'me@example.com',
      },
      body: '',
      attachments: [],
    });
    assert.deepEqual(calls[0].args, [
      'gmail', 'messages', 'search', 'order 123', '--max', '10', '--account', 'me@example.com',
      '--json', '--no-input',
    ]);
  });

  it('supports complete inbox snapshots and incremental Gmail history', async () => {
    const { adapter, calls } = fakeAdapter([
      { messages: [{ id: 'm1', threadId: 't1', labels: ['INBOX', 'UNREAD'] }] },
      { messages: ['m2'], historyId: '12', nextPageToken: '' },
    ]);

    const snapshot = await adapter.searchAllMailbox('me@example.com', 'in:inbox', 500);
    const history = await adapter.getHistory('me@example.com', '10', 500);

    assert.equal(snapshot.complete, true);
    assert.deepEqual(snapshot.messages[0].labelIds, ['INBOX', 'UNREAD']);
    assert.equal(history.historyId, '12');
    assert.deepEqual(history.messages, ['m2']);
    assert.deepEqual(calls[0].args, [
      'gmail', 'messages', 'search', 'in:inbox', '--max', '500', '--all',
      '--account', 'me@example.com', '--json', '--no-input',
    ]);
    assert.deepEqual(calls[1].args, [
      'gmail', 'history', '--since', '10', '--max', '500', '--all',
      '--account', 'me@example.com', '--json', '--no-input',
    ]);
  });

  it('normalizes a full thread and decodes MIME text bodies', async () => {
    const encoded = Buffer.from('Latest reply body').toString('base64url');
    const { adapter } = fakeAdapter([{ thread: {
      id: 'thread1',
      historyId: 'history1',
      messages: [{
        id: 'message1',
        threadId: 'thread1',
        payload: {
          headers: [
            { name: 'From', value: 'sender@example.com' },
            { name: 'To', value: 'me@example.com' },
            { name: 'Cc', value: 'reviewer@example.com' },
            { name: 'Bcc', value: 'audit@example.com' },
          ],
          parts: [{ mimeType: 'text/plain', body: { data: encoded } }],
        },
      }],
    } }]);

    const thread = await adapter.getThread('me@example.com', 'thread1');
    assert.equal(thread.id, 'thread1');
    assert.equal(thread.historyId, 'history1');
    assert.equal(thread.messages[0].body, 'Latest reply body');
    assert.equal(thread.messages[0].from, 'sender@example.com');
    assert.equal(thread.messages[0].to, 'me@example.com');
    assert.equal(thread.messages[0].cc, 'reviewer@example.com');
    assert.equal(thread.messages[0].bcc, 'audit@example.com');
  });

  it('keeps the newest bounded window for unusually long Gmail threads', async () => {
    const messages = Array.from({ length: 105 }, (_, index) => ({
      id: `message-${String(index).padStart(3, '0')}`,
      threadId: 'long-thread',
      internalDate: String(index + 1),
      body: `Body ${index}`,
    }));
    const { adapter } = fakeAdapter([{ thread: { id: 'long-thread', messages } }]);

    const thread = await adapter.getThread('me@example.com', 'long-thread');

    assert.equal(thread.messages.length, 100);
    assert.equal(thread.messages[0].id, 'message-005');
    assert.equal(thread.messages.at(-1).id, 'message-104');
  });

  it('preserves a separately bounded HTML alternative for on-demand rendering', async () => {
    const plain = Buffer.from('Readable fallback').toString('base64url');
    const html = Buffer.from('<html><body><strong>Formatted body</strong></body></html>').toString('base64url');
    const message = normalizeGogMessage({
      id: 'message1',
      payload: {
        mimeType: 'multipart/alternative',
        parts: [
          { mimeType: 'text/plain', body: { data: plain } },
          { mimeType: 'text/html', body: { data: html } },
        ],
      },
    }, { includeHtml: true });

    assert.equal(message.body, 'Readable fallback');
    assert.equal(message.htmlBody, '<html><body><strong>Formatted body</strong></body></html>');
  });

  it('does not mistake an attached HTML file for the email body', () => {
    const attached = Buffer.from('<p>Attached document</p>').toString('base64url');
    const actual = Buffer.from('<p>Actual email body</p>').toString('base64url');
    const message = normalizeGogMessage({
      id: 'message1',
      payload: {
        mimeType: 'multipart/mixed',
        parts: [
          { filename: 'document.html', mimeType: 'text/html', body: { data: attached } },
          {
            mimeType: 'multipart/alternative',
            parts: [{ mimeType: 'text/html', body: { data: actual } }],
          },
        ],
      },
    }, { includeHtml: true });

    assert.equal(message.body, '<p>Actual email body</p>');
    assert.equal(message.htmlBody, '<p>Actual email body</p>');
  });

  it('does not extract HTML during ordinary message normalization', () => {
    const html = Buffer.from('<p>Private formatted body</p>').toString('base64url');
    const message = normalizeGogMessage({
      id: 'message1',
      payload: { mimeType: 'text/html', body: { data: html } },
    });

    assert.equal(Object.hasOwn(message, 'htmlBody'), false);
  });

  it('extracts thread HTML only when the on-demand caller opts in', async () => {
    const html = Buffer.from('<p>Formatted thread body</p>').toString('base64url');
    const response = { thread: {
      id: 'thread1',
      messages: [{
        id: 'message1',
        payload: { mimeType: 'text/html', body: { data: html } },
      }],
    } };
    const { adapter } = fakeAdapter(() => response);

    const ordinary = await adapter.getThread('me@example.com', 'thread1');
    const onDemand = await adapter.getThread('me@example.com', 'thread1', { includeHtml: true });

    assert.equal(Object.hasOwn(ordinary.messages[0], 'htmlBody'), false);
    assert.equal(onDemand.messages[0].htmlBody, '<p>Formatted thread body</p>');
  });

  it('preserves bounded canonical attachment metadata from nested MIME parts', () => {
    const attachmentId = 'a'.repeat(600);
    const message = normalizeGogMessage({
      id: 'message1',
      payload: {
        parts: [{
          mimeType: 'multipart/mixed',
          parts: [{
            filename: 'invoice.pdf',
            mimeType: 'application/pdf',
            body: { attachmentId, size: 143_501 },
          }],
        }],
      },
    });
    assert.deepEqual(message.attachments, [{
      messageId: 'message1', attachmentId, filename: 'invoice.pdf',
      mimeType: 'application/pdf', sizeBytes: 143_501,
    }]);
  });

  it('downloads a long attachment ID to a private temporary file', async () => {
    const calls = [];
    const attachmentId = 'b'.repeat(600);
    const adapter = new GogAdapter({
      command: '/fake/gog',
      execute: async (command, args) => {
        calls.push({ command, args });
        const outputPath = args[args.indexOf('--out') + 1];
        writeFileSync(outputPath, Buffer.from('%PDF-test'));
        return { stdout: JSON.stringify({ bytes: 9 }) };
      },
    });
    const data = await adapter.getAttachment('me@example.com', 'message1', attachmentId, { maxBytes: 100 });
    assert.equal(data.toString(), '%PDF-test');
    assert.deepEqual(calls[0].args.slice(0, 6), [
      'gmail', 'attachment', 'message1', attachmentId, '--account', 'me@example.com',
    ]);
    assert.equal(calls[0].args.includes('--out'), true);
  });

  it('passes inline-image cancellation through to the Gmail subprocess', async () => {
    const signal = AbortSignal.abort();
    const adapter = new GogAdapter({
      execute: async (command, args, options) => {
        assert.equal(options.signal, signal);
        options.signal.throwIfAborted();
      },
    });
    await assert.rejects(
      adapter.getAttachment('me@example.com', 'message1', 'attachment1', { maxBytes: 100, signal }),
      error => error.name === 'AbortError',
    );
  });

  it('sends an exact reply only when reply is explicitly invoked', async () => {
    const { adapter, calls } = fakeAdapter([{ id: 'sent1', threadId: 'thread1' }]);
    const body = '  Confirmed body with $(not-a-shell)\n';
    const result = await adapter.reply('me@example.com', { messageId: 'message1' }, {
      from: 'info@brand.example',
      body,
      to: ['person@example.com'],
      cc: ['copy@example.com'],
    });

    assert.equal(result.id, 'sent1');
    assert.equal(calls[0].command, '/fake/gog');
    assert.deepEqual(calls[0].args, [
      'gmail', 'reply', 'message1', `--body=${body}`, '--no-quote', '--account', 'me@example.com',
      '--from', 'info@brand.example',
      '--to', 'person@example.com', '--cc', 'copy@example.com', '--json', '--no-input',
    ]);
    assert.equal(calls[0].args.includes('--force'), false);
  });

  it('sends an exact forward with validated recipients and attachment choice', async () => {
    const { adapter, calls } = fakeAdapter([{ id: 'sent2' }]);
    await adapter.forward('me@example.com', { messageId: 'message1' }, {
      from: 'info@brand.example',
      to: ['one@example.com', 'two@example.com'],
      bcc: 'audit@example.com',
      note: ' FYI\n',
      skipAttachments: true,
    });

    assert.deepEqual(calls[0].args, [
      'gmail', 'forward', 'message1', '--to', 'one@example.com,two@example.com',
      '--account', 'me@example.com', '--from', 'info@brand.example', '--bcc', 'audit@example.com', '--note= FYI\n',
      '--skip-attachments', '--json', '--no-input',
    ]);
  });

  it('rejects unbounded or ambiguous outbound fields before execution', async () => {
    const { adapter, calls } = fakeAdapter([]);
    await assert.rejects(
      adapter.forward('me@example.com', { messageId: 'message1' }, { to: 'Name <person@example.com>' }),
      /to\[0\] is invalid/,
    );
    await assert.rejects(
      adapter.reply('me@example.com', { messageId: '../message' }, { body: 'hello' }),
      /messageId is invalid/,
    );
    await assert.rejects(adapter.searchMailbox('me@example.com', 'x', 101), /limit/);
    assert.equal(calls.length, 0);
  });

  it('bounds normalized bodies', () => {
    const normalized = normalizeGogMessage({ id: 'm1', body: 'x'.repeat(200_000) });
    assert.equal(normalized.body.length, 100_000);
  });

  it('unfolds and trims malformed whitespace in message headers', () => {
    const normalized = normalizeGogMessage({
      id: 'm1',
      subject: '\n  Follow-up work ready\n\tfor your approval  ',
      from: '\n Belong <hello@example.com> ',
    });
    assert.equal(normalized.subject, 'Follow-up work ready for your approval');
    assert.equal(normalized.from, 'Belong <hello@example.com>');
  });

  it('keeps top-level body and headers from wrapped gmail get responses', () => {
    const message = normalizeGogMessage({
      body: 'Complete exact body',
      headers: { from: 'Sender <sender@example.com>', subject: 'Exact message' },
      message: { id: 'm-exact', threadId: 't-exact', labelIds: ['INBOX'] },
    });
    assert.equal(message.id, 'm-exact');
    assert.equal(message.from, 'Sender <sender@example.com>');
    assert.equal(message.subject, 'Exact message');
    assert.equal(message.body, 'Complete exact body');
  });

  it('never includes malformed gog output or email bodies in parse-error logs', async () => {
    const logged = [];
    const originalError = console.error;
    console.error = (...values) => logged.push(values.join(' '));
    try {
      const adapter = new GogAdapter({
        execute: async () => ({ stdout: 'private body: account number 123, not JSON' }),
      });
      assert.deepEqual(await adapter.searchMailbox('me@example.com', 'account', 5), {
        messages: [],
        nextPageToken: null,
      });
    } finally {
      console.error = originalError;
    }
    assert.deepEqual(logged, ['[winnow] Failed to parse gog JSON output']);
  });
});
