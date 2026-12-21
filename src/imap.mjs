import tls from 'node:tls';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeMailId } from 'maildotcom-sdk';
import { simpleParser } from 'mailparser';
import { MIME_REVISION, bodySection, composeMessage, describeMessage, headerFields } from './mime.mjs';
import { matchesSavedCopy, rememberSavedCopy, savedCopyReceipt } from './saved-copy.mjs';

const capabilities = 'IMAP4rev1 IDLE MOVE NAMESPACE AUTH=PLAIN SPECIAL-USE';
const maxAppendBytes = 26 * 1024 * 1024;
const flatten = (items) => items.flatMap((f) => [f, ...flatten(f.folders || [])]);
const quote = (s) => '"' + String(s ?? '').replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll(/[\r\n]/g, ' ') + '"';
const idOf = (m) => m.attribute?.mailIdentifier || normalizeMailId(m.mailURI);
const atom = (s) => /^[A-Za-z0-9._+-]+$/.test(String(s)) ? String(s) : quote(s);
const dateOf = (m) => { const n = Number(m.mailHeader?.date); return new Date(Number.isFinite(n) && n > 0 ? n : Date.now()); };
const validTimestamp = (value) => { const n = Number(value); return Number.isFinite(n) && n > 0 ? n : undefined; };
const internalDateOf = (m) => validTimestamp(m.attribute?.internalDate);
const receivedDateOf = (m) => internalDateOf(m) ?? validTimestamp(m.mailHeader?.date);
const imapDate = (d) => `${String(d.getUTCDate()).padStart(2, '0')}-${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getUTCMonth()]}-${d.getUTCFullYear()} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')} +0000`;
const address = (a) => { const match = String(a ?? '').match(/<?([^<>\s@]+)@([^<>\s@]+)>?$/); return match ? `(NIL NIL ${quote(match[1])} ${quote(match[2])})` : 'NIL'; };
const addressList = (a) => { const values = Array.isArray(a) ? a : a ? [a] : []; return values.length ? `(${values.map(address).join(' ')})` : 'NIL'; };
const flags = (m, deleted = false) => `(${[m.attribute?.read && '\\Seen', m.attribute?.flagged && '\\Flagged', deleted && '\\Deleted'].filter(Boolean).join(' ')})`;
const folderName = (f) => {
  const type = f.attribute?.folderType?.toUpperCase();
  if (type === 'INBOX') return 'INBOX';
  if (type === 'SENT') return 'Sent';
  if (type === 'DRAFTS') return 'Drafts';
  if (type === 'TRASH') return 'Trash';
  if (type === 'SPAM') return 'Junk';
  return String(f.attribute?.folderFullname || f.attribute?.folderName || f.folderIdentifier).replace(/[\r\n]/g, ' ').replace(/^\/+|\/+$/g, '');
};
const special = (name) => ({ Sent: '\\Sent', Drafts: '\\Drafts', Trash: '\\Trash', Junk: '\\Junk' })[name] || '';
const envelope = (m, id) => {
  const h = m.mailHeader || {};
  return `(${quote(dateOf(m).toUTCString())} ${quote(h.subject || '')} ${addressList(h.from)} ${addressList(h.from)} ${addressList(h.from)} ${addressList(h.to)} ${addressList(h.cc)} ${addressList(h.bcc)} NIL ${quote(`<${createHash('sha256').update(id).digest('hex')}@mailcom-bridge.local>`)})`;
};
const mailboxArg = (s) => { const t = s.trim(); return t.startsWith('"') ? (t.match(/^"((?:\\.|[^"])*)"/)?.[1] || '').replace(/\\(["\\])/g, '$1') : t.split(/\s+/)[0]; };
const parseSet = (spec, max) => {
  const ranges = String(spec).split(',').map((part) => part.split(':').map((n) => n === '*' ? max : Number(n)));
  return (n) => ranges.some(([a, b]) => Number.isFinite(a) && Number.isFinite(b ?? a) && n >= Math.min(a, b ?? a) && n <= Math.max(a, b ?? a));
};
const assertBatchSuccess = (result, id) => {
  const outcomes = Object.entries(result || {});
  if (outcomes.length !== 1 || normalizeMailId(outcomes[0][0]) !== id ||
    !Number.isInteger(outcomes[0][1]?.status) || outcomes[0][1].status < 200 || outcomes[0][1].status >= 300) {
    throw new Error('Mail action was not confirmed by provider');
  }
};

