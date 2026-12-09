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
import { ShareError, approveDocument, deleteDocument as removeDocument, loadWorkspace, shareRoot } from '$lib/server/share.js';
import {
  ADMIN_COOKIE,
  ADMIN_COOKIE_VALUE,
  adminStatus,
  passwordMatches,
  readAdminLog,
  runAdminOp
} from '$lib/server/admin.js';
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

function adminCookieOptions() {
  return { ...cookieOptions(), maxAge: 60 * 60 * 12 };
}

function noticeFor(url, folder) {
  const deletedName = safePdfName(url.searchParams.get('deleted') || '');
  if (deletedName) {
    const stem = deletedName.replace(/\.pdf$/i, '');
    return `Deleted ${stem}.pdf, ${stem}.json, and ${stem}.csv from ${folder}.`;
  }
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
  const adminUnlocked = cookies.get(ADMIN_COOKIE) === ADMIN_COOKIE_VALUE;
  let adminLog = '';
  let serviceStatus = '';
  if (adminUnlocked) {
    try {
      [adminLog, serviceStatus] = await Promise.all([readAdminLog(), adminStatus()]);
    } catch (cause) {
      serviceStatus = cause?.message || 'Could not read service status';
    }
  }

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
    notice: noticeFor(url, folder),
    adminUnlocked,
    adminLog,
    adminStatus: serviceStatus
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
  },

  deleteDocument: async ({ request, cookies }) => {
    const data = await request.formData();
    const filename = String(data.get('filename') || '');
    const folder = String(data.get('folder') || '');
    const open = safePdfName(String(data.get('open') || ''));
    try {
      const users = await loadUsers();
      const user = resolveRequestUser(users, cookies.get(COOKIE));
      const result = await removeDocument({
        root: shareRoot(),
        folder,
        filename,
        user
      });
      const params = new URLSearchParams({ folder: result.folder, deleted: result.filename });
      if (open && open !== result.filename) params.set('doc', open);
      throw redirect(303, `/?${params.toString()}`);
    } catch (cause) {
      if (isRedirect(cause)) throw cause;
      const shareError = cause instanceof ShareError || cause?.name === 'ShareError';
      if (!shareError) console.error(cause);
      return fail(shareError ? cause.status || 400 : 500, {
        action: 'deleteDocument',
        error: shareError ? cause.message : 'Could not delete this document',
        filename: safePdfName(filename) || ''
      });
    }
  },

  unlockAdmin: async ({ request, cookies }) => {
    const data = await request.formData();
    const password = String(data.get('password') || '');
    if (!passwordMatches(password)) return fail(401, { action: 'unlockAdmin', error: 'Wrong password' });
    cookies.set(ADMIN_COOKIE, ADMIN_COOKIE_VALUE, adminCookieOptions());
    return { action: 'unlockAdmin', unlocked: true };
  },

  lockAdmin: async ({ cookies }) => {
    cookies.delete(ADMIN_COOKIE, { path: '/', secure: false });
    return { action: 'lockAdmin', unlocked: false };
  },

  adminControl: async ({ request, cookies }) => {
    if (cookies.get(ADMIN_COOKIE) !== ADMIN_COOKIE_VALUE) {
      return fail(401, { action: 'adminControl', error: 'Admin locked' });
    }
    const data = await request.formData();
    const op = String(data.get('op') || '');
    try {
      const result = await runAdminOp(op);
      if (!result.ok) {
        return fail(500, {
          action: 'adminControl',
          op,
          error: 'The script failed',
          output: result.output
        });
      }
      return { action: 'adminControl', op, ok: true, output: result.output };
    } catch (cause) {
      if (cause?.message === 'Unknown admin action') {
        return fail(400, { action: 'adminControl', op, error: 'Unknown admin action' });
      }
      return fail(500, {
        action: 'adminControl',
        op,
        error: cause?.message || 'Admin action failed',
        output: cause?.output || ''
      });
    }
  }
};
