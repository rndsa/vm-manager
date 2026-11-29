const http = require('http');
const https = require('https');
const crypto = require('crypto');
const freeVpsDb = require('./freeVpsDb');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PROVIDERS = {
  hax: {
    id: 'hax',
    label: 'Hax.co.id (IPv6 VPS)',
    base: 'https://hax.co.id',
    webAddress: 'hax.co.id',
    createPath: '/create-vps/',
    createProcessPath: '/create-vps-process/',
    renewPath: '/vps-renew/',
    renewProcessPath: '/renew-vps-process/',
    statusPath: '/vps-status/',
    usesCaptcha: false,
    oses: [
      { value: 'ubuntu-22', label: 'Ubuntu 22' },
      { value: 'ubuntu-24', label: 'Ubuntu 24' },
      { value: 'debian-12', label: 'Debian 12' },
      { value: 'almalinux-9', label: 'Almalinux 9' }
    ]
  },
  woiden: {
    id: 'woiden',
    label: 'Woiden.id (NAT VPS)',
    base: 'https://woiden.id',
    webAddress: 'Woiden.id',
    createPath: '/create-vps/',
    createProcessPath: '/create-vps-process/',
    renewPath: '/vps-renew/',
    renewProcessPath: '/renew-vps-process/',
    statusPath: '/vps-status/',
    usesCaptcha: true,
    oses: [
      { value: 'ubuntu-22', label: 'Ubuntu 22' },
      { value: 'ubuntu-24', label: 'Ubuntu 24' },
      { value: 'debian-12-x86_64', label: 'Debian 12' },
      { value: 'almalinux-9', label: 'Almalinux 9' }
    ]
  }
};

// ============ LOW-LEVEL HTTP (cookie-jar aware) ============

