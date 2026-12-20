import assert from 'node:assert/strict';
import test from 'node:test';
import { simpleParser } from 'mailparser';
import { bodySection, composeMessage, describeMessage, headerFields } from '../src/mime.mjs';

const input = {
  id: 'fixture-mail-id',
  mailHeader: { from: 'sender@example.test', to: ['owner@example.test'], subject: 'HTML fixture' },
  date: new Date('2026-12-20T12:00:00Z'), estimatedSize: 1234,
};

test('IMAP MIME metadata matches a quoted-printable HTML body without fetching it', async () => {
  const html = `<html><body><table><tr><td>${'Words with spaces '.repeat(80)}</td></tr></table></body></html>`;
  const metadata = await describeMessage(input);
  const message = await composeMessage({ ...input, html });
  const header = await bodySection(message, 'HEADER');
  const body = await bodySection(message, 'TEXT');
  const parsed = await simpleParser(message.raw);

  assert.ok(metadata.header.equals(header));
  assert.match(metadata.structure, /"TEXT" "HTML" .* "QUOTED-PRINTABLE"/);
  assert.match(header.toString(), /Content-Transfer-Encoding: quoted-printable/i);
  assert.match(body.toString(), /=20|=\r\n/);
  assert.equal(parsed.html.includes('Words with spaces Words with spaces'), true);
  assert.equal(parsed.html.includes('=20'), false);
  assert.ok((await bodySection(message, '1')).equals(body));
  assert.match((await bodySection(message, '1.MIME')).toString(), /Content-Transfer-Encoding: quoted-printable/i);
  assert.match(headerFields(header, ['SUBJECT']).toString(), /^Subject: HTML fixture\r\n\r\n$/);
});

test('multipart metadata and numbered sections describe the same attachment', async () => {
  const attachment = { filename: 'test.txt', contentType: 'text/plain', content: Buffer.from('attachment fixture') };
  const metadata = await describeMessage(input, [{ filename: attachment.filename, contentType: attachment.contentType, size: attachment.content.length }]);
  const message = await composeMessage({ ...input, html: '<p>Hello</p>', attachments: [attachment] });
  const parsed = await simpleParser(message.raw);

  assert.ok(metadata.header.equals(await bodySection(message, 'HEADER')));
  assert.match(metadata.structure, /"MIXED" \("BOUNDARY"/);
  assert.match(metadata.structure, /"TEXT" "HTML" .* "QUOTED-PRINTABLE"/);
  assert.match(metadata.structure, /"ATTACHMENT" \("FILENAME" "test.txt"\)/);
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].content.toString(), 'attachment fixture');
  assert.match((await bodySection(message, '2.MIME')).toString(), /Content-Transfer-Encoding: base64/i);
  assert.equal(Buffer.from((await bodySection(message, '2')).toString().trim(), 'base64').toString(), 'attachment fixture');
});
