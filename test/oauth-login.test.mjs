import assert from 'node:assert/strict';
import test from 'node:test';
import { obtainAndroidTokens, parseTotpForm } from '../src/oauth-login.mjs';
const { ANDROID_REDIRECT_URI } = await import(new URL('./constants.js', import.meta.resolve('maildotcom-sdk')));

function mockOauth({ twoFactor = true, wrongState = false, unsupported = false, repeatChallenge = false,
  supportRedirect = false, noPasswordRedirect = false } = {}) {
  let state;
  let codeSubmitted = 0;
  const calls = [];
  const redirect = (url) => new Response(null, { status: 302, headers: { Location: url } });
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    calls.push(`${method} ${url.origin}${url.pathname}`);
    if (url.pathname === '/authorize') {
      state = url.searchParams.get('state');
      assert.ok(url.searchParams.get('code_challenge'));
      return redirect('https://auth.mail.com/loginapp/oauth2?authcode-context=fixture-context');
    }
    if (url.hostname === 'auth.mail.com' && url.pathname === '/loginapp/oauth2') return new Response('<html>Login</html>');
    if (url.hostname === 'login.mail.com' && url.pathname === '/login' && method === 'POST') {
      assert.equal(new URLSearchParams(init.body).get('password'), 'fixture-password');
      if (noPasswordRedirect) return new Response('<title>Sign-in unavailable</title><body>private page body</body>');
      if (supportRedirect) return redirect('https://support.mail.com/account/login/index.html?ticket=secret-query');
      return redirect(twoFactor ? 'https://auth.mail.com/interception' : 'https://oauth2.mail.com/authcode?authcode-context=fixture-context');
    }
    if (url.hostname === 'support.mail.com') {
      return new Response('<title>Log in at mail.com for fixture-password</title><body>private page body</body>');
    }
    if (url.pathname === '/interception') {
      return new Response(unsupported ? '<html>No supported challenge</html>' :
        '<form action="https://login.mail.com/login/totp" method="post"><input name="csrf" value="a&amp;b"><input name="totp"><button name="submit" value="next">Next</button></form>');
    }
    if (url.hostname === 'login.mail.com' && url.pathname === '/login/totp') {
      const form = new URLSearchParams(init.body);
      assert.equal(form.get('totp'), codeSubmitted ? '654321' : '123456');
      assert.equal(form.get('csrf'), 'a&b');
      codeSubmitted++;
      if (repeatChallenge && codeSubmitted === 1) return redirect('https://auth.mail.com/interception');
      return redirect('https://oauth2.mail.com/authcode?authcode-context=fixture-context');
    }
    if (url.pathname === '/authcode') {
      const callback = new URL(ANDROID_REDIRECT_URI);
      callback.searchParams.set('state', wrongState ? 'wrong' : state);
      callback.searchParams.set('code', 'fixture-code');
      return redirect(callback);
    }
    if (url.pathname === '/token') {
      assert.ok(new Headers(init.headers).get('Authorization')?.startsWith('Basic '));
      assert.equal(new URLSearchParams(init.body).get('code'), 'fixture-code');
      return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600 });
    }
    throw new Error(`Unexpected mock request: ${method} ${url.pathname}`);
  };
  return { fetchImpl, calls, submitted: () => codeSubmitted };
}

test('parses only the expected two-factor form', () => {
  const form = parseTotpForm('<form method="post" action="/login/totp"><input name="csrf" value="x&amp;y"><input name="totp"></form>', 'https://login.mail.com/login');
  assert.equal(form.fields.csrf, 'x&y');
  assert.throws(() => parseTotpForm('<form action="https://evil.example/totp"></form>', 'https://login.mail.com/login'));
});

test('Android OAuth accepts a six-digit two-factor challenge without logging credentials', async () => {
  const mock = mockOauth();
  const token = await obtainAndroidTokens({ email: 'fixture@example.test', password: 'fixture-password', readCode: async () => '123456', fetchImpl: mock.fetchImpl });
  assert.equal(token.access_token, 'fixture-access');
  assert.equal(mock.submitted(), 1);
  assert.equal(mock.calls.filter((call) => call.endsWith('/token')).length, 1);
});