function request(url, { method = 'GET', cookie = '', data = null, timeout = 30000, extraHeaders = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const payload = data ? new URLSearchParams(data).toString() : null;
    const headers = {
      'User-Agent': USER_AGENT,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      ...extraHeaders
    };
    if (cookie) headers['Cookie'] = cookie;
    if (payload) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = mod.request(u, { method, headers, timeout }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        // Merge set-cookie into our jar representation
        let newCookies = [];
        if (res.headers['set-cookie']) {
          newCookies = res.headers['set-cookie'].map((c) => c.split(';')[0]);
        }
        resolve({ status: res.statusCode, body, setCookies: newCookies });
      });
    });
    req.on('timeout', () => req.destroy(new Error('Request timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function mergeCookies(existing, setCookies) {
  const jar = new Map();
  for (const c of String(existing || '').split(';')) {
    const i = c.indexOf('=');
    if (i > 0) jar.set(c.slice(0, i).trim(), c.slice(i + 1).trim());
  }
  for (const c of setCookies || []) {
    const i = c.indexOf('=');
    if (i > 0) jar.set(c.slice(0, i).trim(), c.slice(i + 1).trim());
  }
  return Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

// ============ EGRESS IP (for captcha filename parsing) ============

let cachedEgressIps = null;
let cachedEgressAt = 0;

async function getEgressIps() {
  if (cachedEgressIps && Date.now() - cachedEgressAt < 3600 * 1000) return cachedEgressIps;
  const ips = [];
  for (const ep of ['https://api.ipify.org', 'https://api64.ipify.org']) {
    try {
      const res = await request(ep, { timeout: 10000 });
      const ip = res.body.trim();
      if (ip && !ips.includes(ip)) ips.push(ip);
    } catch (e) { /* ignore */ }
  }
  cachedEgressIps = ips;
  cachedEgressAt = Date.now();
  return ips;
}

// ============ CAPTCHA SOLVER ============
// Captcha images: https://<host>/img/temp/<md5>-<digit><clientIp>.jpg
// The digits before the client IP in the filename ARE the addends.

function stripTags(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

async function solveCaptchaFromPage(pageHtml) {
  const imgs = String(pageHtml).match(/img\/temp\/[a-f0-9]{32}-[A-Za-z0-9:.\-]+\.jpg/g) || [];
  if (imgs.length === 0) return { sum: null, addends: [] };

  const egressIps = await getEgressIps();
  const addends = [];

  for (const img of imgs) {
    let tail = img.replace(/^.*-/, '').replace(/\.jpg$/, '');
    let digit = null;
    for (const ip of egressIps) {
      const escaped = ip.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = tail.match(new RegExp(`^(\\d+)${escaped}$`));
      if (m) { digit = m[1]; break; }
    }
    if (digit === null) {
      // Fallback: single-digit addend before an IPv4-looking tail
      const m = tail.match(/^(\d)(?=(?:\d{1,3}\.){3}\d{1,3}$)/);
      if (m) digit = m[1];
    }
    if (digit !== null) addends.push(parseInt(digit, 10));
  }

  if (addends.length === 0) return { sum: null, addends: [] };
  return { sum: addends.reduce((a, b) => a + b, 0), addends };
}

// ============ PAGE PARSERS ============

function parseSelectOptions(pageHtml, selectName) {
  const re = new RegExp(`<select[^>]*name="${selectName}"[\\s\\S]*?</select>`, 'i');
  const block = (String(pageHtml).match(re) || [''])[0];
  const opts = [];
  const optRe = /<option\s+value="([^"]*)"[^>]*>([^<]*)</g;
  let m;
  while ((m = optRe.exec(block)) !== null) {
    if (m[1] && m[1].trim() && m[1] !== '') opts.push({ value: m[1].trim(), label: m[2].trim() });
  }
  return opts;
}

function parseDateToTs(text) {
  if (!text) return null;
  const iso = text.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return new Date(`${iso[1]}-${iso[2]}-${iso[3]}T23:59:59Z`).getTime();
  const dmy = text.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (dmy) return new Date(`${dmy[3]}-${String(dmy[2]).padStart(2, '0')}-${String(dmy[1]).padStart(2, '0')}T23:59:59Z`).getTime();
  const textual = text.match(/(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{4})/i);
  if (textual) return new Date(`${textual[3]}-${textual[2]}-${String(textual[1]).padStart(2, '0')}T23:59:59Z`.replace(/([A-Za-z]{3})/, (mon) => {
    const months = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
    return months[mon[0][0].toUpperCase() + mon[0].slice(1).toLowerCase()] || '01';
  })).getTime() || null;
  return null;
}

// Parse /vps-status/ rows: tolerant to markup changes.
// Returns [{hostname, os, expiryRaw, expiresAt}] — rows that contain a date.
function parseStatusRows(pageHtml) {
  const rows = [];
  const trRe = /<tr[\s\S]*?<\/tr>/gi;
  let m;
  while ((m = trRe.exec(String(pageHtml))) !== null) {
    const rowHtml = m[0];
    if (/<th/i.test(rowHtml)) continue;
    const text = stripTags(rowHtml);
    if (!text || text.length < 5) continue;
    const dateMatch = text.match(/(\d{4}-\d{2}-\d{2})|(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4})/i);
    if (!dateMatch) continue;
    const expiresAt = parseDateToTs(dateMatch[0]);
    // Hostname guess: first token that looks like a host (alnum + dash/dot)
    const hostMatch = text.match(/([a-z0-9][a-z0-9\-.]{2,60})/i);
    const osMatch = text.match(/(ubuntu[\-\s]?\d+|debian[\-\s]?\d+|almalinux[\-\s]?\d+|rocky[\-\s]?\d+|centos[\-\s]?\d+)/i);
    rows.push({
      hostname: hostMatch ? hostMatch[1].toLowerCase() : null,
      os: osMatch ? osMatch[1] : null,
      expiryRaw: dateMatch[0],
      expiresAt,
      rowText: text.slice(0, 300)
    });
  }
  return rows;
}

// ============ TELEGRAM ALERT ============

function readBotToken() {
  return process.env.TG_ALERT_TOKEN || null;
}

async function tgAlert(msg) {
  const token = readBotToken();
  const chat = process.env.TG_ALERT_CHAT || '';
  if (!token || !chat) return false;
  try {
    const res = await request(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      data: { chat_id: chat, text: msg, disable_web_page_preview: true },
      timeout: 20000
    });
    return res.status === 200;
  } catch (e) {
    return false;
  }
}

// ============ HIGH-LEVEL FLOWS ============

