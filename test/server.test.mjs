import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import readline from 'node:readline';
import { once } from 'node:events';
import test from 'node:test';
import tls from 'node:tls';
import { startImap } from '../src/imap.mjs';
import { MIME_REVISION } from '../src/mime.mjs';
import { startBridge } from '../src/server.mjs';

function fakeAccount(email, ages, indexRoot) {
  const messages = ages.map((days, index) => {
    const id = `${email}-${index}`;
    const date = Date.now() - days * 86400000;
    return { mailURI: id, attribute: { mailIdentifier: id, internalDate: date, read: false },
      mailHeader: { from: 'sender@example.test', to: [email], subject: 'Fixture', date } };
  });
  const sent = [];
  const providerSent = [];
  const providerDrafts = [];
  const writes = [];
  const client = {
    folders: { list: async () => [
      { folderIdentifier: `${email}-inbox`, attribute: { folderType: 'INBOX' } },
      { folderIdentifier: `${email}-sent`, attribute: { folderType: 'SENT' } },
      { folderIdentifier: `${email}-drafts`, attribute: { folderType: 'DRAFTS' } },
    ] },
    mail: {
      getBody: async (id) => [...providerSent, ...providerDrafts].find((item) => item.attribute.mailIdentifier === id)?.body || '<p>Fixture</p>',
      send: async (input) => {
        const id = `${email}-sent-${sent.length + 1}`;
        const date = Date.now();
        sent.push(input);
        providerSent.unshift({ mailURI: id, attribute: { mailIdentifier: id, internalDate: date, read: true },
          mailHeader: { from: email, to: input.to, cc: input.cc, subject: input.subject, date }, body: input.htmlBody });
        return { messageId: id };
      },
    },
    drafts: { create: async (input) => {
      const id = `${email}-draft-${providerDrafts.length + 1}`;
      const date = Date.now();
      const message = { mailURI: id, attribute: { mailIdentifier: id, internalDate: date },
        mailHeader: { from: email, to: input.to, cc: input.cc, subject: input.subject, date }, body: input.htmlBody };
      providerDrafts.unshift(message);
      return message;
    } },
    attachments: { listFromMessage: () => [], download: async () => { throw new Error('Unexpected attachment'); } },
    actions: {
      markRead: async (id) => { writes.push(['read', id]); },
      markUnread: async (id) => { writes.push(['unread', id]); },
    },
  };
  return { email, client, indexRoot, sent, sentMessages: providerSent, drafts: providerDrafts, writes,
    listPage: async (folderId, offset, amount) => {
      const source = folderId.endsWith('-sent') ? providerSent : folderId.endsWith('-drafts') ? providerDrafts : messages;
      return { mail: source.slice(offset, offset + amount), totalCount: source.length };
    } };
}

