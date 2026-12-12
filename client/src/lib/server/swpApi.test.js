import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  SWP_API_DEFAULTS,
  SwpConfigError,
  checkBaseUrl,
  docRequest,
  echoSetting,
  isSwpReview,
  normalizeSwpConfig,
  parseDocPayload,
  parseStaffPayload,
  publicSwpConfig,
  redactSecret,
  staffRequest
} from '../swpApi.js';
import { echoSwpField, loadSwpSettings, lookupSwpFields, saveSwpConfig } from './swpApi.js';

const TOKEN = 'swp-token-9f3a';

function stored(extra = {}) {
  return {
    baseUrl: SWP_API_DEFAULTS.baseUrl,
    docEndpoint: SWP_API_DEFAULTS.docEndpoint,
    staffEndpoint: SWP_API_DEFAULTS.staffEndpoint,
    token: TOKEN,
    ...extra
  };
}

async function tempFile() {
  const dir = await mkdtemp(path.join(tmpdir(), 'tm-scan-swp-api-'));
  return { dir, file: path.join(dir, 'swp-api.json') };
}

test('SWP lookups are only for the swp template in review', () => {
  assert.equal(isSwpReview('review', 'swp'), true);
  assert.equal(isSwpReview('review', 'SWP'), true);
  assert.equal(isSwpReview('processed', 'swp'), false);
  assert.equal(isSwpReview('exceptions', 'swp'), false);
  assert.equal(isSwpReview('review', 'AccountsAP'), false);
  assert.equal(isSwpReview('review', 'staff-form'), false);
});

