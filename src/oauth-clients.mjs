import { readFile } from 'node:fs/promises';

// Use the public client configuration supplied by the pinned SDK's web addon.
const source = await readFile(new URL(import.meta.resolve('maildotcom-sdk/web-aliases')), 'utf8');
const value = (name) => {
  const match = source.match(new RegExp(`const ${name} = "([^"\\r\\n]+)";`));
  if (!match) throw new Error('The installed SDK lacks MailCheck OAuth configuration');
  return match[1];
};
export const mailcheck = Object.freeze({
  clientId: value('WEB_OAUTH_CLIENT_ID'), redirectUri: value('WEB_OAUTH_REDIRECT_URI'),
  basicAuth: value('DEFAULT_WEB_OAUTH_BASIC_AUTH'),
});