// Halaman create/status bersifat publik; gate login asli ada di endpoint process.
// Probe: POST renew dengan data dummy — server balas "You have to log in!" jika sesi invalid.
async function probeLogin(provider, cookie) {
  const p = PROVIDERS[provider];
  try {
    const probe = await request(p.base + p.renewProcessPath, {
      method: 'POST',
      cookie,
      data: { web_address: p.webAddress, captcha: '0', agreement: 'yes' },
      timeout: 25000
    });
    return !/you have to log in/i.test(stripTags(probe.body));
  } catch (e) {
    return null; // tidak pasti
  }
}

async function verifySession(provider, cookie) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error('Provider tidak dikenal');
  const res = await request(p.base + p.statusPath, { cookie, timeout: 30000 });
  const text = stripTags(res.body);
  const rows = parseStatusRows(res.body);
  let loggedIn = !/you have to log in/i.test(text);
  if (rows.length === 0) {
    const probed = await probeLogin(provider, cookie);
    if (probed !== null) loggedIn = probed;
  }
  return {
    ok: res.status === 200 && loggedIn,
    httpStatus: res.status,
    loggedIn,
    rows,
    rawText: text.slice(0, 2500)
  };
}

async function getClaimOptions(provider, cookie) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error('Provider tidak dikenal');
  const res = await request(p.base + p.createPath, { cookie, timeout: 30000 });
  const locations = parseSelectOptions(res.body, 'location');
  const oses = parseSelectOptions(res.body, 'os');
  const captcha = p.usesCaptcha ? await solveCaptchaFromPage(res.body) : { sum: null, addends: [] };
  let loggedIn = !/you have to log in/i.test(stripTags(res.body));
  const probed = await probeLogin(provider, cookie);
  if (probed !== null) loggedIn = probed;
  return {
    ok: res.status === 200,
    loggedIn,
    locations: locations.length > 0 ? locations : [],
    oses: oses.length > 0 ? oses : p.oses,
    captchaReady: p.usesCaptcha ? captcha.sum !== null : true,
    purposeOptions: [
      { value: 'Web Server', label: 'Web Server' },
      { value: 'VPN Server', label: 'VPN Server' },
      { value: 'Hosting Bot', label: 'Hosting Bot' },
      { value: 'Learn Linux', label: 'Learn Linux' },
      { value: 'others', label: 'others' }
    ]
  };
}

async function claimVps(provider, { location, os, password, purpose }, cookie) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error('Provider tidak dikenal');
  if (!location || !os || !password) {
    return { success: false, error: 'location, os, dan password wajib diisi' };
  }

  // Step 1: fresh create page (binds captcha to session/IP)
  const page = await request(p.base + p.createPath, { cookie, timeout: 30000 });
  let jar = mergeCookies(cookie, page.setCookies);

  const text = stripTags(page.body);
  if (/you have to log in/i.test(text)) {
    return { success: false, needsLogin: true, error: 'Sesi login habis atau belum ada. Import cookie Telegram login dulu.' };
  }

  const data = {
    location,
    os,
    password,
    purpose: purpose || 'Hosting Bot'
  };

  if (p.usesCaptcha) {
    const captcha = await solveCaptchaFromPage(page.body);
    if (captcha.sum === null) {
      return { success: false, error: 'Captcha matematika gagal dibaca (format gambar berubah?). Coba lagi nanti.' };
    }
    data.captcha = String(captcha.sum);
  }
  data['agreement[]'] = 'yes';
  // form uses agreement[] repeated 5x (checkboxes) — send 5
  const payload = new URLSearchParams();
  for (const [k, v] of Object.entries(data)) {
    if (k === 'agreement[]') {
      for (let i = 0; i < 5; i++) payload.append(k, v);
    } else {
      payload.append(k, v);
    }
  }

  // Step 2: submit
  const res = await request(p.base + p.createProcessPath, {
    method: 'POST',
    cookie: jar,
    data: Object.fromEntries(payload),
    timeout: 45000
  });
  jar = mergeCookies(jar, res.setCookies);

  const resText = stripTags(res.body);
  const lower = resText.toLowerCase();
  const failed = /error|failed|invalid|wrong|captcha|log ?in|full|not available|unavailable|limit|try again/i.test(lower) && !/success|created|congratulation/i.test(lower);

  // Try to extract machine details from response
  const hostMatch = resText.match(/([a-z0-9]{4,}(?:[.-][a-z0-9]+)*\.(?:hax\.co\.id|woiden\.id|[a-z]{2,}))/i);
  const ipMatch = resText.match(/([0-9a-f:]{6,})/i);

  return {
    success: !failed,
    message: resText.slice(0, 600),
    hostname: hostMatch ? hostMatch[1] : null,
    address: ipMatch ? ipMatch[1] : null,
    raw: resText.slice(0, 1500)
  };
}

