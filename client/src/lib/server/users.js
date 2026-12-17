import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import { isAdmin, normalizeTemplates, parseUsers, validUsername } from '../access.js';
import { databaseUrl, metricsLogText } from '../metrics.js';

const { Pool } = pg;

export const SESSION_COOKIE = 'tm_scan_session';
export const SESSION_MAX_AGE = 60 * 60 * 24 * 7;
/** bcrypt hash of the seed password `admin`. The plain password is not stored. */
export const ADMIN_SEED_HASH = '$2b$10$lMynrUHKRpigybDTPBBWqOe1ZJATemZltfci5cP4teKu3mBRFRHPO';

const DUMMY_HASH = '$2b$10$rjZD.tsXaEkYPRstOPTVF.w7LCmb7gldUHdVoi4H23.c3Fk4Kzc4y';
const SESSION_MS = SESSION_MAX_AGE * 1000;

/** @type {Map<string, Promise<unknown>>} */
const writeLocks = new Map();

export class UserError extends Error {
  /**
   * @param {string} message
   * @param {number} [status]
   */
  constructor(message, status = 400) {
    super(message);
    this.name = 'UserError';
    this.status = status;
  }
}

export function usersFilePath(env = process.env) {
  if (env.TM_SCAN_USERS) return env.TM_SCAN_USERS;
  if (env.TM_SCAN_CONFIG) return path.join(path.dirname(env.TM_SCAN_CONFIG), 'users.json');
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../server/users.json');
}

/** Directory that holds the session secret. Accounts themselves live in PostgreSQL. */
export function sessionDirectory(env = process.env) {
  return path.dirname(usersFilePath(env));
}

const USER_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  username TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL,
  templates TEXT[] NOT NULL DEFAULT '{}',
  is_admin BOOLEAN NOT NULL DEFAULT false
);
`;

/** @type {Pool | null} */
let pool = null;
/** @type {string} */
let poolUrl = '';
/** @type {Promise<void> | null} */
let schemaPromise = null;

function getPool() {
  const url = databaseUrl(process.env);
  if (!pool || poolUrl !== url) {
    if (pool) pool.end().catch(() => {});
    poolUrl = url;
    pool = new Pool({
      connectionString: url,
      connectionTimeoutMillis: 3000,
      max: 4
    });
    pool.on('error', (error) => {
      console.error('users', metricsLogText(error));
    });
  }
  return pool;
}

function ensureSchema() {
  if (!schemaPromise) {
    schemaPromise = getPool()
      .query(USER_SCHEMA)
      .then(() => {})
      .catch((error) => {
        schemaPromise = null;
        throw error;
      });
  }
  return schemaPromise;
}

/** @param {unknown} error */
function databaseError(error) {
  console.error('users', metricsLogText(error));
  return new Error('Could not read users');
}

export function sessionCookieOptions() {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: false,
    maxAge: SESSION_MAX_AGE
  };
}

/** @param {Request} request @param {URL} url */
export function sameOrigin(request, url) {
  const origin = request.headers.get('origin');
  return !origin || origin === url.origin;
}

/** @param {string} password @param {number} [rounds] */
export function hashPassword(password, rounds = 10) {
  return bcrypt.hash(password, rounds);
}

/** @param {string} password @param {string} passwordHash */
export async function verifyPassword(password, passwordHash) {
  if (typeof password !== 'string' || typeof passwordHash !== 'string') return false;
  if (!passwordHash.startsWith('$2') && !passwordHash.startsWith('$argon2')) return false;
  try {
    return await bcrypt.compare(password, passwordHash);
  } catch {
    return false;
  }
}

/** @param {{ username: string, templates: string[] }} user */
export function publicUser(user) {
  return { username: user.username, templates: [...user.templates] };
}

/** @param {string} passwordHash */
export function passwordFingerprint(passwordHash) {
  return createHash('sha256').update(passwordHash).digest('hex').slice(0, 16);
}

/**
 * @param {{ username: string, password_hash: string }} user
 * @param {string} secret
 * @param {number} [now]
 */
export function signSession(user, secret, now = Date.now()) {
  const body = Buffer.from(
    JSON.stringify({
      u: user.username,
      exp: now + SESSION_MS,
      ph: passwordFingerprint(user.password_hash)
    })
  ).toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

/**
 * @param {string} token
 * @param {string} secret
 * @param {number} [now]
 * @returns {{ u: string, exp: number, ph: string } | null}
 */
export function readSessionToken(token, secret, now = Date.now()) {
  if (typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac('sha256', secret).update(body).digest('base64url');
  const given = Buffer.from(sig);
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null;
  /** @type {{ u?: unknown, exp?: unknown, ph?: unknown }} */
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload.u !== 'string' || typeof payload.exp !== 'number' || typeof payload.ph !== 'string') {
    return null;
  }
  if (payload.exp <= now) return null;
  return { u: payload.u, exp: payload.exp, ph: payload.ph };
}

/**
 * @param {string} dir
 * @param {NodeJS.ProcessEnv} [env]
 */
export async function sessionSecret(dir, env = process.env) {
  if (env.TM_SCAN_SESSION_SECRET) return env.TM_SCAN_SESSION_SECRET;
  const file = path.join(dir, '.session_secret');
  try {
    const text = (await readFile(file, 'utf8')).trim();
    if (text.length >= 16) return text;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const secret = randomBytes(32).toString('hex');
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.session_secret.${process.pid}.tmp`);
  await writeFile(tmp, `${secret}\n`, { mode: 0o600 });
  await rename(tmp, file);
  return secret;
}

