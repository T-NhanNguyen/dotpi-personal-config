import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { control, exists, git, HOOK_ARG, identity, REJECTED, runtimeDir, waitFor } from './repo.mjs';

const [state, phase, literal] = process.argv.slice(2);
assert.equal(literal, HOOK_ARG);
const ids = identity(process.env);
assert.match(ids.id, /^edit_[0-9a-f]{32}$/);
const cwd = process.cwd();
const { PI_EDIT_WORKTREE: worktree, PI_EDIT_RECORD_DIR: records } = process.env;
assert(isAbsolute(worktree));
assert(isAbsolute(records));
const runtime = runtimeDir(state, ids.id);

function observe(details = {}) {
  return appendFile(join(state, `${ids.id}-${phase}.jsonl`), `${JSON.stringify({ ...ids, cwd, worktree, records, ...details })}\n`);
}

switch (phase) {
  case 'setup':
    await mkdir(runtime);
    await observe();
    if (await exists(control(state, 'fail-setup'))) {
      console.error('fixture setup failed after allocation');
      process.exitCode = 17;
    }
    break;
  case 'verify': {
    assert(await exists(runtime), 'verify requires a live runtime');
    const alpha = await readFile('alpha/value.txt', 'utf8');
    const beta = await readFile('beta/value.txt', 'utf8');
    await observe({ alpha, beta, head: git(cwd, 'rev-parse', 'HEAD').trim() });
    if (await exists(control(state, 'hold-verify'))) {
      await mkdir(control(state, `verify-ready-${ids.id}`));
      await waitFor('verify release', () => exists(control(state, 'release-verify')));
    }
    if ([alpha, beta].includes(REJECTED)) {
      console.error('fixture verification rejected the edit');
      process.exitCode = 23;
    }
    break;
  }
  case 'teardown':
    await observe({
      head: git(cwd, 'rev-parse', 'HEAD').trim(),
      status: git(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all'),
    });
    if (await exists(control(state, 'hold-teardown'))) {
      await mkdir(control(state, `teardown-ready-${ids.id}`));
      await waitFor('teardown release', () => exists(control(state, 'release-teardown')));
    }
    if (await exists(control(state, 'fail-teardown'))) {
      console.error('fixture teardown could not release the runtime');
      process.exitCode = 31;
    } else {
      await rm(runtime, { recursive: true, force: true });
    }
    break;
  default:
    assert.fail(`Unknown hook phase: ${phase}`);
}
