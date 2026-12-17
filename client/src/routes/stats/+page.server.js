import { error, redirect } from '@sveltejs/kit';
import { statsForUser } from '$lib/server/statsData.js';
import { userFromCookies } from '$lib/server/users.js';

export async function load({ cookies }) {
  let user;
  try {
    user = await userFromCookies(cookies);
  } catch (cause) {
    throw error(500, cause.message);
  }
  if (!user) throw redirect(303, '/');
  return statsForUser(user);
}
