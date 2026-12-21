import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import { startImap } from './imap.mjs';
import { rememberSavedCopy } from './saved-copy.mjs';

const addresses = (parsed) => parsed?.value?.map((value) => value.address).filter(Boolean) ?? [];

export function startBridge({ accounts, authenticate, tls, maxAgeDays = 365,
  readOnly = false, copyAsMove = process.env.BRIDGE_COPY_AS_MOVE === '1',
  sentReceipts = new Map(),
  listenHost = '0.0.0.0', imapPort = 1993, smtpPort = 1587 }) {
  const byEmail = new Map(accounts.map((account) => [account.email.toLowerCase(), account]));
  const imap = startImap({ accounts, authenticate, tls, maxAgeDays, readOnly, copyAsMove, sentReceipts, listenHost, port: imapPort });
  const smtp = new SMTPServer({
    secure: true, key: tls.key, cert: tls.cert, authMethods: ['PLAIN', 'LOGIN'],
    disabledCommands: ['STARTTLS'], size: 25 * 1024 * 1024,
    async onAuth(auth, session, done) {
      const account = byEmail.get(String(auth.username ?? '').trim().toLowerCase());
      try {
        if (!account || !(await authenticate(account, auth.password))) throw new Error('Authentication failed');
        done(null, { user: account.email });
      } catch { done(new Error('Authentication failed')); }
    },
    async onData(stream, session, done) {
      try {
        if (readOnly) throw new Error('Bridge is read-only');
        const account = byEmail.get(session.user);
        if (!account) throw new Error('Missing authenticated account');
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        const raw = Buffer.concat(chunks);
        const parsed = await simpleParser(raw);
        const sender = parsed.from?.value?.[0]?.address;
        if (sender?.toLowerCase() !== account.email) throw new Error('From address must match authenticated account');
        const to = addresses(parsed.to);
        const cc = addresses(parsed.cc);
        const bcc = session.envelope.rcptTo.map((recipient) => recipient.address)
          .filter((address) => ![...to, ...cc].some((visible) => address.toLowerCase() === visible.toLowerCase()));
        const attachments = parsed.attachments.map((item) => ({ filename: item.filename || 'attachment', contentType: item.contentType, data: item.content }));
        const submitted = await account.client.mail.send({
          from: account.email, to, cc, bcc, subject: parsed.subject || '',
          htmlBody: parsed.html || `<pre>${String(parsed.text || '').replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char])}</pre>`,
          attachments,
        });
        rememberSavedCopy(sentReceipts, account.email, raw, parsed, submitted?.messageId);
        done();
      } catch (error) {
        console.error(JSON.stringify({ event: 'smtp-error', type: error.name, status: error.status }));
        done(new Error('Submission failed'));
      }
    },
  });
  smtp.on('error', (error) => console.error(JSON.stringify({ event: 'smtp-server-error', type: error.name, code: error.code })));
  smtp.listen(smtpPort, listenHost, () => console.log(`SMTP TLS listening on ${smtp.server.address().port}`));
  return { imap, smtp };
}
