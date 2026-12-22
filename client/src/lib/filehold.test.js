import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { expandOutputValue, fileHoldResult, fileholdRequest, reviewFileHoldError, stickerFileDates } from './filehold.js';
import { sendFileHoldDocument } from './server/filehold.js';

const swp = {
  id: 'swp',
  output: { rename: '{StaffID}-{DocName}-{yyyymmdd}.pdf' },
  filehold: {
    folderPath: 'Human Resources/Scanned Personnel Records/{StaffID}',
    schemaName: 'HR-WHS',
    metadataFields: [
      { name: 'Document Description', value: '{DocName}' },
      { name: 'Employee Number', value: '{staff_id}' },
      { name: 'Employee Name', value: '{EmployeeName}' },
      { name: 'Work Area ', value: '{WorkArea}' },
      { name: 'Document Group', value: 'WHS Training' },
      { name: 'Key Word Search', value: '{filename}' },
      { name: 'FileDate', value: '{yyyy-mm-dd}' }
    ]
  }
};

function sidecar(pairs) {
  const fields = {};
  for (const [name, value] of Object.entries(pairs)) fields[name] = { value, confidence: 1 };
  return { fields };
}

test('SWP FileHold fields use the sticker date and the renamed stem', () => {
  const ready = sidecar({
    swpd: '20261207',
    staff_id: '4130',
    doc_id: '469',
    DocName: 'SWP-PRO - Shuz Tung Mandrel Benders',
    EmployeeName: 'Alistar Tovio',
    WorkArea: 'Steel Proc (PRO)'
  });
  const request = fileholdRequest(swp, ready, new Date('2026-12-08T00:00:00.000Z'));
  const stem = '4130-SWP-PRO - Shuz Tung Mandrel Benders-20261207';
  assert.equal(request.ok, true);
  assert.equal(request.documentName, stem);
  assert.equal(request.archiveName, `${stem}.pdf`);
  assert.equal(request.schemaName, 'HR-WHS');
  assert.equal(request.folderPath, 'Human Resources/Scanned Personnel Records/4130');
  assert.equal(
    request.metadata,
    `{"Document Description":"SWP-PRO - Shuz Tung Mandrel Benders","Employee Number":4130,"Employee Name":"Alistar Tovio","Work Area ":"Steel Proc (PRO)","Document Group":"WHS Training","Key Word Search":"${stem}","FileDate":"2026-12-07"}`
  );
  const parsed = JSON.parse(request.metadata);
  assert.equal(typeof parsed['Employee Number'], 'number');
  assert.equal(Array.isArray(parsed['Employee Number']), false);
  assert.equal(parsed['Employee Number'], 4130);
  assert.equal(typeof parsed['Employee Name'], 'string');
  for (const key of ['DocName', 'EmployeeName', 'WorkArea', 'doc_id', 'staff_id', 'swpd']) {
    assert.equal(request.metadata.includes(`"${key}"`), false);
  }
  assert.equal(fileholdRequest(swp, sidecar({ swpd: '20261207', staff_id: '4130' })).ok, false);
  assert.equal(stickerFileDates('20260229'), null);
  assert.deepEqual(stickerFileDates('20261212'), {
    compact: '12122026',
    slashed: '12/12/2026',
    dashed: '12-12-2026',
    iso: '2026-12-12'
  });
  assert.equal(expandOutputValue('{yyyymmdd}', sidecar({ swpd: '20261207' })), '20261207');
  assert.equal(expandOutputValue('{yyyy-mm-dd}', sidecar({ swpd: '20261207' })), '2026-12-07');
  assert.equal(expandOutputValue('{dd/mm/yyyy}', sidecar({ swpd: '20261207' })), '07/12/2026');
  assert.equal(expandOutputValue('{dd-mm-yyyy}', sidecar({ swpd: '20261207' })), '07-12-2026');
  assert.equal(expandOutputValue('{yyyy-mm-dd}', sidecar({ swpd: '20260229' })), '');
  assert.equal(expandOutputValue('{dd-mm-yyyy}', sidecar({ swpd: '20260229' })), '');
  assert.equal(expandOutputValue('{today}', sidecar({}), new Date('2026-12-08T23:30:00.000Z')), '08/12/2026');
  assert.equal(expandOutputValue('{dd-Mm-yyyy}', sidecar({ swpd: '20261207' }), new Date('2026-12-08T23:30:00.000Z')), '08-12-2026');
  assert.equal(expandOutputValue('{ddmmyy}', sidecar({}), new Date('2026-12-08T23:30:00.000Z')), '081226');
  assert.equal(expandOutputValue('keep {PDFfilename}', sidecar({})), 'keep {PDFfilename}');
});

