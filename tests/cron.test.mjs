import { once } from 'node:events';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { parseOodaDurationMs } from '../dist/ooda.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { collectCron, parseJobs, renderCron } from '../dist/cron.js';

test('cron JSON allows diagnostics but requires a jobs array of objects', () => {
  assert.deepEqual(parseJobs('banner\n {"jobs":[{"id":"a","name":"braces { quoted }"}]}\ntrailer'), [{ id: 'a', name: 'braces { quoted }' }]);
  assert.throws(() => parseJobs('banner only'), /invalid_json/);
  assert.throws(() => parseJobs('{"jobs":null}'), /invalid_payload/);
  assert.throws(() => parseJobs('{"jobs":[null]}'), /invalid_payload/);
});

test('cron grouping, state, precision and label privacy retain central contract', () => {
  const schedule = { kind: 'cron', expr: '0 9 * * *', tz: 'America/New_York' };
  const output = renderCron('bill', [
    { id: 'a', name: 'A', schedule, state: { lastRunAtMs: 1_799_998_123_456, nextRunAtMs: 1_800_000_000_000, runningAtMs: 1_799_999_000_000, lastDurationMs: 90123, consecutiveErrors: 2, lastRunStatus: 'error' } },
    { id: 'b', name: 'B', enabled: true, schedule },
    { id: 'c', name: 'Disabled', enabled: false, schedule },
    { id: 'd', name: 'Safe\nname\tcontrols', schedule: { kind: 'stream', command: 'token=secret' }, state: { lastStatus: 'private-error-message' } },
  ], 1_700_000_000);
  assert.match(output, /openclaw_cron_schedule_group_jobs\{[^\n]*cron_schedule="0 9 \* \* \*",cron_timezone="America\/New_York"\} 2/);
  assert.match(output, /openclaw_cron_schedule_jobs_total\{[^\n]*cron_enabled="true"\} 3/);
  assert.match(output, /openclaw_cron_schedule_jobs_total\{[^\n]*cron_enabled="false"\} 1/);
  assert.match(output, /openclaw_cron_job_last_run_timestamp_seconds\{[^\n]*\} 1799998123.456/);
  assert.match(output, /openclaw_cron_job_running_since_timestamp_seconds\{[^\n]*\} 1799999000.000/);
  assert.match(output, /cron_status="error",cron_running="true"/);
  assert.match(output, /cron_job_name="Safe name controls"/);
  assert.match(output, /cron_schedule="stream"/);
  assert.match(output, /cron_status="other"/);
  assert.ok(!output.includes('token=secret'));
  assert.ok(!output.includes('private-error-message'));
});

test('invalid run timestamps remain absent rather than epoch or nonfinite values', () => {
  for (const value of [undefined, 0, -1, true, '123', NaN, Infinity]) {
    const output = renderCron('bill', [{ id: 'a', state: { lastRunAtMs: value, runningAtMs: value, nextRunAtMs: value } }]);
    const samples = output.split('\n').filter(line => !line.startsWith('#'));
    assert.ok(!samples.some(line => /^openclaw_cron_job_(last_run|running_since|next_run)_timestamp/.test(line)));
  }
});

test('actual CLI subprocess runs in node home and missing binary replaces success atomically', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-cron-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = join(root, 'openclaw');
  writeFileSync(executable, `#!${process.execPath}\nimport assert from 'node:assert/strict';\nassert.deepEqual(process.argv.slice(2), ['cron','list','--all','--json']);\nassert.equal(process.cwd(), ${JSON.stringify(root)});\nconsole.log('diagnostics'); console.log(JSON.stringify({jobs:[{id:'real',name:'Real fixture'}]}));\n`, { mode: 0o700 });
  const context = { root: join(root, 'runtime'), config: { node_label: 'bill', config_schema_version: 3, telemetry_endpoint: 'https://example.test', codex_usage_enabled: false },
    settings: { nodePath: process.execPath, nodeHome: root, openclawRoot: join(root, 'openclaw-root'), openclawBin: executable, codexBin: '/missing/codex', npmCliPath: '/missing/npm', npmPrefix: join(root, 'npm') } };
  assert.equal(await collectCron(context), 0);
  const path = join(context.root, 'textfiles/openclaw_cron_schedule.prom');
  assert.match(readFileSync(path, 'utf8'), /cron_job_id="real"/);
  context.settings.openclawBin = join(root, 'does-not-exist');
  assert.equal(await collectCron(context), 1);
  const failure = readFileSync(path, 'utf8');
  assert.match(failure, /collector_success\{[^\n]*\} 0/);
  assert.match(failure, /error_type="binary_missing"/);
  assert.ok(!failure.includes('cron_job_id'));
  assert.ok(!failure.includes('does-not-exist'));
});

