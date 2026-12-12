import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { error } from '@sveltejs/kit';
import { activeShare } from '$lib/server/shareConfig.js';
import { openPdf } from '$lib/server/share.js';
import { userFromCookies } from '$lib/server/users.js';

export async function GET({ url, cookies }) {
  let user;
  try {
    user = await userFromCookies(cookies);
  } catch (cause) {
    throw error(500, cause.message);
  }
  if (!user) throw error(401, 'Login required');

  const opened = await openPdf(
    await activeShare(),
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
