#!/usr/bin/env node
/**
 * CompanyHunter — Per-kecamatan Google Maps scraper -> Web Enrich -> Notion -> Gmail Drafts / Web Form.
 * Priority: Email > Outlook > LinkedIn > Web Form (otherwise auto-Skipped).
 *
 * Commands:
 *   node hunt.mjs scrape --region "Kabupaten Kendal" [--kecamatan "Kaliwungu"] [--category all] [--depth 2]
 *   node hunt.mjs enrich [--limit 20] [--force]
 *   node hunt.mjs notion
 *   node hunt.mjs draft [--limit 10] [--cv "<path-to-pdf>"]
 *   node hunt.mjs form [--limit 5]
 *   node hunt.mjs --test
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(ROOT, 'data');
const BIN_PATH = join(ROOT, 'bin', 'google-maps-scraper.exe');
const SPIDER_BIN = join(ROOT, 'bin', 'spider.exe');
const KECAMATAN_PATH = join(ROOT, 'kecamatan.json');
const COMPANIES_JSON = join(DATA_DIR, 'companies.json');
const COMPANIES_CSV = join(DATA_DIR, 'companies.csv');
const DEFAULT_CV = resolve(ROOT, '..', 'output', 'cv.pdf');
const PLAYWRIGHT_MOD = pathToFileURL(resolve(ROOT, '..', 'node_modules', 'playwright', 'index.mjs')).href;
const NOTION_VERSION = '2022-06-28';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function getCandidate(env = loadEnv()) {
  const cv = env.CANDIDATE_CV ? resolve(ROOT, '..', env.CANDIDATE_CV) : DEFAULT_CV;
  return {
    name: env.CANDIDATE_NAME || 'Candidate Name',
    email: env.CANDIDATE_EMAIL || 'candidate@example.com',
    phone: env.CANDIDATE_PHONE || '',
    linkedin: env.CANDIDATE_LINKEDIN || 'https://www.linkedin.com',
    cv,
  };
}

// ── Env loader (local .env, fallback to career-ops/.env) ─────────────────────
function loadEnv() {
  const candidates = [
    join(ROOT, '.env'),
    resolve(ROOT, '..', '.env'),
  ];
  const env = { ...process.env };
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    for (const raw of readFileSync(file, 'utf-8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (!env[k]) env[k] = v;
    }
  }
  return env;
}

function argVal(args, flag, fallback = null) {
  const i = args.indexOf(flag);
  if (i !== -1 && i + 1 < args.length) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : fallback;
}

// ── Query builder ────────────────────────────────────────────────────────────
export function buildQueries(config, { region, kecamatan, category = 'all' }) {
  const regionNames = region === 'all' ? Object.keys(config.regions) : [region];
  const catKeys = category === 'all'
    ? Object.keys(config.categories)
    : category.split(',').map((s) => s.trim()).filter(Boolean);

  const queries = [];
  for (const reg of regionNames) {
    const list = config.regions[reg];
    if (!list) throw new Error(`Region "${reg}" not found in kecamatan.json. Available: ${Object.keys(config.regions).join(', ')}`);
    const targets = kecamatan
      ? kecamatan.split(',').map((s) => s.trim()).filter(Boolean)
      : list;
    for (const kec of targets) {
      for (const ck of catKeys) {
        const kw = config.categories[ck] || ck;
        queries.push({
          region: reg,
          kecamatan: kec,
          categoryKey: ck,
          query: `${kw} Kecamatan ${kec} ${reg}`,
        });
      }
    }
  }
  return queries;
}

// ── Email, priority & dedup helpers ──────────────────────────────────────────
const EMAIL_PRIORITY = ['hrd', 'hr', 'recruit', 'recruitment', 'career', 'karir', 'talent', 'finance', 'admin', 'info', 'contact', 'office'];
const JUNK_EMAIL_RE = /(noreply|no-reply|example\.com|sentry|wixpress|wordpress|domain\.com|email\.com|@2x\.|@3x\.|\.(png|jpg|jpeg|svg|webp|css|js)$)/i;
const OUTLOOK_DOMAIN_RE = /@(outlook|hotmail|live|msn)\./i;

export function rankEmails(emails) {
  const clean = (Array.isArray(emails) ? emails : [emails])
    .flatMap((e) => String(e || '').split(/[\s,;]+/))
    .map((e) => e.replace(/^mailto:/i, '').split('?')[0].trim().toLowerCase())
    .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && !JUNK_EMAIL_RE.test(e));
  const uniq = [...new Set(clean)];
  uniq.sort((a, b) => {
    const la = a.split('@')[0];
    const lb = b.split('@')[0];
    const pa = EMAIL_PRIORITY.findIndex((p) => la.includes(p));
    const pb = EMAIL_PRIORITY.findIndex((p) => lb.includes(p));
    return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb);
  });
  return uniq;
}

export function pickBestEmail(emails) {
  return rankEmails(emails)[0] || '';
}

// Priority: Email > Outlook > LinkedIn > Web Form > Skip
export function chooseContactChannel(c) {
  if (c.email) {
    return OUTLOOK_DOMAIN_RE.test(c.email) ? 'Outlook' : 'Email';
  }
  if (c.linkedin) return 'LinkedIn';
  if (c.contactForm) return 'Web Form';
  return 'Skip';
}

export function companyKey(c) {
  if (c.cid) return `cid:${c.cid}`;
  const name = String(c.company || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const addr = String(c.address || '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 30);
  return `${name}|${addr}`;
}

export function mergeCompanies(existing, incoming) {
  const map = new Map();
  for (const c of existing) map.set(companyKey(c), c);
  let added = 0;
  for (const c of incoming) {
    const k = companyKey(c);
    if (!c.company) continue;
    const prev = map.get(k);
    if (!prev) {
      map.set(k, { status: 'New', linkedin: '', contactForm: '', contactChannel: '', ...c });
      added++;
    } else {
      if (!prev.email && c.email) prev.email = c.email;
      if (!prev.website && c.website) prev.website = c.website;
    }
  }
  return { companies: [...map.values()], added };
}

function parseGosomOutput(text) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try { return JSON.parse(trimmed); } catch { /* fall through */ }
  }
  const items = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s === '[' || s === ']') continue;
    try { items.push(JSON.parse(s.replace(/,$/, ''))); } catch { /* skip */ }
  }
  return items;
}

