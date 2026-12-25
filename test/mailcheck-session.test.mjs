import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FileSessionStore, MailComClient } from 'maildotcom-sdk';
import { mailcheck } from '../src/oauth-clients.mjs';
import { createAccountSession } from '../src/oauth-login.mjs';
import { createSdkFetch } from '../src/sdk-fetch.mjs';

test('browser setup saves MailCheck session, checks identity, and refreshes after restart without losing refresh token', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mailcheck-session-'));
  let refreshCount = 0;
  let wrongIdentity = false;
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === '/token') {
      assert.equal(new Headers(init.headers).get('Authorization'), mailcheck.basicAuth);
      const body = new URLSearchParams(init.body);
      if (body.get('grant_type') === 'refresh_token') {
        assert.equal(body.get('refresh_token'), 'retained-refresh');
        assert.equal(body.has('scope'), false);
        refreshCount++;
        return Response.json({ access_token: 'refreshed-access' });
      }
      return Response.json({ access_token: 'initial-access', refresh_token: 'retained-refresh' });
    }
    if (url.pathname.endsWith('/folders')) return Response.json([]);
    if (url.pathname.endsWith('/emailaddresses')) {
      return Response.json({ mailaddresslist: [{ address: wrongIdentity ? 'other@example.test' : 'fixture@example.test' }] });
    }
    throw new Error(`Unexpected fixture request: ${url.pathname}`);
  };
  const readCallback = async (url) => {
    const callback = new URL(mailcheck.redirectUri);
    callback.search = new URLSearchParams({ state: new URL(url).searchParams.get('state'), code: 'code' });
    return callback.toString();
  };
  try {
    await createAccountSession({ email: 'fixture@example.test', sessionDir: directory, oauthClient: 'mailcheck', readCallback, fetchImpl });
    const client = new MailComClient({ email: 'fixture@example.test', sessionDir: directory, fetch: createSdkFetch(fetchImpl, 'mailcheck') });
    await client.auth.login();
    await client.auth.refresh();
    const restarted = new MailComClient({ email: 'fixture@example.test', sessionDir: directory, fetch: createSdkFetch(fetchImpl, 'mailcheck') });
    await restarted.auth.login();
    await restarted.auth.refresh();
    assert.equal(refreshCount, 2);
    assert.equal((await new FileSessionStore(directory).load('fixture@example.test')).refreshToken, 'retained-refresh');
    wrongIdentity = true;
    await assert.rejects(createAccountSession({ email: 'wrong@example.test', sessionDir: directory, oauthClient: 'mailcheck', readCallback, fetchImpl }), /identify the requested mailbox/);
    assert.equal(await new FileSessionStore(directory).load('wrong@example.test'), null);
    assert.ok(await new FileSessionStore(directory).load('fixture@example.test'));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