test('a training plan sends HR metadata and skips a missing staff id', () => {
  const now = new Date('2026-12-15T02:00:00.000Z');
  const template = {
    id: 'hr-trainingplan',
    output: { rename: '{StaffID} - TP - {ddmmyy}.pdf' },
    filehold: {
      folderPath: 'Human Resources/Scanned Personnel Records/{StaffID}',
      schemaName: 'HR',
      metadataFields: [
        { name: 'Document Description', value: 'Training Plan' },
        { name: 'Employee Number', value: '{StaffID}' },
        { name: 'Employee Name', value: '{EmployeeName}' },
        { name: 'Work Area', value: '{WorkArea}' },
        { name: 'Key Word Search', value: '{filename}' }
      ]
    }
  };
  const request = fileholdRequest(
    template,
    sidecar({ staff_id: '0371', EmployeeName: 'Ada Lovelace', WorkArea: 'Workshop' }),
    now
  );
  assert.equal(request.ok, true);
  assert.equal(request.schemaName, 'HR');
  assert.equal(request.documentName, '0371 - TP - 151226');
  assert.equal(request.folderPath, 'Human Resources/Scanned Personnel Records/0371');
  const metadata = JSON.parse(request.metadata);
  assert.equal(metadata['Document Description'], 'Training Plan');
  assert.equal(metadata['Employee Number'], 371);
  assert.equal(typeof metadata['Employee Number'], 'number');
  assert.equal(metadata['Employee Name'], 'Ada Lovelace');
  assert.equal(metadata['Work Area'], 'Workshop');
  assert.equal(metadata['Work Area '], undefined);
  assert.equal(metadata['Key Word Search'], '0371 - TP - 151226');
  assert.equal(fileholdRequest(template, sidecar({}), now).ok, false);
});

test('AccountsAP metadata omits nothing that is listed and skips an empty list', () => {
  const now = new Date('2026-12-14T01:00:00.000Z');
  const request = fileholdRequest(
    {
      id: 'AccountsAP',
      output: { rename: '{vendor}-{order}.PDF' },
      filehold: {
        folderPath: 'a Triple M/Scanned Files/Accounts',
        schemaName: 'ScanAccounts',
        metadataFields: [
          { name: 'Key Word Search', value: '{vendor}' },
          { name: 'FileDate', value: '{dd-Mm-yyyy}' }
        ]
      }
    },
    sidecar({ vendor: 'BAYFORD', order: '500560', swpd: '20261207' }),
    now
  );
  assert.equal(request.documentName, 'BAYFORD-500560');
  assert.equal(request.archiveName, 'BAYFORD-500560.PDF');
  assert.equal(
    request.metadata,
    '{"Key Word Search":"BAYFORD","FileDate":"14-12-2026"}'
  );
  const bare = fileholdRequest(
    {
      id: 'staff-form',
      output: { rename: '{staff_number}.pdf' },
      filehold: { folderPath: '', schemaName: '', metadataFields: [] }
    },
    sidecar({ staff_number: '12' }),
    now
  );
  assert.equal(bare.configured, false);
});

test('metadata JSON escapes quotes and a bad sticker date is blank', () => {
  const request = fileholdRequest(
    {
      id: 'AccountsAP',
      output: { rename: '{vendor}-{order}.PDF' },
      filehold: {
        folderPath: 'a Triple M/Scanned Files/Accounts',
        schemaName: 'ScanAccounts',
        metadataFields: [
          { name: 'Document Description', value: '{DocName}' },
          { name: 'Employee Number', value: '{staff_id}' },
          { name: 'FileDate', value: '{dd/mm/yyyy}' },
          { name: 'Import', value: 'keep {PDFfilename}' }
        ]
      }
    },
    sidecar({
      vendor: 'BAYFORD',
      order: '500560',
      swpd: '20260229',
      DocName: 'Bend, "press"',
      staff_id: ' 04130 '
    })
  );
  assert.equal(
    request.metadata,
    '{"Document Description":"Bend, \\"press\\"","Employee Number":4130,"FileDate":"","Import":"keep {PDFfilename}"}'
  );
  const skipped = fileholdRequest(
    {
      id: 'AccountsAP',
      output: { rename: '{vendor}-{order}.PDF' },
      filehold: {
        folderPath: 'a Triple M/Scanned Files/Accounts',
        schemaName: 'ScanAccounts',
        metadataFields: [
          { name: 'Document Description', value: '{DocName}' },
          { name: 'Employee Number', value: '41-30' },
          { name: 'FileDate', value: '{dd/mm/yyyy}' }
        ]
      }
    },
    sidecar({ vendor: 'BAYFORD', order: '500560', DocName: 'Bend' })
  );
  assert.equal(skipped.metadata, '{"Document Description":"Bend","FileDate":""}');
});

