import { error, redirect } from '@sveltejs/kit';
import { isAdmin } from '$lib/access.js';
import { readTemplateFlows } from '$lib/server/templateCatalog.js';
import { userFromCookies } from '$lib/server/users.js';

export async function load({ cookies, params }) {
  const user = await userFromCookies(cookies);
  if (!user) throw redirect(303, '/');
  if (!isAdmin(user)) return { forbidden: true, flow: null };
  const flow = (await readTemplateFlows()).find((item) => item.id === params.id);
  if (!flow) throw error(404, 'Template not found');
  return { forbidden: false, flow };
}
