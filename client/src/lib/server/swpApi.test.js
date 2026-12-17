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
  canUsePartLookup,
  canUseStaffLookup,
  isPartLookupReview,
  isStaffLookupReview,
  isSwpReview,
  applyLookupNames,
  boltBagRequest,
  lookupPlan,
  normalizeSwpConfig,
  parseBoltBagPart,
  parseDocPayload,
  parseStaffPayload,
  partLookupPlan,
  publicSwpConfig,
  redactSecret,
  staffRequest
} from '../swpApi.js';
import { echoSwpField, loadSwpSettings, lookupJobPart, lookupSwpValue, saveSwpConfig } from './swpApi.js';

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
  assert.equal(isStaffLookupReview('review', 'hr-trainingplan'), true);
  assert.equal(isStaffLookupReview('review', 'swp'), true);
  assert.equal(isStaffLookupReview('processed', 'hr-trainingplan'), false);
  assert.equal(isStaffLookupReview('review', 'AccountsAP'), false);
  assert.equal(canUseStaffLookup({ templates: ['hr-trainingplan'] }), true);
  assert.equal(canUseStaffLookup({ templates: ['swp'] }), true);
  assert.equal(canUseStaffLookup({ templates: ['*'] }), true);
  assert.equal(canUseStaffLookup({ templates: ['AccountsAP'] }), false);
  assert.equal(canUseStaffLookup({ templates: ['WHS'] }), true);
  assert.equal(canUseStaffLookup({ templates: ['HR'] }), true);
  assert.equal(canUseStaffLookup({ templates: ['WHS_SWP'] }), true);
  assert.equal(canUseStaffLookup({ templates: ['Accounts'] }), false);
});

test('lookups run only after doc id or staff id changes', () => {
  assert.deepEqual(lookupPlan('doc_id', '469', '469'), { call: false, invalid: false, value: '' });
  assert.deepEqual(lookupPlan('doc_id', '469', ' 470 '), { call: true, invalid: false, value: '470' });
  assert.equal(lookupPlan('staff_id', '4144', '4145').call, true);
  assert.equal(lookupPlan('DocName', '', 'Ada').call, false);
  assert.equal(lookupPlan('doc_id', '469', '').call, false);
  assert.equal(lookupPlan('doc_id', '469', '../secret').invalid, true);
});

test('a lookup keeps the previous name when the response is blank or failed', () => {
  const draft = { DocName: 'Old', EmployeeName: 'Ada', WorkArea: 'Yard' };
  assert.deepEqual(applyLookupNames(draft, 'doc_id', { ok: true, DocName: 'Hot work' }), {
    DocName: 'Hot work',
    EmployeeName: 'Ada',
    WorkArea: 'Yard'
  });
  assert.deepEqual(applyLookupNames(draft, 'doc_id', { ok: false, error: 'Lookup failed' }), draft);
  assert.deepEqual(applyLookupNames(draft, 'staff_id', { ok: true, EmployeeName: 'Bea', WorkArea: null }), {
    DocName: 'Old',
    EmployeeName: 'Bea',
    WorkArea: 'Yard'
  });
  assert.deepEqual(applyLookupNames(draft, 'staff_id', { ok: true, EmployeeName: '', WorkArea: 'Shop' }), {
    DocName: 'Old',
    EmployeeName: 'Ada',
    WorkArea: 'Shop'
  });
  assert.equal(draft.DocName, 'Old');
});

