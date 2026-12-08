import { error, fail, isRedirect, redirect } from '@sveltejs/kit';
import {
  FOLDERS,
  accessLabel,
  documentDetail,
  safeFieldName,
  safePdfName,
  sortedUsernames,
  tableRow
} from '$lib/access.js';
import { ShareError, approveDocument, loadWorkspace, shareRoot } from '$lib/server/share.js';
import { loadUsers, resolveRequestUser } from '$lib/server/users.js';

const COOKIE = 'tm_scan_user';

function cookieOptions() {
  // The review app is served over plain HTTP, including the VPN hostname
  // `marker`. A Secure cookie would be dropped on that host.
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: false,
    maxAge: 60 * 60 * 24 * 30
  };
}

function noticeFor(url) {
  const movedName = safePdfName(url.searchParams.get('moved') || '');
  if (!movedName) return null;
  if (url.searchParams.get('csv') === '0') {
    return `Approved ${movedName}. It is in processed. No CSV row was written because it has no template.`;
  }
  return `Approved ${movedName}. It is in processed and the CSV was updated.`;
}

export async function load({ url, cookies }) {
  let users;
  try {
    users = await loadUsers();
  } catch (cause) {
    throw error(500, cause.message);
  }
  const user = resolveRequestUser(users, cookies.get(COOKIE));
  const requested = url.searchParams.get('folder') || 'review';
  const folder = FOLDERS.includes(requested) ? requested : 'review';
  const workspace = await loadWorkspace(shareRoot(), folder, user);
  const requestedDoc = safePdfName(url.searchParams.get('doc') || '');
  const selected = requestedDoc
    ? workspace.documents.find((doc) => doc.filename === requestedDoc) || null
    : null;

  return {
    root: workspace.root,
    shareMissing: workspace.shareMissing,
    folder,
    folders: workspace.folders,
    user: {
      username: user.username,
      templates: user.templates,
      admin: user.username === 'admin',
      accessLabel: accessLabel(user)
    },
    usernames: sortedUsernames(users),
    documents: workspace.documents.map(tableRow),
    selected: selected ? documentDetail(folder, selected) : null,
    notice: noticeFor(url)
  };
}

export const actions = {
  switchUser: async ({ request, cookies }) => {
    const data = await request.formData();
    const username = String(data.get('username') || '');
    let users;
    try {
      users = await loadUsers();
    } catch (cause) {
      return fail(500, { action: 'switchUser', error: cause.message });
    }
    if (!users[username]) return fail(400, { action: 'switchUser', error: 'Unknown user' });
    cookies.set(COOKIE, username, cookieOptions());
    const folder = FOLDERS.includes(String(data.get('folder'))) ? String(data.get('folder')) : 'review';
    const doc = safePdfName(String(data.get('doc') || ''));
    const params = new URLSearchParams({ folder });
    if (doc) params.set('doc', doc);
    throw redirect(303, `/?${params.toString()}`);
  },

  approve: async ({ request, cookies }) => {
    const data = await request.formData();
    const filename = String(data.get('filename') || '');
    /** @type {Record<string, string>} */
    const edits = {};
    for (const [key, value] of data.entries()) {
      if (!key.startsWith('field__') || typeof value !== 'string') continue;
      const name = key.slice('field__'.length);
      if (!safeFieldName(name)) continue;
      edits[name] = value;
    }

    try {
      const users = await loadUsers();
      const user = resolveRequestUser(users, cookies.get(COOKIE));
      const result = await approveDocument({
        root: shareRoot(),
        filename,
        edits,
        user
      });
      const params = new URLSearchParams({
        folder: 'review',
        moved: result.filename,
        csv: result.csvWritten ? '1' : '0'
      });
      throw redirect(303, `/?${params.toString()}`);
    } catch (cause) {
      if (isRedirect(cause)) throw cause;
      const shareError = cause instanceof ShareError || cause?.name === 'ShareError';
      if (!shareError) console.error(cause);
      return fail(shareError ? cause.status || 400 : 500, {
        action: 'approve',
        error: shareError ? cause.message : 'Could not approve this document',
        filename: safePdfName(filename) || '',
        values: edits
      });
    }
  }
};
