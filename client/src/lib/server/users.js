import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseUsers, resolveCurrentUser } from '../access.js';

export function usersFilePath() {
  if (process.env.TM_SCAN_USERS) return process.env.TM_SCAN_USERS;
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../users.json');
}

export async function loadUsers() {
  const file = usersFilePath();
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    throw new Error(`Could not read users file ${file}`);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Could not parse users file ${file}`);
  }
  return parseUsers(json);
}

/**
 * Cookie wins, then TM_SCAN_USER, then admin.
 * @param {Record<string, any>} users
 * @param {string | undefined} cookieValue
 */
export function resolveRequestUser(users, cookieValue) {
  const requested = cookieValue || process.env.TM_SCAN_USER || '';
  return resolveCurrentUser(users, requested);
}