async function lineClient(port) {
  const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false });
  socket.setTimeout(5000, () => socket.destroy(new Error('Fixture socket timeout')));
  await once(socket, 'secureConnect');
  const lines = readline.createInterface({ input: socket, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const next = async () => {
    const item = await lines.next();
    if (item.done) throw new Error('Fixture server closed the connection');
    return item.value;
  };
  return { socket, next, send: (text) => socket.write(`${text}\r\n`), close: () => socket.destroy() };
}

async function imapCommand(client, tag, command) {
  client.send(`${tag} ${command}`);
  const lines = [];
  for (;;) {
    const line = await client.next();
    lines.push(line);
    if (line.startsWith(`${tag} `)) return lines;
  }
}

async function smtpReply(client) {
  const lines = [];
  let line = await client.next();
  lines.push(line);
  const code = line.slice(0, 3);
  while (line[3] === '-') { line = await client.next(); lines.push(line); }
  return { code, lines };
}

test('two accounts share IMAP and SMTP ports without sharing mail or authority', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mailcom-bridge-server-'));
  const keyPath = join(directory, 'key.pem');
  const certPath = join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', keyPath, '-out', certPath, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  const a = fakeAccount('a@example.test', [0, 10, 400], join(directory, 'a-index'));
  const b = fakeAccount('b@example.test', [0, 400], join(directory, 'b-index'));
  const sentReceipts = new Map();
  let activeBodyFetches = 0;
  let peakBodyFetches = 0;
  let bodyFetches = 0;
  const originalGetBody = a.client.mail.getBody;
  a.client.mail.getBody = async (id, options) => {
    if (String(id).includes('-sent-')) return originalGetBody(id, options);
    bodyFetches++;
    activeBodyFetches++;
    peakBodyFetches = Math.max(peakBodyFetches, activeBodyFetches);
    await new Promise((resolve) => setTimeout(resolve, 40));
    activeBodyFetches--;
    return '<p>Fixture</p>';
  };
  const servers = startBridge({ accounts: [a, b], authenticate: async (account, password) => password === `password-${account.email[0]}`,
    tls: { key: await readFile(keyPath), cert: await readFile(certPath) }, maxAgeDays: 365, sentReceipts,
    listenHost: '127.0.0.1', imapPort: 0, smtpPort: 0 });
  try {
    await Promise.all([once(servers.imap, 'listening'), once(servers.smtp.server, 'listening')]);
    const imapPort = servers.imap.address().port;
    const smtpPort = servers.smtp.server.address().port;
    const imapA = await lineClient(imapPort);
    try {
      assert.match(await imapA.next(), /^\* OK/);
      assert.match((await imapCommand(imapA, 'A1', 'LOGIN "a@example.test" "password-a"')).at(-1), /^A1 OK/);
      const selectedA = await imapCommand(imapA, 'A2', 'SELECT INBOX');
      assert.ok(selectedA.includes('* 2 EXISTS'));
      assert.match((await imapCommand(imapA, 'A3', 'UID STORE 1:* +FLAGS (\\Deleted)')).at(-1), /^A3 OK/);
      assert.match((await imapCommand(imapA, 'A3b', 'UID STORE 1:* -FLAGS (\\Deleted)')).at(-1), /^A3b OK/);
      assert.equal(a.writes.length, 0);
      assert.match((await imapCommand(imapA, 'A4', 'LOGIN "b@example.test" "password-b"')).at(-1), /^A4 NO/);
      assert.ok((await imapCommand(imapA, 'A5', 'SELECT INBOX')).includes('* 2 EXISTS'));
      assert.match((await imapCommand(imapA, 'A5b', 'UID FETCH 1 (BODYSTRUCTURE)')).join(' '), /"TEXT" "HTML" .* "QUOTED-PRINTABLE"/);
      assert.equal(bodyFetches, 0);
      assert.match((await imapCommand(imapA, 'A6', 'UID FETCH 1:2 (BODY.PEEK[])')).at(-1), /^A6 OK/);
      assert.equal(bodyFetches, 2);
      assert.equal(peakBodyFetches, 2);
      assert.match((await imapCommand(imapA, 'A7', 'UID FETCH 1 (BODY.PEEK[TEXT]<0.10>)')).at(-1), /^A7 OK/);
      assert.match((await imapCommand(imapA, 'A8', 'UID FETCH 1 (BODY.PEEK[TEXT]<10.10>)')).at(-1), /^A8 OK/);
      assert.equal(bodyFetches, 3);
      assert.match((await imapCommand(imapA, 'A9', 'CLOSE')).at(-1), /^A9 OK/);
      assert.ok((await imapCommand(imapA, 'A10', 'SELECT INBOX')).includes('* 2 EXISTS'));
      assert.match((await imapCommand(imapA, 'A11', 'UID FETCH 1 (BODY.PEEK[TEXT]<0.10>)')).at(-1), /^A11 OK/);
      assert.equal(bodyFetches, 4);
    } finally { imapA.close(); }
    const imapB = await lineClient(imapPort);
    try {
      await imapB.next();
      assert.match((await imapCommand(imapB, 'B1', 'LOGIN "b@example.test" "password-b"')).at(-1), /^B1 OK/);
      assert.ok((await imapCommand(imapB, 'B2', 'SELECT INBOX')).includes('* 1 EXISTS'));
    } finally { imapB.close(); }
    const wrong = await lineClient(imapPort);
    try {
      await wrong.next();
      assert.match((await imapCommand(wrong, 'C1', 'LOGIN "a@example.test" "password-b"')).at(-1), /^C1 NO/);
      assert.match((await imapCommand(wrong, 'C2', 'SELECT INBOX')).at(-1), /^C2 NO/);
    } finally { wrong.close(); }

    const smtp = await lineClient(smtpPort);
    const raw = Buffer.from('From: a@example.test\r\nTo: recipient@example.test\r\nSubject: Fixture\r\n\r\nTest body');
    try {
      assert.equal((await smtpReply(smtp)).code, '220');
      smtp.send('EHLO localhost'); assert.equal((await smtpReply(smtp)).code, '250');
      smtp.send(`AUTH PLAIN ${Buffer.from('\0a@example.test\0password-a').toString('base64')}`);
      assert.equal((await smtpReply(smtp)).code, '235');
      smtp.send('MAIL FROM:<a@example.test>'); assert.equal((await smtpReply(smtp)).code, '250');
      smtp.send('RCPT TO:<recipient@example.test>'); assert.equal((await smtpReply(smtp)).code, '250');
      smtp.send('DATA'); assert.equal((await smtpReply(smtp)).code, '354');
      smtp.socket.write(Buffer.concat([raw, Buffer.from('\r\n.\r\n')]));
      assert.equal((await smtpReply(smtp)).code, '250');
    } finally { smtp.close(); }
    assert.equal(a.sent.length, 1);
    assert.equal(b.sent.length, 0);
    assert.equal(a.sent[0].from, 'a@example.test');

    const append = await lineClient(imapPort);
    try {
      await append.next();
      assert.match((await imapCommand(append, 'D1', 'LOGIN "a@example.test" "password-a"')).at(-1), /^D1 OK/);
      const upload = async (tag, data, folder = 'Sent') => {
        append.send(`${tag} APPEND "${folder}" (\\Seen) {${data.length}}`);
        assert.match(await append.next(), /^\+ /);
        append.socket.write(data.subarray(0, 11));
        append.socket.write(data.subarray(11));
        append.socket.write('\r\n');
        return append.next();
      };
      assert.match(await upload('D2', raw), /^D2 OK APPEND completed/);
      assert.equal(a.sent.length, 1);
      assert.ok((await imapCommand(append, 'D3', 'SELECT Sent')).includes('* 1 EXISTS'));
      sentReceipts.clear();
      const changedHeaders = Buffer.from(raw.toString().replace('Subject: Fixture', 'Subject: Fixture\r\nX-Client-Copy: yes'));
      assert.match(await upload('D4', changedHeaders), /^D4 OK APPEND completed/);
      assert.equal(a.sent.length, 1);
      const otherBody = Buffer.from(raw.toString().replace('Test body', 'Different body'));
      assert.match(await upload('D5', otherBody), /^D5 NO Sent copy was not found/);
      const large = Buffer.from(raw.toString().replace('Test body', 'Long body '.repeat(8000)));
      assert.ok(large.length > 65536);
      assert.match(await upload('D6', large), /^D6 NO Sent copy was not found/);
      const multipartHtml = '<p>Rendered <strong>reply</strong> with quoted history.</p>';
      const multipartDate = Date.now();
      a.sentMessages.unshift({ mailURI: 'a@example.test-sent-multipart',
        attribute: { mailIdentifier: 'a@example.test-sent-multipart', internalDate: multipartDate },
        mailHeader: { from: a.email, to: ['recipient@example.test'], cc: [], subject: 'Multipart reply', date: multipartDate },
        body: multipartHtml });
      const multipart = Buffer.from([
        'From: a@example.test', 'To: recipient@example.test', 'Subject: Multipart reply',
        'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="alt"', '',
        '--alt', 'Content-Type: text/plain; charset=utf-8', '',
        'A plain version with different quoted history.',
        '--alt', 'Content-Type: text/html; charset=utf-8', '', multipartHtml,
        '--alt--', '',
      ].join('\r\n'));
      sentReceipts.clear();
      assert.match(await upload('D6b', multipart), /^D6b OK APPEND completed/);
      assert.equal(a.sent.length, 1);
      const differentHtml = Buffer.from(multipart.toString().replace(multipartHtml, '<p>Different rendered reply.</p>'));
      assert.match(await upload('D6c', differentHtml), /^D6c NO Sent copy was not found/);
      assert.match((await imapCommand(append, 'D7', 'NOOP')).at(-1), /^D7 OK/);
      assert.equal(a.sent.length, 1);
      const draftRaw = Buffer.from('From: a@example.test\r\nTo: recipient@example.test\r\nSubject: Draft fixture\r\n\r\nDraft body');
      assert.match(await upload('D8', draftRaw, 'Drafts'), /^D8 OK APPEND completed/);
      assert.equal(a.drafts.length, 1);
      assert.ok((await imapCommand(append, 'D9', 'SELECT Drafts')).includes('* 1 EXISTS'));
      assert.match(await upload('D10', draftRaw, 'Drafts'), /^D10 OK APPEND completed/);
      assert.equal(a.drafts.length, 1);
      const revisedDraft = Buffer.from(draftRaw.toString().replace('Draft body', 'Revised draft body'));
      assert.match(await upload('D11', revisedDraft, 'Drafts'), /^D11 OK APPEND completed/);
      assert.equal(a.drafts.length, 2);
      assert.equal(a.sent.length, 1);
    } finally { append.close(); }
    const otherAccount = await lineClient(imapPort);
    try {
      await otherAccount.next();
      assert.match((await imapCommand(otherAccount, 'E1', 'LOGIN "b@example.test" "password-b"')).at(-1), /^E1 OK/);
      otherAccount.send(`E2 APPEND "Sent" {${raw.length}}`);
      assert.match(await otherAccount.next(), /^\+ /);
      otherAccount.socket.write(Buffer.concat([raw, Buffer.from('\r\n')]));
      assert.match(await otherAccount.next(), /^E2 NO Sent copy was not found/);
      assert.equal(b.sent.length, 0);
    } finally { otherAccount.close(); }
  } finally {
    await Promise.all([
      new Promise((resolve) => servers.imap.close(resolve)),
      new Promise((resolve) => servers.smtp.close(resolve)),
    ]);
    await rm(directory, { recursive: true, force: true });
  }
});

