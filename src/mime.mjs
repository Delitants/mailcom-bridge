import { createHash } from 'node:crypto';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { parseHeaderValue } from 'nodemailer/lib/mime-funcs/index.js';

// Increment when the RFC 5322 bytes returned for an existing UID change.
export const MIME_REVISION = 2;

const quote = (value) => '"' + String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replace(/[\r\n]/g, ' ') + '"';
const splitMessage = (raw) => {
  const end = raw.indexOf('\r\n\r\n');
  if (end < 0) throw new Error('Composed message has no header delimiter');
  return { header: raw.subarray(0, end + 4), body: raw.subarray(end + 4) };
};
const parameters = (values) => {
  const pairs = Object.entries(values || {}).filter(([key, value]) => key && value !== undefined && value !== null);
  return pairs.length ? `(${pairs.map(([key, value]) => `${quote(key.toUpperCase())} ${quote(value)}`).join(' ')})` : 'NIL';
};
const nstring = (value) => value ? quote(value) : 'NIL';
const parsedHeader = (node, name, fallback = '') => parseHeaderValue(String(node.getHeader(name) || fallback));

function forceHtmlEncoding(node) {
  if (parsedHeader(node, 'Content-Type').value.toLowerCase() === 'text/html') {
    node.setHeader('Content-Transfer-Encoding', 'quoted-printable');
  }
  for (const child of node.childNodes || []) forceHtmlEncoding(child);
}

function composer({ id, mailHeader = {}, date, html, attachments = [] }) {
  const digest = createHash('sha256').update(id).digest('hex');
  const root = new MailComposer({
    from: mailHeader.from || 'unknown@example.invalid',
    to: mailHeader.to || [], cc: mailHeader.cc || [], bcc: mailHeader.bcc || [],
    subject: mailHeader.subject || '', date,
    messageId: `<${digest}@mailcom-bridge.local>`, baseBoundary: `bridge-${digest.slice(0, 24)}`,
    html, attachments,
  }).compile();
  forceHtmlEncoding(root);
  return root;
}

function structure(node, estimatedSize, attachmentMetadata) {
  const contentType = parsedHeader(node, 'Content-Type', 'text/plain');
  const [type = 'text', subtype = 'plain'] = contentType.value.toLowerCase().split('/');
  if (type === 'multipart') {
    const children = (node.childNodes || []).map((child) => structure(child, estimatedSize, attachmentMetadata));
    const typeParams = { ...contentType.params };
    if (node.boundary) typeParams.boundary ||= node.boundary;
    return `(${children.join(' ')} ${quote(subtype.toUpperCase())} ${parameters(typeParams)})`;
  }
  const contentId = String(node.getHeader('Content-ID') || '').replace(/^<|>$/g, '');
  const encoding = String(node.getHeader('Content-Transfer-Encoding') || '7bit').toUpperCase();
  const disposition = parsedHeader(node, 'Content-Disposition');
  const typeParams = { ...contentType.params };
  const dispositionParams = { ...disposition.params };
  if (node.filename) {
    typeParams.name ||= node.filename;
    dispositionParams.filename ||= node.filename;
  }
  const dispositionValue = disposition.value ? `(${quote(disposition.value.toUpperCase())} ${parameters(dispositionParams)})` : 'NIL';
  const sizeHint = Number(attachmentMetadata.find((item) => item.filename === node.filename)?.size);
  const size = Number.isSafeInteger(sizeHint) && sizeHint > 0 ? sizeHint : estimatedSize;
  const lines = Math.max(1, Math.ceil(size / 76));
  return `(${quote(type.toUpperCase())} ${quote(subtype.toUpperCase())} ${parameters(typeParams)} ${nstring(contentId)} NIL ${quote(encoding)} ${size}${type === 'text' ? ` ${lines}` : ''} NIL ${dispositionValue})`;
}

export async function describeMessage(input, attachmentMetadata = []) {
  const attachments = attachmentMetadata.map((item) => ({
    filename: item.filename || 'attachment', content: Buffer.alloc(0),
    contentType: item.contentType || 'application/octet-stream', cid: item.cid || undefined,
  }));
  const root = composer({ ...input, html: '<p></p>', attachments });
  const raw = await root.build();
  const estimatedSize = Math.max(1, Number(input.estimatedSize) || 1024);
  return {
    header: splitMessage(raw).header,
    structure: structure(root, estimatedSize, attachmentMetadata),
  };
}

export async function composeMessage(input) {
  const root = composer(input);
  const raw = await root.build();
  return { root, raw };
}

export function headerFields(header, names) {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const lines = header.toString('utf8').split('\r\n');
  const selected = [];
  let include = false;
  for (const line of lines) {
    if (!line) break;
    if (!/^[ \t]/.test(line)) include = wanted.has(line.split(':', 1)[0].toLowerCase());
    if (include) selected.push(line);
  }
  return Buffer.from(`${selected.join('\r\n')}\r\n\r\n`);
}

export async function bodySection(message, section) {
  if (section === '' || section === undefined) return message.raw;
  if (section === 'HEADER') return splitMessage(message.raw).header;
  if (section === 'TEXT') return splitMessage(message.raw).body;
  const match = /^(\d+(?:\.\d+)*)(?:\.(MIME|TEXT))?$/.exec(section);
  if (!match) return undefined;
  let node = message.root;
  const path = match[1].split('.').map(Number);
  if (!node.childNodes?.length && path.length === 1 && path[0] === 1) path.shift();
  for (const number of path) {
    node = node.childNodes?.[number - 1];
    if (!node) return undefined;
  }
  const part = splitMessage(await node.build());
  return match[2] === 'MIME' ? part.header : part.body;
}