function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function saveCompanies(companies) {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(COMPANIES_JSON, JSON.stringify(companies, null, 2), 'utf-8');
  const cols = ['company', 'kecamatan', 'region', 'category', 'contactChannel', 'email', 'linkedin', 'contactForm', 'website', 'phone', 'address', 'mapsUrl', 'status'];
  const rows = [cols.join(','), ...companies.map((c) => cols.map((k) => csvEscape(c[k])).join(','))];
  writeFileSync(COMPANIES_CSV, rows.join('\n'), 'utf-8');
}

function loadCompanies() {
  if (!existsSync(COMPANIES_JSON)) return [];
  return JSON.parse(readFileSync(COMPANIES_JSON, 'utf-8'));
}

// ── Command: scrape ──────────────────────────────────────────────────────────
function cmdScrape(args) {
  if (!existsSync(BIN_PATH)) {
    throw new Error(`Binary not found: ${BIN_PATH}. Download gosom/google-maps-scraper first.`);
  }
  const config = JSON.parse(readFileSync(KECAMATAN_PATH, 'utf-8'));
  const region = argVal(args, '--region', 'Kabupaten Kendal');
  const kecamatan = argVal(args, '--kecamatan', null);
  const category = argVal(args, '--category', 'all');
  const depth = Number(argVal(args, '--depth', '2'));
  const concurrency = Number(argVal(args, '--concurrency', '2'));
  const maxSeconds = argVal(args, '--inactivity', '90s');

  const queries = buildQueries(config, { region, kecamatan, category });
  mkdirSync(DATA_DIR, { recursive: true });
  const inputFile = join(DATA_DIR, 'queries.txt');
  const rawFile = join(DATA_DIR, 'raw.json');
  writeFileSync(inputFile, queries.map((q) => q.query).join('\n') + '\n', 'utf-8');
  if (existsSync(rawFile)) writeFileSync(rawFile, '', 'utf-8');

  console.log(`Running gosom scraper: ${queries.length} query(ies) [region=${region}, depth=${depth}, c=${concurrency}]...`);
  const res = spawnSync(
    BIN_PATH,
    [
      '-input', inputFile,
      '-results', rawFile,
      '-json',
      '-email',
      '-lang', 'id',
      '-depth', String(depth),
      '-c', String(concurrency),
      '-exit-on-inactivity', maxSeconds,
    ],
    { stdio: 'inherit', cwd: ROOT },
  );
  if (res.status !== 0 && !existsSync(rawFile)) {
    throw new Error(`google-maps-scraper exited with code ${res.status}`);
  }

  const rawItems = parseGosomOutput(readFileSync(rawFile, 'utf-8'));
  const queryLookup = new Map(queries.map((q) => [q.query.toLowerCase(), q]));
  const normalized = rawItems.map((it) => {
    const qMeta = queryLookup.get(String(it.input_id || it.query || '').toLowerCase()) || queries[0];
    const addr = String(it.address || it.complete_address?.street || '').trim();
    const detectedKec = queries.find((q) => addr.toLowerCase().includes(q.kecamatan.toLowerCase()))?.kecamatan || qMeta.kecamatan;
    return {
      cid: String(it.cid || it.place_id || ''),
      company: String(it.title || '').trim(),
      kecamatan: detectedKec,
      region: qMeta.region,
      category: String(it.category || (Array.isArray(it.categories) ? it.categories[0] : '') || '').trim(),
      email: pickBestEmail(it.emails || it.email || []),
      linkedin: '',
      contactForm: '',
      contactChannel: '',
      website: String(it.web_site || it.website || '').trim(),
      phone: String(it.phone || '').trim(),
      address: addr,
      mapsUrl: String(it.link || '').trim(),
      status: 'New',
    };
  });

  const existing = loadCompanies();
  const { companies, added } = mergeCompanies(existing, normalized);
  saveCompanies(companies);
  console.log(`Done: scraped ${rawItems.length} raw -> +${added} new (total ${companies.length}). Run \`node hunt.mjs enrich\` next.`);
}