test('MIME revision invalidates an old client cache once while preserving UIDs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mailcom-bridge-revision-'));
  const keyPath = join(directory, 'key.pem');
  const certPath = join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', keyPath, '-out', certPath, '-subj', '/CN=localhost'], { stdio: 'ignore' });
  const account = fakeAccount('owner@example.test', [0], join(directory, 'index'));
  const folderId = 'owner@example.test-inbox';
  const indexFile = join(account.indexRoot, `${createHash('sha256').update(folderId).digest('hex')}.json`);
  await mkdir(account.indexRoot, { recursive: true });
  await writeFile(indexFile, JSON.stringify({ folderId, validity: 1000, uidNext: 8,
    uids: [['owner@example.test-0', 7]], deleted: [] }));
  const tlsCredentials = { key: await readFile(keyPath), cert: await readFile(certPath) };
  const select = async () => {
    const server = startImap({ accounts: [account], authenticate: async (_, password) => password === 'test-password',
      tls: tlsCredentials, listenHost: '127.0.0.1', port: 0 });
    try {
      await once(server, 'listening');
      const client = await lineClient(server.address().port);
      try {
        await client.next();
        assert.match((await imapCommand(client, 'A1', 'LOGIN "owner@example.test" "test-password"')).at(-1), /^A1 OK/);
        const lines = await imapCommand(client, 'A2', 'SELECT INBOX');
        const validity = Number(lines.join(' ').match(/\[UIDVALIDITY (\d+)\]/)?.[1]);
        assert.ok(Number.isSafeInteger(validity));
        assert.ok((await imapCommand(client, 'A3', 'UID SEARCH ALL')).includes('* SEARCH 7'));
        return validity;
      } finally { client.close(); }
    } finally { await new Promise((resolve) => server.close(resolve)); }
  };
  try {
    const upgradedValidity = await select();
    assert.ok(upgradedValidity > 1000);
    const saved = JSON.parse(await readFile(indexFile, 'utf8'));
    assert.equal(saved.mimeRevision, MIME_REVISION);
    assert.equal(saved.validity, upgradedValidity);
    assert.deepEqual(saved.uids, [['owner@example.test-0', 7]]);
    assert.equal(await select(), upgradedValidity);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