test('FileHold errors hide the API token', () => {
  const token = 'super-secret-token';
  assert.equal(fileHoldResult(200, '{"status":"ok"}', token), null);
  assert.equal(fileHoldResult(201, '', token), null);
  assert.equal(fileHoldResult(200, '{"status":"refused","message":"super-secret-token"}', token), 'refused');
  assert.equal(fileHoldResult(500, '{"message":"folder missing"}', token), 'folder missing');
  assert.equal(fileHoldResult(401, 'nope', token), 'FileHold upload failed (HTTP 401)');
  assert.equal(fileHoldResult(200, `{"status":"error","message":"bad ${token}"}`, token), 'bad');
  assert.equal(fileHoldResult(200, '{"status":"Folder not found"}', token), 'Folder not found');
  assert.equal(
    fileHoldResult(200, '{"status":"error","data":"Could not create folder 4207"}', token),
    'Could not create folder 4207'
  );
  assert.equal(
    fileHoldResult(200, '{"status":"error","data":{"message":"Could not create folder 4208"}}', token),
    'Could not create folder 4208'
  );
  assert.equal(fileHoldResult(200, '{"status":"error","detail":"Folder not found"}', token), 'Folder not found');
  assert.equal(fileHoldResult(200, `{"status":"${token}"}`, token), 'FileHold upload was refused');
  assert.equal(
    fileHoldResult(200, `{"status":"${token}","data":"${token}"}`, token),
    'FileHold upload was refused'
  );
  assert.equal(fileHoldResult(200, `{"status":"error","data":"folder ${token}"}`, token), 'folder');
});

test('production metadata omits Document Name, BatchNo, and an empty part code', () => {
  const now = new Date('2026-12-16T03:00:00.000Z');
  const template = {
    id: 'Production_jobcard',
    output: { rename: '{job_number}.pdf' },
    filehold: {
      folderPath: 'a Triple M/Scanned Files/Production',
      schemaName: 'ScanProduction',
      metadataFields: [
        { name: 'Document Name', value: '{job_number}' },
        { name: 'Jobcard Number', value: 'WRONG' },
        { name: 'Part Code', value: '{part_code}' },
        { name: 'BatchNo', value: '' },
        { name: 'FileDate', value: '' }
      ]
    }
  };
  const missing = fileholdRequest(template, sidecar({ job_number: '17975654' }), now);
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'Part code is not ready');
  assert.equal(fileholdRequest(template, sidecar({ job_number: '17975654', part_code: '   ' }), now).ok, false);
  const coded = fileholdRequest(
    template,
    sidecar({ job_number: '17975654', part_code: '4AHTRA0980L' }),
    now
  );
  assert.equal(
    coded.metadata,
    '{"Jobcard Number":"17975654","Part Code":"4AHTRA0980L","FileDate":"16-12-2026"}'
  );
  const update = fileholdRequest(
    {
      id: 'Production_stockupdate',
      output: { rename: '{yyyymmdd}-{batch_no}.pdf' },
      filehold: {
        folderPath: 'a Triple M/Scanned Files/StockCounts',
        schemaName: 'ScanProduction',
        metadataFields: [
          { name: 'Jobcard Number', value: '{job_number}' },
          { name: 'Part Code', value: '{part_code}' },
          { name: 'BatchNo', value: '{batch_no}' },
          { name: 'FileDate', value: '{file_date}' }
        ]
      }
    },
    sidecar({ batch_no: '12345678', job_number: '17975654', part_code: '4AHTRA0980L', swpd: '19990131' }),
    now
  );
  assert.equal(update.ok, true);
  assert.equal(update.documentName, '20261216-12345678');
  assert.equal(update.archiveName, '20261216-12345678.pdf');
  assert.equal(update.metadata, '{"FileDate":"16-12-2026"}');
  assert.equal(update.metadata.includes('Jobcard Number'), false);
  assert.equal(update.metadata.includes('Part Code'), false);
  assert.equal(update.metadata.includes('BatchNo'), false);

  const cycle = fileholdRequest(
    {
      id: 'Production_stockcycle',
      output: { rename: '{yyyymmdd}-{part_code}.pdf' },
      filehold: {
        folderPath: 'a Triple M/Scanned Files/StockCounts',
        schemaName: 'ScanProduction',
        metadataFields: [
          { name: 'Jobcard Number', value: '{job_number}' },
          { name: 'BatchNo', value: '{batch_no}' },
          { name: 'Part Code', value: '{part_code}' },
          { name: 'FileDate', value: '{file_date}' }
        ]
      }
    },
    sidecar({ part_code: '4AHTRA0980L', batch_no: '12345678', swpd: '19990131' }),
    now
  );
  assert.equal(cycle.documentName, '20261216-4AHTRA0980L');
  assert.equal(cycle.metadata, '{"Part Code":"4AHTRA0980L","FileDate":"16-12-2026"}');
  assert.equal(cycle.metadata.includes('Jobcard Number'), false);
  assert.equal(cycle.metadata.includes('BatchNo'), false);

  const blankCycle = fileholdRequest(
    {
      id: 'Production_stockcycle',
      output: { rename: '{part_code}.pdf' },
      filehold: {
        folderPath: 'a Triple M/Scanned Files/StockCounts',
        schemaName: 'ScanProduction',
        metadataFields: [{ name: 'Part Code', value: '{part_code}' }]
      }
    },
    sidecar({ part_code: '   ' }),
    now
  );
  assert.equal(blankCycle.ok, false);
  assert.equal(blankCycle.metadata, undefined);
});