// ── Command: enrich (Web search + Website email/LinkedIn/Contact Form scan) ──
const DIRECTORY_HOST_RE = /(duckduckgo|google\.|facebook\.|instagram\.|tiktok\.|youtube\.|twitter\.|x\.com|wikipedia\.|linkedin\.|glints\.|jobstreet\.|indeed\.|kalibrr\.|dealls\.|tokopedia\.|shopee\.|bukalapak\.|blibli\.|dnb\.com|yellowpages|indonetwork|kemenperin|mapcarta|foursquare|cybo\.|id\.kompass|kompass\.|zoominfo|rocketreach|signalhire|bloomberg\.|reuters\.|crunchbase|opencorporates|datanyze|emis\.com|scribd\.|slideshare\.|blogspot\.|wordpress\.com)/i;

async function fetchText(url, timeoutMs = 9000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*' },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, url: res.url, html: '' };
    const ct = res.headers.get('content-type') || '';
    if (!/html|text|xml/i.test(ct)) return { ok: false, url: res.url, html: '' };
    return { ok: true, url: res.url, html: await res.text() };
  } catch {
    return { ok: false, url, html: '' };
  } finally {
    clearTimeout(timer);
  }
}

// shortcut: DuckDuckGo HTML search has light rate limits without an API key; upgrade to a Search API if batching 200+ companies at once.
async function searchWebUrls(query) {
  await new Promise((r) => setTimeout(r, 900));
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const { ok, html } = await fetchText(url, 10000);
  if (!ok || !html) return [];
  const urls = [];
  const uddgRe = /uddg=([^&"']+)/gi;
  let m;
  while ((m = uddgRe.exec(html)) !== null) {
    try {
      const decoded = decodeURIComponent(m[1]);
      if (/^https?:\/\//i.test(decoded)) urls.push(decoded);
    } catch { /* ignore */ }
  }
  if (!urls.length) {
    const hrefRe = /class="result__a"[^>]+href="(https?:\/\/[^"]+)"/gi;
    while ((m = hrefRe.exec(html)) !== null) urls.push(m[1]);
  }
  return [...new Set(urls)];
}

export function extractContactSignals(html, pageUrl) {
  const emails = [];
  const mailtoRe = /mailto:([^"'?#\s<>]+)/gi;
  let m;
  while ((m = mailtoRe.exec(html)) !== null) emails.push(m[1]);
  const rawEmailRe = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  while ((m = rawEmailRe.exec(html)) !== null) emails.push(m[0]);

  const liMatch = html.match(/https?:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/company\/[a-zA-Z0-9_%-]+/i);
  const linkedin = liMatch ? liMatch[0].replace(/\/+$/, '') : '';

  // Detect a real contact/inquiry form (exclude pure search/login/newsletter forms)
  let hasContactForm = false;
  const formRe = /<form\b[\s\S]*?<\/form>/gi;
  while ((m = formRe.exec(html)) !== null) {
    const block = m[0];
    const hasEmailOrMsg = /(<textarea\b|type=["']email["']|name=["'][^"']*(email|message|pesan|inquiry|subject|nama|name)[^"']*["'])/i.test(block);
    const isLoginOrSearch = /(type=["']password["']|role=["']search["']|wp-login)/i.test(block);
    if (hasEmailOrMsg && !isLoginOrSearch) {
      hasContactForm = true;
      break;
    }
  }

  // Discover internal contact/career subpages
  const subpages = [];
  const linkRe = /href=["']([^"'#]+)["']/gi;
  while ((m = linkRe.exec(html)) !== null) {
    const href = m[1].trim();
    if (!/(contact|hubungi|kontak|career|karir|about|tentang)/i.test(href)) continue;
    if (/^(mailto:|tel:|javascript:)/i.test(href)) continue;
    try {
      const abs = new URL(href, pageUrl).href;
      if (new URL(abs).hostname === new URL(pageUrl).hostname) subpages.push(abs);
    } catch { /* ignore */ }
  }

  const ranked = rankEmails(emails);
  return {
    email: ranked[0] || '',
    emails: ranked,
    linkedin,
    hasContactForm,
    subpages: [...new Set(subpages)].slice(0, 3),
  };
}

function crawlWithSpider(websiteUrl, limit = 6) {
  if (!existsSync(SPIDER_BIN)) return [];
  const res = spawnSync(
    SPIDER_BIN,
    ['-u', websiteUrl, '--limit', String(limit), 'scrape', '--output-html'],
    { encoding: 'utf-8', maxBuffer: 20 * 1024 * 1024, timeout: 25000 },
  );
  if (res.status !== 0 || !res.stdout) return [];
  const pages = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    try {
      const obj = JSON.parse(s);
      if (obj.url && obj.content) pages.push({ url: obj.url, html: obj.content });
    } catch { /* skip non-JSON log lines */ }
  }
  return pages;
}

async function scanWebsite(websiteUrl) {
  const allEmails = [];
  let linkedin = '';
  let contactForm = '';

  // Primary: fast Rust spider.exe crawler (zero disk cache)
  const spiderPages = crawlWithSpider(websiteUrl, 6);
  if (spiderPages.length > 0) {
    for (const p of spiderPages) {
      const s = extractContactSignals(p.html, p.url);
      allEmails.push(...s.emails);
      if (!linkedin && s.linkedin) linkedin = s.linkedin;
      if (!contactForm && s.hasContactForm) contactForm = p.url;
    }
    const emails = rankEmails(allEmails);
    if (emails.length || linkedin || contactForm) {
      return { email: emails[0] || '', emails, linkedin, contactForm };
    }
  }

  // Fallback: direct concurrent fetch
  const home = await fetchText(websiteUrl);
  if (!home.ok) return { email: '', emails: [], linkedin, contactForm };

  const sig = extractContactSignals(home.html, home.url);
  allEmails.push(...sig.emails);
  if (sig.linkedin) linkedin = sig.linkedin;
  if (sig.hasContactForm) contactForm = home.url;

  const baseOrigin = new URL(home.url).origin;
  const candidates = [...new Set([
    ...sig.subpages,
    `${baseOrigin}/career`,
    `${baseOrigin}/karir`,
    `${baseOrigin}/jobs`,
    `${baseOrigin}/contact`,
    `${baseOrigin}/contact-us`,
    `${baseOrigin}/hubungi-kami`,
  ])].slice(0, 6);

  // Crawl subpages concurrently in memory (zero disk cache)
  const subResults = await Promise.all(candidates.map((sub) => fetchText(sub, 7000)));
  for (const r of subResults) {
    if (!r.ok) continue;
    const s = extractContactSignals(r.html, r.url);
    allEmails.push(...s.emails);
    if (!linkedin && s.linkedin) linkedin = s.linkedin;
    if (!contactForm && s.hasContactForm) contactForm = r.url;
  }

  const emails = rankEmails(allEmails);
  return { email: emails[0] || '', emails, linkedin, contactForm };
}

async function cmdEnrich(args) {
  const companies = loadCompanies();
  if (!companies.length) {
    console.log('No companies in data/companies.json. Run scrape first.');
    return;
  }
  const force = args.includes('--force');
  const limit = Number(argVal(args, '--limit', '50'));
  const targets = companies
    .filter((c) => force || (!c.enriched && c.status !== 'Drafted' && c.status !== 'Sent'))
    .slice(0, limit);

  console.log(`Enriching ${targets.length} company(ies) [priority: Email > Outlook > LinkedIn > Web Form > Skip]...`);
  for (const c of targets) {
    const cleanName = c.company.replace(/^PT\.?\s*/i, 'PT ').replace(/\s+/g, ' ').trim();

    // 1. If no website from Google Maps, search web for official website + LinkedIn
    if (!c.website) {
      const urls = await searchWebUrls(`"${cleanName}" ${c.region}`);
      for (const u of urls) {
        if (!c.linkedin && /linkedin\.com\/company\//i.test(u)) {
          c.linkedin = u.split('?')[0].replace(/\/+$/, '');
        } else if (!c.website && !DIRECTORY_HOST_RE.test(new URL(u).hostname)) {
          c.website = u;
        }
      }
    }

    // 2. Scan website for all Emails, LinkedIn, and Contact Form
    if (c.website) {
      const web = await scanWebsite(c.website);
      const merged = rankEmails([...(c.emails || []), ...(c.email ? [c.email] : []), ...(web.emails || [])]);
      if (merged.length) {
        c.emails = merged;
        c.email = merged[0];
      }
      if (!c.linkedin && web.linkedin) c.linkedin = web.linkedin;
      if (!c.contactForm && web.contactForm) c.contactForm = web.contactForm;
    }

    // 3. If still no Email and no LinkedIn, search LinkedIn directly
    if (!c.email && !c.linkedin) {
      const liUrls = await searchWebUrls(`"${cleanName}" site:linkedin.com/company`);
      const li = liUrls.find((u) => /linkedin\.com\/company\//i.test(u));
      if (li) c.linkedin = li.split('?')[0].replace(/\/+$/, '');
    }

    c.contactChannel = chooseContactChannel(c);
    if (c.contactChannel === 'Skip' && c.status === 'New') {
      c.status = 'Skipped';
    } else if (c.contactChannel !== 'Skip' && c.status === 'Skipped') {
      c.status = 'New';
    }
    c.enriched = true;
    console.log(`  [${c.contactChannel.padEnd(8)}] ${c.company} | email=${c.email || '-'} | li=${c.linkedin || '-'} | form=${c.contactForm || '-'}`);
  }

  saveCompanies(companies);
  const summary = companies.reduce((acc, c) => {
    const ch = c.contactChannel || chooseContactChannel(c);
    acc[ch] = (acc[ch] || 0) + 1;
    return acc;
  }, {});
  console.log('Enrich summary:', JSON.stringify(summary));
}

// ── Command: notion (upsert + schema auto-migration) ─────────────────────────
async function notionApi(token, path, method = 'GET', body = null) {
  await new Promise((r) => setTimeout(r, 360));
  const res = await fetch(`https://api.notion.com/v1/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Notion-Version': NOTION_VERSION,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Notion ${method} ${path} -> ${res.status}: ${data.message || JSON.stringify(data)}`);
  return data;
}

const DB_PROPERTIES = {
  Company: { title: {} },
  Kecamatan: { rich_text: {} },
  'Kota/Kabupaten': { select: {} },
  Kategori: { rich_text: {} },
  'Contact Channel': {
    select: {
      options: [
        { name: 'Email', color: 'green' },
        { name: 'Outlook', color: 'blue' },
        { name: 'LinkedIn', color: 'purple' },
        { name: 'Web Form', color: 'orange' },
        { name: 'Skip', color: 'gray' },
      ],
    },
  },
  Email: { email: {} },
  LinkedIn: { url: {} },
  'Contact Form': { url: {} },
  Website: { url: {} },
  Phone: { phone_number: {} },
  Address: { rich_text: {} },
  'Maps URL': { url: {} },
  Status: {
    select: {
      options: [
        { name: 'New', color: 'default' },
        { name: 'Drafted', color: 'yellow' },
        { name: 'Sent', color: 'blue' },
        { name: 'Replied', color: 'green' },
        { name: 'Skipped', color: 'gray' },
      ],
    },
  },
};

async function ensureCompaniesDb(token, parentPageId) {
  const children = await notionApi(token, `blocks/${parentPageId}/children?page_size=100`);
  const existing = (children.results || []).find(
    (b) => b.type === 'child_database' && b.child_database?.title === 'Companies',
  );
  if (existing) {
    // Ensure new columns exist on existing DB
    const db = await notionApi(token, `databases/${existing.id}`, 'GET');
    const missing = {};
    for (const [k, def] of Object.entries(DB_PROPERTIES)) {
      if (k !== 'Company' && !db.properties?.[k]) missing[k] = def;
    }
    if (Object.keys(missing).length > 0) {
      await notionApi(token, `databases/${existing.id}`, 'PATCH', { properties: missing });
    }
    return existing.id;
  }

  console.log('Creating "Companies" database under Career Ops page in Notion...');
  const created = await notionApi(token, 'databases', 'POST', {
    parent: { type: 'page_id', page_id: parentPageId },
    title: [{ type: 'text', text: { content: 'Companies' } }],
    properties: DB_PROPERTIES,
  });
  return created.id;
}

function buildNotionProps(c) {
  const channel = c.contactChannel || chooseContactChannel(c);
  const props = {
    Company: { title: [{ text: { content: c.company.slice(0, 200) } }] },
    Kecamatan: { rich_text: [{ text: { content: (c.kecamatan || '').slice(0, 200) } }] },
    Kategori: { rich_text: [{ text: { content: (c.category || '').slice(0, 200) } }] },
    'Contact Channel': { select: { name: channel } },
    Address: { rich_text: [{ text: { content: (c.address || '').slice(0, 1000) } }] },
    Status: { select: { name: c.status || (channel === 'Skip' ? 'Skipped' : 'New') } },
  };
  if (c.region) props['Kota/Kabupaten'] = { select: { name: c.region } };
  if (c.email) props.Email = { email: c.email };
  if (c.linkedin && /^https?:\/\//i.test(c.linkedin)) props.LinkedIn = { url: c.linkedin };
  if (c.contactForm && /^https?:\/\//i.test(c.contactForm)) props['Contact Form'] = { url: c.contactForm };
  if (c.website && /^https?:\/\//i.test(c.website)) props.Website = { url: c.website };
  if (c.phone) props.Phone = { phone_number: c.phone };
  if (c.mapsUrl && /^https?:\/\//i.test(c.mapsUrl)) props['Maps URL'] = { url: c.mapsUrl };
  return props;
}

async function cmdNotion(args = []) {
  const curatedOnly = args.includes('--curated');
  const env = loadEnv();
  const token = env.NOTION_ACCESS_TOKEN;
  const parent = env.NOTION_PARENT_PAGE_ID;
  if (!token || !parent) throw new Error('Missing NOTION_ACCESS_TOKEN or NOTION_PARENT_PAGE_ID in .env');

  const allCompanies = loadCompanies();
  const companies = curatedOnly ? allCompanies.filter((c) => c.curatedTarget) : allCompanies;
  if (!companies.length) {
    console.log('No companies in data/companies.json yet. Run `node hunt.mjs scrape ...` first.');
    return;
  }

  const dbId = await ensureCompaniesDb(token, parent);
  const existingPages = new Map();
  let cursor;
  do {
    const q = await notionApi(token, `databases/${dbId}/query`, 'POST', {
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    for (const p of q.results || []) {
      const title = (p.properties?.Company?.title || []).map((t) => t.plain_text).join('').trim().toLowerCase();
      if (title) existingPages.set(title, p.id);
    }
    cursor = q.has_more ? q.next_cursor : null;
  } while (cursor);

  let createdCount = 0;
  let updatedCount = 0;
  for (const c of companies) {
    if (!c.company) continue;
    const key = c.company.toLowerCase();
    const props = buildNotionProps(c);
    if (existingPages.has(key)) {
      await notionApi(token, `pages/${existingPages.get(key)}`, 'PATCH', { properties: props });
      updatedCount++;
    } else {
      const created = await notionApi(token, 'pages', 'POST', { parent: { database_id: dbId }, properties: props });
      existingPages.set(key, created.id);
      createdCount++;
    }
  }
  console.log(`Notion sync complete: +${createdCount} created, ${updatedCount} updated in "Companies" DB.`);
}

// ── Command: draft (Gmail Drafts with CV + Cover Letter PDF attachments) ────
export function buildRawMime({ from, to, subject, bodyText, attachmentPath, attachments = [] }) {
  const boundary = `----CompanyHunter_${Date.now()}`;
  const lines = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: =?UTF-8?B?${Buffer.from(subject, 'utf-8').toString('base64')}?=`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(bodyText, 'utf-8').toString('base64'),
  ];
  const files = [...attachments, ...(attachmentPath ? [attachmentPath] : [])].filter(Boolean);
  for (const filePath of [...new Set(files)]) {
    if (!existsSync(filePath)) continue;
    const fileBytes = readFileSync(filePath).toString('base64');
    const fname = basename(filePath);
    lines.push(
      `--${boundary}`,
      `Content-Type: application/pdf; name="${fname}"`,
      `Content-Disposition: attachment; filename="${fname}"`,
      'Content-Transfer-Encoding: base64',
      '',
      fileBytes,
    );
  }
  lines.push(`--${boundary}--`);
  return Buffer.from(lines.join('\r\n'), 'utf-8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function sanitizeOutreachText(text) {
  return String(text || '')
    .replace(/!/g, '')
    .replace(/\s*[—–-]\s*/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

// Preserves hyphens inside real URLs/emails while stripping all hyphens/dashes from prose.
export function sanitizeCoverLetterText(text) {
  const tokens = [];
  const masked = String(text || '').replace(/(https?:\/\/\S+|[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,})/g, (m) => {
    tokens.push(m);
    return `__TOKEN_${tokens.length - 1}__`;
  });
  const cleaned = masked
    .replace(/!/g, '')
    .replace(/\s*[—–-]\s*/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  return cleaned.replace(/__TOKEN_(\d+)__/g, (_, i) => tokens[Number(i)]);
}

export function renderCoverLetterHtml({ dateText, recipientLines = [], greeting, paragraphs = [], closing = 'Hormat saya,', senderName, senderEmail, senderPhone, senderLinkedin }) {
  const cand = getCandidate();
  const name = senderName || cand.name;
  const email = senderEmail || cand.email;
  const phone = senderPhone || cand.phone;
  const linkedin = senderLinkedin || cand.linkedin;
  const esc = (s) => sanitizeCoverLetterText(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const recHtml = recipientLines.map((l) => `<div>${esc(l)}</div>`).join('');
  const paraHtml = paragraphs.slice(0, 3).map((p) => `<p>${esc(p)}</p>`).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
@page { size: A4; margin: 22mm 24mm; }
* { font-family: "Times New Roman", Times, serif; font-size: 12pt; color: #000000; font-weight: normal; line-height: 1.4; }
body { margin: 0; padding: 0; background: #ffffff; }
.header { margin-bottom: 14pt; }
.date { margin-bottom: 12pt; }
.recipient { margin-bottom: 12pt; }
p { margin: 0 0 11pt 0; text-align: left; }
.closing { margin-top: 16pt; }
.sig { margin-top: 28pt; }
</style></head><body>
<div class="header">
  <div>${esc(name)}</div>
  <div>${phone ? `${esc(email)} | ${esc(phone)}` : esc(email)}</div>
  <div>${esc(linkedin)}</div>
</div>
<div class="date">${esc(dateText)}</div>
<div class="recipient">${recHtml}</div>
<p>${esc(greeting)}</p>
${paraHtml}
<div class="closing">${esc(closing)}</div>
<div class="sig">${esc(name)}</div>
</body></html>`;
}

export async function generateCoverLetterPdf(spec, outPath) {
  const { chromium } = await import(PLAYWRIGHT_MOD);
  const browserCandidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA || '', 'ms-playwright', 'chromium-1248', 'chrome-win64', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  const exe = browserCandidates.find((p) => p && existsSync(p));
  const browser = await chromium.launch(exe ? { headless: true, executablePath: exe } : { headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(renderCoverLetterHtml(spec), { waitUntil: 'load' });
    mkdirSync(dirname(outPath), { recursive: true });
    await page.pdf({ path: outPath, format: 'A4', printBackground: true, preferCSSPageSize: true });
  } finally {
    await browser.close();
  }
  return outPath;
}

function coldMessageText(company, customHook = '', customBody = '') {
  if (customBody) return sanitizeOutreachText(customBody);
  const cand = getCandidate();
  const sentence2 = customHook
    ? sanitizeOutreachText(customHook).replace(/\.+$/, '') + '.'
    : `Melihat skala operasional ${company} yang terus bertumbuh, saya tertarik berkontribusi di sisi keuangan dan administrasi.`;
  return sanitizeOutreachText([
    `Halo Tim Finance ${company}, saya ${cand.name}, mahasiswa Manajemen Keuangan.`,
    sentence2,
    'Saya dapat membantu tim menjaga alur budgeting, cash flow tracking, serta rekonsiliasi transaksi harian agar operasional tetap rapi saat scale up.',
    `Portofolio dan pengalaman pengelolaan anggaran serta laporan operasional saya dapat dilihat di ${cand.linkedin}.`,
    'Jika dukungan ini relevan, mari kita diskusikan singkat posisi magang yang paling sesuai untuk tim Anda.',
  ].join(' '));
}

function coldSubjectText(customSubject = '') {
  let s = sanitizeOutreachText(customSubject || 'Finance Internship');
  if (!/internship/i.test(s)) s = `${s} Internship`.trim();
  return s.length > 30 ? s.slice(0, 30).trim() : s;
}

async function runGmailOutreach(args, { send = false } = {}) {
  const env = loadEnv();
  const { GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN } = env;
  if (!GMAIL_CLIENT_ID || !GMAIL_CLIENT_SECRET || !GMAIL_REFRESH_TOKEN) {
    throw new Error('Missing Gmail OAuth env vars in .env');
  }
  const cand = getCandidate(env);
  const limit = Number(argVal(args, '--limit', '10'));
  const cvPath = argVal(args, '--cv', cand.cv);
  const companies = loadCompanies();
  const allowedStatuses = send ? new Set(['New', 'Drafted']) : new Set(['New']);
  const targets = companies
    .filter((c) => c.email && allowedStatuses.has(c.status))
    .slice(0, limit);
  if (!targets.length) {
    console.log(`No matching companies with an email address found to ${send ? 'send' : 'draft'}.`);
    return;
  }

  const tokRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: GMAIL_CLIENT_ID,
      client_secret: GMAIL_CLIENT_SECRET,
      refresh_token: GMAIL_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  });
  const tokData = await tokRes.json();
  if (!tokRes.ok || !tokData.access_token) {
    throw new Error(`Gmail token refresh failed: ${tokRes.status} ${JSON.stringify(tokData)}`);
  }

  const endpoint = send
    ? 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send'
    : 'https://gmail.googleapis.com/gmail/v1/users/me/drafts';

  let count = 0;
  for (let i = 0; i < targets.length; i++) {
    const c = targets[i];
    const recipients = rankEmails([...(c.emails || []), ...(c.email ? [c.email] : [])]);
    const subject = coldSubjectText(c.customSubject);
    const attachments = [cvPath, ...(c.coverLetterPath ? [c.coverLetterPath] : [])];
    let sentForCompany = 0;
    for (let j = 0; j < recipients.length; j++) {
      const to = recipients[j];
      const raw = buildRawMime({
        from: cand.email,
        to,
        subject,
        bodyText: coldMessageText(c.company, c.customHook, c.customBody),
        attachments,
      });
      const payload = send ? { raw } : { message: { raw } };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokData.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        console.warn(`Failed ${send ? 'sending' : 'drafting'} for ${c.company} (${to}): ${res.status} ${await res.text()}`);
        continue;
      }
      sentForCompany++;
      count++;
      if (send && (j < recipients.length - 1 || i < targets.length - 1)) {
        const delayMs = 15000 + Math.floor(Math.random() * 20000);
        console.log(`  Sent to ${c.company} (${to}); waiting ${(delayMs / 1000).toFixed(1)}s before next send...`);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    if (sentForCompany > 0) c.status = send ? 'Sent' : 'Drafted';
  }
  saveCompanies(companies);
  console.log(`${send ? 'Sent' : 'Created'} ${count} Gmail ${send ? 'email(s)' : 'draft(s)'} via ${cand.email}.`);
}

// ── Command: form (auto-fill & submit contact forms for Web Form priority) ───
async function cmdForm(args) {
  const limit = Number(argVal(args, '--limit', '5'));
  const companies = loadCompanies();
  const targets = companies
    .filter((c) => (c.contactChannel || chooseContactChannel(c)) === 'Web Form' && c.contactForm && c.status === 'New')
    .slice(0, limit);
  if (!targets.length) {
    console.log('No "New" companies with Contact Channel = "Web Form" found.');
    return;
  }

  const { chromium } = await import(PLAYWRIGHT_MOD);
  const browserCandidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA || '', 'ms-playwright', 'chromium-1248', 'chrome-win64', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  const exe = browserCandidates.find((p) => p && existsSync(p));
  const browser = await chromium.launch(exe ? { headless: true, executablePath: exe } : { headless: true });

  let sent = 0;
  try {
    for (const c of targets) {
      const page = await browser.newPage({ userAgent: UA });
      try {
        await page.goto(c.contactForm, { waitUntil: 'domcontentloaded', timeout: 20000 });
        const hasCaptcha = await page.evaluate(() =>
          Boolean(document.querySelector('.g-recaptcha, .h-captcha, .cf-turnstile, iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"]')),
        );
        if (hasCaptcha) {
          console.log(`  [CAPTCHA] ${c.company} (${c.contactForm}) — skipped (manual submit required).`);
          continue;
        }

        const fillFirst = async (selectors, value) => {
          for (const sel of selectors) {
            const loc = page.locator(sel).first();
            if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
              await loc.fill(value);
              return true;
            }
          }
          return false;
        };

        const cand = getCandidate();
        await fillFirst(['input[name*="name" i]', 'input[id*="name" i]', 'input[placeholder*="nama" i]', 'input[placeholder*="name" i]'], cand.name);
        await fillFirst(['input[type="email"]', 'input[name*="email" i]', 'input[placeholder*="email" i]'], cand.email);
        if (cand.phone) {
          await fillFirst(['input[type="tel"]', 'input[name*="phone" i]', 'input[name*="tel" i]', 'input[placeholder*="phone" i]', 'input[placeholder*="telepon" i]'], cand.phone.replace(/\s+/g, ''));
        }
        await fillFirst(['input[name*="subject" i]', 'input[placeholder*="subject" i]', 'input[placeholder*="subjek" i]'], coldSubjectText(c.customSubject));
        const filledMsg = await fillFirst(['textarea'], coldMessageText(c.company, c.customHook, c.customBody));

        if (!filledMsg) {
          console.log(`  [NO-TEXTAREA] ${c.company} (${c.contactForm}) — form structure unrecognized, skipped.`);
          continue;
        }

        const submit = page.locator('form button[type="submit"], form input[type="submit"], form button:has-text("Send"), form button:has-text("Submit"), form button:has-text("Kirim")').first();
        if (await submit.count() === 0) {
          console.log(`  [NO-SUBMIT] ${c.company} — submit button not found.`);
          continue;
        }
        await submit.click();
        await page.waitForTimeout(2500);
        c.status = 'Sent';
        sent++;
        console.log(`  [SENT] ${c.company} via ${c.contactForm}`);
      } catch (err) {
        console.warn(`  [ERR] ${c.company}: ${err.message}`);
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
  saveCompanies(companies);
  console.log(`Web form outreach complete: submitted ${sent}/${targets.length}.`);
}

// ── Self-check tests ─────────────────────────────────────────────────────────
function runTests() {
  const cfg = JSON.parse(readFileSync(KECAMATAN_PATH, 'utf-8'));
  const qs = buildQueries(cfg, { region: 'Kabupaten Kendal', kecamatan: 'Kaliwungu', category: 'manufaktur' });
  assert.equal(qs.length, 1);
  assert.ok(qs[0].query.includes('Kecamatan Kaliwungu'));

  assert.equal(pickBestEmail(['noreply@x.com', 'info@ptabc.co.id', 'mailto:HRD@ptabc.co.id?subject=hi']), 'hrd@ptabc.co.id');
  assert.deepEqual(rankEmails(['info@ptabc.co.id', 'hrd@ptabc.co.id']), ['hrd@ptabc.co.id', 'info@ptabc.co.id']);
  assert.equal(pickBestEmail(['logo@2x.png']), '');

  // Priority: Email > Outlook > LinkedIn > Web Form > Skip
  assert.equal(chooseContactChannel({ email: 'hrd@pt.co.id', linkedin: 'https://linkedin.com/company/x', contactForm: 'https://pt.co.id/contact' }), 'Email');
  assert.equal(chooseContactChannel({ email: 'hrd@outlook.com', linkedin: 'https://linkedin.com/company/x' }), 'Outlook');
  assert.equal(chooseContactChannel({ email: '', linkedin: 'https://linkedin.com/company/x', contactForm: 'https://pt.co.id/contact' }), 'LinkedIn');
  assert.equal(chooseContactChannel({ email: '', linkedin: '', contactForm: 'https://pt.co.id/contact' }), 'Web Form');
  assert.equal(chooseContactChannel({ email: '', linkedin: '', contactForm: '' }), 'Skip');

  const sig = extractContactSignals(
    '<a href="mailto:karir@poly.co.id">Mail</a><a href="https://www.linkedin.com/company/polygroup">LI</a><form><input type="email" name="email"><textarea name="message"></textarea></form>',
    'https://poly.co.id/',
  );
  assert.equal(sig.email, 'karir@poly.co.id');
  assert.equal(sig.linkedin, 'https://www.linkedin.com/company/polygroup');
  assert.equal(sig.hasContactForm, true);

  const mime = buildRawMime({ from: 'a@b.com', to: 'c@d.com', subject: 'Test', bodyText: 'Halo' });
  assert.ok(mime.length > 20 && !mime.includes('+') && !mime.includes('/'));

  const msg = coldMessageText('PT Contoh', 'Melihat ekspansi ekspor standar JIS PT Contoh, saya tertarik ikut berkontribusi.');
  assert.ok(!/[!\-–—]/.test(msg), 'Outreach message must not contain ! or -');
  assert.ok(msg.split(/\s+/).length < 100, 'Cold email body must be under 100 words');
  const subj = coldSubjectText('Finance');
  assert.ok(/internship/i.test(subj) && subj.length <= 30, 'Subject line must include Internship and be <= 30 chars');
  const cl = sanitizeCoverLetterText('Kerja sama — berulang-ulang! https://my-site.com/a-b dan hr-team@pt-abc.co.id');
  assert.ok(cl.includes('https://my-site.com/a-b') && cl.includes('hr-team@pt-abc.co.id') && !cl.includes('—') && !cl.includes('!'));
  console.log('✓ All CompanyHunter self-checks passed.');
}

function cmdClean() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const dirs = [
    join(ROOT, '.firecrawl'),
    resolve(ROOT, '..', '.firecrawl'),
    join(DATA_DIR, 'raw'),
    ...(home ? [join(home, '.cargo', 'registry', 'cache'), join(home, '.cargo', 'registry', 'src'), join(home, '.cargo', 'git')] : []),
  ];
  let removed = 0;
  for (const d of dirs) {
    if (existsSync(d)) {
      rmSync(d, { recursive: true, force: true });
      console.log(`Cleaned: ${d}`);
      removed++;
    }
  }
  console.log(removed ? `Cache cleanup done (${removed} folder removed).` : 'Already clean (no leftover crawl or Cargo caches).');
}

// ── CLI entry ────────────────────────────────────────────────────────────────
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === '--test') runTests();
else if (cmd === 'scrape') cmdScrape(rest);
else if (cmd === 'enrich') await cmdEnrich(rest);
else if (cmd === 'notion') await cmdNotion(rest);
else if (cmd === 'draft') await runGmailOutreach(rest, { send: false });
else if (cmd === 'send') await runGmailOutreach(rest, { send: true });
else if (cmd === 'form') await cmdForm(rest);
else if (cmd === 'clean') cmdClean();
else {
  console.log(`CompanyHunter CLI (Priority: Email > Outlook > LinkedIn > Web Form > Skip):
  node hunt.mjs scrape --region "Kabupaten Kendal" [--kecamatan "Kaliwungu"] [--category all] [--depth 2]
  node hunt.mjs enrich [--limit 20] [--force]
  node hunt.mjs notion
  node hunt.mjs draft [--limit 10]
  node hunt.mjs send [--limit 10]
  node hunt.mjs form [--limit 5]
  node hunt.mjs clean
  node hunt.mjs --test`);
}
