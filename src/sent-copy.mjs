import { createHash } from 'node:crypto';
import { DomUtils, parseDocument } from 'htmlparser2';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const emailList = (value) => {
  const entries = Array.isArray(value) ? value : value ? [value] : [];
  return [...new Set(entries.flatMap((entry) => String(entry).match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [])
    .map((address) => address.toLowerCase()))].sort();
};
const parsedAddresses = (field) => (field?.value || []).map((entry) => entry.address?.toLowerCase()).filter(Boolean).sort();
const visibleText = (html) => DomUtils.textContent(parseDocument(String(html || '')));
const normalizedText = (value) => String(value || '').normalize('NFKC').replace(/\s+/g, '');
const textOf = (parsed) => normalizedText(parsed.text || visibleText(parsed.html));

export function sentCopyKeys(raw, parsed) {
  const content = JSON.stringify({
    from: parsedAddresses(parsed.from), to: parsedAddresses(parsed.to), cc: parsedAddresses(parsed.cc),
    subject: parsed.subject || '', body: textOf(parsed),
    attachments: (parsed.attachments || []).map((item) => [item.filename || '', digest(item.content)]),
  });
  return [`raw:${digest(raw)}`, `content:${digest(content)}`];
}

export function rememberSentCopy(receipts, email, raw, parsed, providerId) {
  if (!providerId) return;
  const now = Date.now();
  for (const [key, receipt] of receipts) if (now - receipt.at > 3600_000) receipts.delete(key);
  const receipt = { providerId, at: now };
  for (const key of sentCopyKeys(raw, parsed)) receipts.set(`${email.toLowerCase()}:${key}`, receipt);
  while (receipts.size > 400) receipts.delete(receipts.keys().next().value);
}

export function sentCopyReceipt(receipts, email, raw, parsed) {
  for (const key of sentCopyKeys(raw, parsed)) {
    const receipt = receipts.get(`${email.toLowerCase()}:${key}`);
    if (receipt && Date.now() - receipt.at <= 3600_000) return receipt;
  }
  return undefined;
}

export async function matchesSavedSentCopy(parsed, candidate, client, accountEmail) {
  const header = candidate.mailHeader || {};
  const sentAt = Number(candidate.attribute?.internalDate || header.date);
  if (!Number.isFinite(sentAt) || Math.abs(Date.now() - sentAt) > 24 * 3600_000) return false;
  if (parsed.date && Math.abs(parsed.date.getTime() - sentAt) > 2 * 3600_000) return false;
  if (String(header.subject || '') !== String(parsed.subject || '')) return false;
  if (emailList(header.from)[0] !== accountEmail.toLowerCase() || parsedAddresses(parsed.from)[0] !== accountEmail.toLowerCase()) return false;
  if (JSON.stringify(emailList(header.to)) !== JSON.stringify(parsedAddresses(parsed.to))) return false;
  if (JSON.stringify(emailList(header.cc)) !== JSON.stringify(parsedAddresses(parsed.cc))) return false;
  const attachments = client.attachments.listFromMessage(candidate);
  if (attachments.length !== (parsed.attachments || []).length) return false;
  if (attachments.some((item, index) => String(item.filename || '') !== String(parsed.attachments[index].filename || ''))) return false;
  let body;
  try { body = await client.mail.getBody(candidate.attribute?.mailIdentifier || candidate.mailURI, { format: 'html', markRead: false }); }
  catch (error) { if (error.status === 404) return false; throw error; }
  return normalizedText(visibleText(body)) === textOf(parsed);
}
