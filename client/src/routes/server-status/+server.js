import { json } from '@sveltejs/kit';
import { rustServerState } from '$lib/serverStatus.js';
import { adminStatus } from '$lib/server/admin.js';

export async function GET() {
  try {
    return json(rustServerState(await adminStatus()));
  } catch (cause) {
    return json({
      running: false,
      detail: cause?.message || 'Rust server status unknown'
    });
  }
}