test('requests post JSON with the token only in the API key header', () => {
  const doc = docRequest(stored(), '469');
  const staff = staffRequest(stored(), '4144');
  assert.equal(doc.method, 'POST');
  assert.equal(staff.method, 'POST');
  assert.equal(doc.url, `${SWP_API_DEFAULTS.baseUrl}/GetSWPDocName`);
  assert.equal(staff.url, `${SWP_API_DEFAULTS.baseUrl}/ListEmployeeDetail`);
  assert.equal(doc.url.includes(TOKEN), false);
  assert.equal(staff.url.includes(TOKEN), false);
  assert.equal(doc.body.includes(TOKEN), false);
  assert.equal(staff.body.includes(TOKEN), false);
  assert.equal(doc.headers['x-api-key'], TOKEN);
  assert.equal(staff.headers['x-api-key'], TOKEN);
  assert.equal(doc.headers.authorization, undefined);
  assert.deepEqual(JSON.parse(doc.body), { DocID: '469' });
  assert.deepEqual(JSON.parse(staff.body), { EmployeeNumber: '4144' });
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

test('a review lookup posts to Vision and returns names without the token', async () => {
  const { dir, file } = await tempFile();
  try {
    await saveSwpConfig({ ...SWP_API_DEFAULTS, token: TOKEN }, file, {});
    /** @type {{ url: string, init: RequestInit }[]} */
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), init });
      const body = JSON.parse(String(init.body));
      if (body.DocID) {
        return { status: 200, json: async () => ({ status: 'ok', data: { SWPName: 'Hot work' } }) };
      }
      return {
        status: 200,
        json: async () => ({ status: 'ok', data: { EmployeeName: 'Ada', WorkArea: '' } })
      };
    };
    const doc = await lookupSwpValue('doc_id', '469', { file, env: {}, fetchImpl });
    const staff = await lookupSwpValue('staff_id', '4144', { file, env: {}, fetchImpl });
    assert.deepEqual(doc, { ok: true, DocName: 'Hot work' });
    assert.deepEqual(staff, { ok: true, EmployeeName: 'Ada', WorkArea: null });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.redirect, 'manual');
    assert.equal(calls[0].init.headers['x-api-key'], TOKEN);
    assert.equal(JSON.stringify(doc).includes(TOKEN), false);
    assert.equal(JSON.stringify(staff).includes(TOKEN), false);
    const refused = await lookupSwpValue('doc_id', '470', {
      file,
      env: {},
      fetchImpl: async () => ({ status: 404, json: async () => ({ status: 'missing' }) })
    });
    assert.deepEqual(refused, { ok: false, error: 'Lookup failed' });
    assert.equal(JSON.stringify(refused).includes(TOKEN), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a job-card lookup reads the part code and description for that job', async () => {
  const payload = {
    status: 'ok',
    data: {
      '4AHTRA0980L': {
        des: 'HB TR ang 980[1021.8]6.36 L',
        parts: [{ ic: '40AHTRA0980', qty: 350, des: 'HB TR ang' }]
      }
    }
  };
  assert.deepEqual(parseBoltBagPart(payload), {
    partCode: '4AHTRA0980L',
    description: 'HB TR ang 980[1021.8]6.36 L'
  });
  assert.deepEqual(parseBoltBagPart({ status: 'error', data: payload.data }), null);
  assert.deepEqual(parseBoltBagPart({ status: 'ok', data: {} }), null);
  assert.deepEqual(parseBoltBagPart({ status: 'ok', data: { PartCode: '3LP1' } }), {
    partCode: '3LP1',
    description: ''
  });
  assert.deepEqual(
    parseBoltBagPart({
      status: 'ok',
      data: { '4AHTRA0980L': { parts: [{ ic: '40AHTRA0980', des: 'HB TR ang' }] } }
    }),
    { partCode: '4AHTRA0980L', description: '' }
  );
  assert.deepEqual(
    parseBoltBagPart({
      status: 'ok',
      data: {
        '4AHTRA0980R': { des: 'right' },
        '4AHTRA0980L': { des: 'left' }
      }
    }),
    { partCode: '4AHTRA0980L;4AHTRA0980R', description: '' }
  );
  assert.deepEqual(partLookupPlan('  17975654  '), {
    call: true,
    invalid: false,
    jobNumber: '17975654'
  });
  assert.equal(partLookupPlan('   ').call, false);
  assert.equal(partLookupPlan('   ').invalid, false);
  assert.equal(partLookupPlan('12').call, false);
  assert.equal(partLookupPlan('12').invalid, true);
  assert.equal(isPartLookupReview('review', 'Production_jobcard'), true);
  assert.equal(isPartLookupReview('review', 'AccountsAP'), false);
  assert.equal(isPartLookupReview('processed', 'Production_jobcard'), false);
  assert.equal(isSwpReview('review', 'swp'), true);
  assert.equal(canUsePartLookup({ templates: ['*'] }), true);
  assert.equal(canUsePartLookup({ templates: ['Production'] }), true);
  assert.equal(canUsePartLookup({ templates: ['Accounts'] }), false);
  assert.equal(canUsePartLookup({ templates: ['swp'] }), false);
  const request = boltBagRequest({ baseUrl: SWP_API_DEFAULTS.baseUrl, token: TOKEN }, '17975654');
  assert.equal(request.url, `${SWP_API_DEFAULTS.baseUrl}/GetBoltBagParts`);
  assert.equal(request.body, JSON.stringify({ JobcardNumber: '17975654' }));
  assert.equal(request.url.includes(TOKEN), false);

  const { dir, file } = await tempFile();
  try {
    await saveSwpConfig({ ...SWP_API_DEFAULTS, token: TOKEN }, file, {});
    /** @type {{ url: string, init: RequestInit }[]} */
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), init });
      const body = JSON.parse(String(init.body));
      assert.deepEqual(Object.keys(body), ['JobcardNumber']);
      if (body.JobcardNumber === '17975654') return { status: 200, json: async () => payload };
      if (body.JobcardNumber === '17975655') return { status: 200, json: async () => ({ status: 'ok', data: {} }) };
      return { status: 500, json: async () => ({ status: 'error' }) };
    };
    const found = await lookupJobPart('17975654', { file, env: {}, fetchImpl });
    assert.deepEqual(found, {
      ok: true,
      part_code: '4AHTRA0980L',
      part_description: 'HB TR ang 980[1021.8]6.36 L'
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.headers['x-api-key'], TOKEN);
    assert.equal(JSON.stringify(found).includes(TOKEN), false);
    const missed = await lookupJobPart('17975655', { file, env: {}, fetchImpl });
    assert.deepEqual(missed, { ok: false, error: 'Lookup failed' });
    const invalid = await lookupJobPart('12', { file, env: {}, fetchImpl });
    assert.deepEqual(invalid, { ok: false, error: 'Lookup failed' });
    assert.equal(calls.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an environment token is not written over the file', async () => {
  const { dir, file } = await tempFile();
  try {
    await saveSwpConfig({ ...SWP_API_DEFAULTS, token: TOKEN }, file, {});
    const envToken = 'env-token-44c1';
    const loaded = await loadSwpSettings(file, { TM_SCAN_SWP_API_TOKEN: envToken });
    assert.equal(loaded.config.tokenSource, 'env');
    assert.equal(loaded.config.tokenSet, true);
    assert.equal(JSON.stringify(loaded).includes(envToken), false);
    assert.equal(JSON.stringify(loaded).includes(TOKEN), false);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).token, TOKEN);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
