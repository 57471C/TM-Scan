import { error, json } from '@sveltejs/kit';
import { isAdmin } from '$lib/access.js';
import { templatesDirectory, writeTemplateFlags } from '$lib/server/templateCatalog.js';
import { activeShare } from '$lib/server/shareConfig.js';
import { userFromCookies } from '$lib/server/users.js';

export async function POST({ request, cookies, url }) {
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) throw error(403, 'Cross-origin request refused');

  let body;
  try {
    body = await request.json();
  } catch {
    throw error(400, 'Expected JSON');
  }

  let user;
  try {
    user = await userFromCookies(cookies);
  } catch (cause) {
    throw error(500, cause.message);
  }
  if (!user) throw error(401, 'Login required');
  if (!isAdmin(user)) throw error(403, 'Admin only');

  const id = typeof body?.id === 'string' ? body.id : '';
  const flags = {};
  if (typeof body?.enabled === 'boolean') flags.enabled = body.enabled;
  if (typeof body?.enabledFallback === 'boolean') flags.enabledFallback = body.enabledFallback;

  try {
    const saved = await writeTemplateFlags(templatesDirectory(await activeShare()), id, flags);
    return json(saved);
  } catch (cause) {
    if (cause?.status) throw error(cause.status, cause.message);
    console.error(cause);
    throw error(500, 'Could not update the template');
  }
}
