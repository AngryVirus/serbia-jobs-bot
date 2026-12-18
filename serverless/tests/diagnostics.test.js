import test from 'node:test';
import assert from 'node:assert/strict';
import { countedDb, redact, diagnosticError } from '../tgcloud/lib/diagnostics.js';
import { sqlite } from './fixtures.js';

test('diagnostic text keeps platform wording and drops digits, quoted values and Cyrillic', () => {
  assert.equal(redact('Sqlite query rows_read limit exceeded (max 50000)'), 'Sqlite query rows_read limit exceeded (max #)');
  assert.equal(redact('user 340780041 typed "Повар 2"'), 'user # typed ~');
  assert.equal(redact('Нужен повар в Beograd'), '~ ~ ~ Beograd');
  assert.equal(redact("Cannot read properties of undefined (reading 'title')"), 'Cannot read properties of undefined (reading ~)');
  assert.ok(redact('x'.repeat(500)).length <= 120);
});

test('a failed owner operation names the operation, its database work and the error class', async () => {
  const counted = countedDb(sqlite());
  await counted.db.run('CREATE TABLE t (n INTEGER)');
  await counted.db.run('INSERT INTO t VALUES (1),(2),(3)');
  await counted.db.all('SELECT n FROM t');
  await counted.db.get('SELECT n FROM t WHERE n=2');
  const error = diagnosticError('audit', counted.counter, new TypeError('Invalid vacancy card 42'));
  assert.equal(error.message, 'diag op=audit calls=4 rows=4 TypeError: Invalid vacancy card #');
  assert.equal(diagnosticError('../x', counted.counter, {}).message, 'diag op=unknown calls=4 rows=4 Error: ');
});

test('the catalogue probe only reads and reports each stage for a bounded size', async () => {
  const { fixture, job } = await import('./fixtures.js');
  const { administer } = await import('../tgcloud/lib/admin.js');
  const f = await fixture();
  for (let i = 1; i <= 250; i++) await f.store.putJob(job(i, { url: `https://example.com/job/${i}` }), true);
  const writes = []; const run = f.db.run; f.db.run = (sql, p) => { writes.push(sql); return run(sql, p); };
  const deps = { db: f.db, api: { ...f.api, async getMe() { return { id: 8802394224, is_bot: true, username: 'SerbiaJobsBot' }; } }, fetch: f.fetch };
  const small = await administer({ operation: 'catalog_probe', limit: 1000 }, { ownerRun: true }, deps);
  assert.equal(small.rows, 250); assert.equal(small.pages, 3); assert.equal(small.limit, 1000);
  for (const key of ['read_ms', 'parse_ms', 'decorate_ms', 'group_ms', 'visible_ms']) assert.ok(Number.isFinite(small[key]));
  const all = await administer({ operation: 'catalog_probe', limit: 0 }, { ownerRun: true }, deps);
  assert.equal(all.limit, 'all'); assert.equal(all.rows, 250);
  assert.deepEqual(writes, []);
});

test('stream and hold probes read every row without writing', async () => {
  const { fixture, job } = await import('./fixtures.js');
  const { administer } = await import('../tgcloud/lib/admin.js');
  const f = await fixture();
  for (let i = 1; i <= 150; i++) await f.store.putJob(job(i, { url: `https://example.com/job/${i}` }), true);
  const writes = []; const run = f.db.run; f.db.run = (sql, p) => { writes.push(sql); return run(sql, p); };
  const deps = { db: f.db, api: { ...f.api, async getMe() { return { id: 8802394224, is_bot: true, username: 'SerbiaJobsBot' }; } }, fetch: f.fetch };
  const stream = await administer({ operation: 'catalog_probe', mode: 'stream' }, { ownerRun: true }, deps);
  const hold = await administer({ operation: 'catalog_probe', mode: 'hold' }, { ownerRun: true }, deps);
  assert.deepEqual([stream.rows, stream.pages, stream.held, hold.rows, hold.held], [150, 2, 0, 150, 150]);
  assert.deepEqual(writes, []);
});
