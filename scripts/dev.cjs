const { spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { resolve } = require('node:path');

const root = resolve(__dirname, '..');
const envFile = resolve(root, '.env.local');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const result = spawnSync(
  process.execPath,
  [
    process.env.npm_execpath,
    'exec',
    '--yes',
    '--package=vercel',
    '--',
    'vercel',
    'dev',
    '--local',
    '--listen',
    'localhost:8000'
  ],
  { cwd: root, stdio: 'inherit' }
);

if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
