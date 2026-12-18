import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures.js';
import { systemNoticeBatch, systemNoticeStats, SYSTEM_NOTICES } from '../tgcloud/lib/system-notice.js';
import { OWNER_ID } from '../tgcloud/lib/owner.js';

const ID = 'maintenance-2026-12-18';
const owner = () => crypto.randomUUID();
async function setup(n = 30) {
  const f = await fixture();
  await f.store.ensure(OWNER_ID, OWNER_ID);
  for (let uid = 1001; uid < 1001 + n; uid++) await f.store.ensure(uid, uid);
  // 1002 blocked the bot, 1003 is banned.
  await f.db.run("UPDATE sjc_users SET payload=json_set(payload,'$.settings.bot_blocked',json('true')) WHERE id=1002");
  await f.store.record('user_ban', 1003, { active: true });
  return f;
}
const profiles = async f => (await f.db.all('SELECT id,payload FROM sjc_users ORDER BY id')).map(r => r.payload);

test('every reachable user and the owner get the exact text once, as plain text without advertising', async () => {
  const f = await setup(), before = await profiles(f), sent = [];
  const api = { async sendMessage(p) { sent.push(p); return { message_id: sent.length }; } };
  let result; do { result = await systemNoticeBatch(f.store, api, { id: ID, owner: owner() }); } while (!result.done);
  const chats = sent.map(p => p.chat_id);
  assert.equal(new Set(chats).size, chats.length);
  assert.ok(chats.includes(OWNER_ID));
  assert.ok(!chats.includes(1002) && !chats.includes(1003));
  assert.equal(chats.length, 29);
  for (const p of sent) { assert.equal(p.text, SYSTEM_NOTICES[ID]); assert.equal(p.parse_mode, undefined); assert.ok(!/Реклама/.test(p.text)); }
  assert.deepEqual(await profiles(f), before);
  // A rerun, even with a reset cursor, sends nothing again.
  await f.store.setMeta('system_notice_cursor:' + ID, 0);
  do { result = await systemNoticeBatch(f.store, api, { id: ID, owner: owner() }); } while (!result.done);
  assert.equal(sent.length, 29);
  const stats = await systemNoticeStats(f.store, { id: ID });
  assert.equal(stats.users, 31);
  assert.deepEqual(stats.receipts, [{ state: 'sent', reason: null, n: 29 }, { state: 'skipped', reason: 'banned', n: 1 }, { state: 'skipped', reason: 'unreachable', n: 1 }]);
});

test('429 releases the claim and resumes; 403 and unknown outcomes are recorded and never resent', async () => {
  const f = await setup(4), sent = []; let calls = 0;
  const api = { async sendMessage(p) {
    calls++;
    if (calls === 1) throw Object.assign(new Error('Too Many Requests'), { code: 429, parameters: { retry_after: 3 } });
    if (p.chat_id === 1001) throw Object.assign(new Error('Forbidden'), { code: 403 });
    if (p.chat_id === 1004) throw new Error('network timeout');
    sent.push(p.chat_id); return {};
  } };
  const first = await systemNoticeBatch(f.store, api, { id: ID, owner: owner() });
  assert.equal(first.retry_after, 3); assert.equal(first.done, false);
  let result; do { result = await systemNoticeBatch(f.store, api, { id: ID, owner: owner() }); } while (!result.done);
  const before = calls;
  await f.store.setMeta('system_notice_cursor:' + ID, 0);
  do { result = await systemNoticeBatch(f.store, api, { id: ID, owner: owner() }); } while (!result.done);
  assert.equal(calls, before);
  const states = Object.fromEntries((await systemNoticeStats(f.store, { id: ID })).receipts.map(r => [r.state + ':' + (r.reason || ''), r.n]));
  assert.deepEqual(states, { 'forbidden:': 1, 'sent:': 1, 'skipped:banned': 1, 'skipped:unreachable': 1, 'uncertain:': 1 });
  const user = JSON.parse((await f.db.get('SELECT payload FROM sjc_users WHERE id=1001')).payload);
  assert.notEqual(user.settings.bot_blocked, true);
});

test('unknown notices and overlapping runners are refused', async () => {
  const f = await setup(1), api = { async sendMessage() { return {}; } };
  await assert.rejects(systemNoticeBatch(f.store, api, { id: 'other', owner: owner() }), /Unknown system notice/);
  const held = owner(); assert.ok(await f.store.lock('system_notice', held, 120));
  await assert.rejects(systemNoticeBatch(f.store, api, { id: ID, owner: owner() }), /already running/);
});

test('the restored notice keeps its text, bold heading and line breaks, and is sent once after the first notice', async () => {
  const f = await setup(3), sent = [];
  const api = { async sendMessage(p) { sent.push(p); return { message_id: sent.length }; } };
  for (const id of [ID, 'restored-2026-12-18', 'restored-2026-12-18']) {
    let result; do { result = await systemNoticeBatch(f.store, api, { id, owner: owner() }); } while (!result.done);
  }
  const restored = sent.filter(p => p.parse_mode === 'HTML');
  assert.equal(restored.length, 2); // owner and 1001; 1002 blocked and 1003 banned are skipped
  assert.equal(new Set(restored.map(p => p.chat_id)).size, 2);
  assert.equal(restored[0].text, '<b>✅ Работоспособность бота восстановлена!</b>\n\n' +
    'Технические работы завершены, бот снова работает в штатном режиме.\n\n' +
    'Если вы заметите ошибки, зависания или некорректную работу функций, пожалуйста, сообщите об этом владельцу бота:\n\n' +
    '≡ Настройки и помощь\n↓\n💬 Помощь\n↓\n✉️ Написать владельцу\n\n' +
    'Спасибо за терпение и понимание!');
  assert.ok(!/Реклама/.test(restored[0].text));
});
