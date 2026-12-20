// Saves the harness state to one JSON file so a restart does not lose a run in progress.
// The file holds run tokens: data/state*.json is git-ignored. Delete it to start clean.
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';

export function loadState(file) {
  try { return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null; } catch { return null; }
}

// touch() after any change; the file is written once, a moment later. flush() writes now.
export function makeSaver(file, snapshot, delayMs = 150) {
  let timer = null;
  let dirty = false;
  const write = () => {
    timer = null;
    dirty = false;
    try {
      const body = JSON.stringify(snapshot());
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, body);
      try { renameSync(tmp, file); } catch { writeFileSync(file, body); }
    } catch { /* best effort: the run goes on without a saved copy */ }
  };
  return {
    touch() { dirty = true; if (!timer) timer = setTimeout(write, delayMs); },
    flush() { if (timer) clearTimeout(timer); if (dirty || timer) write(); },
  };
}
