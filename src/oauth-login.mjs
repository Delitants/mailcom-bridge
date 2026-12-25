import { createHash, randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { Parser } from 'htmlparser2';
import { FileSessionStore, MailComClient } from 'maildotcom-sdk';
import { createSdkFetch } from './sdk-fetch.mjs';
import { mailcheck } from './oauth-clients.mjs';

// These public Android client constants are supplied by the pinned SDK. No
// client credential from a user's installed MAILCOM app is shipped here.
const sdkConstants = await import(new URL('./constants.js', import.meta.resolve('maildotcom-sdk')));
const { ANDROID_CLIENT_ID, ANDROID_REDIRECT_URI, DEFAULT_ANDROID_OAUTH_BASIC_AUTH, WEBVIEW_USER_AGENT } = sdkConstants;

function mailHttps(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || (parsed.hostname !== 'mail.com' && !parsed.hostname.endsWith('.mail.com'))) {
    throw new Error('Unexpected OAuth destination');
  }
  return parsed;
}

class CookieJar {
  constructor() { this.cookies = new Map(); }
  header(url) {
    const target = new URL(url);
    return [...this.cookies.values()]
      .filter((cookie) => (cookie.hostOnly ? target.hostname === cookie.domain
        : target.hostname === cookie.domain || target.hostname.endsWith(`.${cookie.domain}`))
        && target.pathname.startsWith(cookie.path) && (!cookie.secure || target.protocol === 'https:'))
      .map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  }
  absorb(response, requestUrl) {
    const source = new URL(response.url || requestUrl);
    for (const raw of response.headers.getSetCookie()) {
      const segments = raw.split(';').map((part) => part.trim());
      const first = segments.shift();
      const separator = first.indexOf('=');
      if (separator <= 0) continue;
      const name = first.slice(0, separator);
      const value = first.slice(separator + 1);
      const attrs = new Map(segments.map((part) => {
        const equals = part.indexOf('=');
        return equals < 0 ? [part.toLowerCase(), ''] : [part.slice(0, equals).toLowerCase(), part.slice(equals + 1)];
      }));
      const hostOnly = !attrs.has('domain');
      const domain = (attrs.get('domain') || source.hostname).replace(/^\./, '').toLowerCase();
      if (source.hostname !== domain && !source.hostname.endsWith(`.${domain}`)) continue;
      const path = attrs.get('path') || source.pathname.slice(0, source.pathname.lastIndexOf('/') + 1) || '/';
      const key = `${name}\0${domain}\0${path}`;
      if (attrs.get('max-age') === '0' || !value) this.cookies.delete(key);
      else this.cookies.set(key, { name, value, domain, path, hostOnly, secure: attrs.has('secure') });
    }
  }
}

function location(response, source, label) {
  const value = response.headers.get('location');
  if (!value) throw new Error(`${label} did not redirect (HTTP ${response.status})`);
  return new URL(value, source);
}

function loginPageDescription(response, url, html, secrets) {
  const page = mailHttps(url);
  let path = page.pathname.split('/').map((part) => part.length > 80 || /%40|@/i.test(part) ? '[redacted]' : part).join('/');
  let inTitle = false;
  let title = '';
  const parser = new Parser({
    onopentag(name) { if (name === 'title') inTitle = true; },
    ontext(value) { if (inTitle) title += value; },
    onclosetag(name) { if (name === 'title') inTitle = false; },
  }, { decodeEntities: true });
  parser.end(html);
  title = title.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]').replace(/\s+/g, ' ').trim();
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    title = title.replaceAll(secret, '[redacted]');
    path = path.replaceAll(secret, '[redacted]').replaceAll(encodeURIComponent(secret), '[redacted]');
  }
  return `HTTP ${response.status}; page ${page.origin}${path}${title ? `; title ${JSON.stringify(title.slice(0, 100))}` : ''}`;
}

async function unexpectedLoginPage(response, url, stage, secrets, html) {
  const page = html ?? await response.text();
  if (page.length > 1_000_000) throw new Error(`mail.com OAuth login stopped ${stage}: page exceeded 1 MB`);
  throw new Error(`mail.com OAuth login stopped ${stage} (${loginPageDescription(response, url, page, secrets)})`);
}

