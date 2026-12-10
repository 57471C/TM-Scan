import { error, json } from '@sveltejs/kit';
import { deleteUser, requireAdminUser, sameOrigin, updateUser, UserError } from '$lib/server/users.js';

/** @param {unknown} cause */
function userError(cause) {
  if (cause instanceof UserError || cause?.name === 'UserError') {
    return json({ error: cause.message }, { status: cause.status || 400 });
  }
  console.error(cause);
  return json({ error: 'Could not update users' }, { status: 500 });
}

export async function PATCH({ params, request, cookies, url }) {
  if (!sameOrigin(request, url)) throw error(403, 'Cross-origin request refused');
  let body;
  try {
    body = await request.json();
  } catch {
    throw error(400, 'Expected JSON');
  }
  try {
    await requireAdminUser(cookies);
    const updated = await updateUser(params.username, body || {});
    return json(updated);
  } catch (cause) {
    return userError(cause);
  }
}

export async function DELETE({ params, request, cookies, url }) {
  if (!sameOrigin(request, url)) throw error(403, 'Cross-origin request refused');
  try {
    await requireAdminUser(cookies);
    return json(await deleteUser(params.username));
  } catch (cause) {
    return userError(cause);
  }
}
