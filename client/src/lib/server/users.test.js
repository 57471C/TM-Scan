import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseUsers } from '../access.js';
import {
  ADMIN_SEED_HASH,
  SESSION_COOKIE,
  UserError,
  authenticate,
  createUser,
  deleteUser,
  deleteUserFixtures,
  hashPassword,
  listUsers,
  loadUsers,
  passwordFingerprint,
  readSessionToken,
  sessionDirectory,
  sessionSecret,
  signSession,
  updateUser,
  userFromCookies,
  usersFilePath,
  verifyPassword
} from './users.js';

async function tempFile() {
  const dir = await mkdtemp(path.join(tmpdir(), 'tm-scan-users-'));
  return { dir, file: path.join(dir, 'users.json') };
}

test('the seed password verifies and is not stored as text', async () => {
  assert.equal(await verifyPassword('admin', ADMIN_SEED_HASH), true);
  assert.equal(await verifyPassword('wrong', ADMIN_SEED_HASH), false);
  assert.equal(ADMIN_SEED_HASH.includes('admin'), false);
});

test('a missing users file is seeded with admin', async () => {
  const { dir, file } = await tempFile();
  try {
    const users = await loadUsers(file);
    assert.deepEqual(Object.keys(users), ['admin']);
    assert.deepEqual(users.admin.templates, ['*']);
    assert.equal(await authenticate('admin', 'admin', file) !== null, true);
    assert.equal(await authenticate('admin', 'nope', file), null);
    assert.equal(await authenticate('missing', 'admin', file), null);
    const listed = await listUsers(file);
    assert.equal('password_hash' in listed[0], false);
    assert.equal(JSON.parse(await readFile(file, 'utf8'))[0].password_hash, ADMIN_SEED_HASH);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('create, update, and delete keep a hashed password and the last admin', async () => {
  const { dir, file } = await tempFile();
  try {
    await loadUsers(file);
    const created = await createUser({ username: 'swp', password: 'swp-secret', templates: ['swp', 'swp'] }, file);
    assert.deepEqual(created, { username: 'swp', templates: ['swp'] });
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const stored = raw.find((user) => user.username === 'swp');
    assert.equal(stored.password_hash.includes('swp-secret'), false);
    assert.equal(await verifyPassword('swp-secret', stored.password_hash), true);
    await assert.rejects(
      createUser({ username: 'swp', password: 'other', templates: ['swp'] }, file),
      (error) => error instanceof UserError && error.status === 409
    );

    const promoted = await updateUser('swp', { templates: ['*'] }, file);
    assert.deepEqual(promoted.templates, ['*']);
    await deleteUser('admin', file);
    await assert.rejects(deleteUser('swp', file), (error) => error instanceof UserError && /last admin/.test(error.message));
    await assert.rejects(
      updateUser('swp', { templates: ['swp'] }, file),
      (error) => error instanceof UserError && /last admin/.test(error.message)
    );

    const hashBefore = JSON.parse(await readFile(file, 'utf8'))[0].password_hash;
    await updateUser('swp', { password: 'next-secret' }, file);
    const hashAfter = JSON.parse(await readFile(file, 'utf8'))[0].password_hash;
    assert.notEqual(hashBefore, hashAfter);
    assert.equal(await authenticate('swp', 'next-secret', file) !== null, true);
    assert.equal(await authenticate('swp', 'swp-secret', file), null);

    await createUser(
      { username: 'lead', password: 'lead-secret', templates: ['*', 'AccountsAP'] },
      file
    );
    await deleteUser('swp', file);
    const names = (await listUsers(file)).map((user) => user.username);
    assert.deepEqual(names, ['lead']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a session cookie stops working after the password changes', async () => {
  const passwordHash = await hashPassword('first', 4);
  const user = { username: 'swp', password_hash: passwordHash };
  const now = 1_700_000_000_000;
  const token = signSession(user, 'test-secret', now);
  const payload = readSessionToken(token, 'test-secret', now);
  assert.equal(payload?.u, 'swp');
  assert.equal(payload?.ph, passwordFingerprint(passwordHash));
  assert.equal(readSessionToken(token, 'other-secret', now), null);
  assert.equal(readSessionToken(token, 'test-secret', payload.exp), null);
  const changed = await hashPassword('second', 4);
  assert.notEqual(passwordFingerprint(changed), payload.ph);
});

test('postgres keeps the bcrypt hashes and login reads that table', async () => {
  const name = `zz-user-${process.pid}`;
  try {
    const fromFile = parseUsers(JSON.parse(await readFile(usersFilePath(), 'utf8')));
    const stored = await loadUsers();
    for (const username of Object.keys(fromFile)) {
      assert.equal(Boolean(stored[username]), true);
      assert.equal(stored[username].password_hash === fromFile[username].password_hash, true);
      assert.deepEqual(stored[username].templates, fromFile[username].templates);
      assert.equal(stored[username].is_admin, fromFile[username].templates.includes('*'));
    }
    await deleteUserFixtures([name]);
    const created = await createUser({ username: name, password: 'zz-secret', templates: ['WHS'] });
    assert.deepEqual(created, { username: name, templates: ['WHS'] });
    const authed = await authenticate(name, 'zz-secret');
    assert.equal(authed?.is_admin, false);
    assert.equal(await authenticate(name, 'zz-nope'), null);
    const secret = await sessionSecret(sessionDirectory());
    const token = signSession(authed, secret);
    const cookies = { get: (key) => (key === SESSION_COOKIE ? token : undefined) };
    assert.equal((await userFromCookies(cookies))?.username, name);
    await updateUser(name, { password: 'zz-next' });
    assert.equal((await userFromCookies(cookies)) == null, true);
    assert.equal((await authenticate(name, 'zz-next')) !== null, true);
    const listed = await listUsers();
    assert.equal(listed.some((user) => user.username === name && !('password_hash' in user)), true);
  } finally {
    await deleteUserFixtures([name]);
  }
});
