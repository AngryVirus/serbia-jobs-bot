// One-off system notices from the owner, sent through the owner-run admin
// endpoint in small batches. Not advertising: no "Реклама" label and no ads
// setting. Every user is claimed with a receipt before sending, so a rerun never
// sends twice; a send whose outcome is unknown is recorded and never retried.
// Users' profiles and settings are never written.
import { assert, positive } from './store.js';

export const SYSTEM_NOTICES = {
  'maintenance-2026-12-18': '⚠️ Технические работы\n\n' +
    'В работе бота обнаружены ошибки. В настоящее время ведутся работы по их устранению. Возможна некорректная работа функций бота.\n\n' +
    'О восстановлении стабильной работы сообщим дополнительно. Приносим извинения за неудобства!',
  // HTML only for the bold heading; the rest is escaped plain text.
  'restored-2026-12-18': { parse_mode: 'HTML', text: '<b>' + escape('✅ Работоспособность бота восстановлена!') + '</b>\n\n' + escape(
    'Технические работы завершены, бот снова работает в штатном режиме.\n\n' +
    'Если вы заметите ошибки, зависания или некорректную работу функций, пожалуйста, сообщите об этом владельцу бота:\n\n' +
    '≡ Настройки и помощь\n↓\n💬 Помощь\n↓\n✉️ Написать владельцу\n\n' +
    'Спасибо за терпение и понимание!') },
};
function escape(text) { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
const message = id => typeof SYSTEM_NOTICES[id] === 'string' ? { text: SYSTEM_NOTICES[id] } : { ...SYSTEM_NOTICES[id] };
const BATCH = 25;
const key = (id, uid) => `${id}:${String(uid).padStart(20, '0')}`;

async function receipt(store, id, uid, state, extra = {}) {
  await store.db.run("UPDATE sjc_records SET payload=json_set(payload,'$.state',:state,'$.at',:at,'$.reason',:reason) WHERE kind='system_notice' AND record_key=:key",
    { ':state': state, ':at': Date.now(), ':reason': extra.reason ?? null, ':key': key(id, uid) });
}

export async function systemNoticeBatch(store, api, input) {
  const id = input?.id;
  assert(Object.hasOwn(SYSTEM_NOTICES, id), 'Unknown system notice');
  assert(typeof input.owner === 'string' && /^[a-f0-9-]{36}$/.test(input.owner), 'System notice owner required');
  assert(await store.lock('system_notice', input.owner, 120), 'System notice already running');
  try {
    const cursorKey = `system_notice_cursor:${id}`;
    let cursor = (await store.meta(cursorKey)) || 0;
    const users = await store.db.all(`SELECT id,
        COALESCE(json_extract(payload,'$.settings.bot_blocked'),0) AS blocked,
        EXISTS(SELECT 1 FROM sjc_records AS bans WHERE bans.kind='user_ban' AND bans.record_key=CAST(sjc_users.id AS TEXT) AND COALESCE(json_extract(bans.payload,'$.active'),1)!=0) AS banned
      FROM sjc_users WHERE id>:cursor ORDER BY id LIMIT ${BATCH}`, { ':cursor': cursor });
    const counts = { sent: 0, skipped: 0, already: 0, forbidden: 0, failed: 0, uncertain: 0 };
    for (const user of users) {
      const uid = Number(user.id);
      if (!positive(uid)) { cursor = Math.max(cursor, uid); continue; }
      const skip = user.banned ? 'banned' : user.blocked ? 'unreachable' : null;
      // The receipt is the claim: an existing receipt means this user was already handled.
      const claimed = await store.db.run("INSERT INTO sjc_records(kind,record_key,payload) VALUES('system_notice',:key,json_object('id',:id,'uid',:uid,'state',:state,'reason',:reason,'at',:at)) ON CONFLICT(kind,record_key) DO NOTHING",
        { ':key': key(id, uid), ':id': id, ':uid': uid, ':state': skip ? 'skipped' : 'sending', ':reason': skip, ':at': Date.now() });
      if (claimed.rowsAffected !== 1) { counts.already++; cursor = uid; await store.setMeta(cursorKey, cursor); continue; }
      if (skip) { counts.skipped++; cursor = uid; await store.setMeta(cursorKey, cursor); continue; }
      try {
        await api.sendMessage({ chat_id: uid, ...message(id), link_preview_options: { is_disabled: true } });
        await receipt(store, id, uid, 'sent'); counts.sent++;
      } catch (error) {
        if (error?.code === 429) {
          // Telegram refused before sending: release the claim and resume this user later.
          await store.db.run("DELETE FROM sjc_records WHERE kind='system_notice' AND record_key=:key AND json_extract(payload,'$.state')='sending'", { ':key': key(id, uid) });
          await store.setMeta(cursorKey, cursor);
          return { ...counts, done: false, retry_after: Number(error.parameters?.retry_after) || 30 };
        }
        if (error?.code === 403) { await receipt(store, id, uid, 'forbidden'); counts.forbidden++; }
        else if (error?.code === 400) { await receipt(store, id, uid, 'failed', { reason: 'rejected' }); counts.failed++; }
        else { await receipt(store, id, uid, 'uncertain'); counts.uncertain++; }
      }
      cursor = uid; await store.setMeta(cursorKey, cursor);
    }
    return { ...counts, done: users.length < BATCH };
  } finally { await store.unlock('system_notice', input.owner); }
}

export async function systemNoticeStats(store, input) {
  assert(Object.hasOwn(SYSTEM_NOTICES, input?.id), 'Unknown system notice');
  const rows = await store.db.all("SELECT json_extract(payload,'$.state') AS state,COALESCE(json_extract(payload,'$.reason'),'') AS reason,COUNT(*) AS n FROM sjc_records WHERE kind='system_notice' AND record_key LIKE :prefix GROUP BY 1,2 ORDER BY 1,2",
    { ':prefix': input.id + ':%' });
  const users = (await store.db.get('SELECT COUNT(*) AS n FROM sjc_users')).n;
  return { users, receipts: rows.map(r => ({ state: r.state, reason: r.reason || null, n: r.n })) };
}
