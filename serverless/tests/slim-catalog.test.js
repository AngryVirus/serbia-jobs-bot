import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, job, handle, message, callback } from './fixtures.js';
import { groupJobs, visibleJobs } from '../tgcloud/lib/catalog.js';
import { settings } from '../tgcloud/lib/filters.js';

const long = 'Повар на кухню ресторана, полный рабочий день, опыт от года. '.repeat(8);
const closed = (id, extra = {}) => { const j = job(id, { description: long, ...extra }); j._cloud = { ...j._cloud, quality: { version: 1, reason: 'closed' } }; return j; };
async function catalogue() {
  const f = await fixture();
  await f.store.putJob(job(1), true);                                        // visible
  await f.store.putJob(closed(2), true);                                     // closed copy with a long body
  await f.store.putJob(closed(3, { source: 'klikdoposla', url: 'https://t.me/rabotavserbii/2' }), true); // same original as 2
  await f.store.putJob(closed(4, { title: 'Официант', description: 'Уникальный текст закрытой вакансии. ' + long }), true);
  const abroad = job(5, { description: long }); abroad._cloud = { ...abroad._cloud, serbia: false }; await f.store.putJob(abroad, true);
  await f.store.putJob(job(6, { url: 'https://t.me/rabotavserbii/600', description: long }), true); // visible twin of 2 by body
  return f;
}
// The pre-slimming catalogue: every record parsed and decorated, nothing dropped.
async function fullJobs(f) {
  const rows = await f.db.all('SELECT id,payload FROM sjc_jobs ORDER BY id');
  const jobs = rows.map(r => ({ ...JSON.parse(r.payload), id: r.id }));
  await f.store.decorateJobs(jobs); return jobs;
}
const shape = groups => groups.map(g => [g.id, g.members.map(j => j.id).sort((a, b) => a - b)]).sort((a, b) => a[0] - b[0]);

test('records no search can match drop their description; matchable ones keep it', async () => {
  const f = await catalogue(), jobs = await f.store.jobs(), byId = new Map(jobs.map(j => [j.id, j]));
  for (const id of [1, 6]) { assert.equal(typeof byId.get(id).description, 'string'); assert.ok(!byId.get(id)._slim); }
  for (const id of [2, 3, 4, 5]) { assert.equal(byId.get(id).description, undefined); assert.equal(byId.get(id)._slim, true); }
});

test('grouping, duplicates and visibility are the same as with full descriptions', async () => {
  const f = await catalogue(), slim = await f.store.jobs(), full = await fullJobs(f);
  assert.deepEqual(shape(groupJobs(slim)), shape(groupJobs(full)));
  const visible = jobs => visibleJobs(groupJobs(jobs), settings()).map(j => [j.id, j._duplicate_ids.sort((a, b) => a - b), j._sources]).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(visible(slim), visible(full));
  for (const keywords of [['повар'], ['официант'], ['кухню']]) {
    const count = jobs => visibleJobs(groupJobs(jobs), settings({ keywords })).length;
    assert.equal(count(slim), count(full));
  }
});

test('hydrate reads back the exact stored description', async () => {
  const f = await catalogue(), group = groupJobs(await f.store.jobs()).find(g => g.members.some(j => j.id === 4));
  await f.store.hydrate(group);
  const j = group.members.find(j => j.id === 4);
  assert.equal(j.description, 'Уникальный текст закрытой вакансии. ' + long);
  assert.ok(!j._slim && !('_links' in j) && !('_original' in j));
  assert.equal(await f.store.hydrate(undefined), undefined);
});

test('opening a closed vacancy shows its full description', async () => {
  const f = await catalogue();
  await handle(f, message(1, '/start'));
  await handle(f, callback(1, 'job:4:full'));
  const last = f.api.edited.at(-1) || f.api.sent.at(-1);
  assert.ok(JSON.stringify(last).includes('Уникальный текст закрытой вакансии'));
});