test('a typed part code clears the stale part-code banner', () => {
  assert.equal(reviewFileHoldError('Part code is not ready', '4AHTRA0980R'), '');
  assert.equal(reviewFileHoldError('  Part code is not ready  ', ' 4AHTRA0980R '), '');
  assert.equal(reviewFileHoldError('Part code is not ready', ''), 'Part code is not ready');
  assert.equal(reviewFileHoldError('Part code is not ready', '   '), 'Part code is not ready');
  assert.equal(reviewFileHoldError('Part code is not ready', null), 'Part code is not ready');
  assert.equal(reviewFileHoldError('Part code is not ready', '', 'HB TR ang 980 L'), 'Part code is not ready');
  assert.equal(reviewFileHoldError('Part code is not ready', '   ', '  '), 'Part code is not ready');
  assert.equal(reviewFileHoldError('FileHold upload was refused', '4AHTRA0980R', 'HB TR ang'), 'FileHold upload was refused');
  assert.equal(reviewFileHoldError('', '4AHTRA0980R'), '');
  assert.equal(reviewFileHoldError(null, '4AHTRA0980R'), '');
});

test('the upload posts multipart fields and the API key header', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tm-scan-filehold-api-'));
  const pdf = path.join(dir, 'scan.pdf');
  const settings = path.join(dir, 'swp-api.json');
  const token = 'super-secret-token';
  try {
    await writeFile(pdf, '%PDF-1.4\n');
    await writeFile(
      settings,
      `${JSON.stringify({ baseUrl: 'https://apps.example/api', docEndpoint: 'GetSWPDocName', staffEndpoint: 'ListEmployeeDetail', token })}\n`,
      { mode: 0o600 }
    );
    /** @type {any[]} */
    const calls = [];
    const sent = await sendFileHoldDocument({
      pdfPath: pdf,
      archiveName: '1426-Procedure-12102026.pdf',
      folderPath: 'Human Resources/Scanned Personnel Records/1426',
      schemaName: 'HR-WHS',
      documentName: '1426-Procedure-12102026',
      metadata: '{"Employee Number":"1426"}',
      file: settings,
      env: {},
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return { status: 200, text: async () => '{"status":"ok","data":{}}' };
      }
    });
    assert.equal(sent.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://apps.example/api/AddFileHoldDocument');
    assert.equal(calls[0].init.headers['X-Api-Key'], token);
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.redirect, 'manual');
    assert.equal(calls[0].init.body.get('folderPath'), 'Human Resources/Scanned Personnel Records/1426');
    assert.equal(calls[0].init.body.get('schemaName'), 'HR-WHS');
    assert.equal(calls[0].init.body.get('documentName'), '1426-Procedure-12102026');
    assert.equal(calls[0].init.body.get('metadata'), '{"Employee Number":"1426"}');
    assert.equal(calls[0].init.body.get('file').name, '1426-Procedure-12102026.pdf');
    assert.equal(String(calls[0].url).includes(token), false);

    const refused = await sendFileHoldDocument({
      pdfPath: pdf,
      archiveName: '1426-Procedure-12102026.pdf',
      folderPath: 'Human Resources/Scanned Personnel Records/1426',
      schemaName: 'HR-WHS',
      documentName: '1426-Procedure-12102026',
      file: settings,
      env: {},
      fetchImpl: async () => ({ status: 400, text: async () => `{"message":"no ${token}"}` })
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'no');
    assert.equal(refused.error.includes(token), false);

    const missing = await sendFileHoldDocument({
      pdfPath: pdf,
      folderPath: 'A',
      schemaName: 'B',
      documentName: 'C',
      archiveName: 'C.pdf',
      file: path.join(dir, 'missing.json'),
      env: {},
      fetchImpl: async () => {
        throw new Error('should not be called');
      }
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'FileHold upload is not configured');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
