import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MailComClient, normalizeFolderId } from 'maildotcom-sdk';
import { accountPaths, readConfig, tlsDir, verifyBridgePasswordAsync } from './config.mjs';
import { createSdkFetch } from './sdk-fetch.mjs';
import { startBridge } from './server.mjs';

process.umask(0o077);
const config = await readConfig();
if (!config.accounts.length) throw new Error('No accounts configured; run setup first');
const accounts = config.accounts.map((entry) => {
  const paths = accountPaths(entry.email);
  const client = new MailComClient({ email: entry.email, sessionDir: paths.sessionDir, fetch: createSdkFetch(fetch, entry.oauthClient) });
  const listPage = (folderId, offset, amount) => {
    const query = new URLSearchParams({ absoluteURI: 'false', orderBy: 'INTERNALDATE desc', amount: String(amount), offset: String(offset) });
    return client.http.request(
      `https://hsp2.mail.com/service/msgsrv/Mailbox/primaryMailbox/Folder/${encodeURIComponent(normalizeFolderId(folderId))}/Mail?${query}`,
      { auth: true, headers: { Accept: 'application/vnd.ui.trinity.messages+json' } },
    );
  };
  return { ...entry, client, listPage, indexRoot: paths.indexDir };
});
const authenticate = (account, password) => verifyBridgePasswordAsync(password, account.bridgePasswordHash);
const tls = { key: await readFile(join(tlsDir, 'key.pem')), cert: await readFile(join(tlsDir, 'cert.pem')) };

for (const account of accounts) {
  try { await account.client.auth.login(); }
  catch (error) { console.error(JSON.stringify({ event: 'account-auth-error', accountId: account.id.slice(0, 12), type: error.name, status: error.status })); }
}
startBridge({ accounts, authenticate, tls, maxAgeDays: config.maxAgeDays, readOnly: process.env.BRIDGE_READ_ONLY === '1' });
console.log(JSON.stringify({ event: 'bridge-started', accounts: accounts.length, maxAgeDays: config.maxAgeDays }));
