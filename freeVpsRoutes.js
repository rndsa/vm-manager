const express = require('express');
const crypto = require('crypto');
const { Client } = require('ssh2');
const auth = require('./auth');
const freeVpsDb = require('./freeVpsDb');
const svc = require('./freeVpsService');

const router = express.Router();

// ============ HELPERS ============

function sessionInfo(provider) {
  const s = freeVpsDb.getSession(provider);
  return {
    provider,
    connected: !!(s && s.cookie && !s.lastError),
    hasCookie: !!(s && s.cookie),
    lastVerifiedAt: s ? s.lastVerifiedAt : null,
    lastError: s ? s.lastError : null,
    updatedAt: s ? s.updatedAt : null
  };
}

function sshExec({ host, port, username, password }, command, timeoutMs = 60000) {
  return new Promise((resolve) => {
    if (!host || !password) {
      return resolve({ success: false, error: 'Kredensial SSH VPS belum disimpan (IP/username/password).' });
    }
    const conn = new Client();
    let out = '';
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      try { conn.end(); } catch (e) { /* ignore */ }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ success: false, error: 'SSH timeout' }), timeoutMs);
    conn.on('ready', () => {
      conn.exec(command, (err, stream) => {
        if (err) {
          clearTimeout(timer);
          return finish({ success: false, error: err.message });
        }
        stream.on('data', (d) => { out += d.toString(); });
        stream.stderr.on('data', (d) => { out += d.toString(); });
        stream.on('close', () => {
          clearTimeout(timer);
          finish({ success: true, output: out });
        });
      });
    });
    conn.on('error', (err) => {
      clearTimeout(timer);
      finish({ success: false, error: err.message });
    });
    conn.connect({ host, port: port || 22, username: username || 'root', password, readyTimeout: timeoutMs });
  });
}

// ============ ROUTES ============

