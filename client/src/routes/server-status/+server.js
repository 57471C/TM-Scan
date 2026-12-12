import { json } from '@sveltejs/kit';
import { rustServerState } from '$lib/serverStatus.js';
import { adminStatus } from '$lib/server/admin.js';
import { requireAdminUser, UserError } from '$lib/server/users.js';

export async function GET({ cookies }) {
  try {
    await requireAdminUser(cookies);
    return json(rustServerState(await adminStatus()));
  } catch (cause) {
    if (cause instanceof UserError || cause?.name === 'UserError') {
      return json({ running: false, detail: cause.message }, { status: cause.status || 403 });
    }
    return json({
      running: false,
      detail: cause?.message || 'Rust server status unknown'
    });
  }
}
