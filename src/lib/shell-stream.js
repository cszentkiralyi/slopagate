const { spawn } = require('node:child_process');

function spawnStream(command, { onStdout, onStderr, onExit, timeoutMs = 60000, throttleMs, maxOutputBytes } = {}) {
  // Single source of truth for the output cap; kept in sync with the
  // {Inject(MAX_OUTPUT_BYTES)} interpolation in assets/SYSTEM.md.
  maxOutputBytes ??= 1 * 1024 * 1024;
  const child = spawn(command, { shell: true });
  let stdoutChunks = [];
  let stderrChunks = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let truncated = null; // 'stdout' | 'stderr' once the cap is hit
  let timedOut = false;
  let killed = false;
  let intervals = [];

  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGTERM');
    if (onExit) onExit(new Error('Command timed out'));
  }, timeoutMs);

  // throttleMs > 0: wrap callbacks in a setInterval throttle
  // throttleMs === 0: pass through immediately (no throttle)
  const wrapThrottle = (cb, ms) => {
    if (!cb || ms <= 0) return cb;
    let buffer = '';
    const interval = setInterval(() => {
      if (buffer.length > 0 && cb) {
        cb(buffer);
        buffer = '';
      }
    }, ms);
    intervals.push(interval);
    return (chunk) => { buffer += chunk; };
  };

  const throttledStdout = wrapThrottle(onStdout, throttleMs);
  const throttledStderr = wrapThrottle(onStderr, throttleMs);

  // Hard memory boundary: once accumulated output exceeds maxOutputBytes,
  // stop buffering and kill the child. Without this, a wide search can
  // stream hundreds of MB into the heap (and Buffer.concat duplicates it
  // again), OOMing the process before any downstream cap ever runs.
  const killForOutput = (stream) => {
    if (truncated || killed) return;
    truncated = stream;
    killed = true;
    stdoutChunks = [];
    stderrChunks = [];
    try { child.kill('SIGTERM'); } catch (_) { /* already gone */ }
  };

  child.stdout.on('data', (chunk) => {
    if (truncated === 'stderr') return;
    stdoutBytes += chunk.length;
    if (stdoutBytes > maxOutputBytes) {
      killForOutput('stdout');
      return;
    }
    stdoutChunks.push(chunk);
    if (throttledStdout) throttledStdout(chunk);
  });

  child.stderr.on('data', (chunk) => {
    if (truncated === 'stdout') return;
    stderrBytes += chunk.length;
    if (stderrBytes > maxOutputBytes) {
      killForOutput('stderr');
      return;
    }
    stderrChunks.push(chunk);
    if (throttledStderr) throttledStderr(chunk);
  });

  const cleanup = () => {
    intervals.forEach(clearInterval);
    intervals = [];
  };

  child.on('exit', (code) => {
    clearTimeout(timer);
    cleanup();
    if (timedOut) return;
    if (onExit) onExit(null, {
      stdout: Buffer.concat(stdoutChunks).toString(),
      stderr: Buffer.concat(stderrChunks).toString(),
      code,
      truncated
    });
  });

  child.on('error', (err) => {
    clearTimeout(timer);
    cleanup();
    if (onExit) onExit(err);
  });

  const kill = () => {
    clearTimeout(timer);
    cleanup();
    child.kill('SIGTERM');
  };
  return { child, kill };
}

module.exports = { spawnStream };