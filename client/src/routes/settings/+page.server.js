import { fail, redirect } from '@sveltejs/kit';
import { isAdmin } from '$lib/access.js';
import { adminStatus, readAdminLog, runAdminOp } from '$lib/server/admin.js';
import { SWP_API_DEFAULTS, SwpConfigError } from '$lib/swpApi.js';
import { ShareConfigError, loadShareSettings, saveBaseDirectory, saveFileHoldApi } from '$lib/server/shareConfig.js';
import { echoSwpField, loadSwpSettings, saveSwpConfig } from '$lib/server/swpApi.js';
import { userFromCookies } from '$lib/server/users.js';

async function adminUser(cookies) {
  const user = await userFromCookies(cookies);
  if (!user) throw redirect(303, '/');
  if (!isAdmin(user)) return null;
  return user;
}

export async function load({ cookies }) {
  const user = await adminUser(cookies);
  if (!user) {
    return { forbidden: true, status: '', log: '', swp: null, swpError: '', share: null };
  }

  const [swp, share] = await Promise.all([loadSwpSettings(), loadShareSettings()]);
  const [statusText, log] = await Promise.all([
    adminStatus().then(
      (text) => text,
      (cause) => cause?.message || 'Could not read service status'
    ),
    readAdminLog().catch(() => '')
  ]);
  return {
    forbidden: false,
    status: statusText,
    log,
    swp: swp.config,
    swpError: swp.error,
    share,
    fileholdApi: share?.fileholdApi !== false
  };
}

export const actions = {
  adminControl: async ({ request, cookies }) => {
    const user = await adminUser(cookies);
    if (!user) return fail(403, { action: 'adminControl', error: 'Admin only' });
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
  },

  saveShare: async ({ request, cookies }) => {
    const user = await adminUser(cookies);
    if (!user) return fail(403, { action: 'saveShare', error: 'Admin only' });
    const data = await request.formData();
    const baseDirectory = String(data.get('baseDirectory') || '');
    try {
      const saved = await saveBaseDirectory(baseDirectory);
      const share = await loadShareSettings();
      return { action: 'saveShare', ok: true, baseDirectory: saved.baseDirectory, share };
    } catch (cause) {
      const known = cause instanceof ShareConfigError || cause?.name === 'ShareConfigError';
      if (!known) console.error('Could not save the base directory');
      return fail(known ? cause.status || 400 : 500, {
        action: 'saveShare',
        error: known ? cause.message : 'Could not save the base directory',
        baseDirectory
      });
    }
  },

  saveFileHoldApi: async ({ request, cookies }) => {
    const user = await adminUser(cookies);
    if (!user) return fail(403, { action: 'saveFileHoldApi', error: 'Admin only' });
    const data = await request.formData();
    const enabled = String(data.get('enabled') || '');
    try {
      const saved = await saveFileHoldApi(enabled);
      return { action: 'saveFileHoldApi', ok: true, enabled: saved.enabled };
    } catch (cause) {
      const known = cause instanceof ShareConfigError || cause?.name === 'ShareConfigError';
      if (!known) console.error('Could not save the FileHold API setting');
      return fail(known ? cause.status || 400 : 500, {
        action: 'saveFileHoldApi',
        error: known ? cause.message : 'Could not save the FileHold API setting',
        enabled
      });
    }
  },

  saveSwp: async ({ request, cookies }) => {
    const user = await adminUser(cookies);
    if (!user) return fail(403, { action: 'saveSwp', error: 'Admin only' });
    const data = await request.formData();
    const baseUrl = String(data.get('baseUrl') || '');
    const docEndpoint = String(data.get('docEndpoint') || '');
    const staffEndpoint = String(data.get('staffEndpoint') || '');
    const token = String(data.get('token') || '');
    try {
      const swp = await saveSwpConfig({ baseUrl, docEndpoint, staffEndpoint, token });
      return { action: 'saveSwp', ok: true, swp };
    } catch (cause) {
      const known = cause instanceof SwpConfigError || cause?.name === 'SwpConfigError';
      if (!known) console.error('Could not save SWP settings');
      return fail(known ? cause.status || 400 : 500, {
        action: 'saveSwp',
        error: known ? cause.message : 'Could not save SWP settings',
        baseUrl: await echoSwpField(baseUrl, token, SWP_API_DEFAULTS.baseUrl),
        docEndpoint: await echoSwpField(docEndpoint, token, SWP_API_DEFAULTS.docEndpoint),
        staffEndpoint: await echoSwpField(staffEndpoint, token, SWP_API_DEFAULTS.staffEndpoint)
      });
    }
  }
};
