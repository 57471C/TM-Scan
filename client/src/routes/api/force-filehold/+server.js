import { error, json } from '@sveltejs/kit';
import { isAdmin } from '$lib/access.js';
import { activeShare } from '$lib/server/shareConfig.js';
import { ShareError, forceDocumentsToFileHold } from '$lib/server/share.js';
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

  const folder = typeof body?.folder === 'string' ? body.folder : '';
  const files = Array.isArray(body?.files) ? body.files.map((value) => String(value)) : [];
  if (folder !== 'processed') throw error(400, 'Force to FileHold is only available in processed');

  let user;
  try {
    user = await userFromCookies(cookies);
  } catch (cause) {
    throw error(500, cause.message);
  }
  if (!user) throw error(401, 'Login required');
  if (!isAdmin(user)) throw error(403, 'Admin only');

  try {
    const result = await forceDocumentsToFileHold({
      root: await activeShare(),
      filenames: files,
      user
    });
    return json({ sent: result.sent, failed: result.failed });
  } catch (cause) {
    if (cause instanceof ShareError || cause?.name === 'ShareError') {
      throw error(cause.status || 400, cause.message);
    }
    console.error(cause);
    throw error(500, 'Could not send these documents to FileHold');
  }
}