test('Android OAuth also accepts a direct password login', async () => {
  const mock = mockOauth({ twoFactor: false });
  const token = await obtainAndroidTokens({ email: 'fixture@example.test', password: 'fixture-password', readCode: async () => { throw new Error('Unexpected code prompt'); }, fetchImpl: mock.fetchImpl });
  assert.equal(token.refresh_token, 'fixture-refresh');
  assert.equal(mock.submitted(), 0);
});

test('Android OAuth prompts again when mail.com repeats the two-factor challenge', async () => {
  const mock = mockOauth({ repeatChallenge: true });
  let prompted = 0;
  const token = await obtainAndroidTokens({ email: 'fixture@example.test', password: 'fixture-password',
    readCode: async () => (++prompted === 1 ? '123456' : '654321'), fetchImpl: mock.fetchImpl });
  assert.equal(token.access_token, 'fixture-access');
  assert.equal(prompted, 2);
});

test('OAuth rejects unsupported challenges and callback state mismatch', async () => {
  const unsupported = mockOauth({ unsupported: true });
  await assert.rejects(obtainAndroidTokens({ email: 'fixture@example.test', password: 'fixture-password', readCode: async () => '123456', fetchImpl: unsupported.fetchImpl }), /OAuth login stopped after password submission.*auth\.mail\.com\/interception/);
  const wrongState = mockOauth({ wrongState: true, twoFactor: false });
  await assert.rejects(obtainAndroidTokens({ email: 'fixture@example.test', password: 'fixture-password', readCode: async () => '123456', fetchImpl: wrongState.fetchImpl }), /state mismatch/);
});

test('OAuth reports unexpected page status, path and title without its body or query', async () => {
  for (const scenario of [{ supportRedirect: true }, { noPasswordRedirect: true }]) {
    const mock = mockOauth(scenario);
    await assert.rejects(obtainAndroidTokens({ email: 'fixture@example.test', password: 'fixture-password',
      readCode: async () => { throw new Error('Unexpected code prompt'); }, fetchImpl: mock.fetchImpl }), (error) => {
      assert.match(error.message, /OAuth login stopped after password submission \(HTTP 200; page https:\/\//);
      assert.match(error.message, /title "/);
      assert.doesNotMatch(error.message, /fixture-password|secret-query|private page body/);
      if (scenario.supportRedirect) assert.match(error.message, /support\.mail\.com\/account\/login\/index\.html/);
      else assert.match(error.message, /login\.mail\.com\/login/);
      return true;
    });
  }
});

test('MailCheck browser login exchanges only a matching callback and requires refresh access', async () => {
  const { obtainMailcheckTokens } = await import('../src/oauth-login.mjs');
  const { mailcheck } = await import('../src/oauth-clients.mjs');
  let requests = 0;
  const fetchImpl = async (url, init) => {
    requests++;
    assert.equal(url, 'https://oauth2.mail.com/token');
    assert.equal(new Headers(init.headers).get('Authorization'), mailcheck.basicAuth);
    const body = new URLSearchParams(init.body);
    assert.equal(body.get('client_id'), 'mailcom_mailcheck_chrome');
    assert.equal(body.get('code'), 'fixture-code');
    assert.equal(body.get('redirect_uri'), mailcheck.redirectUri);
    return Response.json({ access_token: 'web-access', refresh_token: 'web-refresh' });
  };
  const readCallback = async (url) => {
    const authorize = new URL(url);
    assert.equal(authorize.searchParams.get('login_hint'), 'fixture@example.test');
    const callback = new URL(mailcheck.redirectUri);
    callback.search = new URLSearchParams({ code: 'fixture-code', state: authorize.searchParams.get('state') });
    return callback.toString();
  };
  const token = await obtainMailcheckTokens({ email: 'fixture@example.test', readCallback, fetchImpl });
  assert.equal(token.refresh_token, 'web-refresh');
  assert.equal(requests, 1);
  for (const corrupt of ['state', 'origin', 'duplicate']) {
    await assert.rejects(obtainMailcheckTokens({ email: 'fixture@example.test', fetchImpl,
      readCallback: async (url) => {
        const callback = new URL(await readCallback(url));
        if (corrupt === 'state') callback.searchParams.set('state', 'wrong');
        if (corrupt === 'origin') callback.hostname = 'evil.example';
        if (corrupt === 'duplicate') callback.searchParams.append('code', 'second');
        return callback.toString();
      } }));
  }
  assert.equal(requests, 1);
});
