import { spawn } from 'node:child_process';

function run(task: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('vp', ['run', task], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${task} failed (${signal ?? code})`));
      }
    });
  });
}

export async function deployWorkers(env: 'production' | 'staging', execute = run): Promise<void> {
  const prefix = env === 'production' ? 'deploy:' : 'deploy:staging:';
  // A failed sibling must not interrupt a Worker upload already in progress.
  const results = await Promise.allSettled(
    ['email-gateway', 'tail'].map((worker) => execute(prefix + worker)),
  );
  for (const result of results) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
  await execute(prefix + 'dispatch');
  await execute(prefix + 'api');
  // The proxy needs the API's /internal/authorize-proxy route before it can serve requests.
  await execute(prefix + 'proxy');
  await execute(prefix + 'dashboard');
}

if (process.argv[1] === import.meta.filename) {
  const env = process.argv[2];
  if (env !== 'production' && env !== 'staging') {
    throw new Error('Specify production or staging.');
  }
  await deployWorkers(env);
}
