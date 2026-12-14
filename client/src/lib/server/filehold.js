import { readFile } from 'node:fs/promises';
import { fileHoldResult } from '../filehold.js';
import { endpointUrl } from '../swpApi.js';
import { loadSwpRuntime } from './swpApi.js';

/**
 * POST {base}/AddFileHoldDocument with the SWP API token.
 * The token stays in the X-Api-Key header and is not returned or logged.
 * @param {{
 *   pdfPath: string,
 *   archiveName: string,
 *   folderPath: string,
 *   schemaName: string,
 *   documentName: string,
 *   metadata?: string | null,
 *   file?: string,
 *   env?: NodeJS.ProcessEnv,
 *   fetchImpl?: typeof fetch
 * }} request
 */
export async function sendFileHoldDocument(request = {}) {
  const fetchImpl = request.fetchImpl || fetch;
  const env = request.env || process.env;
  let config;
  try {
    config = await loadSwpRuntime(request.file, env);
  } catch {
    return { ok: false, error: 'FileHold upload is not configured' };
  }
  if (!config?.token) return { ok: false, error: 'FileHold upload is not configured' };
  let url;
  try {
    url = endpointUrl(config.baseUrl, 'AddFileHoldDocument').toString();
  } catch {
    return { ok: false, error: 'FileHold upload is not configured' };
  }
  if (url.includes(config.token)) return { ok: false, error: 'FileHold upload is not configured' };
  let bytes;
  try {
    bytes = await readFile(request.pdfPath);
  } catch {
    return { ok: false, error: 'FileHold upload failed' };
  }
  if (!bytes.length) return { ok: false, error: 'FileHold upload failed' };

  const form = new FormData();
  form.append('folderPath', request.folderPath);
  form.append('schemaName', request.schemaName);
  form.append('documentName', request.documentName);
  if (request.metadata) form.append('metadata', request.metadata);
  form.append('file', new Blob([bytes], { type: 'application/pdf' }), request.archiveName || 'document.pdf');

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'X-Api-Key': config.token
      },
      body: form,
      redirect: 'manual',
      signal: AbortSignal.timeout(60000)
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      return { ok: false, error: 'FileHold upload timed out' };
    }
    return { ok: false, error: 'FileHold upload failed' };
  }

  let body = '';
  try {
    body = typeof response?.text === 'function' ? await response.text() : '';
  } catch {
    body = '';
  }
  const failure = fileHoldResult(Number(response?.status), body, config.token);
  if (failure) return { ok: false, error: failure };
  return { ok: true };
}
