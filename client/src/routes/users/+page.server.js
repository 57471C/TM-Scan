import { redirect } from '@sveltejs/kit';
import { isAdmin } from '$lib/access.js';
import { activeShare } from '$lib/server/shareConfig.js';
import { listAccessFolders } from '$lib/server/share.js';
import { listUsers, userFromCookies } from '$lib/server/users.js';

export async function load({ cookies }) {
  const user = await userFromCookies(cookies);
  if (!user) throw redirect(303, '/');
  if (!isAdmin(user)) {
    return { forbidden: true, current: user.username, users: [], templates: [] };
  }
  const users = await listUsers();
  let onDisk = [];
  try {
    onDisk = await listAccessFolders(await activeShare());
  } catch {
    onDisk = [];
  }
  const templates = new Set(onDisk.filter((id) => id !== '*'));
  for (const entry of users) {
    for (const id of entry.templates) {
      if (id !== '*') templates.add(id);
    }
  }
  return {
    forbidden: false,
    current: user.username,
    users,
    templates: [...templates].sort((a, b) => a.localeCompare(b))
  };
}
