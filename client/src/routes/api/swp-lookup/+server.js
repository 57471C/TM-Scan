import { error, json } from '@sveltejs/kit';
import { isSwpReview } from '$lib/swpApi.js';
import { shareRoot, visibleDocument } from '$lib/server/share.js';
import { lookupSwpFields } from '$lib/server/swpApi.js';
import { sameOrigin, userFromCookies } from '$lib/server/users.js';

export async function GET({ request, url, cookies }) {
  if (!sameOrigin(request, url)) throw error(403, 'Cross-origin request refused');
  let user;
  try {
    user = await userFromCookies(cookies);
  } catch (cause) {
    throw error(500, cause.message);
  }
  if (!user) return json({ error: 'Login required' }, { status: 401 });

  const folder = url.searchParams.get('folder') || '';
  const name = url.searchParams.get('name') || '';
  const doc = await visibleDocument(shareRoot(), folder, name, user);
  if (!doc) return json({ error: 'Not found' }, { status: 404 });
  if (!isSwpReview(folder, doc.template_id)) return json({ doc: null, staff: null });

  const lookup = await lookupSwpFields({ docId: doc.doc_id, staffId: doc.staff_id });
  return json(lookup, { headers: { 'cache-control': 'private, no-store' } });
}
