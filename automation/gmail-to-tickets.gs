/**
 * Ticket emails -> repo auto-sync (Google Apps Script)
 *
 * Ticket sellers email you when you buy (Ticketmaster, AXS, SeatGeek, DICE,
 * Eventbrite) and Bandsintown reminds you about shows you marked "going".
 * This script watches Gmail hourly for those messages, extracts ONLY the
 * structured show facts (artist, date/time, venue, city, event URL, order
 * reference), and commits them to data/email-shows.json in this repo. The
 * "Sync from calendar" GitHub Action then merges that file into
 * data/concerts.csv (scripts/merge_email_shows.py) and redeploys.
 *
 * Privacy: the script runs in your own Google account. Email bodies, prices
 * paid, totals, and payment details are NEVER read into the repo — parsers
 * pull only the event fields below, and logs contain counts only.
 *
 * Entry schema in data/email-shows.json (JSON array):
 *   { source, id, artist, date (YYYY-MM-DD), time (HH:MM or ""), doors?,
 *     venue, city, url, orderRef? }
 * `source` is the sender (ticketmaster | axs | seatgeek | dice | eventbrite
 * | bandsintown). `id` is the stable External ID: the order reference when
 * the email has one, else the id in the event URL, else a hash of
 * artist+date+venue. Entries are deduped by source + (orderRef || id).
 *
 * Setup (one time, ~5 min), as its OWN Apps Script project (so its hourly
 * trigger doesn't clash with automation/gmail-to-github.gs):
 *   1. Go to https://script.google.com -> New project, paste this file in.
 *   2. Project Settings -> Script Properties -> add:
 *        GITHUB_TOKEN = a fine-grained token with "Contents: Read and write"
 *                       on ONLY the concerts repo
 *        GITHUB_REPO  = sanchitcop19/concerts
 *   3. Run `syncTickets` once and approve the Gmail/UrlFetch prompts.
 *   4. Run `installTrigger` once. It then checks Gmail every hour.
 *
 * Pure parsers are exported for the node test harness
 * (automation/test_gmail_to_tickets.js) when run outside Apps Script.
 */

const TICKET_QUERY = 'from:(ticketmaster.com OR axs.com OR seatgeek.com OR dice.fm OR eventbrite.com OR bandsintown.com) newer_than:90d';
const EMAIL_SHOWS_PATH = 'data/email-shows.json';
const BRANCH = 'master';

// ---------- pure helpers (also exercised under node) ----------

