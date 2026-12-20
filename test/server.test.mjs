import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import readline from 'node:readline';
import { once } from 'node:events';
import test from 'node:test';
import tls from 'node:tls';
import { startBridge } from '../src/server.mjs';

function fakeAccount(email, ages, indexRoot) {
  const messages = ages.map((days, index) => {
    const id = `${email}-${index}`;
    const date = Date.now() - days * 86400000;
    return { mailURI: id, attribute: { mailIdentifier: id, internalDate: date, read: false },
      mailHeader: { from: 'sender@example.test', to: [email], subject: 'Fixture', date } };
  });
  const sent = [];
  const writes = [];
  const client = {
    folders: { list: async () => [{ folderIdentifier: `${email}-inbox`, attribute: { folderType: 'INBOX' } }] },
    mail: { getBody: async () => '<p>Fixture</p>', send: async (input) => { sent.push(input); } },
    attachments: { listFromMessage: () => [], download: async () => { throw new Error('Unexpected attachment'); } },
    actions: {
      markRead: async (id) => { writes.push(['read', id]); },
      markUnread: async (id) => { writes.push(['unread', id]); },
    },
  };
  return { email, client, indexRoot, sent, writes,
    listPage: async (folderId, offset, amount) => ({ mail: messages.slice(offset, offset + amount), totalCount: messages.length }) };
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
  let activeBodyFetches = 0;
  let peakBodyFetches = 0;
  let bodyFetches = 0;
  a.client.mail.getBody = async () => {
    bodyFetches++;
    activeBodyFetches++;
    peakBodyFetches = Math.max(peakBodyFetches, activeBodyFetches);
    await new Promise((resolve) => setTimeout(resolve, 40));
    activeBodyFetches--;
    return '<p>Fixture</p>';
  };
  const servers = startBridge({ accounts: [a, b], authenticate: async (account, password) => password === `password-${account.email[0]}`,
    tls: { key: await readFile(keyPath), cert: await readFile(certPath) }, maxAgeDays: 365,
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
    try {
      assert.equal((await smtpReply(smtp)).code, '220');
      smtp.send('EHLO localhost'); assert.equal((await smtpReply(smtp)).code, '250');
      smtp.send(`AUTH PLAIN ${Buffer.from('\0a@example.test\0password-a').toString('base64')}`);
      assert.equal((await smtpReply(smtp)).code, '235');
      smtp.send('MAIL FROM:<a@example.test>'); assert.equal((await smtpReply(smtp)).code, '250');
      smtp.send('RCPT TO:<recipient@example.test>'); assert.equal((await smtpReply(smtp)).code, '250');
      smtp.send('DATA'); assert.equal((await smtpReply(smtp)).code, '354');
      smtp.send('From: a@example.test\r\nTo: recipient@example.test\r\nSubject: Fixture\r\n\r\nTest body\r\n.');
      assert.equal((await smtpReply(smtp)).code, '250');
    } finally { smtp.close(); }
    assert.equal(a.sent.length, 1);
    assert.equal(b.sent.length, 0);
    assert.equal(a.sent[0].from, 'a@example.test');
  } finally {
    await Promise.all([
      new Promise((resolve) => servers.imap.close(resolve)),
      new Promise((resolve) => servers.smtp.close(resolve)),
    ]);
    await rm(directory, { recursive: true, force: true });
  }
});
