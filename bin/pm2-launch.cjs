const { join } = require('node:path');
const { daemonEnvironment } = require('./daemon-environment.cjs');

// PM2 imports the entry point in ESM projects. Always replace this process
// before loading application code, even on a restart with a merged shell.
process.execve(process.execPath, [
  process.execPath, '--experimental-vm-modules',
  join(__dirname, '..', 'src', 'cli.js'), ...process.argv.slice(2),
], daemonEnvironment(process.env, process.execPath));
