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
