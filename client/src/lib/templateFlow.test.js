import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readTemplateFlows, retryShareBusy, writeTemplateFlags } from './server/templateCatalog.js';
import { templateFlow } from './templateFlow.js';

const repoTemplates = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../templates');

function line(flow, kind, label, field) {
  const node = flow.nodes.find((item) => item.kind === kind && (field ? item.field === field : true));
  assert.ok(node, `${kind} ${field || ''}`.trim());
  const found = node.lines.find((item) => item.label === label);
  assert.ok(found, label);
  return found.value;
}

test('SWP and AccountsAP JSON become vertical flows', async () => {
  const swp = templateFlow(JSON.parse(await readFile(path.join(repoTemplates, 'WHS_SWP.json'), 'utf8')));
  const accounts = templateFlow(JSON.parse(await readFile(path.join(repoTemplates, 'Accounts_AccountsAP.json'), 'utf8')));
  assert.ok(swp);
  assert.ok(accounts);

  assert.deepEqual(swp.nodes.map((node) => node.kind), ['trigger', 'field', 'field', 'field', 'route', 'output']);
  assert.equal(line(swp, 'trigger', 'Keywords'), 'SWPD:');
  assert.equal(line(swp, 'field', 'Anchor', 'swpd'), 'SWPD:');
  assert.equal(line(swp, 'field', 'Extract', 'swpd'), 'numerals');
  assert.equal(line(swp, 'field', 'Min digits', 'swpd'), '8');
  assert.equal(line(swp, 'field', 'Max digits', 'swpd'), '8');
  assert.equal(line(swp, 'field', 'Anchor', 'doc_id'), 'DoclD');
  assert.equal(line(swp, 'field', 'Extract', 'staff_id'), 'numerals_next_line');
  assert.equal(line(swp, 'field', 'Min digits', 'staff_id'), '3');
  assert.equal(line(swp, 'field', 'Max digits', 'staff_id'), '4');
  assert.equal(line(swp, 'route', 'Require review'), 'true');
  assert.equal(line(swp, 'route', 'Destination'), 'review');
  assert.equal(line(swp, 'output', 'Folder'), 'Human Resources/Scanned Personnel Records/{StaffID}');
  assert.equal(line(swp, 'output', 'Schema'), 'HR-WHS');
  assert.equal(line(swp, 'output', 'Rename'), '{StaffID}-{DocName}-{yyyymmdd}.pdf');
  assert.equal(swp.nodes.at(-1).columns.length, 7);
  assert.equal(swp.nodes.at(-1).columns[0].header, 'Document Description');
  assert.equal(swp.nodes.at(-1).columns[0].value, '{DocName}');
  assert.equal(swp.nodes.at(-1).columns[1].header, 'Employee Number');
  assert.equal(swp.nodes.at(-1).columns[1].value, '{staff_id}');
  assert.equal(swp.nodes.at(-1).columns[3].header, 'Work Area ');
  assert.equal(swp.nodes.at(-1).columns[3].value, '{WorkArea}');
  assert.equal(swp.nodes.at(-1).columns[4].header, 'Document Group');
  assert.equal(swp.nodes.at(-1).columns[4].value, 'WHS Training');
  assert.equal(swp.nodes.at(-1).columns[5].header, 'Key Word Search');
  assert.equal(swp.nodes.at(-1).columns[5].value, '{filename}');
  assert.equal(swp.nodes.at(-1).columns[6].header, 'FileDate');
  assert.equal(swp.nodes.at(-1).columns[6].value, '{yyyy-mm-dd}');

  assert.deepEqual(accounts.nodes.map((node) => node.kind), ['trigger', 'field', 'field', 'route', 'output']);
  assert.equal(line(accounts, 'trigger', 'Keywords'), 'AccountsAP');
  assert.equal(line(accounts, 'field', 'Extract', 'vendor'), 'label_vendor');
  assert.equal(line(accounts, 'field', 'Min digits', 'order'), '—');
  assert.equal(line(accounts, 'field', 'Max digits', 'order'), '—');
  assert.equal(line(accounts, 'route', 'Require review'), 'false');
  assert.equal(line(accounts, 'route', 'Destination'), 'processed');
  assert.equal(line(accounts, 'output', 'Folder'), 'a Triple M/Scanned Files/Accounts');
  assert.equal(line(accounts, 'output', 'Schema'), 'ScanAccounts');
  assert.equal(line(accounts, 'output', 'Rename'), '{vendor}-{order}.PDF');
  assert.equal(line(accounts, 'output', 'Merge'), 'sticker');
  assert.equal(line(swp, 'output', 'Merge'), '—');
  assert.equal(accounts.nodes.at(-1).columns.length, 2);
  assert.equal(accounts.nodes.at(-1).columns[0].header, 'Key Word Search');
  assert.equal(accounts.nodes.at(-1).columns[0].value, '{vendor}');
  assert.equal(accounts.nodes.at(-1).columns[1].value, '{dd-Mm-yyyy}');
  assert.equal(swp.enabled, true);
  assert.equal(swp.enabledFallback, true);
  assert.equal(templateFlow({ id: 'plain', enabled: false }).enabled, false);
  assert.equal(templateFlow({ id: 'plain', enabled: false }).enabledFallback, true);
  assert.equal(templateFlow({ id: 'plain', enabled_fallback: false }).enabledFallback, false);
});