function htmlToText(html) {
  return String(html || '')
    // Keep anchor targets as text ("Tickets https://...") before tags go.
    .replace(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '$2 $1')
    .replace(/<(br|p|div|tr|li|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<\/\s*(p|div|tr|li|td|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const MONTHS = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9,
  september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

function isoDate(y, mo, d) {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${y}-${p(mo)}-${p(d)}`;
}

const MONTH_RE = '(January|February|March|April|May|June|July|August|September|October|November|December|Jan\\.?|Feb\\.?|Mar\\.?|Apr\\.?|Jun\\.?|Jul\\.?|Aug\\.?|Sep\\.?|Sept\\.?|Oct\\.?|Nov\\.?|Dec\\.?)';

function findDate(text) {
  const s = String(text || '');
  let m = s.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (m) { const d = isoDate(+m[1], +m[2], +m[3]); if (d) return { date: d, index: m.index }; }
  m = s.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (m) { const d = isoDate(+m[3], +m[1], +m[2]); if (d) return { date: d, index: m.index }; }
  m = s.match(new RegExp('\\b' + MONTH_RE + '\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b', 'i'));
  if (m) { const d = isoDate(+m[3], MONTHS[m[1].toLowerCase().replace('.', '')], +m[2]); if (d) return { date: d, index: m.index }; }
  m = s.match(new RegExp('\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+' + MONTH_RE + '\\s+(\\d{4})\\b', 'i'));
  if (m) { const d = isoDate(+m[3], MONTHS[m[2].toLowerCase().replace('.', '')], +m[1]); if (d) return { date: d, index: m.index }; }
  return null;
}

function findTimeNear(text, index) {
  const s = String(text || '');
  const slice = index != null ? s.slice(Math.max(0, index), index + 120) : s;
  const patterns = [
    /\b(\d{1,2}):(\d{2})\s*([AaPp])\.?[Mm]\.?/,
    /\b(\d{1,2})\.(\d{2})\s*([AaPp])\.?[Mm]\.?/,
    /\b([01]?\d|2[0-3]):([0-5]\d)(?::\d{2})?\b/,
  ];
  for (const scope of [slice, s]) {
    for (const re of patterns) {
      const m = scope.match(re);
      if (!m) continue;
      let h = +m[1]; const mins = +m[2]; const ap = (m[3] || '').toLowerCase();
      if (mins > 59) continue;
      if (ap === 'p' && h < 12) h += 12;
      else if (ap === 'a' && h === 12) h = 0;
      else if (!ap && h > 23) continue;
      return `${String(h).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
    }
    if (scope === s) break;
  }
  return '';
}

function parseDateText(text) {
  const found = findDate(text);
  return found ? { date: found.date, time: findTimeNear(text, found.index) } : null;
}

function findDoors(text) {
  const s = String(text || '');
  const m = s.match(/doors?(?:\s+open)?(?:\s+at)?\s*[:\-@]?\s*(\d{1,2})(?::(\d\d))?\s*([AaPp]\.?[Mm]\.?)?/i);
  if (!m) return '';
  let h = +m[1]; const mins = +(m[2] || 0); const ap = (m[3] || '').toLowerCase();
  if (ap.startsWith('p') && h < 12) h += 12;
  else if (ap.startsWith('a') && h === 12) h = 0;
  else if (!ap && h >= 1 && h <= 11) h += 12;
  return h < 24 && mins < 60 ? `${String(h).padStart(2, '0')}:${String(mins).padStart(2, '0')}` : '';
}

function labelled(text, labels) {
  const s = String(text || '');
  for (const label of labels) {
    const m = s.match(new RegExp('^\\s*' + label + '\\s*[:\\-]\\s*(.+)$', 'im'));
    if (m && m[1].trim()) return m[1].trim();
  }
  // "Label\nValue" layout used by some senders.
  for (const label of labels) {
    const m = s.match(new RegExp('^\\s*' + label + '\\s*[:\\-]?\\s*\\n\\s*(.+)$', 'im'));
    if (m && m[1].trim()) return m[1].trim();
  }
  return '';
}

function findUrl(text, domainRe) {
  const urls = String(text || '').match(/https?:\/\/[^\s"'<>\)\]]+/g) || [];
  const clean = (u) => u.split(/[?#]/)[0].replace(/[.,;:]+$/, '');
  const preferred = urls.filter((u) => domainRe.test(u));
  const pool = preferred.length ? preferred : urls;
  const skipped = /unsubscribe|privacy|terms|facebook\.com|twitter\.com|x\.com|instagram\.com|mailto:/i;
  for (const u of pool) if (!skipped.test(u)) return clean(u);
  return preferred.length ? clean(preferred[0]) : '';
}

function hashId(s) {
  let h = 5381;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function eventIdFromUrl(url, re) {
  const m = stripQuery(url).match(re);
  return m ? m[1] : '';
}

function stripQuery(url) {
  return String(url || '').split(/[?#]/)[0];
}

function splitVenueCity(venueRaw, cityRaw) {
  let venue = (venueRaw || '').trim();
  let city = (cityRaw || '').trim();
  if (venue && !city && venue.includes(',')) {
    const cut = venue.indexOf(',');
    city = venue.slice(cut + 1).trim();
    venue = venue.slice(0, cut).trim();
  }
  if (venue && city && venue === city) venue = '';
  return { venue, city };
}

function cleanArtist(value) {
  const a = String(value || '').replace(/\s+/g, ' ').trim()
    .replace(/^(event|artist|show|concert)\s*[:\-]\s*/i, '')
    .replace(/\s+/g, ' ').trim();
  if (!a || a.length < 2 || /^https?:\/\//i.test(a)) return '';
  if (/^(order|your tickets?|tickets?|see you there)/i.test(a)) return '';
  if (parseDateText(a) && a.length < 40 && !/[a-z]{3,}\s[a-z]{3,}/i.test(a)) return '';
  return a;
}

function makeEntry(source, fields) {
  const artist = cleanArtist(fields.artist);
  const found = fields.dateText ? findDate(fields.dateText) : null;
  const date = (found && found.date) || fields.date || '';
  if (!artist || !date) return null;
  const time = fields.time !== undefined && fields.time !== null && fields.time !== ''
    ? fields.time
    : (fields.dateText ? findTimeNear(fields.dateText, found ? found.index : null) : '');
  const { venue, city } = splitVenueCity(fields.venue, fields.city);
  const orderRef = String(fields.orderRef || '').replace(/\s+/g, '');
  let id = orderRef;
  if (!id && fields.url) id = eventIdFromUrl(fields.url, fields.urlIdRe || /\/event\/([A-Za-z0-9_-]+)/) ||
    eventIdFromUrl(fields.url, /\/e\/([A-Za-z0-9_-]+)/) ||
    eventIdFromUrl(fields.url, /\/events?\/([A-Za-z0-9_-]+)/);
  if (!id) id = hashId(`${artist}|${date}|${venue}`.toLowerCase());
  const entry = { source, id, artist, date, time, venue, city, url: fields.url || '' };
  const doors = fields.doors || (fields.body ? findDoors(fields.body) : '');
  if (doors && doors !== time) entry.doors = doors;
  if (orderRef) entry.orderRef = orderRef;
  if (fields.location && !entry.city) entry.city = fields.location;
  return entry;
}

function labelledShow(source, subject, body, opts) {
  const artist = labelled(body, opts.artistLabels) ||
    (opts.subjectArtist ? opts.subjectArtist(subject) : '');
  const venueRaw = labelled(body, opts.venueLabels);
  const cityRaw = labelled(body, ['City', 'Town']);
  const locationRaw = labelled(body, ['Location']);
  const { venue, city } = splitVenueCity(venueRaw, cityRaw || (venueRaw ? '' : locationRaw));
  return makeEntry(source, {
    artist,
    dateText: body,
    venue, city: city || (venueRaw && locationRaw !== venueRaw ? '' : city),
    location: locationRaw && locationRaw !== venueRaw ? locationRaw : '',
    url: findUrl(body, opts.urlRe),
    orderRef: opts.orderRef ? opts.orderRef(body, subject) : '',
    urlIdRe: opts.urlIdRe,
    body,
  });
}

function subjectAfter(subject, res) {
  for (const re of res) {
    const m = String(subject || '').match(re);
    if (m && m[1] && m[1].trim()) return m[1].trim().replace(/\s*\|\s*Ticketmaster.*$/i, '').replace(/\s+-\s+[A-Z][A-Za-z ]+$/i, '');
  }
  return '';
}

// ---------- per-sender parsers ----------

function parseTicketmaster(subject, body) {
  const orderRef = (body.match(/order\s*(?:number|#|no\.?)\s*[:#]?\s*([A-Za-z0-9-]{4,})/i) || subject.match(/order\s*#\s*([A-Za-z0-9-]{4,})/i) || [])[1] || '';
  return labelledShow('ticketmaster', subject, body, {
    artistLabels: ['Event Name', 'Event', 'Artist', 'Show', 'Concert'],
    venueLabels: ['Venue', 'Location'],
    urlRe: /ticketmaster\./i,
    urlIdRe: /\/event\/([A-Za-z0-9_-]+)/,
    orderRef: () => orderRef,
    subjectArtist: (s) => subjectAfter(s, [
      /confirmation for\s+(.+)$/i, /tickets? for\s+(.+)$/i, /order[^:]*:\s*(.+)$/i,
    ]),
  });
}

function parseAxs(subject, body) {
  const orderRef = (body.match(/order\s*(?:number|#|no\.?|confirmation\s*(?:number|#|code))\s*[:#]?\s*([A-Za-z0-9-]{4,})/i) ||
    body.match(/confirmation\s*(?:number|#|code)\s*[:#]?\s*([A-Za-z0-9-]{4,})/i) || [])[1] || '';
  // Only keep the capture if it looks like a reference, not ordinary prose.
  const ref = /^\d{4,}$/.test(orderRef) || (/^[A-Z0-9-]{6,}$/i.test(orderRef) && /\d/.test(orderRef)) ? orderRef : '';
  return labelledShow('axs', subject, body, {
    artistLabels: ['Event Name', 'Event', 'Artist', 'Show'],
    venueLabels: ['Venue', 'Location'],
    urlRe: /axs\.com/i,
    urlIdRe: /\/events?\/([A-Za-z0-9_-]+)/,
    orderRef: () => ref,
    subjectArtist: (s) => subjectAfter(s, [
      /tickets? (?:for|:)\s*(.+)$/i, /confirmation:\s*(.+)$/i, /for\s+(.+)$/i,
    ]),
  });
}

function parseSeatgeek(subject, body) {
  const orderRef = (body.match(/order\s*(?:number|#|no\.?)\s*[:#]?\s*([A-Za-z0-9-]{4,})/i) ||
    subject.match(/order\s*#\s*([A-Za-z0-9-]{4,})/i) || [])[1] || '';
  return labelledShow('seatgeek', subject, body, {
    artistLabels: ['Event Name', 'Event', 'Artist', 'Show'],
    venueLabels: ['Venue', 'Location'],
    urlRe: /seatgeek\.com/i,
    urlIdRe: /\/(?:events?|tickets?)\/([A-Za-z0-9_-]+)/,
    orderRef: () => orderRef,
    subjectArtist: (s) => subjectAfter(s, [
      /order[^:]*:\s*(.+)$/i, /going to\s+(.+?)\s*!?\s*$/i, /tickets? for\s+(.+)$/i,
    ]),
  });
}

function parseDice(subject, body) {
  return labelledShow('dice', subject, body, {
    artistLabels: ['Event Name', 'Event', 'Artist', 'Show'],
    venueLabels: ['Venue', 'Location'],
    urlRe: /dice\.fm/i,
    urlIdRe: /\/event\/([A-Za-z0-9_-]+)/,
    subjectArtist: (s) => subjectAfter(s, [
      /(?:tickets? for|going to)\s+(.+?)\s*!?\s*$/i,
    ]),
  });
}

function parseEventbrite(subject, body) {
  const orderRef = (body.match(/order\s*(?:number|#|no\.?)?\s*[:#]?\s*(\d{5,})/i) || [])[1] || '';
  return labelledShow('eventbrite', subject, body, {
    artistLabels: ['Event Name', 'Event', 'Title'],
    venueLabels: ['Venue', 'Location'],
    urlRe: /eventbrite\./i,
    urlIdRe: /\/e\/.*?-([A-Za-z0-9]+)(?:$|\/)/,
    orderRef: () => orderRef,
    subjectArtist: (s) => subjectAfter(s, [
      /order(?: confirmed)?(?: for|:)\s*(.+)$/i, /you're going to\s+(.+?)\s*!?\s*$/i, /for\s+(.+)$/i,
    ]),
  });
}

function parseBandsintown(subject, body) {
  if (!/going|reminder|see you there|you're attending/i.test(subject + '\n' + body)) return null;
  const subjectArtist = subjectAfter(subject, [
    /going to\s+(.+?)(?:\s+(?:at|in)\s+[^@]+)?\s*!?\s*$/i,
    /reminder:\s*(.+?)(?:\s+(?:at|in)\s+[^@]+)?\s*!?\s*$/i,
  ]);
  let artist = labelled(body, ['Artist', 'Event', 'Show']) || subjectArtist;
  let venueRaw = labelled(body, ['Venue', 'Location']);
  if (!artist || !venueRaw) {
    const m = body.match(/^(.+?)\s+(?:@|at)\s+(.+)$/m);
    if (m) { artist = artist || m[1]; venueRaw = venueRaw || m[2]; }
  }
  const cityRaw = labelled(body, ['City', 'Location']);
  const { venue, city } = splitVenueCity(venueRaw, cityRaw && cityRaw !== venueRaw ? cityRaw : '');
  return makeEntry('bandsintown', {
    artist, dateText: body, venue, city,
    url: findUrl(body, /bandsintown\.com/i),
    urlIdRe: /\/e\/([A-Za-z0-9_-]+)/,
    body,
  });
}

function parseTicketEmail(mail) {
  const from = String((mail && mail.from) || '').toLowerCase();
  const subject = String((mail && mail.subject) || '');
  const body = htmlToText((mail && mail.body) || '');
  const hay = from + ' ' + subject.toLowerCase();
  if (/ticketmaster/.test(hay)) return parseTicketmaster(subject, body);
  if (/(^|[^a-z])axs([^a-z]|$)/.test(hay)) return parseAxs(subject, body);
  if (/seatgeek/.test(hay)) return parseSeatgeek(subject, body);
  if (/dice\.fm|dice presents/.test(hay)) return parseDice(subject, body);
  if (/eventbrite/.test(hay)) return parseEventbrite(subject, body);
  if (/bandsintown/.test(hay)) return parseBandsintown(subject, body);
  // Fallbacks by body link domain, for senders whose address hides the brand.
  if (/ticketmaster\.(com|co\.uk)/i.test(body)) return parseTicketmaster(subject, body);
  if (/axs\.com\//i.test(body)) return parseAxs(subject, body);
  if (/seatgeek\.com\//i.test(body)) return parseSeatgeek(subject, body);
  if (/dice\.fm\//i.test(body)) return parseDice(subject, body);
  if (/eventbrite\./i.test(body)) return parseEventbrite(subject, body);
  if (/bandsintown\.com\//i.test(body)) return parseBandsintown(subject, body);
  return null;
}

function entryKey(e) {
  return e.source + '|' + (e.orderRef || e.id || '');
}

function mergeEntries(existing, incoming) {
  const byKey = new Map();
  for (const e of existing || []) byKey.set(entryKey(e), e);
  let changed = false;
  for (const e of incoming || []) {
    const key = entryKey(e);
    const old = byKey.get(key);
    if (!old) { byKey.set(key, e); changed = true; continue; }
    const merged = Object.assign({}, old);
    for (const k of Object.keys(e)) if (e[k] !== '' && e[k] !== undefined) merged[k] = e[k];
    if (JSON.stringify(merged) !== JSON.stringify(old)) changed = true;
    byKey.set(key, merged);
  }
  return { entries: Array.from(byKey.values()), changed };
}

// ---------- node export (inert under Apps Script) ----------

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    parseTicketEmail, parseDateText, findTimeNear, findDoors, htmlToText,
    entryKey, mergeEntries, hashId, cleanArtist,
  };
}

// ---------- Apps Script sync (runs only in Google) ----------

function syncTickets() {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('GITHUB_TOKEN');
  const repo = props.getProperty('GITHUB_REPO');
  if (!token || !repo) throw new Error('Set GITHUB_TOKEN and GITHUB_REPO in Script Properties.');

  const lastSeen = Number(props.getProperty('LAST_MESSAGE_TIME') || 0);
  const threads = GmailApp.search(TICKET_QUERY, 0, 50);
  let newest = lastSeen;
  const parsed = [];
  for (const thread of threads) {
    for (const msg of thread.getMessages()) {
      const t = msg.getDate().getTime();
      if (t > newest) newest = t;
      if (t <= lastSeen) continue;
      try {
        const e = parseTicketEmail({ from: msg.getFrom(), subject: msg.getSubject(), body: msg.getBody() });
        if (e) parsed.push(e);
      } catch (err) {
        console.log('Skipped one message: ' + err.message);
      }
    }
  }
  if (!parsed.length) {
    console.log('No new ticket emails with shows.');
    if (newest > lastSeen) props.setProperty('LAST_MESSAGE_TIME', String(newest));
    return;
  }

  const current = fetchEmailShows_(repo, token);
  const merged = mergeEntries(current.shows, parsed);
  merged.entries.sort((a, b) => (a.date || '').localeCompare(b.date || '') || String(a.artist).localeCompare(String(b.artist)));
  if (merged.changed) {
    const text = JSON.stringify(merged.entries, null, 2) + '\n';
    putTextFile_(repo, token, EMAIL_SHOWS_PATH, text,
      `Update ticket-email shows (${parsed.length} from email)`, current.sha);
    console.log(`Updated ${EMAIL_SHOWS_PATH}: ${merged.entries.length} shows (${parsed.length} parsed this run)`);
  } else {
    console.log('Ticket emails parsed but no new shows.');
  }
  if (newest > lastSeen) props.setProperty('LAST_MESSAGE_TIME', String(newest));
}

function installTrigger() {
  // Only replace this script's own trigger, so a second sync script in the
  // same project keeps its hourly trigger.
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'syncTickets')
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('syncTickets').timeBased().everyHours(1).create();
}

function api_(repo, token, path, method, payload) {
  const res = UrlFetchApp.fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
    method, muteHttpExceptions: true, contentType: 'application/json',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
    payload: payload ? JSON.stringify(payload) : undefined,
  });
  return { code: res.getResponseCode(), body: res.getContentText() ? JSON.parse(res.getContentText()) : {} };
}

function fetchEmailShows_(repo, token) {
  const r = api_(repo, token, `${EMAIL_SHOWS_PATH}?ref=${BRANCH}`, 'get');
  if (r.code === 404) return { shows: [], sha: null };
  if (r.code !== 200) throw new Error(`GitHub ${r.code} reading ${EMAIL_SHOWS_PATH}: ${JSON.stringify(r.body)}`);
  const text = Utilities.newBlob(Utilities.base64Decode(String(r.body.content || '').replace(/\s/g, ''))).getDataAsString('UTF-8');
  const shows = JSON.parse(text);
  if (!Array.isArray(shows)) throw new Error(`${EMAIL_SHOWS_PATH} is not a JSON array; refusing to overwrite it.`);
  return { shows, sha: r.body.sha };
}

function putTextFile_(repo, token, path, text, message, sha) {
  const r = api_(repo, token, path, 'put', {
    message, branch: BRANCH, content: Utilities.base64Encode(text), ...(sha ? { sha } : {}),
  });
  if (r.code >= 300) throw new Error(`GitHub ${r.code}: ${JSON.stringify(r.body)}`);
}