// Build the in-VPS renew script (renewal is bound to the VPS source IP,
// so the request MUST come from inside the VPS itself).
function buildRemoteRenewScript(provider) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error('Provider tidak dikenal');
  return [
    'set -u',
    'UA="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"',
    `BASE="${p.base}"`,
    `WEBADDR="${p.webAddress}"`,
    'PAGE=$(curl -s -A "$UA" --max-time 25 "$BASE/vps-renew/")',
    'IPS=$( (curl -4 -s --max-time 10 https://api.ipify.org || true); (curl -6 -s --max-time 10 https://api64.ipify.org || true) )',
    'SUM=0; FOUND=0',
    'for f in $(printf "%s" "$PAGE" | grep -oE "img/temp/[a-f0-9]{32}-[A-Za-z0-9:.\\-]+\\.jpg" | sed "s/.*-//; s/\\.jpg//"); do',
    '  for ip in $IPS; do',
    '    ipesc=$(printf "%s" "$ip" | sed "s/[.]/\\\\./g")',
    '    d=$(printf "%s" "$f" | sed -E "s/$ipesc\\$//")',
    '    case "$d" in \'\'|"$f") continue ;; esac',
    '    case "$d" in *[!0-9]*) continue ;; esac',
    '    SUM=$((SUM + d)); FOUND=1; break',
    '  done',
    'done',
    'if [ "$FOUND" != "1" ]; then echo "CAPTCHA_FAIL"; exit 1; fi',
    'RES=$(curl -s -A "$UA" --max-time 30 -X POST "$BASE/renew-vps-process/" --data "web_address=$WEBADDR&captcha=$SUM&agreement=yes")',
    'printf "%s" "$RES" | sed -e "s/<[^>]*>/ /g" | tr -s " \\n" " " | head -c 400',
    'echo'
  ].join('\n');
}

function interpretRenewOutput(output) {
  const text = stripTags(output || '');
  const lower = text.toLowerCase();
  if (/captcha_fail/i.test(text)) {
    return { success: false, reason: 'Captcha gagal dibaca dari dalam VPS' };
  }
  if (/success|renewed|extended|congratulation/i.test(lower) && !/not|fail|error|invalid/i.test(lower)) {
    return { success: true, message: text.slice(0, 300) };
  }
  if (/at least 3 days|too early|belum/i.test(lower)) {
    return { success: false, tooEarly: true, message: text.slice(0, 300) };
  }
  if (/log ?in/i.test(lower)) {
    return { success: false, needsLogin: true, message: text.slice(0, 300) };
  }
  return { success: false, message: text.slice(0, 300) };
}

// ============ AUTO-REGISTER (2 langkah) ============
// Form register Hax/Woiden: (1) POST telegram_id → kode verifikasi dikirim ke
// Telegram user; (2) POST verification_code + password (user yang pilih).
// Gate anti-bot: minimal ~3 detik antara GET halaman dan POST — tanpa delay
// PHP selalu balas "Error! Please try again".

