import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

export const dataDir = process.env.BRIDGE_DATA_DIR || '/data';
export const configPath = join(dataDir, 'config.json');
export const tlsDir = join(dataDir, 'tls');

export function normalizeEmail(value) {
  const email = String(value ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new Error('Enter a valid full email address');
  return email;
}

export function accountId(email) {
  return createHash('sha256').update(normalizeEmail(email)).digest('hex');
}

export function hashBridgePassword(password) {
  if (typeof password !== 'string' || password.length < 20) throw new Error('Bridge password is too short');
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64).toString('hex')}`;
}

export function verifyBridgePassword(password, encoded) {
  const match = /^scrypt\$([0-9a-f]{32})\$([0-9a-f]{128})$/.exec(String(encoded ?? ''));
  if (!match) return false;
  const actual = scryptSync(String(password ?? ''), Buffer.from(match[1], 'hex'), 64);
  return timingSafeEqual(actual, Buffer.from(match[2], 'hex'));
}

export async function verifyBridgePasswordAsync(password, encoded) {
  const match = /^scrypt\$([0-9a-f]{32})\$([0-9a-f]{128})$/.exec(String(encoded ?? ''));
  if (!match) return false;
  const actual = await scryptAsync(String(password ?? ''), Buffer.from(match[1], 'hex'), 64);
  return timingSafeEqual(actual, Buffer.from(match[2], 'hex'));
}

export function newBridgePassword() {
  return randomBytes(27).toString('base64url');
}

export function validateConfig(config) {
  if (!config || config.version !== 1 || !Array.isArray(config.accounts)) throw new Error('Invalid bridge configuration');
  if (!Number.isSafeInteger(config.maxAgeDays) || config.maxAgeDays < 0 || config.maxAgeDays > 36500) throw new Error('Invalid maxAgeDays');
  const seen = new Set();
  for (const account of config.accounts) {
    if (account.oauthClient !== undefined && !['android', 'mailcheck'].includes(account.oauthClient)) throw new Error('Invalid OAuth client');
    const email = normalizeEmail(account.email);
    if (seen.has(email) || account.id !== accountId(email) || !/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/.test(account.bridgePasswordHash)) {
      throw new Error('Invalid or duplicate account configuration');
    }
    seen.add(email);
  }
  return config;
}

export async function readConfig() {
  const file = await stat(configPath);
  if (file.mode & 0o077) throw new Error('config.json must be owner-only (chmod 600)');
  return validateConfig(JSON.parse(await readFile(configPath, 'utf8')));
}

export async function writeConfig(config) {
  validateConfig(config);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await chmod(dataDir, 0o700);
  const temp = join(dataDir, `.config-${randomBytes(8).toString('hex')}.tmp`);
  await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temp, configPath);
  await chmod(configPath, 0o600);
}

export function accountPaths(email) {
  const id = accountId(email);
  return { id, sessionDir: join(dataDir, 'sessions', id), indexDir: join(dataDir, 'index', id) };
}
