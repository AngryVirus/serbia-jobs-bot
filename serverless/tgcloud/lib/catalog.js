// A read-time view: originals, historical IDs and delivery records stay intact.
// No Node/DOM globals: this also runs in Telegram's JavaScript isolate.
import { CITIES, OPTIONS } from './config.js';
import { normalize, hidden, contactable, matches, RESETS, selected } from './filters.js';
import { sourceEnabled } from './source-policy.js';

const decode = value => { try { return decodeURIComponent(value.replace(/\+/g, ' ')); } catch { return value; } };
export function canonicalUrl(value) {
  const m = /^https?:\/\/([^/?#\s]+)([^?#\s]*)(?:\?([^#\s]*))?(?:#[^\s]*)?$/i.exec(String(value || ''));
  if (!m || /[@<>"\\]/.test(m[1])) return '';
  let host = m[1].toLowerCase().replace(/^www\./, '').replace(/^https:/i.test(value) ? /:443$/ : /:80$/, '');
  let path = m[2].replace(/\/+$/, '').replace(/%[a-f0-9]{2}/gi, x => /[a-z0-9_.~-]/i.test(decode(x)) ? decode(x) : x.toUpperCase()) || '/';
  if (host === 'telegram.me') host = 't.me';
  if (host === 't.me') path = path.replace(/^\/s\//, '/').toLowerCase();
  const query = (m[3] || '').split('&').filter(Boolean).filter(part => !/^(utm_.+|fbclid|gclid|yclid|mc_cid|mc_eid|_ga|_gl|igshid)$/i.test(decode(part.split('=')[0])))
    .sort((a,b) => { const x = a.split('=')[0], y = b.split('=')[0]; return x < y ? -1 : x > y ? 1 : 0; }).join('&');
  return host + path + (query ? '?' + query : '');
}
const words = value => normalize(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// Alias lookup is built once; the first city listing an alias keeps it.
const cityAliases = new Map();
for (const [key, aliases] of Object.entries(CITIES)) for (const alias of aliases) { const text = words(alias); if (!cityAliases.has(text)) cityAliases.set(text, key); }
const city = value => {
  const text = words(value);
  return cityAliases.get(text) || text;
};
const date = j => j._cloud?.published_ms ?? Date.parse(j.published_at || j.created_at);
// Normalizing every description dominates grouping, so the collector write
// stores a fingerprint of the normalized body. Copies are compared by that
// fingerprint and length, never by a partial text. A record without a current
// fingerprint is computed here with the same function, so stored and live
// values always agree. Bump the version whenever normalize() or words() change.
export const DEDUPE_VERSION = 1;
function fingerprint(text) {
  let a = 0x811c9dc5, b = 0x9747b28c;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995); b ^= b >>> 13;
  }
  return text.length + ':' + (a >>> 0).toString(36) + ':' + (b >>> 0).toString(36);
}
export function bodyFacts(description) {
  const body = words(description);
  return { v: DEDUPE_VERSION, n: typeof description === 'string' ? description.length : -1, l: body.length, k: fingerprint(body) };
}
function body(j) {
  if (j._slim) return j._dedupe;
  const d = j._dedupe;
  return d && d.v === DEDUPE_VERSION && typeof j.description === 'string' && d.n === j.description.length && Number.isSafeInteger(d.l) && typeof d.k === 'string' ? d : bodyFacts(j.description);
}
function facts(j) {
  const text = body(j);
  return { job: j, title: words(j.title), bodyLength: text.l, bodyKey: text.k, company: words(j.company), city: city(j.location),
    contacts: (j.contacts || []).map(x => normalize(x).replace(/[\s()-]/g, '')).filter(Boolean), date: date(j) };
}
function compatible(a, b) {
  if (!a.title || a.title !== b.title) return false;
  if (a.company && b.company && a.company !== b.company || a.city && b.city && a.city !== b.city) return false;
  const addressA = words(a.job._cloud?.address), addressB = words(b.job._cloud?.address);
  if (addressA && addressB && addressA !== addressB) return false;
  for (const key of ['salary_min', 'salary_max', 'salary_currency', 'salary_period', 'remote']) {
    if (a.job[key] != null && b.job[key] != null && a.job[key] !== b.job[key]) return false;
  }
  if (a.contacts.length && b.contacts.length && !a.contacts.some(x => b.contacts.includes(x))) return false;
  return true;
}
function sameContent(a, b) {
  if (!compatible(a, b) || a.bodyLength < 160 || a.bodyKey !== b.bodyKey) return false;
  // Old templates can represent a new opening months later. Missing dates do
  // not provide enough evidence for text-only merging.
  if (!Number.isFinite(a.date) || !Number.isFinite(b.date) || Math.abs(a.date - b.date) > 45 * 86400000) return false;
  return Boolean(a.company && a.company === b.company || a.contacts.some(x => b.contacts.includes(x)) || a.city && a.city === b.city && a.bodyLength >= 300);
}
function applicationLinks(j) {
  if (j._slim) return j._links;
  // Only explicit vacancy links, never a shared employer homepage/profile.
  return [...String(j.description || '').matchAll(/https?:\/\/[^\s<>"']+/gi)].map(m => canonicalUrl(m[0].replace(/[).,;!?]+$/, '')))
    .filter(url => /^(?:ovdejobs\.com\/(?:.*[?&]p=\d+|(?:job|jobs)\/[^?]+)|radim\.rs\/jobs\/[^?]+|(?:poslovi\.)?infostud\.com\/posao\/[^?]+|klikdoposla\.com\/oglasi\/\d+[^?]*|t\.me\/[^/]+\/\d+)(?:\?.*)?$/.test(url));
}

// Verified publisher templates link to one exact vacancy, even when the
// Telegram teaser uses a shorter title, salary or city than the website.
export function publisherOriginal(j) {
  if (j._slim) return j._original;
  const publishers = { tg_radim_serbia: ['t.me/radim_serbia/', /^radim\.rs\/jobs\/[^/?#]+(?:\?.*)?$/],
    tg_rabotavserbii: ['t.me/rabotavserbii/', /^ovdejobs\.com\/(?:jobs\/[^/?#]+|\?p=\d+)$/] };
  const rule = publishers[j.source];
  if (!rule || !canonicalUrl(j.url).startsWith(rule[0])) return '';
  const matches = [...String(j.description || '').matchAll(/Подробнее и откликнуться:\s*(https?:\/\/[^\s<>"']+)/g)]
    .map(m => canonicalUrl(m[1])).filter(url => rule[1].test(url));
  return matches.length === 1 ? matches[0] : '';
}
export function availabilityTarget(job){
  const key=publisherOriginal(job)||canonicalUrl(job.url);
  return {key,url:'https://'+key,source:key.startsWith('radim.rs/jobs/')?'radim':key.startsWith('ovdejobs.com/')?'ovdejobs':job.source};
}

export function groupJobs(jobs) {
  const entries = jobs.map(facts), parent = entries.map((_, i) => i), members = entries.map((_, i) => [i]);
  const root = i => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const join = (a, b) => { a = root(a); b = root(b); if (a !== b) { parent[b] = a; members[a].push(...members[b]); members[b] = []; } };
  const urls = new Map();
  entries.forEach((e, i) => {
    // Same original URL is authoritative even when a publisher edits its text.
    for (const url of [canonicalUrl(e.job.url), publisherOriginal(e.job)].filter(Boolean)) {
      if (urls.has(url)) join(i, urls.get(url)); else urls.set(url, i);
    }
  });
  const linked = new Map();
  entries.forEach((e, i) => {
    for (const url of applicationLinks(e.job)) {
      const candidates = [...(linked.get(url) || []), ...(urls.has(url) ? [urls.get(url)] : [])];
      for (const k of candidates) if (root(i) !== root(k) && members[root(i)].every(a => members[root(k)].every(b => compatible(entries[a], entries[b])))) join(i, k);
      if (!linked.has(url)) linked.set(url, []);
      if (!linked.get(url).some(k => root(k) === root(i))) linked.get(url).push(i);
    }
  });
  const bodies = new Map();
  entries.forEach((e, i) => {
    if (e.bodyLength < 160) return;
    const key = e.title + '\n' + e.bodyKey, candidates = bodies.get(key) || [];
    // Check every member: a partial record must not bridge two conflicting jobs.
    let found = false;
    for (const k of candidates) {
      if (root(i) === root(k)) { found = true; break; }
      if (members[root(i)].every(a => members[root(k)].every(b => sameContent(entries[a], entries[b])))) { join(i, k); found = true; break; }
    }
    if (!found) candidates.push(i);
    bodies.set(key, candidates);
  });
  const groups = new Map();
  entries.forEach((e, i) => { const key = root(i); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(e.job); });
  return [...groups.values()].map(members => ({ id: Math.min(...members.map(j => j.id)), members }));
}
export const includesId = (group, id) => group.members.some(j => j.id === id);
// A record that can match no search keeps only what grouping, visibility and
// lists need; its description (most of the catalogue's memory) is dropped and
// Store.hydrate() reads it back before a card is shown. Facts are computed from
// the full text first, so grouping and duplicates are unchanged.
export function slimJob(j) {
  j._dedupe = body(j); j._links = applicationLinks(j); j._original = publisherOriginal(j);
  j._description_length = String(j.description || '').length; j._slim = true;
  // Cleared, not deleted: delete turns the object into a slower, larger dictionary.
  j.description = undefined;
  return j;
}
export const decorate = (group, job) => {
  const sources = new Map();
  for (const member of [job, ...group.members]) {
    if (sourceEnabled(member.source) && !sources.has(member.source)) sources.set(member.source,{source:member.source,url:member.url});
    const original = publisherOriginal(member);
    const source = original.startsWith('radim.rs/') ? 'radim' : original.startsWith('ovdejobs.com/') ? 'ovdejobs' : null;
    if (source && !sources.has(source)) sources.set(source,{source,url:'https://'+original});
  }
  return { ...job, _duplicate_ids: group.members.map(j => j.id), _sources:[...sources.values()] };
};
export function currentPublications(group) {
  const originals = new Map();
  for (const job of group.members) {
    const key = canonicalUrl(job.url) || job.id, previous = originals.get(key);
    // An old www/tracking copy must not override a later salary/expiry edit.
    const updated = j => Date.parse(j.updated_at || j.created_at) || 0;
    if (!previous || updated(job) > updated(previous) || updated(job) === updated(previous) && quality(job) > quality(previous)) originals.set(key, job);
  }
  return [...originals.values()];
}
export function visibleJobs(groups, s, now = Date.now()) {
  const ids = hidden(s), result = [];
  for (const group of groups) {
    if (group.members.some(j => ids.has(j.id))) continue;
    const current = currentPublications(group);
    if (group.members.some(j => j._moderated) || current.some(j => j._cloud?.quality?.reason === 'closed'||j._availability?.state==='closed'||j._cloud?.expires_ms!=null&&j._cloud.expires_ms<=now&&group.members.some(copy=>publisherOriginal(copy)===canonicalUrl(j.url)))) continue;
    // Select only among records matching the user's complete filter. Do not
    // invent a composite salary/language/location from different publications.
    const choices = current.filter(j => contactable(j) && matches(j, s, now));
    choices.sort((a,b) => quality(b) - quality(a));
    if (choices.length) result.push(decorate(group, choices[0]));
  }
  return result;
}
export const descriptionLength = j => j._slim ? j._description_length : String(j.description || '').length;
const quality = j => Math.min(descriptionLength(j), 3000) + (j.contacts?.length ? 500 : 0) + (j._cloud?.address ? 300 : 0);
export function hiddenGroups(groups, s) {
  const ids = hidden(s), result = [];
  for (const group of groups) if (group.members.some(j => ids.has(j.id))) {
    result.push(group); for (const j of group.members) ids.delete(j.id);
  }
  // Keep restoration possible even if an original is no longer in the database.
  return [...result, ...[...ids].map(id => ({ id, members: [{ id }] }))].sort((a,b) => b.id-a.id);
}
export function catalogDiagnostics(groups, s, now = Date.now()) {
  const count = settings => visibleJobs(groups, settings, now).length;
  const available = count(Object.assign({}, s, ...Object.values(RESETS)));
  const relaxed = Object.entries(RESETS).filter(([k]) => OPTIONS[k] ? !selected(s, k).includes('any') : k === 'salary' ? s.min_salary != null || s.include_unknown_salary === false : s[k]?.length)
    .map(([field, patch]) => ({ field, count: count({ ...s, ...patch }) })).filter(x => x.count).sort((a,b) => a.count-b.count);
  return { available, relaxed };
}
