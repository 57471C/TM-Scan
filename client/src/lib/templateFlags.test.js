import assert from 'node:assert/strict';
import test from 'node:test';
import { clearFlagOverride, setFlagOverride, shownFlag } from './templateFlags.js';

test('template flags toggle independently across cards', () => {
  const accounts = { id: 'Accounts_AccountsAP', enabled: true, enabledFallback: true };
  const job = { id: 'Production_jobcard', enabled: true, enabledFallback: true };
  let overrides = {};

  overrides = setFlagOverride(overrides, accounts.id, 'enabled', false);
  assert.equal(shownFlag(accounts, overrides, 'enabled'), false);
  assert.equal(shownFlag(accounts, overrides, 'enabledFallback'), true);
  assert.equal(shownFlag(job, overrides, 'enabled'), true);
  assert.equal(shownFlag(job, overrides, 'enabledFallback'), true);

  overrides = setFlagOverride(overrides, job.id, 'enabledFallback', false);
  assert.equal(shownFlag(accounts, overrides, 'enabled'), false);
  assert.equal(shownFlag(job, overrides, 'enabledFallback'), false);
  assert.equal(shownFlag(job, overrides, 'enabled'), true);

  overrides = clearFlagOverride(overrides, accounts.id, 'enabled', false);
  assert.equal(shownFlag(accounts, overrides, 'enabled'), true);
  assert.equal(shownFlag(job, overrides, 'enabledFallback'), false);

  overrides = setFlagOverride(overrides, job.id, 'enabledFallback', true);
  overrides = clearFlagOverride(overrides, job.id, 'enabledFallback', false);
  assert.equal(shownFlag(job, overrides, 'enabledFallback'), true);
});
