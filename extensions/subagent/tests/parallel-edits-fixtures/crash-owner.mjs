import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runParallelEdits } from '../../parallel-edits.ts';
import { identity, task } from './repo.mjs';

const [repo, label] = process.argv.slice(2);
try {
  const [result] = await runParallelEdits(repo, [task(label)], undefined, async (edit, dir, env) => {
    await writeFile(join(dir, edit.owns[0]), `unhanded ${label}\n`);
    // Arm the gate before reporting readiness. The parent can kill this owner here
    // without interrupting a nested child process or letting finally blocks run.
    const release = once(process, 'message', { signal: AbortSignal.timeout(45_000) });
    process.send({ type: 'ready', dir, ...identity(env) });
    const [command] = await release;
    if (command !== 'finish') throw new Error(`Unexpected owner command: ${command}`);
    return { exitCode: 0 };
  });
  process.send({ type: 'result', result });
} catch (error) {
  process.send({ type: 'error', error: String(error) });
  process.exitCode = 1;
} finally {
  process.disconnect();
}
