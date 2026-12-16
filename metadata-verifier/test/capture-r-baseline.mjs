import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const here = import.meta.url;
const fixturePath = fileURLToPath(new URL('fixtures.json', here));
const serverPath = fileURLToPath(new URL('r-baseline-server.R', here));
const originalR = process.env.VERIFIER_R_SOURCE || fileURLToPath(new URL('../../r-service/plumber_revised.R', here));
const outputPath = fileURLToPath(new URL('r-baseline.json', here));
const fixtures = JSON.parse(await readFile(fixturePath, 'utf8'));
const sourceSha256 = createHash('sha256').update(await readFile(originalR)).digest('hex');

const rscript = process.env.VERIFIER_R_SCRIPT || 'Rscript';
const child = spawn(rscript, ['--vanilla', serverPath, originalR, fixturePath], {
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let stdout = '';
let stderr = '';
let port;
child.stderr.on('data', chunk => { stderr += chunk; });

try {
  port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out starting the R fixture server.')), 20_000);
    const fail = error => {
      clearTimeout(timer);
      reject(error);
    };
    child.once('error', fail);
    child.once('exit', code => fail(new Error(`R fixture server exited with status ${code}: ${stderr}`)));
    child.stdout.on('data', chunk => {
      stdout += chunk;
      const match = stdout.match(/EVIDENTIAL_R_BASELINE_PORT=(\d+)\r?\n/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
  });
  const results = {};
  for (const fixture of fixtures) {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/verify-metadata`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-evidential-fixture': fixture.id,
      },
      body: fixture.request,
      signal: AbortSignal.timeout(10_000),
    });
    const raw = await response.text();
    const contentType = response.headers.get('content-type') || '';
    const body = contentType.includes('application/json') ? JSON.parse(raw) : raw;
    results[fixture.id] = {
      status: response.status,
      contentType,
      mockCalls: Number(response.headers.get('x-evidential-mock-calls') || 0),
      body,
    };
  }
  const runtimeLine = stdout.match(/EVIDENTIAL_R_BASELINE_RUNTIME=(.*)\r?\n/);
  if (!runtimeLine) throw new Error('The R fixture server did not identify its package versions.');
  const baseline = { sourceSha256, runtime: JSON.parse(runtimeLine[1]), cases: results };
  if (process.argv.includes('--write')) {
    await writeFile(outputPath, JSON.stringify(baseline, null, 2) + '\n', 'utf8');
    console.info(`Captured ${fixtures.length} original R HTTP cases in ${outputPath}`);
  } else {
    console.log(JSON.stringify(baseline, null, 2));
  }
} finally {
  if (port !== undefined) {
    await fetch(`http://127.0.0.1:${port}/__evidential_baseline_stop`, {
      method: 'POST',
      signal: AbortSignal.timeout(1_000),
    }).catch(() => child.kill());
  } else {
    child.kill();
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
