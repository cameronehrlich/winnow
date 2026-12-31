import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveDaemonIntervals } from '../src/daemon.js';

const require = createRequire(import.meta.url);

describe('daemon interval resolution', () => {
  it('uses configured daemon scan interval when CLI interval is omitted', () => {
    assert.deepEqual(resolveDaemonIntervals({}, {
      daemon: { scan_interval_seconds: 45, sync_interval_seconds: 20 },
      reconcile: { interval_seconds: 600 },
    }), {
      scanIntervalSec: 45,
      syncIntervalSec: 20,
    });
  });

  it('lets explicit CLI interval override config', () => {
    assert.equal(resolveDaemonIntervals({ interval: 10 }, {
      daemon: { scan_interval_seconds: 45 },
    }).scanIntervalSec, 10);
  });

  it('falls back to safe defaults for invalid intervals', () => {
    assert.deepEqual(resolveDaemonIntervals({ interval: Number.NaN }, {
      daemon: { scan_interval_seconds: 0 },
      reconcile: { interval_seconds: -1 },
    }), {
      scanIntervalSec: 30,
      syncIntervalSec: 30,
    });
  });

  it('lets PM2 use the configured daemon scan interval', () => {
    const ecosystem = require('../ecosystem.config.cjs');
    const winnow = ecosystem.apps.find(app => app.name === 'winnow-watch');

    assert.equal(winnow.args, 'daemon');
  });
});

describe('PM2 launch environment', () => {
  it('passes only required settings and ignores inherited application credentials', () => {
    const { daemonEnvironment } = require('../bin/daemon-environment.cjs');
    const env = daemonEnvironment({
      HOME: '/home/test', GOG_KEYRING_PASSWORD: 'mail-fixture',
      SLACK_BOT_TOKEN: 'fixture', UNRELATED_FUTURE_KEY: 'fixture',
      WINNOW_API_TOKEN: 'stale', NODE_OPTIONS: '--inspect', PATH: '/unexpected',
    }, '/runtime/bin/node');
    assert.deepEqual(Object.keys(env).sort(), ['HOME', 'NODE_ENV', 'PATH']);
    assert.equal(env.GOG_KEYRING_PASSWORD, undefined);
    assert.equal(env.PATH.split(':')[1], '/home/test/.local/bin');
    assert.equal(env.NODE_ENV, 'production');
    assert.equal(env.PATH.split(':')[0], '/runtime/bin');
    assert.ok(!env.PATH.includes('/unexpected'));
  });

  it('keeps project settings out of PM2 and filters again when the daemon starts', t => {
    const root = mkdtempSync(join(tmpdir(), 'winnow-launch-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'bin'));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    for (const file of ['ecosystem.config.cjs', 'bin/daemon-environment.cjs', 'bin/pm2-launch.cjs']) {
      copyFileSync(require.resolve('../' + file), join(root, file));
    }
    writeFileSync(join(root, '.env'), 'WINNOW_API_TOKEN=fixture\n');
    const app = require(join(root, 'ecosystem.config.cjs')).apps[0];
    assert.deepEqual(app.filter_env, ['']);
    assert.equal(app.env.WINNOW_API_TOKEN, undefined);
    writeFileSync(join(root, 'src/cli.js'), `
      console.log(JSON.stringify({
        args: process.argv.slice(2), extra: process.env.UNRELATED_FUTURE_KEY,
        mail: process.env.GOG_KEYRING_BACKEND, mode: process.env.NODE_ENV,
      }));
    `);
    // PM2 dynamically imports even a .cjs entry point in a type=module project.
    const loader = join(root, 'pm2-import.mjs');
    writeFileSync(loader, `import './${app.script}';`);
    const output = execFileSync(process.execPath, [loader, app.args], {
      env: { GOG_KEYRING_BACKEND: 'file', UNRELATED_FUTURE_KEY: 'fixture' },
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(output), { args: ['daemon'], mode: 'production' });
  });
});