export function startImap({ accounts, authenticate, tls: credentials, maxAgeDays = 365,
  readOnly = process.env.BRIDGE_READ_ONLY === '1', copyAsMove = false, sentReceipts = new Map(),
  listenHost = '0.0.0.0', port = 1993 }) {
  const pollMs = Math.max(10_000, Number(process.env.BRIDGE_POLL_MS) || 15_000);
  const diagnostic = process.env.BRIDGE_DIAG === '1';
  const draftReceipts = new Map();
  if (!Number.isSafeInteger(maxAgeDays) || maxAgeDays < 0 || maxAgeDays > 36500) throw new Error('Invalid BRIDGE_MAX_AGE_DAYS');
  const ageCutoff = () => maxAgeDays ? Date.now() - maxAgeDays * 86400000 : 0;
  const inWindow = (message, cutoff) => !cutoff || (receivedDateOf(message) ?? Infinity) >= cutoff;
  const byEmail = new Map(accounts.map((account) => [account.email.toLowerCase(), {
    ...account, mailboxes: new Map(), loadingStates: new Map(), folderCache: undefined, folderCacheAt: 0,
  }]));
  async function folders(account, force = false) {
    if (!force && account.folderCache && Date.now() - account.folderCacheAt < 60_000) return account.folderCache;
    account.folderCache = flatten(await account.client.folders.list()).filter((f) => f.folderIdentifier).map((f) => ({ id: f.folderIdentifier, name: folderName(f) }));
    account.folderCacheAt = Date.now();
    return account.folderCache;
  }
  async function loadPage(account, folder, offset, amount) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await account.listPage(folder.id, offset, amount); }
      catch (e) {
        console.error(JSON.stringify({ event: 'imap-list-page-error', folder: folder.name, offset, attempt: attempt + 1, type: e.name, status: e.status }));
        if (attempt === 2 || (e.status && e.status < 500)) throw e;
        await new Promise((resolve) => setTimeout(resolve, (attempt + 1) * 1000));
      }
    }
  }
  async function saveIndex(state) {
    const previous = state.saving?.catch(() => {}) || Promise.resolve();
    state.saving = previous.then(async () => {
      const data = JSON.stringify({ folderId: state.folderId, validity: state.validity, mimeRevision: MIME_REVISION, uidNext: state.uidNext,
        uids: [...state.byId.values()].map((row) => [row.id, row.uid]), deleted: [...state.deleted] });
      const temporary = `${state.indexFile}.${process.pid}.tmp`;
      await writeFile(temporary, data, { mode: 0o600 });
      await rename(temporary, state.indexFile);
    });
    return state.saving;
  }
  async function folderState(account, folder) {
    if (account.mailboxes.has(folder.id)) return account.mailboxes.get(folder.id);
    if (account.loadingStates.has(folder.id)) return account.loadingStates.get(folder.id);
    const loading = (async () => {
      await mkdir(account.indexRoot, { recursive: true, mode: 0o700 });
      const indexFile = join(account.indexRoot, `${createHash('sha256').update(folder.id).digest('hex')}.json`);
      let saved;
      try { saved = JSON.parse(await readFile(indexFile, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (saved && (saved.folderId !== folder.id || !Number.isSafeInteger(saved.validity) || !Array.isArray(saved.uids) ||
        (saved.deleted !== undefined && !Array.isArray(saved.deleted)))) throw new Error('Invalid IMAP UID index');
      if (saved?.mimeRevision > MIME_REVISION) throw new Error('IMAP UID index was written by a newer bridge');
      const revisionChanged = Boolean(saved && saved.mimeRevision !== MIME_REVISION);
      const byId = new Map((saved?.uids || []).map(([id, uid]) => [id, { id, uid }]));
      const highest = [...byId.values()].reduce((max, row) => Math.max(max, row.uid), 0);
      const previousValidity = saved?.validity || Math.floor(Date.now() / 1000);
      const state = { folderId: folder.id, indexFile,
        validity: revisionChanged ? Math.max(previousValidity + 1, Math.floor(Date.now() / 1000)) : previousValidity,
        uidNext: Math.max(saved?.uidNext || 1, highest + 1), byId, deleted: new Set(saved?.deleted || []), rows: [], at: 0 };
      account.mailboxes.set(folder.id, state);
      if (!saved || revisionChanged) await saveIndex(state);
      return state;
    })();
    account.loadingStates.set(folder.id, loading);
    try { return await loading; }
    finally { account.loadingStates.delete(folder.id); }
  }
  async function refresh(account, folder, force = false) {
    const state = await folderState(account, folder);
    if (!force && Date.now() - state.at < 30_000) return state;
    if (state.loading) return state.loading;
    state.loading = (async () => {
    const cutoff = ageCutoff();
    const first = await loadPage(account, folder, 0, 1000);
    const total = Math.max(0, Number(first.totalCount ?? first.mail?.length ?? 0));
    if (total > 200000) throw new Error('Mailbox exceeds bridge limit');
    let pages;
    if (maxAgeDays) {
      pages = [...(first.mail || [])];
      let page = first.mail || [];
      for (let offset = 1000; offset < total && page.length && (internalDateOf(page.at(-1)) ?? Infinity) >= cutoff; offset += 1000) {
        page = (await loadPage(account, folder, offset, 1000)).mail || [];
        pages.push(...page);
      }
    } else {
      const offsets = [];
      for (let offset = 1000; offset < total; offset += 1000) offsets.push(offset);
      const batches = new Array(offsets.length);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, offsets.length) }, async () => {
        while (next < offsets.length) {
          const index = next++;
          batches[index] = (await loadPage(account, folder, offsets[index], 1000)).mail || [];
        }
      }));
      pages = [first.mail || [], ...batches].flat();
    }
    const seenIds = new Set();
    const rows = [];
    let added = 0;
    for (const message of pages.reverse()) {
      if (!inWindow(message, cutoff)) continue;
      const id = idOf(message);
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      let row = state.byId.get(id);
      if (!row) { row = { id, uid: state.uidNext++, message }; state.byId.set(id, row); added++; }
      else row.message = message;
      rows.push(row);
    }
    if (added) await saveIndex(state);
    state.rows = rows.sort((left, right) => left.uid - right.uid);
    state.providerCount = total;
    state.headId = first.mail?.[0] ? idOf(first.mail[0]) : undefined;
    state.at = Date.now();
    state.headAt = state.at;
    return state;
    })();
    try { return await state.loading; }
    finally { state.loading = undefined; }
  }
  async function checkHead(account, folder) {
    const state = account.mailboxes.get(folder.id);
    if (!state) return refresh(account, folder);
    if (state.loading) await state.loading;
    if (state.headLoading) return state.headLoading;
    if (Date.now() - (state.headAt || 0) < pollMs) return state;
    state.headLoading = (async () => {
      const page = await loadPage(account, folder, 0, 50);
      const head = page.mail || [];
      const total = Number(page.totalCount ?? head.length);
      const oldProviderCount = state.providerCount ?? state.rows.length;
      const oldHeadId = state.headId;
      const anchor = oldHeadId ? head.findIndex((m) => idOf(m) === oldHeadId) : head.length;
      if (total < oldProviderCount || (oldHeadId && anchor < 0) || (!oldHeadId && total > head.length) || (oldHeadId && oldProviderCount + anchor !== total)) {
        return refresh(account, folder, true);
      }
      const cutoff = ageCutoff();
      const newMessages = oldHeadId ? head.slice(0, anchor) : head;
      let added = 0;
      for (const message of newMessages.reverse()) {
        if (!inWindow(message, cutoff)) continue;
        const id = idOf(message);
        let row = state.byId.get(id);
        if (!row) { row = { id, uid: state.uidNext++, message }; state.byId.set(id, row); added++; }
        else row.message = message;
        if (!state.rows.some((existing) => existing.id === id)) state.rows.push(row);
      }
      if (added) await saveIndex(state);
      for (const message of head) {
        const row = state.byId.get(idOf(message));
        if (row) row.message = message;
      }
      state.rows = state.rows.filter((row) => inWindow(row.message, cutoff)).sort((a, b) => a.uid - b.uid);
      state.providerCount = total;
      state.headId = head[0] ? idOf(head[0]) : undefined;
      state.headAt = Date.now();
      return state;
    })();
    try { return await state.headLoading; }
    finally { state.headLoading = undefined; }
  }
  const mimeInput = (row) => ({ id: row.id, mailHeader: row.message.mailHeader,
    date: dateOf(row.message), estimatedSize: Number(row.message.attribute?.size) || 1024 });
  const attachmentMetadata = (account, row) => account.client.attachments.listFromMessage(row.message)
    .filter((item) => item.attachmentURI)
    .map((item) => ({ ...item, filename: item.filename || 'attachment',
      contentType: item.contentType || 'application/octet-stream', cid: item.contentId || undefined,
      size: Number(item.size || item.attachmentSize) || undefined }));
  async function rawMessage(account, row) {
    const html = await account.client.mail.getBody(row.id, { format: 'html', markRead: false });
    const attachments = [];
    for (const a of attachmentMetadata(account, row)) {
      const downloaded = await account.client.attachments.download(row.id, a.attachmentURI);
      attachments.push({ filename: a.filename, content: Buffer.from(downloaded.data), contentType: a.contentType, cid: a.cid });
    }
    return composeMessage({ ...mimeInput(row), html, attachments });
  }

  const server = tls.createServer(credentials, (socket) => {
    socket.setNoDelay(true);
    const connectionId = Math.random().toString(36).slice(2, 9);
    if (diagnostic) console.log(JSON.stringify({ event: 'imap-connect', connectionId }));
    let input = Buffer.alloc(0);
    let queue = Promise.resolve();
    let pendingAppend;
    const partialCache = new Map();
    let partialCacheBytes = 0;
    const cacheLimit = 32 * 1024 * 1024;
    const cacheCost = (data) => data.raw.length * 2;
    const removePartial = (id) => {
      const entry = partialCache.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      partialCache.delete(id);
      partialCacheBytes -= cacheCost(entry.data);
    };
    const clearPartialCache = () => { for (const id of partialCache.keys()) removePartial(id); };
    const rememberPartial = (id, data) => {
      const entry = { data };
      entry.timer = setTimeout(() => { if (partialCache.get(id) === entry) removePartial(id); }, 120_000);
      entry.timer.unref();
      partialCache.set(id, entry);
      partialCacheBytes += cacheCost(data);
    };
    async function messageForFetch(row, partial) {
      const cached = partialCache.get(row.id);
      if (cached) {
        removePartial(row.id);
        rememberPartial(row.id, cached.data);
        return cached.data;
      }
      const data = await rawMessage(account, row);
      if (partial && cacheCost(data) <= cacheLimit) {
        while (partialCache.size >= 4 || partialCacheBytes + cacheCost(data) > cacheLimit) {
          const oldest = partialCache.keys().next().value;
          removePartial(oldest);
        }
        rememberPartial(row.id, data);
      }
      return data;
    }
    let authenticated = false;
    let account;
    let selected;
    let selectedFolder;
    let selectedReadOnly = true;
    let knownCount = 0;
    let idleTag;
    let idleTimer;
    let plainTag;
    const send = (s) => socket.write(s + '\r\n');
    const ok = (tag, text = 'OK') => send(`${tag} OK ${text}`);
    const no = (tag, text = 'Command failed') => send(`${tag} NO ${text}`);
    const checkAuth = async (method, user, password) => {
      const candidate = byEmail.get(String(user ?? '').trim().toLowerCase());
      const allowed = Boolean(candidate && await authenticate(candidate, password));
      account = allowed ? candidate : undefined;
      if (diagnostic) console.log(JSON.stringify({ event: 'imap-auth', connectionId, method, result: allowed ? 'ok' : 'denied' }));
      return allowed;
    };
    const current = () => { if (!authenticated || !account) throw new Error('Authenticate first'); if (!selected) throw new Error('Select a mailbox first'); };
    const invalidateFolder = (folder) => {
      const state = folder && account.mailboxes.get(folder.id);
      if (state) { state.at = 0; state.headAt = 0; }
    };
    async function removeSelected(index, destination, reportExpunge) {
      const row = selected.rows[index];
      selected.rows.splice(index, 1);
      selected.byId.delete(row.id);
      selected.deleted.delete(row.id);
      selected.providerCount = Math.max(0, (selected.providerCount ?? selected.rows.length + 1) - 1);
      selected.at = 0;
      selected.headAt = 0;
      selected.headId = undefined;
      removePartial(row.id);
      invalidateFolder(destination);
      await saveIndex(selected);
      knownCount = selected.rows.length;
      if (reportExpunge) send(`* ${index + 1} EXPUNGE`);
    }
    async function expunge(reportExpunge = true, uidSet) {
      if (!selected.rows.some((row) => selected.deleted.has(row.id))) return;
      const trash = selectedFolder.name === 'Trash';
      const destination = trash ? undefined : (await folders(account)).find((f) => f.name === 'Trash');
      if (!trash && !destination) throw new Error('Trash folder is unavailable');
      const include = uidSet ? parseSet(uidSet, selected.uidNext - 1) : () => true;
      for (let index = 0; index < selected.rows.length;) {
        const row = selected.rows[index];
        if (!selected.deleted.has(row.id) || !include(row.uid)) { index++; continue; }
        if (trash) await account.client.actions.deletePermanent(row.id);
        else assertBatchSuccess(await account.client.actions.moveToTrash(row.id), row.id);
        await removeSelected(index, destination, reportExpunge);
      }
    }
    async function write(data) {
      if (socket.destroyed) throw new Error('IMAP connection closed');
      if (socket.write(data)) return;
      await new Promise((resolve, reject) => {
        const cleanup = () => { socket.off('drain', drained); socket.off('close', closed); socket.off('error', failed); };
        const drained = () => { cleanup(); resolve(); };
        const closed = () => { cleanup(); reject(new Error('IMAP connection closed')); };
        const failed = (error) => { cleanup(); reject(error); };
        socket.once('drain', drained);
        socket.once('close', closed);
        socket.once('error', failed);
      });
    }
    function finishIdle() { if (idleTimer) clearInterval(idleTimer); idleTimer = undefined; if (idleTag) { ok(idleTag, 'IDLE completed'); idleTag = undefined; } }
    async function updateSelected() {
      if (!selectedFolder) return;
      selected = await checkHead(account, selectedFolder);
      if (selected.rows.length < knownCount) {
        send('* BYE Mailbox changed; reconnect');
        socket.end();
      } else if (selected.rows.length > knownCount) {
        knownCount = selected.rows.length;
        send(`* ${knownCount} EXISTS`);
      }
    }
    async function command(line, appendLiteral) {
      if (plainTag) {
        const tag = plainTag; plainTag = undefined;
        const parts = Buffer.from(line, 'base64').toString('utf8').split('\0');
        authenticated = await checkAuth('PLAIN', parts.at(-2), parts.at(-1));
        return authenticated ? ok(tag, 'Authenticated') : no(tag, 'Authentication failed');
      }
      if (idleTag) { if (line.toUpperCase() === 'DONE') return finishIdle(); return; }
      const match = line.match(/^([^\s]+)\s+([A-Za-z]+)(?:\s+(.*))?$/);
      if (!match) return send('* BAD Invalid command');
      const [, tag, verbRaw, args = ''] = match;
      const verb = verbRaw.toUpperCase();
      if (diagnostic && verb !== 'LOGIN' && verb !== 'AUTHENTICATE') console.log(JSON.stringify({ event: 'imap-command', connectionId, verb, uidOp: verb === 'UID' ? args.split(/\s+/, 1)[0]?.toUpperCase() : undefined }));
      try {
        if (verb === 'CAPABILITY') { send(`* CAPABILITY ${capabilities}`); return ok(tag); }
        if (verb === 'NOOP') { if (authenticated && selectedFolder) await updateSelected(); return ok(tag); }
        if (verb === 'LOGOUT') { send('* BYE Logging out'); ok(tag); socket.end(); return; }
        if (verb === 'ID') { send('* ID ("name" "mailcom-bridge" "version" "0.2")'); return ok(tag); }
        if (verb === 'LOGIN') {
          if (authenticated) return no(tag, 'Already authenticated');
          const parts = args.match(/^((?:"(?:\\.|[^"])*"|\S+))\s+((?:"(?:\\.|[^"])*"|\S+))$/);
          if (!parts) return no(tag, 'Invalid login');
          authenticated = await checkAuth('LOGIN', mailboxArg(parts[1]), mailboxArg(parts[2]));
          return authenticated ? ok(tag, 'Authenticated') : no(tag, 'Authentication failed');
        }
        if (verb === 'AUTHENTICATE') {
          if (authenticated) return no(tag, 'Already authenticated');
          const parts = args.split(/\s+/);
          if (parts[0]?.toUpperCase() !== 'PLAIN') return no(tag, 'Unsupported authentication');
          if (parts[1]) {
            const values = Buffer.from(parts[1], 'base64').toString('utf8').split('\0');
            authenticated = await checkAuth('PLAIN', values.at(-2), values.at(-1));
            return authenticated ? ok(tag, 'Authenticated') : no(tag, 'Authentication failed');
          }
          plainTag = tag; send('+'); return;
        }
        if (!authenticated || !account) return no(tag, 'Authenticate first');
        if (verb === 'APPEND') {
          if (readOnly) return no(tag, 'Mailbox is read-only');
          if (appendLiteral === undefined) return no(tag, 'APPEND requires a message literal');
          const parts = args.match(/^((?:"(?:\\.|[^"])*"|\S+))(?:\s+\([^)]*\))?(?:\s+"(?:\\.|[^"])*")?\s+\{\d+\+?\}$/);
          if (!parts) return no(tag, 'Invalid APPEND');
          const folder = (await folders(account)).find((item) => item.name.toUpperCase() === mailboxArg(parts[1]).toUpperCase());
          if (!folder) return no(tag, 'Mailbox not found');
          if (folder.name !== 'Sent' && folder.name !== 'Drafts') return no(tag, 'APPEND is supported only for Sent and Drafts');
          const parsed = await simpleParser(appendLiteral);
          const receipts = folder.name === 'Sent' ? sentReceipts : draftReceipts;
          const receipt = savedCopyReceipt(receipts, account.email, appendLiteral, parsed);
          let saved = false;
          const attempts = folder.name === 'Sent' ? 3 : 1;
          for (let attempt = 0; attempt < attempts && !saved; attempt++) {
            const page = await loadPage(account, folder, 0, 100);
            const candidates = page.mail || [];
            if (receipt) saved = candidates.some((item) => idOf(item) === normalizeMailId(receipt.providerId));
            if (!saved) {
              for (const candidate of candidates) {
                if (await matchesSavedCopy(parsed, candidate, account.client, account.email)) { saved = true; break; }
              }
            }
            if (!saved && attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
          }
          if (!saved && folder.name === 'Drafts') {
            const sender = parsed.from?.value?.[0]?.address;
            if (sender && sender.toLowerCase() !== account.email) return no(tag, 'From address must match authenticated account');
            const addresses = (field) => (field?.value || []).map((item) => item.address).filter(Boolean);
            const attachments = (parsed.attachments || []).map((item) => ({
              filename: item.filename || 'attachment', contentType: item.contentType, data: item.content,
            }));
            const htmlBody = parsed.html || `<pre>${String(parsed.text || '').replace(/[&<>]/g,
              (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char])}</pre>`;
            const created = await account.client.drafts.create({ from: account.email, to: addresses(parsed.to),
              cc: addresses(parsed.cc), bcc: addresses(parsed.bcc), subject: parsed.subject || '', htmlBody, attachments });
            const createdId = created.attribute?.mailIdentifier || (created.mailURI && normalizeMailId(created.mailURI));
            rememberSavedCopy(draftReceipts, account.email, appendLiteral, parsed, createdId);
            saved = true;
          }
          if (!saved) return no(tag, 'Sent copy was not found on mail.com');
          invalidateFolder(folder);
          return ok(tag, 'APPEND completed');
        }
        if (verb === 'NAMESPACE') { send('* NAMESPACE (("" "/")) NIL NIL'); return ok(tag); }
        if (verb === 'LIST' || verb === 'LSUB' || verb === 'XLIST') {
          const pattern = mailboxArg(args.replace(/^((?:"(?:\\.|[^"])*"|\S+))\s+/, '')) || '*';
          const names = await folders(account);
          for (const f of names) {
            if (pattern !== '*' && pattern !== '%' && pattern.toUpperCase() !== f.name.toUpperCase()) continue;
            send(`* ${verb === 'LSUB' ? 'LSUB' : 'LIST'} (\\HasNoChildren${special(f.name) ? ' ' + special(f.name) : ''}) "/" ${quote(f.name)}`);
          }
          return ok(tag);
        }
        if (verb === 'SELECT' || verb === 'EXAMINE') {
          const name = mailboxArg(args);
          const folder = (await folders(account)).find((f) => f.name.toUpperCase() === name.toUpperCase());
          if (!folder) return no(tag, 'Mailbox not found');
          const selectStarted = Date.now();
          clearPartialCache();
          selected = await refresh(account, folder);
          selectedFolder = folder;
          selectedReadOnly = readOnly || verb === 'EXAMINE';
          knownCount = selected.rows.length;
          if (diagnostic) console.log(JSON.stringify({ event: 'imap-select', connectionId, folder: folder.name, messages: knownCount, validity: selected.validity, seconds: (Date.now() - selectStarted) / 1000 }));
          send('* FLAGS (\\Seen \\Flagged \\Deleted)');
          send(`* OK [PERMANENTFLAGS ${selectedReadOnly ? '()' : '(\\Seen \\Deleted)'}]`);
          send(`* ${selected.rows.length} EXISTS`);
          send('* 0 RECENT');
          send(`* OK [UIDVALIDITY ${selected.validity}]`);
          send(`* OK [UIDNEXT ${selected.uidNext}]`);
          const unseen = selected.rows.findIndex((r) => !r.message.attribute?.read);
          if (unseen >= 0) send(`* OK [UNSEEN ${unseen + 1}]`);
          return ok(tag, selectedReadOnly ? '[READ-ONLY] Selection completed' : '[READ-WRITE] SELECT completed');
        }
        if (verb === 'STATUS') {
          const name = mailboxArg(args);
          const folder = (await folders(account)).find((f) => f.name.toUpperCase() === name.toUpperCase());
          if (!folder) return no(tag, 'Mailbox not found');
          const s = await refresh(account, folder);
          const values = args.match(/\(([^)]*)\)/)?.[1]?.toUpperCase().split(/\s+/) || [];
          const properties = { MESSAGES: s.rows.length, RECENT: 0, UIDNEXT: s.uidNext, UIDVALIDITY: s.validity, UNSEEN: s.rows.filter((r) => !r.message.attribute?.read).length };
          send(`* STATUS ${quote(folder.name)} (${values.filter((v) => v in properties).map((v) => `${v} ${properties[v]}`).join(' ')})`);
          return ok(tag);
        }
        if (verb === 'IDLE') {
          idleTag = tag; send('+ idling');
          idleTimer = setInterval(() => { queue = queue.then(updateSelected).catch((e) => console.error(JSON.stringify({ event: 'imap-idle-error', type: e.name }))); }, pollMs);
          return;
        }
        if (verb === 'CLOSE' || verb === 'UNSELECT') {
          if (verb === 'CLOSE' && selected && !selectedReadOnly) await expunge(false);
          clearPartialCache(); selected = undefined; selectedFolder = undefined; selectedReadOnly = true; knownCount = 0;
          return ok(tag);
        }
        const uidMatch = verb === 'UID' && args.match(/^([A-Za-z]+)\s+(.*)$/);
        const op = uidMatch ? uidMatch[1].toUpperCase() : verb;
        const rest = uidMatch ? uidMatch[2] : args;
        const byUid = Boolean(uidMatch);
        if (['SEARCH', 'FETCH', 'STORE', 'CHECK', 'MOVE', 'COPY', 'EXPUNGE'].includes(op)) current();
        if (op === 'CHECK') return ok(tag);
        if (op === 'EXPUNGE') {
          if (selectedReadOnly) return no(tag, 'Mailbox is read-only');
          if (byUid && !/^\d[\d*:,.]*$/.test(rest)) return no(tag, 'Invalid UID set');
          await expunge(true, byUid ? rest : undefined);
          return ok(tag, 'EXPUNGE completed');
        }
        if (op === 'MOVE' || (op === 'COPY' && copyAsMove)) {
          if (selectedReadOnly) return no(tag, 'Mailbox is read-only');
          const parts = rest.match(/^([^\s]+)\s+([\s\S]+)$/);
          if (!parts) return no(tag, 'Invalid MOVE');
          const destinationName = mailboxArg(parts[2]);
          const destination = (await folders(account)).find((f) => f.name.toUpperCase() === destinationName.toUpperCase());
          if (!destination) return no(tag, 'Mailbox not found');
          if (destination.id === selectedFolder.id) return ok(tag, 'MOVE completed');
          if (op === 'COPY') console.log(JSON.stringify({ event: 'imap-copy-as-move', accountId: account.id?.slice(0, 12) }));
          const include = parseSet(parts[1], byUid ? selected.uidNext - 1 : selected.rows.length);
          const matchingIds = new Set(selected.rows.filter((row, index) => include(byUid ? row.uid : index + 1)).map((row) => row.id));
          for (let index = 0; index < selected.rows.length;) {
            const row = selected.rows[index];
            if (!matchingIds.has(row.id)) { index++; continue; }
            if (destination.name === 'Trash') assertBatchSuccess(await account.client.actions.moveToTrash(row.id), row.id);
            else assertBatchSuccess(await account.client.actions.moveToFolder(row.id, destination.id), row.id);
            await removeSelected(index, destination, true);
          }
          return ok(tag, 'MOVE completed');
        }
        if (op === 'SEARCH') {
          const criteria = rest.toUpperCase().replace(/^CHARSET\s+\S+\s+/, '');
          let rows = selected.rows;
          if (/\bUNSEEN\b/.test(criteria)) rows = rows.filter((r) => !r.message.attribute?.read);
          if (/\bSEEN\b/.test(criteria) && !/\bUNSEEN\b/.test(criteria)) rows = rows.filter((r) => r.message.attribute?.read);
          const uidSet = criteria.match(/\bUID\s+([\d*:,.]+)/)?.[1];
          if (uidSet) { const include = parseSet(uidSet, selected.uidNext - 1); rows = rows.filter((r) => include(r.uid)); }
          send(`* SEARCH ${rows.map((r) => byUid ? r.uid : selected.rows.indexOf(r) + 1).join(' ')}`.trimEnd());
          return ok(tag);
        }
        if (op === 'FETCH') {
          const parts = rest.match(/^([^\s]+)\s+([\s\S]+)$/);
          if (!parts) return no(tag, 'Invalid FETCH');
          const max = byUid ? selected.uidNext - 1 : selected.rows.length;
          const include = parseSet(parts[1], max);
          const request = parts[2].replace(/^\(|\)$/g, '').toUpperCase();
          const bodyTokens = [...request.matchAll(/BODY(?:\.PEEK)?\[([^\]]*)\](?:<([0-9]+)(?:\.([0-9]+))?>)?|(?<![A-Z0-9_.])RFC822(?:\.HEADER|\.TEXT)?(?![A-Z0-9_.])/g)];
          const wantUid = byUid || /\bUID\b/.test(request);
          const wantFlags = /\bFLAGS\b/.test(request) || request === 'ALL' || request === 'FAST' || request === 'FULL';
          const wantDate = /\bINTERNALDATE\b/.test(request) || request === 'ALL' || request === 'FULL';
          const wantSize = /\bRFC822\.SIZE\b/.test(request) || request === 'ALL' || request === 'FAST' || request === 'FULL';
          const wantEnvelope = /\bENVELOPE\b/.test(request) || request === 'ALL' || request === 'FULL';
          const wantStructure = /\bBODYSTRUCTURE\b/.test(request) || request === 'FULL';
          const matches = selected.rows.flatMap((row, index) => include(byUid ? row.uid : index + 1) ? [[row, index]] : []);
          const matching = matches.length;
          const fetchStarted = Date.now();
          if (diagnostic) console.log(JSON.stringify({ event: 'imap-fetch-start', connectionId, matching, request: request.slice(0, 220) }));
          async function buildFetch(row, i) {
            const m = row.message;
            const items = [];
            let metadata;
            const getMetadata = async () => {
              metadata ||= describeMessage(mimeInput(row), attachmentMetadata(account, row));
              return metadata;
            };
            if (wantUid) items.push(`UID ${row.uid}`);
            if (wantFlags) items.push(`FLAGS ${flags(m, selected.deleted.has(row.id))}`);
            if (wantDate) items.push(`INTERNALDATE ${quote(imapDate(dateOf(m)))}`);
            if (wantSize) items.push(`RFC822.SIZE ${Number(m.attribute?.size || m.attribute?.estimatedSize || m.size || 1024)}`);
            if (wantEnvelope) items.push(`ENVELOPE ${envelope(m, row.id)}`);
            if (wantStructure) items.push(`BODYSTRUCTURE ${(await getMetadata()).structure}`);
            const literals = [];
            let message;
            for (const token of bodyTokens) {
              const whole = token[0];
              const section = token[1]?.toUpperCase();
              let data;
              if (section?.startsWith('HEADER.FIELDS')) {
                const fields = section.match(/\(([^)]*)\)/)?.[1]?.split(/\s+/) || [];
                data = headerFields((await getMetadata()).header, fields);
              } else if (section === 'HEADER' || whole === 'RFC822.HEADER') {
                data = (await getMetadata()).header;
              } else {
                message ||= await messageForFetch(row, token[2] !== undefined);
                if (section === 'TEXT' || whole === 'RFC822.TEXT') {
                  data = await bodySection(message, 'TEXT');
                } else if (section === undefined || whole === 'RFC822') data = message.raw;
                else data = await bodySection(message, section);
              }
              const name = whole.startsWith('RFC822') ? whole : `BODY[${token[1] || ''}]${token[2] ? `<${Number(token[2])}>` : ''}`;
              if (data === undefined) { literals.push({ name, nil: true }); continue; }
              const offset = Number(token[2] || 0);
              if (token[3]) data = data.subarray(offset, offset + Number(token[3]));
              else if (token[2]) data = data.subarray(offset);
              literals.push({ name, data });
            }
            const response = [Buffer.from(`* ${i + 1} FETCH (${items.join(' ')}${items.length && literals.length ? ' ' : ''}`)];
            for (let j = 0; j < literals.length; j++) {
              const { name, data, nil } = literals[j];
              if (nil) response.push(Buffer.from(`${name} NIL`));
              else response.push(Buffer.from(`${name} {${data.length}}\r\n`), data);
              if (j < literals.length - 1) response.push(Buffer.from(' '));
            }
            response.push(Buffer.from(')\r\n'));
            return Buffer.concat(response);
          }
          const pending = new Map();
          let next = 0;
          const start = (index) => {
            const [row, position] = matches[index];
            pending.set(index, buildFetch(row, position).then((data) => ({ data }), (error) => ({ error })));
          };
          while (next < Math.min(3, matches.length)) start(next++);
          for (let index = 0; index < matches.length; index++) {
            const result = await pending.get(index);
            pending.delete(index);
            if (result.error) throw result.error;
            if (next < matches.length) start(next++);
            await write(result.data);
          }
          if (diagnostic) console.log(JSON.stringify({ event: 'imap-fetch-done', connectionId, matching, seconds: (Date.now() - fetchStarted) / 1000 }));
          return ok(tag);
        }
        if (op === 'STORE') {
          if (selectedReadOnly) return no(tag, 'Mailbox is read-only');
          const parts = rest.match(/^([^\s]+)\s+([+-]?FLAGS(?:\.SILENT)?)\s+\(?([^)]*)\)?$/i);
          if (!parts) return no(tag, 'Invalid STORE');
          const requestedFlags = parts[3].trim().split(/\s+/).filter(Boolean);
          if (requestedFlags.some((flag) => !['\\SEEN', '\\DELETED'].includes(flag.toUpperCase()))) return no(tag, 'Unsupported flag');
          const include = parseSet(parts[1], byUid ? selected.uidNext - 1 : selected.rows.length);
          const requested = new Set(requestedFlags.map((flag) => flag.toUpperCase()));
          const nextFlag = (before, name) => parts[2].startsWith('+') ? before || requested.has(name)
            : parts[2].startsWith('-') ? before && !requested.has(name) : requested.has(name);
          for (let i = 0; i < selected.rows.length; i++) {
            const row = selected.rows[i];
            if (!include(byUid ? row.uid : i + 1)) continue;
            const before = Boolean(row.message.attribute?.read);
            const after = nextFlag(before, '\\SEEN');
            if (after !== before) {
              await (after ? account.client.actions.markRead(row.id) : account.client.actions.markUnread(row.id));
              row.message.attribute ||= {}; row.message.attribute.read = after;
            }
            const wasDeleted = selected.deleted.has(row.id);
            const isDeleted = nextFlag(wasDeleted, '\\DELETED');
            if (isDeleted !== wasDeleted) {
              if (isDeleted) selected.deleted.add(row.id); else selected.deleted.delete(row.id);
              await saveIndex(selected);
            }
            if (!/\.SILENT/i.test(parts[2])) send(`* ${i + 1} FETCH (FLAGS ${flags(row.message, isDeleted)}${byUid ? ` UID ${row.uid}` : ''})`);
          }
          return ok(tag);
        }
        return no(tag, 'Unsupported command');
      } catch (e) {
        console.error(JSON.stringify({ event: 'imap-error', command: verb, type: e.name, status: e.status }));
        return no(tag, 'Remote mailbox unavailable');
      }
    }
    socket.setTimeout(15 * 60_000, () => socket.end());
    socket.on('error', () => {});
    socket.on('close', () => { if (idleTimer) clearInterval(idleTimer); clearPartialCache(); if (diagnostic) console.log(JSON.stringify({ event: 'imap-close', connectionId })); });
    socket.on('data', (data) => {
      input = input.length ? Buffer.concat([input, data]) : data;
      const enqueue = (line, literal) => {
        queue = queue.then(() => command(line, literal)).catch((e) => console.error(JSON.stringify({ event: 'imap-command-error', type: e.name })));
      };
      for (;;) {
        if (pendingAppend) {
          if (pendingAppend.remaining) {
            const count = Math.min(input.length, pendingAppend.remaining);
            if (!count) return;
            pendingAppend.chunks.push(input.subarray(0, count));
            pendingAppend.remaining -= count;
            input = input.subarray(count);
            if (pendingAppend.remaining) return;
          }
          if (input.length < 2) return;
          if (input[0] !== 13 || input[1] !== 10) { socket.end('* BAD Invalid APPEND literal framing\r\n'); return; }
          input = input.subarray(2);
          const append = pendingAppend;
          pendingAppend = undefined;
          enqueue(append.line, Buffer.concat(append.chunks, append.size));
          continue;
        }
        const end = input.indexOf('\r\n');
        if (end < 0) {
          if (input.length > 65536) socket.end('* BYE Command too long\r\n');
          return;
        }
        if (end > 65536) { socket.end('* BYE Command too long\r\n'); return; }
        const line = input.subarray(0, end).toString('utf8');
        input = input.subarray(end + 2);
        const append = line.match(/^([^\s]+)\s+APPEND\s+.*\{(\d+)(\+)?\}$/i);
        if (append) {
          const size = Number(append[2]);
          if (!Number.isSafeInteger(size) || size > maxAppendBytes) {
            socket.end(`${append[1]} NO APPEND literal too large\r\n`);
            return;
          }
          pendingAppend = { line, size, remaining: size, chunks: [] };
          if (!append[3]) send('+ Ready for literal data');
          continue;
        }
        enqueue(line);
      }
    });
    send(`* OK [CAPABILITY ${capabilities}] mail.com pass-through bridge ready`);
  });
  server.on('tlsClientError', (error) => console.error(JSON.stringify({ event: 'imap-tls-error', code: error.code })));
  server.listen(port, listenHost, () => console.log(`IMAP TLS listening on ${server.address().port}`));
  return server;
}
