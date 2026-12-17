import { error, json } from '@sveltejs/kit';
import { activeShare } from '$lib/server/shareConfig.js';
import { openPdf } from '$lib/server/share.js';
import { parseRegion, readRegionText } from '$lib/server/regionOcr.js';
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

  const region = parseRegion(body);
  if (!region) throw error(400, 'Expected a page region');

  let user;
  try {
    user = await userFromCookies(cookies);
  } catch (cause) {
    throw error(500, cause instanceof Error ? cause.message : 'Login failed');
  }
  if (!user) throw error(401, 'Login required');

  const opened = await openPdf(
    await activeShare(),
    String(body?.folder || ''),
    String(body?.filename || ''),
    user
  );
  if (!opened) throw error(404, 'Not found');

  try {
    const text = await readRegionText(opened.path, region);
    return json({ text });
  } catch (cause) {
    console.error(cause);
    throw error(500, 'Could not read that area');
  }
}
