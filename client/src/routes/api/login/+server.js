import path from 'node:path';
import { error, json } from '@sveltejs/kit';
import {
  SESSION_COOKIE,
  authenticate,
  publicUser,
  sameOrigin,
  sessionCookieOptions,
  sessionSecret,
  signSession,
  usersFilePath
} from '$lib/server/users.js';

export async function POST({ request, cookies, url }) {
  if (!sameOrigin(request, url)) throw error(403, 'Cross-origin request refused');

  let body;
  try {
    body = await request.json();
  } catch {
    throw error(400, 'Expected JSON');
  }

  const username = typeof body?.username === 'string' ? body.username : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  const file = usersFilePath();
  const user = await authenticate(username, password, file);
  if (!user) return json({ error: 'Invalid username or password' }, { status: 401 });

  const secret = await sessionSecret(path.dirname(file));
  cookies.set(SESSION_COOKIE, signSession(user, secret), sessionCookieOptions());
  return json(publicUser(user));
}