export function parseTotpForm(html, base) {
  let current;
  const matches = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === 'form') current = { action: attrs.action || '', method: (attrs.method || 'get').toLowerCase(), fields: {}, submit: {} };
      else if (current && name === 'input' && attrs.name) {
        const type = (attrs.type || 'text').toLowerCase();
        if ((type === 'checkbox' || type === 'radio') && !Object.hasOwn(attrs, 'checked')) return;
        if (type === 'submit' && !Object.keys(current.submit).length) current.submit[attrs.name] = attrs.value || '';
        if (!['button', 'submit', 'reset', 'image', 'file'].includes(type)) current.fields[attrs.name] = attrs.value || '';
      } else if (current && name === 'button' && attrs.name && (attrs.type || 'submit').toLowerCase() === 'submit' && !Object.keys(current.submit).length) {
        current.submit[attrs.name] = attrs.value || '';
      }
    },
    onclosetag(name) {
      if (name !== 'form' || !current) return;
      const action = new URL(current.action, base);
      if (action.origin === 'https://login.mail.com' && action.pathname === '/login/totp') matches.push(current);
      current = undefined;
    },
  }, { decodeEntities: true });
  parser.end(html);
  if (matches.length !== 1 || matches[0].method !== 'post') throw new Error('Unsupported two-factor challenge');
  return matches[0];
}

export async function obtainAndroidTokens({ email, password, readCode, fetchImpl = fetch }) {
  if (!email || !password) throw new Error('Email and mail.com password are required');
  const verifier = randomBytes(48).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const cookies = new CookieJar();
  async function request(url, init = {}) {
    const target = mailHttps(url);
    const headers = new Headers(init.headers);
    headers.set('User-Agent', WEBVIEW_USER_AGENT);
    headers.set('Accept-Language', 'en-US,en;q=0.8');
    const cookie = cookies.header(target);
    if (cookie) headers.set('Cookie', cookie);
    const response = await fetchImpl(target, { ...init, headers, redirect: 'manual' });
    cookies.absorb(response, target);
    return response;
  }
  const authorizeUrl = new URL('https://oauth2.mail.com/authorize');
  authorizeUrl.search = new URLSearchParams({
    client_id: ANDROID_CLIENT_ID, redirect_uri: ANDROID_REDIRECT_URI, response_type: 'code',
    state, code_challenge: challenge, login_hint: email, code_challenge_method: 'S256',
  }).toString();
  const authorization = await request(authorizeUrl);
  const loginAppUrl = location(authorization, authorizeUrl, 'OAuth authorization');
  if (loginAppUrl.origin !== 'https://auth.mail.com') throw new Error('Unexpected login destination');
  const context = loginAppUrl.searchParams.get('authcode-context');
  if (!context) throw new Error('Missing OAuth login context');
  const loginPage = await request(loginAppUrl);
  if (!loginPage.ok) throw new Error(`Login page failed (HTTP ${loginPage.status})`);

  const failureUrl = new URL('https://auth.mail.com/loginapp/oauth2');
  failureUrl.search = new URLSearchParams({ status: 'login_failed', login_hint: email, 'authcode-context': context }).toString();
  const form = new URLSearchParams({
    password, service: 'oauth2',
    successURL: `https://oauth2.mail.com/authcode?authcode-context=${encodeURIComponent(context)}`,
    loginFailedURL: failureUrl.toString(), loginErrorURL: 'https://auth.mail.com/login/error',
    statistics: '', username: email,
  });
  const login = await request('https://login.mail.com/login', {
    method: 'POST',
    headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://auth.mail.com', Referer: loginAppUrl.toString() },
    body: form,
  });
  const loginRedirect = login.headers.get('location');
  const secrets = [email, password, context];
  if (!loginRedirect) await unexpectedLoginPage(login, 'https://login.mail.com/login', 'after password submission', secrets);
  let next = new URL(loginRedirect, 'https://login.mail.com/login');
  let codeAttempts = 0;
  for (let hop = 0; hop < 15 && !(next.origin === 'https://oauth2.mail.com' && next.pathname === '/authcode'); hop++) {
    mailHttps(next);
    if (next.searchParams.get('status') === 'login_failed') throw new Error('mail.com rejected the password or two-factor code');
    const response = await request(next);
    const redirect = response.headers.get('location');
    if (redirect) { next = new URL(redirect, next); continue; }
    const html = await response.text();
    const stage = codeAttempts ? 'after two-factor submission' : 'after password submission';
    if (html.length > 1_000_000) await unexpectedLoginPage(response, next, stage, secrets, html);
    let totp;
    try { totp = parseTotpForm(html, next); }
    catch {
      await unexpectedLoginPage(response, next, stage, secrets, html);
    }
    if (codeAttempts >= 3) throw new Error('Two-factor challenge did not complete after three codes');
    const action = new URL(totp.action, next);
    const code = String(await readCode()).trim();
    if (!/^\d{6}$/.test(code)) throw new Error('Two-factor code must contain six digits');
    const challengeForm = new URLSearchParams({ ...totp.fields, totp: code, ...totp.submit });
    const result = await request(action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: next.origin, Referer: next.toString() },
      body: challengeForm,
    });
    codeAttempts++;
    next = location(result, action, 'Two-factor login');
  }
  if (next.origin !== 'https://oauth2.mail.com' || next.pathname !== '/authcode') throw new Error('OAuth login did not return an authorization code');
  const authcode = await request(next);
  const callback = location(authcode, next, 'OAuth code');
  const expected = new URL(ANDROID_REDIRECT_URI);
  if (callback.protocol !== expected.protocol || callback.host !== expected.host || callback.pathname !== expected.pathname) throw new Error('Unexpected OAuth callback');
  if (callback.searchParams.get('state') !== state) throw new Error('OAuth state mismatch');
  const code = callback.searchParams.get('code');
  if (!code) throw new Error('OAuth code was missing');
  const tokenResponse = await fetchImpl('https://oauth2.mail.com/token', {
    method: 'POST', redirect: 'manual',
    headers: { Authorization: DEFAULT_ANDROID_OAUTH_BASIC_AUTH, Accept: '*/*',
      'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code,
      redirect_uri: ANDROID_REDIRECT_URI, client_id: ANDROID_CLIENT_ID, code_verifier: verifier }),
  });
  const token = await tokenResponse.json().catch(() => ({}));
  if (!tokenResponse.ok || !token.access_token || !token.refresh_token) throw new Error('OAuth token exchange failed');
  return token;
}

