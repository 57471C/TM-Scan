import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { error } from '@sveltejs/kit';
import { openPdf, shareRoot } from '$lib/server/share.js';
import { loadUsers, resolveRequestUser } from '$lib/server/users.js';

export async function GET({ url, cookies }) {
  let user;
  try {
    const users = await loadUsers();
    user = resolveRequestUser(users, cookies.get('tm_scan_user'));
  } catch (cause) {
    throw error(500, cause.message);
  }

  const opened = await openPdf(
    shareRoot(),
    url.searchParams.get('folder') || '',
    url.searchParams.get('name') || '',
    user
  );
  if (!opened) throw error(404, 'Not found');

  return new Response(Readable.toWeb(createReadStream(opened.path)), {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Length': String(opened.size),
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(opened.filename)}`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}
