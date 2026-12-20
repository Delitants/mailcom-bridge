import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const directory = await mkdtemp(join(tmpdir(), 'mailcom-bridge-config-'));
process.env.BRIDGE_DATA_DIR = directory;
const config = await import('../src/config.mjs');

test('owner-only config stores separate accounts and hashed bridge passwords', async () => {
  const a = 'one@example.test';
  const b = 'two@example.test';
  const passwordA = config.newBridgePassword();
  const passwordB = config.newBridgePassword();
  await config.writeConfig({ version: 1, maxAgeDays: 365, accounts: [
    { email: a, id: config.accountId(a), bridgePasswordHash: config.hashBridgePassword(passwordA) },
    { email: b, id: config.accountId(b), bridgePasswordHash: config.hashBridgePassword(passwordB) },
  ] });
  const loaded = await config.readConfig();
  assert.equal(loaded.accounts.length, 2);
  assert.equal(config.verifyBridgePassword(passwordA, loaded.accounts[0].bridgePasswordHash), true);
  assert.equal(config.verifyBridgePassword(passwordB, loaded.accounts[0].bridgePasswordHash), false);
  assert.equal(config.verifyBridgePassword(passwordB, loaded.accounts[1].bridgePasswordHash), true);
  assert.equal(await config.verifyBridgePasswordAsync(passwordA, loaded.accounts[0].bridgePasswordHash), true);
  assert.equal(await config.verifyBridgePasswordAsync(passwordB, loaded.accounts[0].bridgePasswordHash), false);
  assert.equal((await stat(config.configPath)).mode & 0o777, 0o600);
  const text = await readFile(config.configPath, 'utf8');
  assert.equal(text.includes(passwordA), false);
  assert.equal(text.includes(passwordB), false);
  assert.notEqual(config.accountPaths(a).sessionDir, config.accountPaths(b).sessionDir);
  assert.notEqual(config.accountPaths(a).indexDir, config.accountPaths(b).indexDir);
});

test('duplicate accounts and invalid age limits are rejected', () => {
  const account = { email: 'one@example.test', id: config.accountId('one@example.test'), bridgePasswordHash: config.hashBridgePassword(config.newBridgePassword()) };
  assert.throws(() => config.validateConfig({ version: 1, maxAgeDays: -1, accounts: [] }));
  assert.throws(() => config.validateConfig({ version: 1, maxAgeDays: 365, accounts: [account, account] }));
});

test.after(async () => { await rm(directory, { recursive: true, force: true }); });
