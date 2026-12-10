import { error, json } from '@sveltejs/kit';
import { ShareError, moveDocuments, shareRoot } from '$lib/server/share.js';
import { loadUsers, resolveRequestUser } from '$lib/server/users.js';

export async function POST({ request, cookies, url }) {
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) throw error(403, 'Cross-origin request refused');

  let body;
  try {
    body = await request.json();
  } catch {
    throw error(400, 'Expected JSON');
  }

  const files = Array.isArray(body?.files) ? body.files.map((value) => String(value)) : [];
  const from = typeof body?.from === 'string' ? body.from : '';
  const to = typeof body?.to === 'string' ? body.to : '';

  let user;
  try {
    const users = await loadUsers();
    user = resolveRequestUser(users, cookies.get('tm_scan_user'));
  } catch (cause) {
    throw error(500, cause.message);
  }

  try {
    const result = await moveDocuments({
      root: shareRoot(),
      from,
      to,
      filenames: files,
      user
    });
    return json({ moved: result.moved, failed: result.failed, from: result.from, to: result.to });
  } catch (cause) {
    if (cause instanceof ShareError || cause?.name === 'ShareError') {
      throw error(cause.status || 400, cause.message);
    }
    console.error(cause);
    throw error(500, 'Could not move these documents');
  }
}
