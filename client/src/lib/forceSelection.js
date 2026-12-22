/**
 * Checked rows leave the selection as soon as Force to FileHold is clicked.
 * The names stay in `sending` so the table can show that status immediately.
 * @param {string[]} checked
 * @param {string[]} files
 */
export function beginForceSend(checked, files) {
  const selected = Array.isArray(checked) ? checked : [];
  const sending = [];
  const seen = new Set();
  for (const name of Array.isArray(files) ? files : []) {
    if (!name || seen.has(name) || !selected.includes(name)) continue;
    seen.add(name);
    sending.push(name);
  }
  const drop = new Set(sending);
  return {
    checked: selected.filter((name) => !drop.has(name)),
    sending
  };
}

/**
 * A finished send drops the documents that left Processed.
 * Names that failed go back into the selection. Other ticks are left alone.
 * @param {string[]} checked
 * @param {string[]} sending
 * @param {string[]} sent
 * @param {string[]} failedNames
 */
export function applyForceResult(checked, sending, sent, failedNames) {
  const sentSet = new Set(Array.isArray(sent) ? sent : []);
  const failed = [];
  const seen = new Set();
  for (const name of Array.isArray(failedNames) ? failedNames : []) {
    if (!name || seen.has(name) || sentSet.has(name)) continue;
    seen.add(name);
    failed.push(name);
  }
  const failedSet = new Set(failed);
  const current = Array.isArray(checked) ? checked.slice() : [];
  for (const name of failed) {
    if (!current.includes(name)) current.push(name);
  }
  const active = Array.isArray(sending) ? sending : [];
  return {
    checked: current,
    sending: active.filter((name) => !sentSet.has(name) && !failedSet.has(name)),
    failed
  };
}

/** @param {number} count */
export function forceProgressLabel(count) {
  const n = Number(count);
  if (!Number.isInteger(n) || n <= 0) return '';
  if (n === 1) return 'Sending 1 document to FileHold…';
  return `Sending ${n} documents to FileHold…`;
}
