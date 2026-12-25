import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, rename, unlink } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import readline from 'node:readline/promises';
import { accountPaths, configPath, dataDir, hashBridgePassword, newBridgePassword, normalizeEmail, readConfig, tlsDir, writeConfig } from '../src/config.mjs';
import { createAccountSession } from '../src/oauth-login.mjs';

process.umask(0o077);
const ui = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
const ask = async (label) => (await ui.question(label)).trim();
async function askSecret(label) {
  if (!process.stdin.isTTY) throw new Error('An interactive terminal is required for credentials');
  execFileSync('stty', ['-echo'], { stdio: 'inherit' });
  try { return (await ui.question(label)).trim(); }
  finally {
    execFileSync('stty', ['echo'], { stdio: 'inherit' });
    process.stdout.write('\n');
  }
}

function validHost(value) {
  if (isIP(value)) return value;
  if (!/^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(value) || value.includes('..')) throw new Error('Enter a valid DNS name or IP address');
  return value;
}

async function ensureTls(host) {
  const key = join(tlsDir, 'key.pem');
  const cert = join(tlsDir, 'cert.pem');
  if (existsSync(key) && existsSync(cert)) return;
  if (existsSync(key) || existsSync(cert)) throw new Error('TLS certificate and key must both exist');
  await mkdir(tlsDir, { recursive: true, mode: 0o700 });
  await chmod(tlsDir, 0o700);
  const suffix = randomBytes(8).toString('hex');
  const tempKey = `${key}.${suffix}.tmp`;
  const tempCert = `${cert}.${suffix}.tmp`;
  const san = isIP(host) ? `IP:${host}` : `DNS:${host}`;
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '365',
      '-keyout', tempKey, '-out', tempCert, '-subj', `/CN=${host}`,
      '-addext', `subjectAltName=IP:127.0.0.1,DNS:localhost,${san}`], { stdio: 'ignore' });
    await chmod(tempKey, 0o600);
    await chmod(tempCert, 0o600);
    await rename(tempKey, key);
    await rename(tempCert, cert);
  } catch (error) {
    await unlink(tempKey).catch(() => {});
    await unlink(tempCert).catch(() => {});
    throw error;
  }
  console.log(`Created a self-signed TLS certificate for ${host}. Trust it in your mail client after checking its fingerprint.`);
  execFileSync('openssl', ['x509', '-in', cert, '-noout', '-fingerprint', '-sha256'], { stdio: 'inherit' });
}

async function addAccount(config) {
  const email = normalizeEmail(await ask('mail.com email: '));
  if (config.accounts.some((account) => account.email === email)) throw new Error('This account is already configured');
  const choice = (await ask('Sign-in method [1 browser (recommended); 2 password and two-factor code]: ')) || '1';
  if (!['1', '2'].includes(choice)) throw new Error('Choose 1 or 2');
  const oauthClient = choice === '1' ? 'mailcheck' : 'android';
  const password = choice === '2' ? await askSecret('mail.com login password (never stored): ') : undefined;
  const paths = accountPaths(email);
  console.log('Requesting a mail.com OAuth session.');
  await createAccountSession({ email, password, oauthClient, sessionDir: paths.sessionDir,
    readCallback: async (url) => {
      console.log(`Open this URL in your browser and sign in to ${email}:\n${url}`);
      console.log('When redirected to chromiumapp.org, copy the entire URL from the address bar, even if the page cannot load.');
      console.log('Paste it below within 15 minutes. The URL contains a one-time authorization code; keep it private.');
      return askSecret('Browser callback URL (hidden): ');
    },
    readCode: () => askSecret('Six-digit two-factor code: ') });
  const bridgePassword = newBridgePassword();
  config.accounts.push({ email, id: paths.id, oauthClient, bridgePasswordHash: hashBridgePassword(bridgePassword) });
  await writeConfig(config);
  console.log(`Account added: ${email}`);
  console.log(`Apple Mail username: ${email}`);
  console.log(`Apple Mail bridge password (shown once): ${bridgePassword}`);
  console.log('This password is different from your mail.com login password.');
}

async function run() {
  const [command = 'init', parameter] = process.argv.slice(2);
  if (command === 'init') {
    if (existsSync(configPath)) throw new Error('Already initialized; use add, days, list, or reset-password');
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await chmod(dataDir, 0o700);
    const host = validHost(process.env.BRIDGE_HOST || '127.0.0.1');
    await ensureTls(host);
    const answer = await ask('Maximum message age in days [365; 0 means all]: ');
    const days = answer ? Number(answer) : 365;
    if (!Number.isSafeInteger(days) || days < 0 || days > 36500) throw new Error('Days must be a whole number from 0 to 36500');
    const config = { version: 1, maxAgeDays: days, accounts: [] };
    await addAccount(config);
  } else if (command === 'add') {
    await addAccount(await readConfig());
  } else if (command === 'days') {
    const days = Number(parameter);
    if (!Number.isSafeInteger(days) || days < 0 || days > 36500) throw new Error('Usage: days <0..36500>');
    const config = await readConfig();
    config.maxAgeDays = days;
    await writeConfig(config);
    console.log(`Maximum message age set to ${days} days. Restart the bridge to apply it.`);
  } else if (command === 'list') {
    const config = await readConfig();
    console.log(`Maximum message age: ${config.maxAgeDays} days`);
    for (const account of config.accounts) console.log(account.email);
  } else if (command === 'reset-password') {
    const email = normalizeEmail(parameter);
    const config = await readConfig();
    const account = config.accounts.find((item) => item.email === email);
    if (!account) throw new Error('Account not found');
    const bridgePassword = newBridgePassword();
    account.bridgePasswordHash = hashBridgePassword(bridgePassword);
    await writeConfig(config);
    console.log(`New Apple Mail bridge password for ${email} (shown once): ${bridgePassword}`);
    console.log('Restart the bridge to apply it.');
  } else {
    throw new Error('Usage: init | add | days <n> | list | reset-password <email>');
  }
}

try { await run(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
finally { ui.close(); }
