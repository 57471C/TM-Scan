import { error, json } from '@sveltejs/kit';
import { isAdmin } from '$lib/access.js';
import { lookupSwpValue } from '$lib/server/swpApi.js';
import { userFromCookies } from '$lib/server/users.js';

/** @param {{ templates?: string[] } | null | undefined} user */
function canLookup(user) {
  if (!user || !Array.isArray(user.templates)) return false;
  if (isAdmin(user)) return true;
  return user.templates.some((id) => String(id).toLowerCase() === 'swp');
}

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
  if (!canLookup(user)) throw error(404, 'Not found');

  let body;
  try {
    body = await request.json();
  } catch {
    throw error(400, 'Expected JSON');
  }

  const field = body?.field === 'doc_id' || body?.field === 'staff_id' ? body.field : '';
  if (!field) throw error(400, 'Expected a review field');
  const result = await lookupSwpValue(field, body?.value);
  return json(result);
}