test('the catalog reads template files and skips junk', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tm-scan-flows-'));
  try {
    await writeFile(path.join(dir, 'WHS_SWP.json'), await readFile(path.join(repoTemplates, 'WHS_SWP.json')));
    await writeFile(path.join(dir, 'Accounts_AccountsAP.json'), await readFile(path.join(repoTemplates, 'Accounts_AccountsAP.json')));
    await writeFile(path.join(dir, 'notes.txt'), 'nope');
    await writeFile(path.join(dir, 'broken.json'), '{');
    const flows = await readTemplateFlows(dir);
    assert.deepEqual(
      flows.map((flow) => flow.id),
      ['Accounts_AccountsAP', 'WHS_SWP']
    );
    assert.deepEqual(
      flows.map((flow) => flow.name),
      ['Accounts_AccountsAP', 'WHS_SWP']
    );
    assert.equal(flows.find((flow) => flow.id === 'WHS_SWP').sourceId, 'swp');
    assert.equal(flows.find((flow) => flow.id === 'Accounts_AccountsAP').sourceId, 'AccountsAP');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a locked template file is read again', async () => {
  let calls = 0;
  const value = await retryShareBusy(async () => {
    calls += 1;
    if (calls < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return 'ok';
  });
  assert.equal(value, 'ok');
  assert.equal(calls, 3);
  await assert.rejects(
    () => retryShareBusy(async () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    }),
    (error) => error.code === 'ENOENT'
  );
});

test('writing a flag keeps the other template fields and the file mode', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tm-scan-flags-'));
  try {
    const file = path.join(dir, 'WHS_SWP.json');
    await writeFile(file, `${JSON.stringify({ id: 'swp', name: 'Safe Work Procedure', keywords: ['SWPD:'] }, null, 2)}\n`, { mode: 0o755 });
    const before = (await stat(file)).mode & 0o777;
    const saved = await writeTemplateFlags(dir, 'WHS_SWP', { enabled: false });
    assert.deepEqual(saved, { id: 'WHS_SWP', enabled: false, enabledFallback: true });
    const stored = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(stored.id, 'swp');
    assert.equal(stored.name, 'Safe Work Procedure');
    assert.deepEqual(stored.keywords, ['SWPD:']);
    assert.equal(stored.enabled, false);
    assert.equal(stored.enabled_fallback, undefined);
    const again = await writeTemplateFlags(dir, 'WHS_SWP', { enabledFallback: false });
    assert.equal(again.enabled, false);
    assert.equal(again.enabledFallback, false);
    const both = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(both.enabled, false);
    assert.equal(both.enabled_fallback, false);
    assert.equal((await stat(file)).mode & 0o777, before);
    await assert.rejects(() => writeTemplateFlags(dir, '../WHS_SWP', { enabled: true }), /Template not found/);
    await assert.rejects(() => writeTemplateFlags(dir, 'missing', { enabled: true }), /Template not found/);
    await assert.rejects(() => writeTemplateFlags(dir, 'WHS_SWP', {}), /Choose a flag/);
    await Promise.all([
      writeTemplateFlags(dir, 'WHS_SWP', { enabled: true }),
      writeTemplateFlags(dir, 'WHS_SWP', { enabledFallback: true })
    ]);
    const together = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(together.enabled, true);
    assert.equal(together.enabled_fallback, true);
    assert.deepEqual(await readdir(dir), ['WHS_SWP.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
