import { error, fail, isRedirect, redirect } from '@sveltejs/kit';
import {
  FOLDERS,
  accessLabel,
  approveHref,
  assignHref,
  documentDetail,
  isAdmin,
  possiblyBlankDocument,
  safeFieldName,
  safePdfName,
  tableRow
} from '$lib/access.js';
import { activeShare, loadShareSettings } from '$lib/server/shareConfig.js';
import {
  ShareError,
  approveDocument,
  assignTemplateDocument,
  deleteDocuments as removeDocuments,
  loadWorkspace,
  visibleDocument
} from '$lib/server/share.js';
import { readTemplateFlows } from '$lib/server/templateCatalog.js';
import { adminStatus } from '$lib/server/admin.js';
import { rustServerState } from '$lib/serverStatus.js';
import { userFromCookies } from '$lib/server/users.js';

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
    serverState: { running: false, detail: '' },
    fileholdApiOff: false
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
  const retriedCount = Number(url.searchParams.get('retriedCount') || '');
  if (Number.isInteger(retriedCount) && retriedCount > 1) {
    const failed = Number(url.searchParams.get('retryFailed') || '0');
    const extra = Number.isInteger(failed) && failed > 0 ? ` ${failed} could not be queued.` : '';
    return `Queued ${retriedCount} documents to retry FileHold upload.${extra}`;
  }
  const retriedName = safePdfName(url.searchParams.get('retried') || '');
  if (retriedName) {
    const failed = Number(url.searchParams.get('retryFailed') || '0');
    const extra = Number.isInteger(failed) && failed > 0 ? ` ${failed} could not be queued.` : '';
    return `Queued ${retriedName} to retry FileHold upload. The scanner sends it on the next poll.${extra}`;
  }
  const detectedCount = Number(url.searchParams.get('detectedCount') || '');
  if (Number.isInteger(detectedCount) && detectedCount > 1) {
    const failed = Number(url.searchParams.get('detectFailed') || '0');
    const extra = Number.isInteger(failed) && failed > 0 ? ` ${failed} could not be returned.` : '';
    return `Returned ${detectedCount} documents to intake. The scanner will detect them on the next poll.${extra}`;
  }
  const detectedName = safePdfName(url.searchParams.get('detected') || '');
  if (detectedName) {
    const failed = Number(url.searchParams.get('detectFailed') || '0');
    const extra = Number.isInteger(failed) && failed > 0 ? ` ${failed} could not be returned.` : '';
    return `Returned ${detectedName} to intake and removed its sidecar. The scanner will detect it on the next poll.${extra}`;
  }
  const redetectName = safePdfName(url.searchParams.get('redetect') || '');
  if (redetectName) {
    const template = String(url.searchParams.get('redetectTemplate') || '')
      .replace(/[\u0000-\u001f]/g, '')
      .trim()
      .slice(0, 80);
    const label = template || 'the selected template';
    return `Sent ${redetectName} back to intake as ${label}. The scanner will detect it with that template.`;
  }
  const sentIntakeFailed = Number(url.searchParams.get('sentIntakeFailed') || '0');
  const sentIntakeFailedExtra =
    Number.isInteger(sentIntakeFailed) && sentIntakeFailed > 0 ? ` ${sentIntakeFailed} could not be sent.` : '';
  const sentIntakeKept = Number(url.searchParams.get('sentIntakeKept') || '0');
  const sentIntakeKeptExtra =
    Number.isInteger(sentIntakeKept) && sentIntakeKept > 0
      ? ` ${sentIntakeKept} already in intake ${sentIntakeKept === 1 ? 'was' : 'were'} left in place and ${sentIntakeKept === 1 ? 'its sidecar was' : 'their sidecars were'} removed.`
      : '';
  const sentIntakeCount = Number(url.searchParams.get('sentIntakeCount') || '');
  if (Number.isInteger(sentIntakeCount) && sentIntakeCount > 1) {
    return `Moved ${sentIntakeCount} documents to intake and removed their sidecars.${sentIntakeFailedExtra}${sentIntakeKeptExtra}`;
  }
  const sentIntakeName = safePdfName(url.searchParams.get('sentIntake') || '');
  if (sentIntakeName) {
    return `Moved ${sentIntakeName} to intake and removed its sidecar.${sentIntakeFailedExtra}${sentIntakeKeptExtra}`;
  }
  const forcedFailed = Number(url.searchParams.get('forcedFileHoldFailed') || '0');
  const forcedFailedExtra =
    Number.isInteger(forcedFailed) && forcedFailed > 0 ? ` ${forcedFailed} could not be sent.` : '';
  const forcedCount = Number(url.searchParams.get('forcedFileHoldCount') || '');
  if (Number.isInteger(forcedCount) && forcedCount > 1) {
    return `Sent ${forcedCount} documents to FileHold and moved them to archive.${forcedFailedExtra}`;
  }
  const forcedName = safePdfName(url.searchParams.get('forcedFileHold') || '');
  if (forcedName) {
    return `Sent ${forcedName} to FileHold and moved it to archive.${forcedFailedExtra}`;
  }
  const sentIntakeKeptName = safePdfName(url.searchParams.get('sentIntakeKeptName') || '');
  if (sentIntakeKeptName) {
    return `Left ${sentIntakeKeptName} in place. It is already in intake, and its sidecar was removed.${sentIntakeFailedExtra}`;
  }
  if (Number.isInteger(sentIntakeKept) && sentIntakeKept > 0) {
    return `Left ${sentIntakeKept} documents in place. They are already in intake, and their sidecars were removed.${sentIntakeFailedExtra}`;
  }
  const relocatedName = safePdfName(url.searchParams.get('relocated') || '');
  if (relocatedName) {
    const stem = relocatedName.replace(/\.pdf$/i, '');
    const failed = Number(url.searchParams.get('moveFailed') || '0');
    const extra = Number.isInteger(failed) && failed > 0 ? ` ${failed} could not be moved.` : '';
    return `Moved ${stem}.pdf, ${stem}.json, and ${stem}.csv from review to processed.${extra}`;
  }
  const assignedName = safePdfName(url.searchParams.get('assigned') || '');
  if (assignedName) {
    const tpl = (url.searchParams.get('assignedTemplate') || '').trim();
    return tpl ? `Assigned ${assignedName} to ${tpl} and moved to review.` : `Assigned ${assignedName} and moved to review.`;
  }
  const movedName = safePdfName(url.searchParams.get('moved') || '');
  if (!movedName) return null;
  if (url.searchParams.get('queued') === '1') {
    return `Approved ${movedName}. It is in processed and will be sent to FileHold.`;
  }
  return `Approved ${movedName}. It is in processed.`;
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
  if ((requested === 'templates' || requested === 'archive') && !isAdmin(user)) throw redirect(303, '/?folder=review');
  const folder = FOLDERS.includes(requested) ? requested : 'review';
  const statusPromise = adminStatus().then(
    (text) => ({ text, error: '' }),
    (cause) => ({ text: '', error: cause?.message || 'Could not read service status' })
  );
  const share = await activeShare();
  const fileholdApiOff = isAdmin(user) ? (await loadShareSettings()).fileholdApi === false : false;
  const [workspace, status] = await Promise.all([loadWorkspace(share, folder, user), statusPromise]);
  const serverState = status.text
    ? rustServerState(status.text)
    : { running: false, detail: status.error || 'Rust server status unknown' };
  const requestedDoc = safePdfName(url.searchParams.get('doc') || '');
  const opened = requestedDoc ? await visibleDocument(share, folder, requestedDoc, user) : null;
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
    documents: workspace.documents.map((doc) => ({
      ...tableRow(doc),
      template_id: typeof doc.template_id === 'string' ? doc.template_id : '',
      possibly_blank: typeof doc.possibly_blank === 'boolean' ? doc.possibly_blank : possiblyBlankDocument(doc)
    })),
    selected: opened
      ? { ...documentDetail(folder, opened), possibly_blank: possiblyBlankDocument(opened) }
      : null,
    flows,
    assignableTemplates: flows.map((flow) => ({
      id: flow.id,
      name: flow.label && flow.label !== flow.id ? flow.label : flow.name
    })),
    selectedFlow,
    notice: noticeFor(url, folder),
    serverState,
    fileholdApiOff
  };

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
        root: await activeShare(),
        filename,
        edits,
        user
      });
      const next = safePdfName(String(data.get('next') || ''));
      throw redirect(
        303,
        approveHref({
          moved: result.filename,
          queued: result.queued,
          next,
          original: filename
        })
      );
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
        root: await activeShare(),
        folder,
        filenames,
        user
      });
      const params = new URLSearchParams({ folder: result.folder });
      if (result.removed.length === 1) params.set('deleted', result.removed[0]);
      else params.set('deletedCount', String(result.removed.length));
      if (result.failed.length > 0) params.set('deleteFailed', String(result.failed.length));
      const keptOpen = open && !result.removed.includes(open) ? open : '';
      const next = safePdfName(String(data.get('next') || ''));
      const doc = keptOpen || (next && !result.removed.includes(next) ? next : '');
      if (doc) params.set('doc', doc);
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

  assignTemplate: async ({ request, cookies }) => {
    const data = await request.formData();
    const filename = String(data.get('filename') || '');
    const templateId = String(data.get('templateId') || '');
    try {
      const user = await userFromCookies(cookies);
      if (!user) {
        return fail(401, { action: 'assignTemplate', error: 'Login required', filename: safePdfName(filename) || '' });
      }
      const result = await assignTemplateDocument({
        root: await activeShare(),
        filename,
        templateId,
        user
      });
      const next = safePdfName(String(data.get('next') || ''));
      throw redirect(
        303,
        assignHref({
          assigned: result.filename,
          templateId: result.templateId,
          next
        })
      );
    } catch (cause) {
      if (isRedirect(cause)) throw cause;
      const shareError = cause instanceof ShareError || cause?.name === 'ShareError';
      if (!shareError) console.error(cause);
      return fail(shareError ? cause.status || 400 : 500, {
        action: 'assignTemplate',
        error: shareError ? cause.message : 'Could not assign template',
        filename: safePdfName(filename) || ''
      });
    }
  }
};
