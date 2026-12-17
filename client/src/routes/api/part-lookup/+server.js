import { error, json } from '@sveltejs/kit';
import { canUsePartLookup } from '$lib/swpApi.js';
import { lookupPartDescription } from '$lib/server/swpApi.js';
import { userFromCookies } from '$lib/server/users.js';

export async function POST({ request, cookies, url }) {
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) throw error(403, 'Cross-origin request refused');

  let user;
  try {
    user = await userFromCookies(cookies);
  } catch {
    throw error(500, 'Could not read the session');
  }
  if (!user) throw error(401, 'Login required');
  if (!canUsePartLookup(user)) throw error(404, 'Not found');

  let body;
  try {
    body = await request.json();
  } catch {
    throw error(400, 'Expected JSON');
  }

  const result = await lookupPartDescription(body?.job_number, body?.part_code);
  return json(result);
}