export async function obtainMailcheckTokens({ email, readCallback, fetchImpl = fetch }) {
  if (!email || typeof readCallback !== 'function') throw new Error('Email and browser callback are required');
  const state = randomBytes(32).toString('base64url');
  const started = Date.now();
  const authorize = new URL('https://oauth2.mail.com/authorize');
  authorize.search = new URLSearchParams({ client_id: mailcheck.clientId, redirect_uri: mailcheck.redirectUri,
    scope: 'mailbox_user_status_access mailbox_user_full_access login', response_type: 'code', state,
    login_hint: email }).toString();
  let callback;
  try { callback = new URL(String(await readCallback(authorize.toString())).trim()); }
  catch { throw new Error('Paste the complete callback URL from the browser address bar'); }
  const expected = new URL(mailcheck.redirectUri);
  if (callback.origin !== expected.origin || callback.pathname !== expected.pathname || callback.username || callback.password || callback.hash) throw new Error('Unexpected OAuth callback');
  if (Date.now() - started > 15 * 60_000) throw new Error('Browser sign-in expired; run setup again');
  if (callback.searchParams.getAll('state').length !== 1 || callback.searchParams.get('state') !== state) throw new Error('OAuth state mismatch');
  if (callback.searchParams.has('error')) throw new Error('mail.com declined browser authorization');
  const code = callback.searchParams.get('code');
  if (!code || callback.searchParams.getAll('code').length !== 1) throw new Error('OAuth code was missing or ambiguous');
  const response = await fetchImpl('https://oauth2.mail.com/token', { method: 'POST', redirect: 'manual',
    headers: { Authorization: mailcheck.basicAuth, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: mailcheck.clientId,
      redirect_uri: mailcheck.redirectUri, code }) });
  const token = await response.json().catch(() => ({}));
  if (!response.ok || !token.access_token || !token.refresh_token) throw new Error('MailCheck OAuth token exchange failed');
  return token;
}

export async function createAccountSession({ email, password, sessionDir, readCode, readCallback, oauthClient = 'android', fetchImpl = fetch }) {
  if (!['android', 'mailcheck'].includes(oauthClient)) throw new Error('Unsupported OAuth client');
  const token = oauthClient === 'mailcheck'
    ? await obtainMailcheckTokens({ email, readCallback, fetchImpl })
    : await obtainAndroidTokens({ email, password, readCode, fetchImpl });
  await mkdir(sessionDir, { recursive: true, mode: 0o700 });
  const store = new FileSessionStore(sessionDir);
  const now = Date.now();
  await store.save(email, {
    accessToken: token.access_token, refreshToken: token.refresh_token,
    accountEmail: email.toLowerCase(), createdAt: now, updatedAt: now,
    ...(token.expires_in ? { expiresAt: now + token.expires_in * 1000 } : {}),
  });
  try {
    const client = new MailComClient({ email, sessionDir, fetch: createSdkFetch(fetchImpl, oauthClient) });
    await client.auth.login();
    await client.folders.list();
    if (oauthClient === 'mailcheck') {
      const aliases = await client.account.aliases();
      if (!(aliases.mailaddresslist || []).some((alias) => alias.address?.toLowerCase() === email.toLowerCase())) {
        throw new Error('Browser account did not match the requested mailbox');
      }
    }
  } catch {
    await store.delete(email);
    throw new Error('The new OAuth session could not access or identify the requested mailbox');
  }
}
