import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import tls from 'node:tls';
import { startImap } from '../src/imap.mjs';

async function fixture(copyAsMove = false) {
  const directory = await mkdtemp(join(tmpdir(), 'mailcom-bridge-actions-'));
  const keyPath = join(directory, 'key.pem');
  const certPath = join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', keyPath, '-out', certPath, '-subj', '/CN=localhost'], { stdio: 'ignore' });
  const folders = [
    { folderIdentifier: 'inbox-id', attribute: { folderType: 'INBOX' } },
    { folderIdentifier: 'archive-id', attribute: { folderType: 'USER_DEFINED', folderName: 'Archive' } },
    { folderIdentifier: 'trash-id', attribute: { folderType: 'TRASH' } },
  ];
  const messages = new Map([1, 2, 3].map((n) => [`m${n}`, {
    mailURI: `m${n}`, attribute: { mailIdentifier: `m${n}`, internalDate: Date.now() - (4 - n) * 1000, read: false },
    mailHeader: { from: 'sender@example.test', to: ['owner@example.test'], subject: `Message ${n}` },
  }]));
  const places = new Map([['m1', 'inbox-id'], ['m2', 'inbox-id'], ['m3', 'inbox-id']]);
  const actions = [];
  let failNextMove = false;
  const move = (id, folder) => {
    actions.push(['move', id, folder]);
    if (failNextMove) { failNextMove = false; return { [id]: { status: 500 } }; }
    places.set(id, folder);
    return { [id]: { status: 204, detail: 'SUCCESS' } };
  };
  const account = {
    email: 'owner@example.test', indexRoot: join(directory, 'index'),
    client: {
      folders: { list: async () => folders },
      actions: {
        moveToFolder: async (id, folder) => move(id, folder),
        moveToTrash: async (id) => move(id, 'trash-id'),
        deletePermanent: async (id) => { actions.push(['delete', id]); places.delete(id); },
        markRead: async () => {}, markUnread: async () => {},
      },
    },
    listPage: async (folder, offset, amount) => {
      const found = [...messages.values()].filter((m) => places.get(m.mailURI) === folder)
        .sort((a, b) => b.attribute.internalDate - a.attribute.internalDate);
      return { mail: found.slice(offset, offset + amount), totalCount: found.length };
    },
  };
  const server = startImap({ accounts: [account], authenticate: async (_, password) => password === 'test-password',
    tls: { key: await readFile(keyPath), cert: await readFile(certPath) }, maxAgeDays: 365, copyAsMove,
    listenHost: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  return { server, directory, places, actions, setFailNextMove: () => { failNextMove = true; } };
}

async function connect(port) {
  const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false });
  socket.setTimeout(5000, () => socket.destroy(new Error('Fixture timeout')));
  await once(socket, 'secureConnect');
  const lines = readline.createInterface({ input: socket, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const next = async () => {
    const { value, done } = await lines.next();
    if (done) throw new Error('Connection closed');
    return value;
  };
  await next();
  const command = async (tag, input) => {
    socket.write(`${tag} ${input}\r\n`);
    const output = [];
    for (;;) {
      const line = await next();
      output.push(line);
      if (line.startsWith(`${tag} `)) return output;
    }
  };
  assert.match((await command('L1', 'LOGIN "owner@example.test" "test-password"')).at(-1), /^L1 OK/);
  return { command, close: () => socket.destroy() };
}

test('IMAP MOVE, Trash, EXPUNGE and CLOSE update the provider and preserve other messages', async () => {
  const f = await fixture();
  const c = await connect(f.server.address().port);
  try {
    const selected = await c.command('A1', 'SELECT INBOX');
    assert.ok(selected.includes('* 3 EXISTS'));
    assert.match((await c.command('A2', 'CAPABILITY')).join(' '), /\bMOVE\b/);
    const moved = await c.command('A3', 'MOVE 1:2 Archive');
    assert.deepEqual(moved.filter((line) => line.endsWith(' EXPUNGE')), ['* 1 EXPUNGE', '* 1 EXPUNGE']);
    assert.deepEqual(f.actions, [['move', 'm1', 'archive-id'], ['move', 'm2', 'archive-id']]);
    assert.equal(f.places.get('m3'), 'inbox-id');
    assert.ok((await c.command('A4', 'SELECT Archive')).includes('* 2 EXISTS'));
    assert.match((await c.command('A5', 'UID MOVE 1 Trash')).at(-1), /^A5 OK/);
    assert.equal(f.places.get('m1'), 'trash-id');
    assert.ok((await c.command('A6', 'SELECT Trash')).includes('* 1 EXISTS'));
    assert.match((await c.command('A7', 'UID STORE 1 +FLAGS (\\Deleted)')).at(-1), /^A7 OK/);
    assert.match((await c.command('A8', 'UID FETCH 1 (FLAGS)')).join(' '), /\\Deleted/);
    assert.match((await c.command('A9', 'EXPUNGE')).at(-1), /^A9 OK/);
    assert.equal(f.places.has('m1'), false);
    assert.deepEqual(f.actions.at(-1), ['delete', 'm1']);
    assert.ok((await c.command('A10', 'SELECT INBOX')).includes('* 1 EXISTS'));
    assert.match((await c.command('A11', 'UID STORE 3 +FLAGS (\\Deleted)')).at(-1), /^A11 OK/);
    assert.match((await c.command('A12', 'CLOSE')).at(-1), /^A12 OK/);
    assert.equal(f.places.get('m3'), 'trash-id');
    assert.ok((await c.command('A13', 'SELECT Trash')).includes('* 1 EXISTS'));
  } finally {
    c.close();
    await new Promise((resolve) => f.server.close(resolve));
    await rm(f.directory, { recursive: true, force: true });
  }
});

test('a canceled deletion and a failed provider move leave mail in its original folder', async () => {
  const f = await fixture();
  const c = await connect(f.server.address().port);
  try {
    await c.command('B1', 'SELECT INBOX');
    assert.match((await c.command('B2', 'UID STORE 1 +FLAGS (\\Deleted)')).at(-1), /^B2 OK/);
    assert.match((await c.command('B2a', 'UNSELECT')).at(-1), /^B2a OK/);
    assert.ok((await c.command('B2b', 'SELECT INBOX')).includes('* 3 EXISTS'));
    assert.match((await c.command('B2c', 'UID FETCH 1 (FLAGS)')).join(' '), /\\Deleted/);
    assert.match((await c.command('B3', 'UID STORE 1 -FLAGS (\\Deleted)')).at(-1), /^B3 OK/);
    assert.match((await c.command('B4', 'EXPUNGE')).at(-1), /^B4 OK/);
    assert.equal(f.places.get('m1'), 'inbox-id');
    assert.match((await c.command('B4a', 'UID COPY 1 Trash')).at(-1), /^B4a NO/);
    assert.equal(f.places.get('m1'), 'inbox-id');
    f.setFailNextMove();
    assert.match((await c.command('B5', 'UID MOVE 1 Archive')).at(-1), /^B5 NO/);
    assert.equal(f.places.get('m1'), 'inbox-id');
    assert.match((await c.command('B6', 'UID SEARCH ALL')).join(' '), /\* SEARCH 1 2 3/);
    assert.deepEqual(f.actions, [['move', 'm1', 'archive-id']]);
    await c.command('B7', 'EXAMINE INBOX');
    assert.match((await c.command('B8', 'UID MOVE 1 Trash')).at(-1), /^B8 NO/);
    assert.match((await c.command('B9', 'UID STORE 1 +FLAGS (\\Deleted)')).at(-1), /^B9 NO/);
    assert.match((await c.command('B10', 'EXPUNGE')).at(-1), /^B10 NO/);
    assert.equal(f.places.get('m1'), 'inbox-id');
    await c.command('B11', 'SELECT INBOX');
    assert.match((await c.command('B12', 'UID STORE 2 +FLAGS (\\Deleted)')).at(-1), /^B12 OK/);
    const expunged = await c.command('B13', 'EXPUNGE');
    assert.ok(expunged.includes('* 2 EXPUNGE'));
    assert.equal(f.places.get('m2'), 'trash-id');
    assert.equal(f.places.get('m1'), 'inbox-id');
  } finally {
    c.close();
    await new Promise((resolve) => f.server.close(resolve));
    await rm(f.directory, { recursive: true, force: true });
  }
});

test('opt-in Apple Mail compatibility maps COPY to provider MOVE without deleting another message', async () => {
  const f = await fixture(true);
  const c = await connect(f.server.address().port);
  try {
    await c.command('C1', 'SELECT INBOX');
    const result = await c.command('C2', 'UID COPY 2 Trash');
    assert.match(result.at(-1), /^C2 OK/);
    assert.ok(result.includes('* 2 EXPUNGE'));
    assert.equal(f.places.get('m2'), 'trash-id');
    assert.equal(f.places.get('m1'), 'inbox-id');
    assert.equal(f.places.get('m3'), 'inbox-id');
    assert.ok((await c.command('C3', 'SELECT Trash')).includes('* 1 EXISTS'));
    await c.command('C4', 'EXAMINE INBOX');
    assert.match((await c.command('C5', 'UID COPY 1 Trash')).at(-1), /^C5 NO/);
    assert.equal(f.places.get('m1'), 'inbox-id');
  } finally {
    c.close();
    await new Promise((resolve) => f.server.close(resolve));
    await rm(f.directory, { recursive: true, force: true });
  }
});
