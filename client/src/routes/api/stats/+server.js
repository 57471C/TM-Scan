import { error, json } from '@sveltejs/kit';
import { metricsLogText } from '$lib/metrics.js';
import { statsForUser } from '$lib/server/statsData.js';
import { userFromCookies } from '$lib/server/users.js';

export async function GET({ cookies }) {
  let user;
  try {
    user = await userFromCookies(cookies);
  } catch (cause) {
    console.error('stats', metricsLogText(cause));
    throw error(500, 'Could not read users');
  }
  if (!user) throw error(401, 'Login required');
  return json(await statsForUser(user));
}
