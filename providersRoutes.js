const express = require('express');
const auth = require('./auth');
const providersDb = require('./providersDb');
const { getAdapter, listAdapters, listDirectory } = require('./providerAdapters');

const router = express.Router();

// ============ ROUTES /api/providers ============

// Daftar provider yang tersedia + akun yang terdaftar
router.get('/', (req, res) => {
  res.json({
    providers: listAdapters(),
    directory: listDirectory(),
    accounts: providersDb.listAccounts()
  });
});

// Tambah akun provider (validasi live dulu)
router.post('/', async (req, res) => {
  const { provider, label, apiKey } = req.body || {};
  const adapter = getAdapter(provider);
  if (!adapter) return res.status(400).json({ error: 'Provider gak dikenal' });
  if (!apiKey || typeof apiKey !== 'string' || apiKey.length < 8) {
    return res.status(400).json({ error: 'API key kosong/terlalu pendek' });
  }
  const check = await adapter.list(apiKey.trim(), {});
  if (!check.ok) {
    return res.status(400).json({ error: check.error || 'Validasi gagal', validated: false });
  }
  const meta = {};
  if (check.base) meta.base = check.base;
  const id = providersDb.addAccount({ provider, label: (label || '').trim(), apiKey: apiKey.trim(), meta });
  providersDb.touchAccount(id, { lastCheck: Date.now(), lastError: null });
  dbHelper_log('PROVIDERS_ADD', null, { provider, label, vmCount: check.vms.length }, req.clientIp);
  res.json({ success: true, id, vmCount: check.vms.length });
});

// Hapus akun
router.delete('/:id', (req, res) => {
  const acc = providersDb.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ error: 'Akun gak ada' });
  providersDb.deleteAccount(req.params.id);
  dbHelper_log('PROVIDERS_DELETE', null, { provider: acc.provider, label: acc.label }, req.clientIp);
  res.json({ success: true });
});

// Live list VM dari satu akun
router.get('/:id/vms', async (req, res) => {
  const acc = providersDb.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ error: 'Akun gak ada' });
  const adapter = getAdapter(acc.provider);
  if (!adapter) return res.status(400).json({ error: 'Adapter gak ada' });
  const r = await adapter.list(acc.apiKey, acc.meta);
  providersDb.touchAccount(acc.id, { lastCheck: Date.now(), lastError: r.ok ? null : (r.error || 'unknown') });
  res.json({ success: r.ok, vms: r.vms || [], error: r.error || null, provider: acc.provider, label: acc.label });
});

// ============ CREATE VM + SSH INFO ============
// Create itu aksi yang makan kuota/kredit: dibatasi per akun biar klik basi
// gak melahirkan deretan VM nyamsem. Spec di-whitelist dari adapter.createFields.
const createLog = new Map();
const CREATE_MAX = 5;
const CREATE_WINDOW_MS = 10 * 60 * 1000;

function createAllowed(accountId) {
  const now = Date.now();
  const arr = (createLog.get(accountId) || []).filter(t => now - t < CREATE_WINDOW_MS);
  createLog.set(accountId, arr);
  if (arr.length >= CREATE_MAX) return false;
  arr.push(now);
  return true;
}

// Cuma key yang didaftar adapter yang lolos ke provider (nama + ukuran + createFields)
function buildSpec(adapter, body) {
  const spec = {};
  const name = String(body.name || '').trim().slice(0, 63);
  if (name) spec.name = name;
  const size = String(body.size || '').trim().slice(0, 64);
  if (size) spec.size = size;
  for (const f of (adapter.createFields || [])) {
    const raw = body[f.key];
    if (raw === undefined || raw === null) continue;
    if (f.type === 'checkbox') { spec[f.key] = (raw === true || raw === 'true'); continue; }
    const s = String(raw).trim();
    if (!s) continue;
    if (f.type === 'number') {
      const n = Number(s);
      if (Number.isFinite(n)) spec[f.key] = Math.trunc(n);
    } else {
      spec[f.key] = s.slice(0, 200);
    }
  }
  return spec;
}

