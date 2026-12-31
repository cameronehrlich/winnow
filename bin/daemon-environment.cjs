const { dirname, join } = require('node:path');

// Load project settings in src/config.js. The user's gog wrapper retrieves
// Google credentials on demand without passing keyring secrets through PM2.
function daemonEnvironment(source, node) {
  const env = {
    NODE_ENV: 'production',
    PATH: [
      dirname(node),
      ...(source.HOME ? [join(source.HOME, '.local/bin')] : []),
      '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
  };
  for (const name of [
    'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ',
  ]) {
    if (source[name] !== undefined) env[name] = source[name];
  }
  return env;
}

module.exports = { daemonEnvironment };
