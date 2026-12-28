const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parseEnv } = require('node:util');
const { daemonEnvironment } = require('./bin/daemon-environment.cjs');

const envFile = join(__dirname, '.env');
const nodeInterpreter = process.env.WINNOW_NODE_INTERPRETER
  || (existsSync(envFile) && parseEnv(readFileSync(envFile, 'utf8')).WINNOW_NODE_INTERPRETER)
  || process.execPath;

module.exports = {
  apps: [
    {
      name: 'winnow-watch',
      script: 'bin/pm2-launch.cjs',
      args: 'daemon',
      cwd: __dirname,
      interpreter: nodeInterpreter,
      // PM2 filters by substring. The empty substring matches every inherited
      // name, then PM2 applies only the explicit environment below.
      filter_env: [''],
      env: daemonEnvironment(process.env, nodeInterpreter),
      // Restart policy
      max_restarts: 10,
      min_uptime: '10s',
      restart_delay: 5000,
      // Logging
      error_file: 'logs/winnow-error.log',
      out_file: 'logs/winnow-out.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      // Don't watch for file changes (we manage restarts ourselves)
      watch: false,
    },
  ],
};
