import { error, json } from '@sveltejs/kit';
import { SESSION_COOKIE, sameOrigin } from '$lib/server/users.js';

export async function POST({ request, cookies, url }) {
  if (!sameOrigin(request, url)) throw error(403, 'Cross-origin request refused');
  cookies.delete(SESSION_COOKIE, { path: '/', secure: false });
  return json({ ok: true });
}