/**
 * @param {string} file
 * @param {() => Promise<any>} fn
 */
function withLock(file, fn) {
  const previous = writeLocks.get(file) || Promise.resolve();
  const run = previous.then(fn, fn);
  writeLocks.set(
    file,
    run.then(
      () => {},
      () => {}
    )
  );
  return run;
}

function seedRecords() {
  return [{ username: 'admin', password_hash: ADMIN_SEED_HASH, templates: ['*'] }];
}

/** @param {string} file @param {unknown[]} records */
async function writeUsersFile(file, records) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

/** @param {Record<string, { username: string, password_hash: string, templates: string[] }>} users */
function usersToJson(users) {
  return Object.values(users)
    .map((user) => ({
      username: user.username,
      password_hash: user.password_hash,
      templates: [...user.templates]
    }))
    .sort((a, b) => a.username.localeCompare(b.username));
}

/** @param {Record<string, { templates: string[] }>} users */
function countAdmins(users) {
  return Object.values(users).filter((user) => user.admin || user.templates.includes('*')).length;
}

/** @param {unknown} templates */
function checkedTemplates(templates) {
  try {
    return normalizeTemplates(templates);
  } catch (cause) {
    throw new UserError(cause instanceof Error ? cause.message : 'Templates must be a list of strings');
  }
}

/** @param {unknown} password */
function checkedPassword(password) {
  if (typeof password !== 'string' || password.length === 0 || password.length > 200) {
    throw new UserError('Password is required');
  }
  return password;
}

