import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../server');
const FORCE_MARKER = Buffer.from('force-filehold');

export class ForceFileHoldError extends Error {
  /**
   * @param {string} message
   * @param {number} [status]
   */
  constructor(message, status = 500) {
    super(message);
    this.name = 'ForceFileHoldError';
    this.status = status;
  }
}

export function defaultForceBin() {
  return path.join(SERVER_DIR, 'target/release/tm-scan');
}

/**
 * The release binary must contain the contiguous `force-filehold` marker.
 * An older binary ignores its arguments and would start another scanner.
 * @param {string} bin
 */
export async function binarySupportsForce(bin) {
  try {
    const bytes = await readFile(bin);
    return bytes.includes(FORCE_MARKER);
  } catch {
    return false;
  }
}

/**
 * @param {string} text
 */
export function parseForceReport(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith('{')) continue;
    try {
      const parsed = JSON.parse(lines[index]);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sent) || !Array.isArray(parsed.failed)) {
        continue;
      }
      return {
        sent: parsed.sent.filter((name) => typeof name === 'string'),
        failed: parsed.failed
          .map((item) => {
            if (!item || typeof item !== 'object') return null;
            const file = typeof item.file === 'string' ? item.file : '';
            if (!file) return null;
            const error = typeof item.error === 'string' && item.error ? item.error : 'FileHold upload failed';
            return { file, error };
          })
          .filter(Boolean)
      };
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * @param {string[]} filenames
 */
function assertForceNames(filenames) {
  if (!Array.isArray(filenames) || filenames.length === 0) {
    throw new ForceFileHoldError('Choose a document to send', 400);
  }
  if (filenames.length > 200) {
    throw new ForceFileHoldError('Too many documents selected', 400);
  }
  for (const name of filenames) {
    if (typeof name !== 'string' || !name || name.length > 240) {
      throw new ForceFileHoldError('Document not found', 404);
    }
    if (name.includes('/') || name.includes('\\') || name.includes('..') || name.includes('\0')) {
      throw new ForceFileHoldError('Document not found', 404);
    }
  }
}

/**
 * Run the existing FileHold upload for these processed PDF names.
 * The command does not change filehold_api.
 * @param {string[]} filenames
 * @param {{ bin?: string, cwd?: string, env?: NodeJS.ProcessEnv, configFile?: string, timeoutMs?: number }} [options]
 */
export function runForceFileHold(filenames, options = {}) {
  assertForceNames(filenames);
  const bin = options.bin || process.env.TM_SCAN_BIN || defaultForceBin();
  const cwd = options.cwd || SERVER_DIR;
  const env = { ...(options.env || process.env) };
  if (options.configFile) env.TM_SCAN_CONFIG = options.configFile;
  const timeoutMs = options.timeoutMs ?? Math.min(Math.max(filenames.length, 1), 200) * 70_000 + 15_000;

  return binarySupportsForce(bin).then((supported) => {
    if (!supported) {
      throw new ForceFileHoldError('Rebuild the Rust server before Force to FileHold can upload', 503);
    }
    return new Promise((resolve, reject) => {
      const child = spawn(bin, ['force-filehold', ...filenames], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true
      });
      let stdout = '';
      let settled = false;
      const timer = setTimeout(() => {
        finish(new ForceFileHoldError('Could not send these documents to FileHold', 504));
        stopChild(child);
      }, timeoutMs);
      const finish = (error, report) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(report);
      };
      child.stdout?.on('data', (chunk) => {
        if (stdout.length < 1_000_000) stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk) => {
        void chunk;
      });
      child.on('error', () => {
        finish(new ForceFileHoldError('Could not send these documents to FileHold', 500));
      });
      child.on('close', () => {
        const report = parseForceReport(stdout);
        if (!report) {
          finish(new ForceFileHoldError('Could not send these documents to FileHold', 502));
          return;
        }
        finish(null, report);
      });
    });
  });
}

/**
 * @param {import('node:child_process').ChildProcess} child
 */
function stopChild(child) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already exited */
    }
  }
}