test('OODA every expressions use milliseconds', () => {
  assert.deepEqual(['1m', '30m', '2h', '30s', '500ms', '1d', '123', '1w', '1.2m', ''].map(parseOodaDurationMs),
    [60000, 1800000, 7200000, 30000, 500, 86400000, 123, undefined, undefined, undefined]);
});

test('cron prefers a live OODA socket, and falls back to WAL only for a missing CLI', async t => {
  const root = mkdtempSync('/tmp/fleet-cron-');
  mkdirSync(join(root, '.ooda/state'), { recursive: true });
  const path = join(root, '.ooda/state/ooda.db');
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE cron_jobs(id, name, enabled, schedule_kind, schedule_expr, timezone, last_run_at, next_run_at, last_status);
    CREATE TABLE cron_runs(id, job_id, started_at, ended_at, status);
    INSERT INTO cron_jobs VALUES ('a','A',1,'every','30m','UTC',NULL,9000,NULL),
      ('b','B',0,'at','tomorrow',NULL,7000,NULL,'skipped'), ('c','C',1,'cron','0 9 * * *','UTC',NULL,NULL,NULL);
    INSERT INTO cron_runs VALUES (1,'a',1000,1100,'error'),(2,'a',2000,2100,'cancelled'),
      (3,'a',3000,3100,'failed'),(4,'a',4000,4100,'error'),(5,'a',5000,5250,'timeout'),(6,'a',6000,NULL,'running'),
      (7,'b',5000,NULL,'running'),(8,'b',6000,6100,'error');`);
  const wal = readFileSync(path + '-wal');
  const cli = join(root, 'openclaw');
  writeFileSync(cli, '#!/bin/sh\necho \'{"jobs":[{"id":"legacy"}]}\'\n', { mode: 0o700 });
  const settings = { nodeHome: root, nodePath: process.execPath, openclawBin: cli, codexBin: '/missing/codex' };
  const collect = async (expected = 0) => {
    assert.equal(await collectCron({ root, settings, config: { node_label: 'bill' } }), expected);
    return readFileSync(join(root, 'textfiles/openclaw_cron_schedule.prom'), 'utf8');
  };
  let live = false;
  const socket = createServer((req, res) => res.end(JSON.stringify({ ok: live, pid: process.pid })))
    .listen(join(root, '.ooda/ooda.sock'));
  await once(socket, 'listening');
  t.after(() => socket.close());
  assert.match(await collect(), /cron_job_id="legacy"/);
  settings.openclawBin = '/missing/openclaw';
  assert.match(await collect(), /cron_job_id="a"/);
  settings.openclawBin = cli;
  for (const [command, kind] of [['exit 1', 'command_failed'], ['echo bad', 'invalid_json'], ['exec sleep 30', 'timeout']]) {
    writeFileSync(cli, `#!/bin/sh\n${command}\n`);
    const failure = await collect(1);
    assert.ok(failure.includes(`error_type="${kind}"`));
    assert.doesNotMatch(failure, /cron_job_id=/);
  }
  live = true;
  writeFileSync(cli, '#!/bin/sh\nexit 1\n');
  const output = await collect();
  assert.match(output, /cron_schedule="every:1800000ms".*cron_status="timeout",cron_running="true"/);
  assert.match(output, /cron_job_id="b".*cron_schedule="tomorrow".*cron_enabled="false",cron_status="skipped",cron_running="false"/);
  assert.match(output, /cron_job_id="c".*cron_schedule="0 9 \* \* \*".*cron_status="never"/);
  for (const [metric, value] of Object.entries({ consecutive_errors: '3', last_duration_seconds: '0.25',
    next_run_timestamp_seconds: '9.000', last_run_timestamp_seconds: '6.000', running_since_timestamp_seconds: '6.000' })) {
    const line = output.split('\n').find(s => s.startsWith('openclaw_cron_job_' + metric + '{') && s.includes('cron_job_id="a"'));
    assert.equal(line.split('} ')[1], value);
  }
  assert.deepEqual(readFileSync(path + '-wal'), wal);
});