/** @param {string} file */
async function readUsers(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error(`Could not read users file ${file}`);
    await writeUsersFile(file, seedRecords());
    text = await readFile(file, 'utf8');
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Could not parse users file ${file}`);
  }
  try {
    return parseUsers(json);
  } catch (cause) {
    throw new Error(cause instanceof Error ? cause.message : `Could not parse users file ${file}`);
  }
}

/**
 * @param {import('pg').PoolClient | import('pg').Pool} client
 */
async function selectUsers(client) {
  const result = await client.query(
    'SELECT username, password_hash, templates, is_admin FROM users ORDER BY username'
  );
  /** @type {Record<string, { username: string, password_hash: string, templates: string[], admin: boolean, is_admin: boolean }>} */
  const users = {};
  for (const row of result.rows) {
    const templates = Array.isArray(row.templates) ? row.templates.map((id) => String(id)) : [];
    const admin = row.is_admin === true || templates.includes('*');
    users[row.username] = {
      username: row.username,
      password_hash: row.password_hash,
      templates,
      admin,
      is_admin: admin
    };
  }
  return users;
}

/** Copy users.json the first time the table is empty. A missing file seeds admin. */
async function ensureUsers() {
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE users IN EXCLUSIVE MODE');
    const count = await client.query('SELECT count(*)::int AS n FROM users');
    if (count.rows[0].n === 0) {
      for (const record of await importOrSeed()) {
        await client.query(
          `INSERT INTO users (username, password_hash, templates, is_admin)
           VALUES ($1, $2, $3::text[], $4)
           ON CONFLICT (username) DO NOTHING`,
          [record.username, record.password_hash, record.templates, record.templates.includes('*')]
        );
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* already aborted */
    }
    throw databaseError(error);
  } finally {
    client.release();
  }
}

async function importOrSeed() {
  const file = usersFilePath();
  try {
    const parsed = parseUsers(JSON.parse(await readFile(file, 'utf8')));
    return Object.values(parsed);
  } catch (error) {
    if (error?.code === 'ENOENT') return seedRecords();
    throw error;
  }
}

async function readUsersFromDb() {
  try {
    await ensureUsers();
    return await selectUsers(getPool());
  } catch (error) {
    if (error instanceof Error && error.message === 'Could not read users') throw error;
    throw databaseError(error);
  }
}

/**
 * @param {(client: import('pg').PoolClient, users: Record<string, { username: string, password_hash: string, templates: string[], admin: boolean, is_admin: boolean }>) => Promise<any>} fn
 */
async function withUsers(fn) {
  await ensureUsers();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE users IN EXCLUSIVE MODE');
    const users = await selectUsers(client);
    const result = await fn(client, users);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* already aborted */
    }
    if (error instanceof UserError) throw error;
    if (error instanceof Error && error.message === 'Could not read users') throw error;
    throw databaseError(error);
  } finally {
    client.release();
  }
}

/** @param {import('pg').PoolClient} client @param {{ username: string, password_hash: string, templates: string[] }} user */
function upsertUser(client, user) {
  const admin = user.templates.includes('*');
  return client.query(
    `INSERT INTO users (username, password_hash, templates, is_admin)
     VALUES ($1, $2, $3::text[], $4)
     ON CONFLICT (username) DO UPDATE SET
       password_hash = EXCLUDED.password_hash,
       templates = EXCLUDED.templates,
       is_admin = EXCLUDED.is_admin`,
    [user.username, user.password_hash, user.templates, admin]
  );
}

/** A file path keeps the JSON store for tests. Production reads and writes PostgreSQL. */
function usesFile(file) {
  return typeof file === 'string' && file.length > 0;
}

/** @param {string} [file] */
export async function loadUsers(file) {
  if (usesFile(file)) return readUsers(file);
  return readUsersFromDb();
}

/** @param {string} [file] */
export async function listUsers(file) {
  const users = await loadUsers(file);
  return Object.values(users)
    .map(publicUser)
    .sort((a, b) => a.username.localeCompare(b.username));
}

/**
 * @param {string} username
 * @param {string} password
 * @param {string} [file]
 */
export async function authenticate(username, password, file) {
  const users = await loadUsers(file);
  const user = validUsername(username) ? users[username] : null;
  const hash = user?.password_hash || DUMMY_HASH;
  const matches = await verifyPassword(typeof password === 'string' ? password : '', hash);
  if (!user || !matches) return null;
  return user;
}

/**
 * @param {{ username?: unknown, password?: unknown, templates?: unknown }} input
 * @param {string} [file]
 */
export function createUser(input, file) {
  const username = input?.username;
  if (!validUsername(username)) return Promise.reject(new UserError('Invalid username'));
  const password = checkedPassword(input?.password);
  const templates = checkedTemplates(input?.templates);
  if (usesFile(file)) {
    return withLock(file, async () => {
      const users = await readUsers(file);
      if (users[username]) throw new UserError('Username already exists', 409);
      const password_hash = await hashPassword(password);
      users[username] = { username, password_hash, templates, admin: templates.includes('*') };
      await writeUsersFile(file, usersToJson(users));
      return publicUser(users[username]);
    });
  }
  return withLock('pg-users', () =>
    withUsers(async (client, users) => {
      if (users[username]) throw new UserError('Username already exists', 409);
      const password_hash = await hashPassword(password);
      await upsertUser(client, { username, password_hash, templates });
      return publicUser({ username, templates });
    })
  );
}

/**
 * @param {string} username
 * @param {{ password?: unknown, templates?: unknown }} patch
 * @param {string} [file]
 */
export function updateUser(username, patch, file) {
  if (!validUsername(username)) return Promise.reject(new UserError('User not found', 404));
  const hasPassword = Boolean(patch) && Object.prototype.hasOwnProperty.call(patch, 'password');
  const hasTemplates = Boolean(patch) && Object.prototype.hasOwnProperty.call(patch, 'templates');
  if (!hasPassword && !hasTemplates) return Promise.reject(new UserError('Nothing to update'));
  if (usesFile(file)) {
    return withLock(file, async () => {
      const users = await readUsers(file);
      const current = users[username];
      if (!current) throw new UserError('User not found', 404);
      let templates = current.templates;
      if (hasTemplates) {
        templates = checkedTemplates(patch.templates);
        if (current.admin && !templates.includes('*') && countAdmins(users) <= 1) {
          throw new UserError('Cannot remove the last admin');
        }
      }
      let password_hash = current.password_hash;
      if (hasPassword) password_hash = await hashPassword(checkedPassword(patch.password));
      users[username] = { username, password_hash, templates, admin: templates.includes('*') };
      await writeUsersFile(file, usersToJson(users));
      return publicUser(users[username]);
    });
  }
  return withLock('pg-users', () =>
    withUsers(async (client, users) => {
      const current = users[username];
      if (!current) throw new UserError('User not found', 404);
      let templates = current.templates;
      if (hasTemplates) {
        templates = checkedTemplates(patch.templates);
        if (current.admin && !templates.includes('*') && countAdmins(users) <= 1) {
          throw new UserError('Cannot remove the last admin');
        }
      }
      let password_hash = current.password_hash;
      if (hasPassword) password_hash = await hashPassword(checkedPassword(patch.password));
      await upsertUser(client, { username, password_hash, templates });
      return publicUser({ username, templates });
    })
  );
}

/**
 * @param {string} username
 * @param {string} [file]
 */
export function deleteUser(username, file) {
  if (!validUsername(username)) return Promise.reject(new UserError('User not found', 404));
  if (usesFile(file)) {
    return withLock(file, async () => {
      const users = await readUsers(file);
      const current = users[username];
      if (!current) throw new UserError('User not found', 404);
      if (current.admin && countAdmins(users) <= 1) throw new UserError('Cannot delete the last admin');
      delete users[username];
      await writeUsersFile(file, usersToJson(users));
      return { ok: true };
    });
  }
  return withLock('pg-users', () =>
    withUsers(async (client, users) => {
      const current = users[username];
      if (!current) throw new UserError('User not found', 404);
      if (current.admin && countAdmins(users) <= 1) throw new UserError('Cannot delete the last admin');
      await client.query('DELETE FROM users WHERE username = $1', [username]);
      return { ok: true };
    })
  );
}

/**
 * Remove test accounts. Production names and admins are left in place.
 * @param {string[]} usernames
 */
export async function deleteUserFixtures(usernames) {
  const names = (usernames || []).filter((name) => validUsername(name) && name.startsWith('zz-user-'));
  if (names.length === 0) return;
  await ensureUsers();
  await getPool().query('DELETE FROM users WHERE username = ANY($1::text[]) AND is_admin = false', [names]);
}

/**
 * @param {{ get: (name: string) => string | undefined }} cookies
 * @param {string} [file]
 */
export async function userFromCookies(cookies, file) {
  const token = cookies.get(SESSION_COOKIE);
  if (!token) return null;
  const secret = await sessionSecret(usesFile(file) ? path.dirname(file) : sessionDirectory());
  const payload = readSessionToken(token, secret);
  if (!payload) return null;
  const users = await loadUsers(file);
  const user = users[payload.u];
  if (!user || passwordFingerprint(user.password_hash) !== payload.ph) return null;
  return user;
}

/** @param {{ get: (name: string) => string | undefined }} cookies */
export async function requireAdminUser(cookies) {
  const user = await userFromCookies(cookies);
  if (!user) throw new UserError('Login required', 401);
  if (!isAdmin(user)) throw new UserError('Admin only', 403);
  return user;
}
