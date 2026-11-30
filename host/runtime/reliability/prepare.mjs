import { createHash } from 'node:crypto';
import { readFile, writeFile, cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

// The recovered Host libraries are generated from whatever Box baseline the recipe pins, so the
// surrounding statements drift between baselines (7891cb0 interleaves `boxLosses` bookkeeping with
// the apply call). Anchor on the semantics we depend on instead of a frozen copy of the upstream
// method, so a new baseline does not take the whole Host down at boot.
const APPLY_LOOP_START = '  async runApplyLoop(ctx) {\n';
// Whatever public method follows runApplyLoop in the shipped library; the slice stops there so the
// rewritten loop never swallows its neighbour.
const APPLY_LOOP_NEXT_METHOD = /\n  [A-Za-z_$][\w$]*\(/;const APPLY_LOOP_UNPATCHED_PROBE = 'this.isApplying || this.isStopped) return;';
const APPLY_LOOP_PATCHED_PROBE = 'box secrets: applied ';
const APPLY_LOOP_APPLY_CALL = '.applyToBox(ctx, {';

const PATCHED_APPLY_LOOP = `  async runApplyLoop(ctx) {
    // Box secrets must not be silently dropped when a snapshot lands mid-apply: remember the
    // request and run one more pass instead of returning while a newer generation is pending.
    if (this.isStopped) return;
    if (this.isApplying) {
      this.needsReapply = true;
      return;
    }
    this.isApplying = true;
    this.needsReapply = false;
    try {
      let attempt2 = 0;
      while ((this.appliedGeneration < this.desiredGeneration || this.needsReapply) && !this.isStopped) {
        this.needsReapply = false;
        const generation = this.desiredGeneration;
        const secrets = effectiveBoxSecrets(this.desired);
        const keyCount = Object.keys(secrets).length;
        try {
          this.log(\`box secrets: applying \${keyCount} secret(s) to the execution box\`);
          await this.applyToBox(ctx, {
            env: buildBoxSecretsEnv(secrets),
            replace: true
          });
          if (this.desiredGeneration !== generation) {
            this.needsReapply = true;
            this.log(\`box secrets: applied \${keyCount} secret(s) but a newer Host snapshot exists; re-applying\`);
          } else {
            this.appliedGeneration = generation;
            this.lastAppliedAtMs = Date.now();
            this.log(\`box secrets: applied \${keyCount} secret(s) to the execution box\`);
          }
          attempt2 = 0;
          this.notifyApplied();
`;

const PATCHED_APPLY_FINALLY = `    } finally {
      this.isApplying = false;
      this.notifyApplied();
      if (this.needsReapply && !this.isStopped) {
        this.needsReapply = false;
        void this.runApplyLoop(ctx);
      }
    }
  }
`;

function spliceApplyLoop(source) {
  const start = source.indexOf(APPLY_LOOP_START);
  // The method ends at the next sibling class method, whatever its name or signature is.
  const nextMethod = start < 0 ? null : APPLY_LOOP_NEXT_METHOD.exec(source.slice(start + APPLY_LOOP_START.length));
  const end = nextMethod ? start + APPLY_LOOP_START.length + nextMethod.index : -1;
  if (start < 0 || end < 0) return null;
  // The error-handling remainder of the original loop (retry policy, BoxEnvironmentSyncUnsupported
  // bail-out) is baseline-specific upstream logic; keep it verbatim from the first failure path on.
  const tail = source.slice(start, end);
  const tailStart = tail.indexOf('        } catch (error64) {');
  const tailFinally = tail.lastIndexOf('    } finally {');
  if (tailStart < 0 || tailFinally < tailStart) return null;
  return (
    source.slice(0, start) +
    PATCHED_APPLY_LOOP +
    tail.slice(tailStart, tailFinally) +
    PATCHED_APPLY_FINALLY +
    source.slice(end + 1)
  );
}

const ORIGINAL_TRANSPORT_BASE = `    baseUrl: process.env.ROKBOT_EXECUTION_URL
      ? process.env.ROKBOT_EXECUTION_URL + (endpoint.port === 1339 ? '/windows' : '/exec')
      : \`http://\${endpoint.host}:\${endpoint.port}\`,`;

const PATCHED_TRANSPORT_BASE = `    baseUrl: (process.env.ROKBOT_EXECUTION_URL || process.env.GROKBOT_EXECUTION_URL)
      ? (process.env.ROKBOT_EXECUTION_URL || process.env.GROKBOT_EXECUTION_URL).replace(/\\/+$/, "") + (endpoint.port === 1339 ? "/windows" : endpoint.port >= 14000 && endpoint.port < 15000 ? "/exec-fork/" + (endpoint.port - 14000) : "/exec")
      : \`http://\${endpoint.host}:\${endpoint.port}\`,`;

async function replaceOnceOrAll(filePath, original, patched, { already, label, all = false } = {}) {
  const source = await readFile(filePath, 'utf8');
  if (already && source.includes(already)) return { filePath, label, status: 'already-patched' };
  if (!source.includes(original))
    throw new Error(`Could not apply ${label} to ${filePath}`);
  const next = all ? source.replaceAll(original, patched) : source.replace(original, patched);
  await writeFile(filePath, next);
  return { filePath, label, status: 'patched' };
}

export async function patchBoxSecretsApplyLoop(libraryPath) {
  const source = await readFile(libraryPath, 'utf8');
  if (source.includes(APPLY_LOOP_PATCHED_PROBE) && source.includes('this.needsReapply'))
    return { filePath: libraryPath, label: 'box-secrets-apply-loop', status: 'already-patched' };
  const patched = spliceApplyLoop(source);
  if (patched === null || !patched.includes(APPLY_LOOP_APPLY_CALL) || !patched.includes('this.needsReapply'))
    throw new Error(
      'Could not patch BoxSecretsApplier.runApplyLoop in the recovered Host library: '
      + 'no single runApplyLoop method that calls applyToBox(ctx, ...) was found',
    );
  await writeFile(libraryPath, patched);
  return { filePath: libraryPath, label: 'box-secrets-apply-loop', status: 'patched' };
}

async function patchExecutionTransport(filePath) {
  return replaceOnceOrAll(filePath, ORIGINAL_TRANSPORT_BASE, PATCHED_TRANSPORT_BASE, {
    already: '/exec-fork/',
    label: 'execution-gateway-transport',
    all: true,
  });
}

const ORIGINAL_LIST_FORKS_START = `  async listBoundForkWindows() {
    let entries;
    try {`;

const PATCHED_LIST_FORKS_START = `  async listBoundForkWindows() {
    if (process.env.ROKBOT_EXECUTION_URL || process.env.GROKBOT_EXECUTION_URL) {
      const first = SAND_BOX_FIRST_FORK_WINDOW_INDEX;
      const last = SAND_BOX_MAX_WINDOWS;
      const timeoutMs = 800;
      const found = [];
      const batchSize = 20;
      for (let start = first; start <= last; start += batchSize) {
        const chunk = [];
        for (let i = start; i < start + batchSize && i <= last; i++) {
          const endpoint = {
            host: this.host,
            port: SAND_BOX_FORK_PORT_BASES.execDaemon + i,
            authToken: this.authToken
          };
          chunk.push(
            this.pingBoxClassified({ signal: AbortSignal.timeout(timeoutMs) }, endpoint, timeoutMs)
              .then((result) => result?.outcome === "ok" ? i : null)
              .catch(() => null)
          );
        }
        const hits = await Promise.all(chunk);
        for (const index of hits) if (index != null) found.push(index);
      }
      console.error(\`[sand-host] remote execution: \${found.length} live fork window(s)\`);
      return found.sort((a, b2) => a - b2);
    }
    let entries;
    try {`;

async function patchListBoundForkWindows(libraryPath) {
  return replaceOnceOrAll(libraryPath, ORIGINAL_LIST_FORKS_START, PATCHED_LIST_FORKS_START, {
    already: 'live fork window(s)',
    label: 'list-bound-fork-windows',
  });
}


// These outputs are generated locally from the user's original Host.
export async function prepareHostReliability(stateDirectory) {
  const seed = new URL('../../seed/release-reliability/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('manifest.json', seed), 'utf8'));
  const directory = join(stateDirectory, 'reliable-core', manifest.digest.slice(0, 20));
  await mkdir(directory, { recursive: true });
  for (const file of manifest.files) {
    const bytes = await readFile(new URL(file.name, seed));
    if (createHash('sha256').update(bytes).digest('hex') !== file.sha256)
      throw new Error('Prepared runtime integrity failure: ' + file.name);
    await cp(new URL(file.name, seed), file.name === 'host-library-reliable.cjs' || file.name === 'sand-eval-library-reliable.cjs'
      ? join(stateDirectory, file.name) : join(directory, file.name));
  }
  const libraryPath = join(stateDirectory, 'host-library-reliable.cjs');
  await patchBoxSecretsApplyLoop(libraryPath);
  await patchExecutionTransport(libraryPath);
  await patchListBoundForkWindows(libraryPath);
  const accessorPath = join(directory, 'computer-box-remote-accessor.mjs');
  try {
    await patchExecutionTransport(accessorPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return { directory, libraryPath, status: manifest.status };
}