// Overview: sessions + VM list
router.get('/', (req, res) => {
  try {
    res.json({
      success: true,
      providers: Object.values(svc.PROVIDERS).map((p) => ({
        id: p.id,
        label: p.label,
        webAddress: p.webAddress,
        usesCaptcha: p.usesCaptcha,
        ...sessionInfo(p.id)
      })),
      vms: freeVpsDb.listFreeVps()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Import/replace a Telegram-login session cookie for a provider
router.post('/session', async (req, res) => {
  try {
    const { provider, cookie } = req.body || {};
    if (!svc.PROVIDERS[provider]) {
      return res.status(400).json({ error: 'Provider harus hax atau woiden' });
    }
    if (!cookie || typeof cookie !== 'string' || cookie.trim().length < 5) {
      return res.status(400).json({ error: 'Cookie tidak boleh kosong' });
    }
    const clean = cookie.trim().replace(/^Cookie:\s*/i, '');
    const verify = await svc.verifySession(provider, clean);
    freeVpsDb.saveSession(provider, clean);
    freeVpsDb.updateSessionStatus(provider, {
      verifiedAt: verify.ok ? Date.now() : null,
      error: verify.ok ? null : `Verify: HTTP ${verify.httpStatus}`
    });
    dbHelper_log('FREEVPS_SESSION_IMPORT', null, { provider, ok: verify.ok }, req.clientIp);
    res.json({
      success: true,
      connected: verify.ok,
      rowsFound: verify.rows.length,
      rows: verify.rows.slice(0, 20),
      hint: verify.ok ? null : 'Server merespons, tapi halaman menandakan belum login. Pastikan cookie diambil SETELAH login Telegram di browser.'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Remove stored session
router.delete('/session/:provider', (req, res) => {
  try {
    freeVpsDb.deleteSession(req.params.provider);
    dbHelper_log('FREEVPS_SESSION_DELETE', null, { provider: req.params.provider }, req.clientIp);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fetch telegram id tersimpan (prefill form auto-regis)
router.get('/register', (req, res) => {
  res.json({ success: true, telegramId: freeVpsDb.getKv('register_telegram_id') || '' });
});

// Auto-register Hax + Woiden — wizard per platform (biar kode gak ketukar).
router.post('/register', async (req, res) => {
  try {
    const tgId = String((req.body || {}).telegramId || '').trim();
    const provider = String((req.body || {}).provider || '').trim();
    if (!/^\d{4,16}$/.test(tgId)) {
      return res.status(400).json({ error: 'Telegram ID harus angka 4-16 digit' });
    }
    if (!svc.PROVIDERS[provider]) {
      return res.status(400).json({ error: 'Provider harus hax atau woiden' });
    }
    freeVpsDb.setKv('register_telegram_id', tgId);
    let result;
    try {
      const r = await svc.registerStart(provider, tgId);
      if (r.outcome === 'code_sent' && r.cookie) {
        freeVpsDb.setKv('regsess:' + provider, JSON.stringify({ cookie: r.cookie, at: Date.now() }));
      }
      result = { provider, outcome: r.outcome, httpStatus: r.httpStatus, message: r.message };
    } catch (e) {
      result = { provider, outcome: 'error', message: String(e.message).slice(0, 300) };
    }
    dbHelper_log('FREEVPS_REGISTER', null, { telegramId: tgId, provider, outcome: result.outcome }, req.clientIp);
    res.json({ success: ['code_sent', 'already'].includes(result.outcome), telegramId: tgId, results: [result] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Wizard langkah verifikasi: satu platform per panggilan
router.post('/register/verify', async (req, res) => {
  try {
    const provider = String((req.body || {}).provider || '').trim();
    const code = String((req.body || {}).code || '').trim();
    const password = String((req.body || {}).password || '');
    if (!svc.PROVIDERS[provider]) {
      return res.status(400).json({ error: 'Provider harus hax atau woiden' });
    }
    if (!password || !/^[a-zA-Z0-9]{6,32}$/.test(password)) {
      return res.status(400).json({ error: 'Password akun: 6-32 huruf/angka (aturan Hax/Woiden)' });
    }
    if (!code) {
      return res.status(400).json({ error: 'Isi kode verifikasi' });
    }
    let cookie = '';
    try { cookie = JSON.parse(freeVpsDb.getKv('regsess:' + provider) || '{}').cookie || ''; } catch (e) {}
    let result;
    try {
      result = await svc.registerVerify(provider, code, password, cookie);
    } catch (e) {
      result = { provider, outcome: 'error', message: String(e.message).slice(0, 300) };
    }
    // AUTO-SAVE SESI: coba cookie dari respons verifikasi, lalu fallback login password
    let saved = false;
    if (result.outcome === 'success' || result.outcome === 'already') {
      const tgIdStored = freeVpsDb.getKv('register_telegram_id') || '';
      const candidates = [];
      if (result.cookie) candidates.push(result.cookie);
      try {
        const lg = await svc.loginWithPassword(provider, tgIdStored, password);
        if (lg.ok && lg.cookie) candidates.push(lg.cookie);
      } catch (e) {}
      for (const c of candidates) {
        try {
          const v = await svc.verifySession(provider, c);
          if (v && v.ok) {
            freeVpsDb.saveSession(provider, c);
            freeVpsDb.updateSessionStatus(provider, { verifiedAt: Date.now(), error: null });
            saved = true;
            break;
          }
        } catch (e) {}
      }
      if (!saved && result.cookie) {
        freeVpsDb.setKv('regsess:' + provider, JSON.stringify({ cookie: result.cookie, at: Date.now() }));
      }
    }
    dbHelper_log('FREEVPS_REGISTER_VERIFY', null, { provider, outcome: result.outcome, savedSession: saved }, req.clientIp);
    res.json({ success: ['success', 'already'].includes(result.outcome), savedSession: saved, results: [result] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fetch claim form options (datacenters, os) for a provider
router.get('/claim-options/:provider', async (req, res) => {
  try {
    const provider = req.params.provider;
    const cookie = freeVpsDb.getRawSessionCookie(provider);
    if (!cookie) {
      return res.status(400).json({ error: `Sesi ${provider} belum diimport.`, needsLogin: true });
    }
    const opts = await svc.getClaimOptions(provider, cookie);
    res.json({ success: true, ...opts });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Claim (create) a free VPS
router.post('/claim', async (req, res) => {
  try {
    const { provider, location, os, password, purpose } = req.body || {};
    if (!svc.PROVIDERS[provider]) {
      return res.status(400).json({ error: 'Provider harus hax atau woiden' });
    }
    const cookie = freeVpsDb.getRawSessionCookie(provider);
    if (!cookie) {
      return res.status(400).json({ error: `Sesi ${provider} belum diimport.`, needsLogin: true });
    }
    if (password && !/^[a-zA-Z0-9]+$/.test(String(password))) {
      return res.status(400).json({ error: 'Password VPS hanya boleh huruf dan angka (aturan Hax/Woiden)' });
    }
    const result = await svc.claimVps(provider, { location, os, password, purpose }, cookie);
    dbHelper_log('FREEVPS_CLAIM', null, { provider, os, purpose, success: result.success }, req.clientIp);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Inspect provider status page → upsert VM rows
router.post('/inspect/:provider', async (req, res) => {
  try {
    const provider = req.params.provider;
    const cookie = freeVpsDb.getRawSessionCookie(provider);
    if (!cookie) {
      return res.status(400).json({ error: `Sesi ${provider} belum diimport.`, needsLogin: true });
    }
    const verify = await svc.verifySession(provider, cookie);
    freeVpsDb.updateSessionStatus(provider, {
      verifiedAt: verify.ok ? Date.now() : null,
      error: verify.ok ? null : 'Halaman menandakan sesi berakhir'
    });

    const upserted = [];
    for (const row of verify.rows) {
      if (!row.hostname) continue;
      const saved = freeVpsDb.upsertFreeVps({
        provider,
        hostname: row.hostname,
        os: row.os,
        expiresAt: row.expiresAt,
        status: 'active'
      });
      upserted.push(saved);
    }
    dbHelper_log('FREEVPS_INSPECT', null, { provider, rows: verify.rows.length }, req.clientIp);
    res.json({
      success: true,
      loggedIn: verify.ok,
      rowsFound: verify.rows.length,
      upserted: upserted.length,
      rows: verify.rows.slice(0, 20),
      rawText: verify.rawText
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Save/update SSH credentials for a stored VPS
router.post('/:id/ssh', (req, res) => {
  try {
    const vm = freeVpsDb.getFreeVps(req.params.id);
    if (!vm) return res.status(404).json({ error: 'VPS tidak ditemukan' });
    const { sshIp, sshPort, sshUser, password } = req.body || {};
    const valErr = auth.validateSshPasswordInput({
      password: password || 'placeholder123456',
      sshUser: sshUser || 'root'
    });
    if (password && valErr) return res.status(400).json({ error: valErr });
    const updates = {};
    if (sshIp !== undefined) updates.ssh_ip = String(sshIp).trim();
    if (sshPort !== undefined) {
      const p = Number(sshPort);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return res.status(400).json({ error: 'Port SSH tidak valid' });
      updates.ssh_port = p;
    }
    if (sshUser !== undefined) {
      if (!['root', 'boxd', 'both'].includes(sshUser) && !/^[a-z_][a-z0-9_-]{0,31}$/.test(sshUser)) {
        return res.status(400).json({ error: 'Username SSH tidak valid' });
      }
      updates.ssh_user = sshUser;
    }
    if (password) updates.password_enc = auth.encryptSecret(String(password));
    const updated = freeVpsDb.updateFreeVps(vm.id, updates);
    dbHelper_log('FREEVPS_SSH_SAVE', null, { id: vm.id, provider: vm.provider }, req.clientIp);
    res.json({ success: true, vm: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Renew a VPS: run the renew request FROM INSIDE the VPS over SSH
router.post('/:id/renew', async (req, res) => {
  try {
    const vm = freeVpsDb.getFreeVps(req.params.id);
    if (!vm) return res.status(404).json({ error: 'VPS tidak ditemukan' });
    const creds = freeVpsDb.getVpsSshCredentials(vm.id);
    if (!creds || !creds.password) {
      return res.status(400).json({ error: 'Password SSH VPS belum disimpan. Simpan dulu via tombol SSH.' });
    }
    const script = svc.buildRemoteRenewScript(vm.provider);
    const result = await sshExec(creds, script, 90000);
    const parsed = result.success
      ? svc.interpretRenewOutput(result.output)
      : { success: false, message: result.error };

    const now = Date.now();
    freeVpsDb.updateFreeVps(vm.id, {
      last_renewed_at: parsed.success ? now : vm.lastRenewedAt,
      last_renew_result: parsed.message || (parsed.success ? 'ok' : JSON.stringify(parsed)),
      last_checked_at: now,
      status: parsed.success ? 'active' : vm.status
    });
    dbHelper_log('FREEVPS_RENEW', null, { id: vm.id, provider: vm.provider, success: parsed.success }, req.clientIp);
    res.json({ success: parsed.success, ...parsed, sshOutput: (result.output || '').slice(0, 800) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manual single-VM status check (expiry refresh via inspect)
router.post('/:id/check', async (req, res) => {
  try {
    const vm = freeVpsDb.getFreeVps(req.params.id);
    if (!vm) return res.status(404).json({ error: 'VPS tidak ditemukan' });
    const cookie = freeVpsDb.getRawSessionCookie(vm.provider);
    if (!cookie) return res.status(400).json({ error: `Sesi ${vm.provider} belum ada` });
    const verify = await svc.verifySession(vm.provider, cookie);
    const match = verify.rows.find((r) => r.hostname && vm.hostname && r.hostname.includes(vm.hostname.split('.')[0]));
    const updated = freeVpsDb.updateFreeVps(vm.id, {
      last_checked_at: Date.now(),
      expires_at: match ? match.expiresAt : vm.expiresAt,
      status: match ? 'active' : 'unknown'
    });
    res.json({ success: true, vm: updated, matched: !!match, row: match || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id', (req, res) => {
  try {
    const vm = freeVpsDb.getFreeVps(req.params.id);
    if (!vm) return res.status(404).json({ error: 'VPS tidak ditemukan' });
    freeVpsDb.deleteFreeVps(vm.id);
    dbHelper_log('FREEVPS_DELETE', null, { id: vm.id, provider: vm.provider }, req.clientIp);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function dbHelper_log(action, accountId, details, ip) {
  try {
    const dbHelper = require('./db');
    dbHelper.logAudit(action, accountId, details, ip);
  } catch (e) { /* ignore */ }
}

// ============ CRON: expiry scan + auto renew + alerts ============

let cronTimer = null;

async function runExpiryScan() {
  const providers = Object.keys(svc.PROVIDERS);
  for (const provider of providers) {
    const cookie = freeVpsDb.getRawSessionCookie(provider);
    if (!cookie) continue;
    try {
      const verify = await svc.verifySession(provider, cookie);
      freeVpsDb.updateSessionStatus(provider, {
        verifiedAt: verify.ok ? Date.now() : null,
        error: verify.ok ? null : 'Sesi berakhir (cron)'
      });
      if (!verify.ok) {
        continue;
      }
      for (const row of verify.rows) {
        if (!row.hostname) continue;
        freeVpsDb.upsertFreeVps({ provider, hostname: row.hostname, os: row.os, expiresAt: row.expiresAt, status: 'active' });
      }
      const vms = freeVpsDb.listFreeVps().filter((v) => v.provider === provider);
      for (const vm of vms) {
        const threeDays = 3.5 * 24 * 3600 * 1000;
        if (vm.expiresAt && vm.expiresAt - Date.now() < threeDays && vm.hasSshPassword) {
          const creds = freeVpsDb.getVpsSshCredentials(vm.id);
          const script = svc.buildRemoteRenewScript(vm.provider);
          const result = await sshExec(creds, script, 90000);
          const parsed = result.success ? svc.interpretRenewOutput(result.output) : { success: false, message: result.error };
          freeVpsDb.updateFreeVps(vm.id, {
            last_renewed_at: parsed.success ? Date.now() : vm.lastRenewedAt,
            last_renew_result: parsed.message || 'ok',
            last_checked_at: Date.now()
          });
        } else if (vm.expiresAt && vm.expiresAt - Date.now() < threeDays && !vm.hasSshPassword) {
          // tanpa password SSH: cuma tandain di DB, status kelihatan di dashboard
          freeVpsDb.updateFreeVps(vm.id, { last_renew_result: 'perlu password SSH sebelum expiry', last_checked_at: Date.now() });
        }
      }
    } catch (err) {
      // silent per-provider, next cycle retries
    }
  }
}

function startFreeVpsCron() {
  if (cronTimer) return;
  // First run after 2 minutes, then every 6 hours
  const initTimer = setTimeout(() => { runExpiryScan().catch(() => {}); }, 2 * 60 * 1000);
  if (initTimer && typeof initTimer.unref === 'function') initTimer.unref();
  cronTimer = setInterval(() => { runExpiryScan().catch(() => {}); }, 6 * 3600 * 1000);
  if (cronTimer && typeof cronTimer.unref === 'function') cronTimer.unref();
}

module.exports = router;
module.exports.startFreeVpsCron = startFreeVpsCron;
module.exports.runExpiryScan = runExpiryScan;