test('requests keep the token in the Authorization header', () => {
  const doc = docRequest(stored(), '469');
  const staff = staffRequest(stored(), '4144');
  assert.equal(doc.url, `${SWP_API_DEFAULTS.baseUrl}/GetSWPDocName?DocID=469`);
  assert.equal(staff.url, `${SWP_API_DEFAULTS.baseUrl}/ListEmployeeDetail?EmployeeNumber=4144`);
  assert.equal(doc.url.includes(TOKEN), false);
  assert.equal(staff.url.includes(TOKEN), false);
  assert.equal(doc.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(staff.headers.authorization, `Bearer ${TOKEN}`);
});

test('base URL and endpoint names reject secrets and odd paths', () => {
  assert.throws(() => checkBaseUrl('javascript:alert(1)'), SwpConfigError);
  assert.throws(() => checkBaseUrl('https://user:secret@apps.example/api'), SwpConfigError);
  assert.throws(() => checkBaseUrl(`${SWP_API_DEFAULTS.baseUrl}?token=${TOKEN}`), SwpConfigError);
  assert.throws(
    () => normalizeSwpConfig({ ...SWP_API_DEFAULTS, docEndpoint: '../GetSWPDocName', token: '' }),
    SwpConfigError
  );
  assert.throws(
    () => normalizeSwpConfig({ ...SWP_API_DEFAULTS, docEndpoint: 'Get?DocID=1', token: '' }),
    SwpConfigError
  );
  assert.throws(() => normalizeSwpConfig({ ...SWP_API_DEFAULTS, staffEndpoint: 'a/b', token: '' }), SwpConfigError);
  assert.throws(
    () => normalizeSwpConfig({ ...SWP_API_DEFAULTS, baseUrl: `https://apps.example/${TOKEN}`, token: TOKEN }),
    SwpConfigError
  );
});

test('responses use status ok and the named data fields', () => {
  assert.deepEqual(parseDocPayload({ status: 'ok', data: { SWPName: ' Hot work ' } }), {
    ok: true,
    swpName: 'Hot work'
  });
  assert.equal(parseDocPayload({ status: 'OK', data: { SWPName: 'Hot work' } }).ok, false);
  assert.equal(parseDocPayload({ status: 'error', data: { SWPName: 'Hot work' } }).error, 'SWP lookup was refused');
  assert.deepEqual(parseStaffPayload({ status: 'ok', data: { EmployeeName: 'Ada', WorkArea: 'Yard' } }), {
    ok: true,
    employeeName: 'Ada',
    workArea: 'Yard'
  });
  assert.deepEqual(parseStaffPayload({ status: 'ok', data: { EmployeeName: 'Ada' } }), {
    ok: true,
    employeeName: 'Ada',
    workArea: null
  });
  assert.equal(parseStaffPayload({ status: 'ok', data: {} }).ok, false);
});

test('redaction removes the token and its encoded form', () => {
  assert.equal(redactSecret(`failed ${TOKEN} ${encodeURIComponent(TOKEN)}`, TOKEN).includes(TOKEN), false);
  assert.equal(redactSecret(`failed ${TOKEN}`, TOKEN).includes('[redacted]'), true);
  assert.equal(echoSetting('https://apps.example/api', [TOKEN], SWP_API_DEFAULTS.baseUrl), 'https://apps.example/api');
  assert.equal(
    echoSetting(`https://apps.example/${TOKEN}`, [TOKEN], SWP_API_DEFAULTS.baseUrl),
    SWP_API_DEFAULTS.baseUrl
  );
  assert.equal(echoSetting(`${SWP_API_DEFAULTS.baseUrl}?token=abc`, [], SWP_API_DEFAULTS.baseUrl), SWP_API_DEFAULTS.baseUrl);
});

test('saved settings hide the token and keep a blank save', async () => {
  const { dir, file } = await tempFile();
  try {
    const first = await saveSwpConfig({ ...SWP_API_DEFAULTS, token: TOKEN }, file, {});
    assert.equal('token' in first, false);
    assert.equal(JSON.stringify(first).includes(TOKEN), false);
    assert.equal(first.tokenSet, true);
    assert.equal(first.tokenSource, 'file');
    const info = await stat(file);
    assert.equal(info.mode & 0o777, 0o600);
    const onDisk = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(onDisk.token, TOKEN);
    assert.equal(
      await echoSwpField(`https://apps.example/${TOKEN}/api`, '', SWP_API_DEFAULTS.baseUrl, file),
      SWP_API_DEFAULTS.baseUrl
    );

    const second = await saveSwpConfig({ ...SWP_API_DEFAULTS, baseUrl: 'https://apps.example/api', token: '' }, file, {});
    assert.equal(second.baseUrl, 'https://apps.example/api');
    assert.equal(second.tokenSet, true);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).token, TOKEN);
    assert.equal(publicSwpConfig(second).token, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an environment token is used for calls and is not written over the file', async () => {
  const { dir, file } = await tempFile();
  const calls = [];
  try {
    await saveSwpConfig({ ...SWP_API_DEFAULTS, token: TOKEN }, file, {});
    const envToken = 'env-token-44c1';
    const loaded = await loadSwpSettings(file, { TM_SCAN_SWP_API_TOKEN: envToken });
    assert.equal(loaded.config.tokenSource, 'env');
    assert.equal(loaded.config.tokenSet, true);
    assert.equal(JSON.stringify(loaded).includes(envToken), false);
    assert.equal(JSON.stringify(loaded).includes(TOKEN), false);

    await lookupSwpFields(
      { docId: '469', staffId: '' },
      {
        file,
        env: { TM_SCAN_SWP_API_TOKEN: envToken },
        log: () => {},
        fetchImpl: async (url, init) => {
          calls.push({ url, authorization: init.headers.authorization });
          return {
            ok: true,
            status: 200,
            async text() {
              return JSON.stringify({ status: 'ok', data: { SWPName: 'Hot work' } });
            }
          };
        }
      }
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].authorization, `Bearer ${envToken}`);
    assert.equal(String(calls[0].url).includes(envToken), false);
    assert.equal(String(calls[0].url).includes(TOKEN), false);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).token, TOKEN);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('lookups show names and quiet failures without throwing or logging the token', async () => {
  const { dir, file } = await tempFile();
  const logs = [];
  try {
    await saveSwpConfig({ ...SWP_API_DEFAULTS, token: TOKEN }, file, {});
    const ok = await lookupSwpFields(
      { docId: '469', staffId: '4144' },
      {
        file,
        env: {},
        log: (line) => logs.push(line),
        fetchImpl: async (url) => ({
          ok: true,
          status: 200,
          async text() {
            if (String(url).includes('GetSWPDocName')) {
              return JSON.stringify({ status: 'ok', data: { SWPName: 'Hot work' } });
            }
            return JSON.stringify({ status: 'ok', data: { EmployeeName: 'Ada Lovelace', WorkArea: 'Yard' } });
          }
        })
      }
    );
    assert.equal(ok.doc.swpName, 'Hot work');
    assert.equal(ok.staff.employeeName, 'Ada Lovelace');
    assert.equal(ok.staff.workArea, 'Yard');
    assert.equal(JSON.stringify(ok).includes(TOKEN), false);

    const calls = [];
    const skipped = await lookupSwpFields(
      { docId: '', staffId: '4144 not an id' },
      {
        file,
        env: {},
        log: (line) => logs.push(line),
        fetchImpl: async (url) => {
          calls.push(url);
          throw new Error(`nope ${TOKEN}`);
        }
      }
    );
    assert.equal(skipped.doc, null);
    assert.equal(skipped.staff.ok, false);
    assert.equal(calls.length, 0);

    const failed = await lookupSwpFields(
      { docId: '469', staffId: '4144' },
      {
        file,
        env: {},
        log: (line) => logs.push(line),
        fetchImpl: async () => {
          throw new Error(`connect ${TOKEN}`);
        }
      }
    );
    assert.equal(failed.doc.error, 'SWP lookup failed');
    assert.equal(failed.staff.error, 'SWP lookup failed');
    assert.equal(logs.some((line) => line.includes(TOKEN)), false);
    assert.equal(logs.some((line) => line.includes('[redacted]')), true);

    const redirected = [];
    const redirect = await lookupSwpFields(
      { docId: '12', staffId: '' },
      {
        file,
        env: {},
        log: () => {},
        fetchImpl: async (url) => {
          redirected.push(url);
          return { ok: false, status: 302, body: { async cancel() {} }, async text() { return TOKEN; } };
        }
      }
    );
    assert.equal(redirected.length, 1);
    assert.equal(redirect.doc.error, 'SWP lookup failed');
    assert.equal(redirect.doc.error.includes(TOKEN), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a missing token does not call the API', async () => {
  const { dir, file } = await tempFile();
  let called = false;
  try {
    const result = await lookupSwpFields(
      { docId: '469', staffId: '4144' },
      {
        file,
        env: {},
        log: () => {},
        fetchImpl: async () => {
          called = true;
          return { ok: true, status: 200, async text() { return '{}'; } };
        }
      }
    );
    assert.equal(called, false);
    assert.equal(result.doc.error, 'SWP lookup is not configured');
    assert.equal(result.staff.error, 'SWP lookup is not configured');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