async function registerStart(provider, telegramId) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error('Provider tidak dikenal');
  // 1) GET form dulu (PHP session) — niru browser
  const first = await request(p.base + '/register', { timeout: 30000 });
  let cookie = mergeCookies('', first.setCookies);
  await new Promise(r => setTimeout(r, 3500));
  // 2) POST telegram id
  const res = await request(p.base + '/register', {
    method: 'POST',
    cookie,
    data: { telegram_id: String(telegramId), submit_button: 'Submit' },
    timeout: 30000,
    extraHeaders: {
      'Referer': p.base + '/register',
      'Origin': p.base,
      'Cache-Control': 'max-age=0',
      'Upgrade-Insecure-Requests': '1'
    }
  });
  cookie = mergeCookies(cookie, res.setCookies);
  const text = stripTags(res.body);
  const lower = text.toLowerCase();
  let outcome = 'unknown';
  if (res.status === 403) outcome = 'blocked';
  else if (/verification code has been sent|kode verifikasi/i.test(lower)) outcome = 'code_sent';
  else if (/already|sudah terdaftar|registered before/i.test(lower)) outcome = 'already';
  else if (/try again|error|invalid|not valid|wrong|gagal/i.test(lower)) outcome = 'error';
  return {
    provider,
    outcome,
    httpStatus: res.status,
    message: text.slice(0, 300),
    cookie // session yang terikat kode verifikasi — disimpan server-side, gak dikirim ke client
  };
}

async function registerVerify(provider, code, password, cookie = '') {
  const p = PROVIDERS[provider];
  if (!p) throw new Error('Provider tidak dikenal');
  const res = await request(p.base + '/register', {
    method: 'POST',
    cookie,
    data: { verification_code: String(code), password: String(password), submit_verification: 'Submit' },
    timeout: 30000,
    extraHeaders: {
      'Referer': p.base + '/register',
      'Origin': p.base,
      'Cache-Control': 'max-age=0',
      'Upgrade-Insecure-Requests': '1'
    }
  });
  const newCookie = mergeCookies(cookie, res.setCookies);
  const text = stripTags(res.body);
  const lower = text.toLowerCase();
  let outcome = 'unknown';
  if (res.status === 403) outcome = 'blocked';
  else if (/success|registered|account has been|account created|terdaftar/i.test(lower) && !/try again|error/i.test(lower)) outcome = 'success';
  else if (/already|sudah terdaftar/i.test(lower)) outcome = 'already';
  else if (/try again|error|invalid|not valid|wrong|gagal|incorrect|expired/i.test(lower)) outcome = 'error';
  return { provider, outcome, httpStatus: res.status, message: text.slice(0, 300), cookie: newCookie };
}

// Coba login server-side pakai telegram_id + password (fallback auto-sesi)
async function loginWithPassword(provider, telegramId, password) {
  const p = PROVIDERS[provider];
  if (!p) return { ok: false, cookie: '' };
  const first = await request(p.base + '/login', { timeout: 30000 });
  let cookie = mergeCookies('', first.setCookies);
  await new Promise(r => setTimeout(r, 1500));
  const res = await request(p.base + '/login', {
    method: 'POST',
    cookie,
    data: { telegram_id: String(telegramId), password: String(password) },
    timeout: 30000,
    extraHeaders: { 'Referer': p.base + '/login', 'Origin': p.base }
  });
  cookie = mergeCookies(cookie, res.setCookies);
  if (!cookie) return { ok: false, cookie: '' };
  const probe = await probeLogin(provider, cookie);
  return { ok: probe === true, cookie };
}

// ============ TELEGRAM LOGIN RELAY (auto ambil sesi) ============
// Data login Telegram (signed) diteruskan ke /authentication situs provider.
// Kalau valid, mereka bikin sesi + Set-Cookie → kita simpan sebagai sesi manager.
async function relayAuthentication(provider, qs) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error('Provider tidak dikenal');
  const first = await request(p.base + '/authentication' + qs, { timeout: 30000 });
  const cookie = mergeCookies('', first.setCookies);
  const body = first.body;
  const rejected = /NOT from Telegram/i.test(body);
  let ok = false;
  if (!rejected && cookie) {
    const probe = await probeLogin(provider, cookie);
    ok = probe === true;
  }
  return { ok, cookie, httpStatus: first.status, message: stripTags(body).slice(0, 200) };
}

module.exports = {
  PROVIDERS,
  USER_AGENT,
  request,
  mergeCookies,
  getEgressIps,
  solveCaptchaFromPage,
  parseSelectOptions,
  parseStatusRows,
  stripTags,
  verifySession,
  getClaimOptions,
  claimVps,
  registerStart,
  registerVerify,
  loginWithPassword,
  relayAuthentication,
  buildRemoteRenewScript,
  interpretRenewOutput,
  tgAlert
};
