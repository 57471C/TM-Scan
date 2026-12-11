import { error, fail, isRedirect, redirect } from '@sveltejs/kit';
import { dev } from '$app/environment';
import { BREAK_MODES, applyBreakFixture } from '$lib/server/breakUiFixtures.js';
import {
  FOLDERS,
  accessLabel,
  documentDetail,
  isAdmin,
  safeFieldName,
  safePdfName,
  tableRow
} from '$lib/access.js';
import { ShareError, approveDocument, deleteDocuments as removeDocuments, loadWorkspace, shareRoot } from '$lib/server/share.js';
import { readTemplateFlows } from '$lib/server/templateCatalog.js';
import {
  ADMIN_COOKIE,
  ADMIN_COOKIE_VALUE,
  adminStatus,
  passwordMatches,
  readAdminLog,
  runAdminOp
} from '$lib/server/admin.js';
import { rustServerState } from '$lib/serverStatus.js';
import { userFromCookies } from '$lib/server/users.js';

function adminCookieOptions() {
  // The review app is served over plain HTTP, including the VPN hostname
  // `marker`. A Secure cookie would be dropped on that host.
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: false,
    maxAge: 60 * 60 * 12
  };
}

function signedOut() {
  return {
    authenticated: false,
    root: '',
    shareMissing: false,
    folder: 'review',
    folders: [],
    user: null,
    documents: [],
    selected: null,
    notice: null,
    adminUnlocked: false,
    adminLog: '',
    adminStatus: '',
    serverState: { running: false, detail: '' }
  };
}

function noticeFor(url, folder) {
  const deletedCount = Number(url.searchParams.get('deletedCount') || '');
  if (Number.isInteger(deletedCount) && deletedCount > 1) {
    const failed = Number(url.searchParams.get('deleteFailed') || '0');
    const extra = Number.isInteger(failed) && failed > 0 ? ` ${failed} could not be deleted.` : '';
    return `Deleted ${deletedCount} documents from ${folder}. Each PDF, JSON, and CSV was removed.${extra}`;
  }
  const deletedName = safePdfName(url.searchParams.get('deleted') || '');
  if (deletedName) {
    const stem = deletedName.replace(/\.pdf$/i, '');
    return `Deleted ${stem}.pdf, ${stem}.json, and ${stem}.csv from ${folder}.`;
  }
  const relocatedCount = Number(url.searchParams.get('relocatedCount') || '');
  if (Number.isInteger(relocatedCount) && relocatedCount > 1) {
    const failed = Number(url.searchParams.get('moveFailed') || '0');
    const extra = Number.isInteger(failed) && failed > 0 ? ` ${failed} could not be moved.` : '';
    return `Moved ${relocatedCount} documents from review to processed. Each PDF, JSON, and CSV was moved.${extra}`;
  }
  const relocatedName = safePdfName(url.searchParams.get('relocated') || '');
  if (relocatedName) {
    const stem = relocatedName.replace(/\.pdf$/i, '');
    const failed = Number(url.searchParams.get('moveFailed') || '0');
    const extra = Number.isInteger(failed) && failed > 0 ? ` ${failed} could not be moved.` : '';
    return `Moved ${stem}.pdf, ${stem}.json, and ${stem}.csv from review to processed.${extra}`;
  }
  const movedName = safePdfName(url.searchParams.get('moved') || '');
  if (!movedName) return null;
  if (url.searchParams.get('csv') === '0') {
    return `Approved ${movedName}. It is in processed. No CSV row was written because it has no template.`;
  }
  return `Approved ${movedName}. It is in processed and the CSV was updated.`;
}

export async function load({ url, cookies }) {
  let user;
  try {
    user = await userFromCookies(cookies);
  } catch (cause) {
    throw error(500, cause.message);
  }
  if (!user) return signedOut();
  const requested = url.searchParams.get('folder') || 'review';
  if (requested === 'templates' && !isAdmin(user)) throw redirect(303, '/?folder=review');
  const folder = FOLDERS.includes(requested) ? requested : 'review';
  const adminUnlocked = cookies.get(ADMIN_COOKIE) === ADMIN_COOKIE_VALUE;
  const statusPromise = adminStatus().then(
    (text) => ({ text, error: '' }),
    (cause) => ({ text: '', error: cause?.message || 'Could not read service status' })
  );
  const logPromise = adminUnlocked ? readAdminLog().catch(() => '') : Promise.resolve('');
  const workspace = await loadWorkspace(shareRoot(), folder, user);
  const [{ text: statusText, error: statusError }, adminLog] = await Promise.all([statusPromise, logPromise]);
  const serverState = statusText
    ? rustServerState(statusText)
    : { running: false, detail: statusError || 'Rust server status unknown' };
  const serviceStatus = adminUnlocked ? statusText || statusError : '';
  const requestedDoc = safePdfName(url.searchParams.get('doc') || '');
  const selected = requestedDoc
    ? workspace.documents.find((doc) => doc.filename === requestedDoc) || null
    : null;
  const flows = isAdmin(user) ? await readTemplateFlows() : [];
  const requestedFlow = url.searchParams.get('flow') || '';
  const selectedFlow = folder === 'templates' ? flows.find((flow) => flow.id === requestedFlow) || null : null;

  const payload = {
    authenticated: true,
    root: workspace.root,
    shareMissing: workspace.shareMissing,
    folder,
    folders: workspace.folders,
    user: {
      username: user.username,
      templates: user.templates,
      admin: isAdmin(user),
      accessLabel: accessLabel(user)
    },
    documents: workspace.documents.map(tableRow),
    selected: selected ? documentDetail(folder, selected) : null,
    flows,
    selectedFlow,
    notice: noticeFor(url, folder),
    adminUnlocked,
    adminLog,
    adminStatus: serviceStatus,
    serverState,
    breakMode: /** @type {string | null} */ (null)
  };

  if (dev) {
    const rawMode = url.searchParams.get('data') || 'demo';
    const breakMode = BREAK_MODES.includes(rawMode) ? rawMode : 'demo';
    const finalPayload = breakMode === 'demo' ? payload : applyBreakFixture(breakMode, payload, requestedDoc);
    return { ...finalPayload, breakMode };
  }

  return payload;
}

export const actions = {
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
      const user = await userFromCookies(cookies);
      if (!user) return fail(401, { action: 'approve', error: 'Login required', filename: safePdfName(filename) || '', values: edits });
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
    const filenames = data.getAll('filename').map((value) => String(value));
    const folder = String(data.get('folder') || '');
    const open = safePdfName(String(data.get('open') || ''));
    try {
      const user = await userFromCookies(cookies);
      if (!user) {
        return fail(401, { action: 'deleteDocument', error: 'Login required', filename: safePdfName(filenames[0] || '') || '' });
      }
      const result = await removeDocuments({
        root: shareRoot(),
        folder,
        filenames,
        user
      });
      const params = new URLSearchParams({ folder: result.folder });
      if (result.removed.length === 1) params.set('deleted', result.removed[0]);
      else params.set('deletedCount', String(result.removed.length));
      if (result.failed.length > 0) params.set('deleteFailed', String(result.failed.length));
      if (open && !result.removed.includes(open)) params.set('doc', open);
      throw redirect(303, `/?${params.toString()}`);
    } catch (cause) {
      if (isRedirect(cause)) throw cause;
      const shareError = cause instanceof ShareError || cause?.name === 'ShareError';
      if (!shareError) console.error(cause);
      return fail(shareError ? cause.status || 400 : 500, {
        action: 'deleteDocument',
        error: shareError ? cause.message : 'Could not delete this document',
        filename: safePdfName(filenames[0] || '') || ''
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