// Buat VM baru di akun provider
router.post('/:id/vms', async (req, res) => {
  const acc = providersDb.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ error: 'Akun gak ada' });
  const adapter = getAdapter(acc.provider);
  if (!adapter) return res.status(400).json({ error: 'Adapter gak ada' });
  if (typeof adapter.create !== 'function') {
    return res.status(400).json({ error: adapter.label + ' gak support create lewat API' });
  }
  for (const f of (adapter.createFields || [])) {
    if (f.required && !String((req.body || {})[f.key] || '').trim()) {
      return res.status(400).json({ error: 'Field wajib: ' + f.label });
    }
  }
  if (!createAllowed(acc.id)) {
    return res.status(429).json({ error: 'Terlalu banyak create - plafon 5 per 10 menit per akun' });
  }
  const spec = buildSpec(adapter, req.body || {});
  let r;
  try {
    r = await adapter.create(acc.apiKey, acc.meta, spec);
  } catch (e) {
    r = { ok: false, error: 'Adapter create error: ' + String(e.message || e) };
  }
  providersDb.touchAccount(acc.id, { lastCheck: Date.now(), lastError: r.ok ? null : (r.error || 'create gagal') });
  dbHelper_log('PROVIDERS_VM_CREATE', null, {
    provider: acc.provider, ok: r.ok, vmId: (r.vm && r.vm.id) || null, error: r.error || null
  }, req.clientIp);
  if (!r.ok) return res.status(400).json({ success: false, error: r.error || 'Create gagal' });
  const out = {
    success: true,
    vm: { id: r.vm.id, name: r.vm.name, state: r.vm.state, meta: r.vm.meta || null }
  };
  // Private key cuma muncul di respons create: dikirim sekali, gak pernah disimpan
  if (r.secret) out.privateKey = r.secret;
  if (r.ssh) out.ssh = r.ssh;
  res.json(out);
});

// Info akses SSH satu VM (command/token/keys) - secret gak masuk audit log
router.get('/:id/vms/:vmId/ssh', async (req, res) => {
  const acc = providersDb.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ error: 'Akun gak ada' });
  const adapter = getAdapter(acc.provider);
  if (!adapter) return res.status(400).json({ error: 'Adapter gak ada' });
  if (typeof adapter.sshInfo !== 'function') {
    const capNote = (adapter.caps && adapter.caps.note) || 'exec API doang';
    return res.status(400).json({ error: adapter.label + ' gak punya akses SSH langsung (' + capNote + ')' });
  }
  let list;
  try {
    list = await adapter.list(acc.apiKey, acc.meta);
  } catch (e) {
    return res.status(502).json({ error: 'Gagal ambil daftar VM: ' + String(e.message || e) });
  }
  if (!list.ok) return res.status(502).json({ error: list.error || 'Gagal ambil daftar VM' });
  const vm = (list.vms || []).find(v => String(v.id) === String(req.params.vmId));
  if (!vm) return res.status(404).json({ error: 'VM gak ditemukan di provider ini' });
  let r;
  try {
    r = await adapter.sshInfo(acc.apiKey, acc.meta, vm);
  } catch (e) {
    r = { ok: false, error: 'Adapter SSH error: ' + String(e.message || e) };
  }
  dbHelper_log('PROVIDERS_VM_SSH', null, { provider: acc.provider, vmId: vm.id, ok: r.ok, error: r.error || null }, req.clientIp);
  if (!r.ok) return res.status(400).json({ success: false, error: r.error || 'Gagal ambil akses SSH' });
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    success: true,
    vm: { id: vm.id, name: vm.name, state: vm.state },
    ssh: {
      user: r.user || null,
      host: r.host || null,
      port: r.port || 22,
      command: r.command || null,
      token: r.token || null,
      privateKey: r.privateKey || null,
      password: r.password || null,
      expiresAt: r.expiresAt || null,
      note: r.note || null
    }
  });
});

// Aksi pada VM: stop/start/delete
router.post('/:id/vms/:vmId/:action', async (req, res) => {
  const acc = providersDb.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ error: 'Akun gak ada' });
  const adapter = getAdapter(acc.provider);
  if (!adapter) return res.status(400).json({ error: 'Adapter gak ada' });
  const { action } = req.params;
  const r = await adapter.action(acc.apiKey, acc.meta, req.params.vmId, action);
  dbHelper_log('PROVIDERS_VM_ACTION', null, { provider: acc.provider, vmId: req.params.vmId, action, ok: r.ok, error: r.error || null }, req.clientIp);
  res.json({ success: r.ok, error: r.error || null });
});

function dbHelper_log(action, accountId, details, ip) {
  try {
    require('./db').logAudit(action, accountId, details, ip);
  } catch (e) { /* ignore */ }
}

module.exports = router;
