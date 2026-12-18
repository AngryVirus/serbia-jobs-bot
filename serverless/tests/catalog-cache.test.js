import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, job } from './fixtures.js';
import { Store } from '../tgcloud/lib/store.js';

// Each catalogue read used to repeat one SDK call per 100 vacancies. Reads within
// the TTL now reuse the rows, while this module's own writes are visible at once.
function counted(f) {
  const calls = { pages: 0 }, all = f.db.all;
  f.db.all = (sql, params) => { if (/FROM sjc_jobs WHERE id</.test(sql)) calls.pages++; return all(sql, params); };
  return calls;
}
const seeded = async (n) => {
  const f = await fixture();
  for (let i = 1; i <= n; i++) await f.store.putJob(job(i, { url: `https://example.com/job/${i}`, title: 'Повар ' + i }), true);
  return f;
};

test('repeated catalogue reads inside the TTL do not page the table again', async () => {
  const f = await seeded(250), calls = counted(f);
  assert.equal((await f.store.jobs()).length, 250);
  assert.equal(calls.pages, 3);
  assert.equal((await f.store.jobs()).length, 250);
  assert.equal(calls.pages, 3);
});

test('a write through the store is visible to the very next read', async () => {
  const f = await seeded(3), calls = counted(f);
  assert.equal((await f.store.jobs()).length, 3);
  await f.store.putJob(job(4, { url: 'https://example.com/job/4', title: 'Новый' }));
  const jobs = await f.store.jobs();
  assert.equal(jobs.length, 4);
  assert.ok(jobs.some(j => j.title === 'Новый'));
  assert.equal(calls.pages, 2);
});

test('withdrawn and refreshed vacancies are not served from a stale snapshot', async () => {
  const f = await seeded(2);
  await f.store.jobs();
  const row = (await f.db.all('SELECT id,payload FROM sjc_jobs ORDER BY id'))[0];
  const { source, url } = JSON.parse(row.payload);
  await f.store.withdraw(source, [url]);
  const after = await f.store.jobs();
  assert.ok(after.find(j => j.id === row.id)._withdrawn_at);
});

test('a read that overlaps a write does not store its older rows', async () => {
  const f = await seeded(2);
  const pending = f.store.catalogRows();
  await f.store.putJob(job(3, { url: 'https://example.com/job/3', title: 'Поздний' }));
  await pending;
  assert.equal((await f.store.jobs()).length, 3);
});

test('reset through the admin path clears the cached rows', async () => {
  const f = await seeded(2);
  assert.equal((await f.store.jobs()).length, 2);
  const { clearCatalogRows } = await import('../tgcloud/lib/store.js');
  await f.db.run('DELETE FROM sjc_jobs');
  clearCatalogRows(f.db);
  assert.equal((await f.store.jobs()).length, 0);
});
