// ============ PROVIDER ADAPTERS — multi-provider VM manager ============
// Tiap adapter: list(apiKey, meta) + action(apiKey, meta, vmId, action)
// Semua return { ok, vms: [...], error } — VM dinormalisasi:
// { id, name, state, meta, createdAt, expiresAt }

function normalizeState(s) {
  const t = String(s || '').toLowerCase();
  if (['running', 'ready', 'started', 'active'].includes(t)) return 'running';
  if (['stopped', 'shutting_down', 'shuttingdown', 'paused', 'archived'].includes(t)) return 'stopped';
  if (['error', 'failed', 'unhealthy'].includes(t)) return 'error';
  return t || 'unknown';
}

async function fetchJson(url, opts = {}, timeoutMs = 25000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch (e) { body = text; }
    return { status: res.status, ok: res.ok, body };
  } catch (e) {
    return { status: 0, ok: false, body: null, error: String(e.message || e) };
  } finally {
    clearTimeout(t);
  }
}


// Helper buat layer create/SSH
function idemKey(prefix = 'mgr') {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function errMsg(body, status) {
  if (body && typeof body === 'object') {
    const e = body.error;
    if (typeof e === 'string') return e;
    if (e && typeof e === 'object') return e.message || e.code || JSON.stringify(e).slice(0, 200);
    if (body.message) return String(body.message).slice(0, 200);
    if (body.detail) return String(body.detail).slice(0, 200);
    return JSON.stringify(body).slice(0, 200);
  }
  return `HTTP ${status}: ${String(body).slice(0, 200)}`;
}

function slugify(name, fallback = '') {
  const s = String(name || '').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 63);
  return s || fallback;
}

// ---------- GitHub Codespaces ----------
const codespaces = {
  id: 'codespaces',
  label: 'GitHub Codespaces',
  keyHint: 'Personal Access Token (classic, scope repo+codespace) dari github.com/settings/tokens',
  freeTier: '120 core-jam + 15GB storage / bulan (GitHub Free)',
  docsUrl: 'https://github.com/settings/tokens',

  async list(apiKey) {
    const r = await fetchJson('https://api.github.com/user/codespaces?per_page=100', {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'vm-manager'
      }
    });
    if (r.status === 401) return { ok: false, error: 'Token GitHub ditolak (401) — cek PAT' };
    if (r.status === 403) return { ok: false, error: 'GitHub 403 — scope PAT kurang atau rate limit' };
    if (!r.ok) return { ok: false, error: `GitHub HTTP ${r.status}` };
    const arr = Array.isArray(r.body?.codespaces) ? r.body.codespaces : [];
    const vms = arr.map(c => ({
      id: String(c.name || c.id),
      slug: String(c.name || ''),
      name: `${c.repository?.full_name || '?'} / ${c.name}`,
      state: normalizeState(c.state),
      meta: [c.machine?.display_name, c.machine?.cpus ? `${c.machine.cpus} core` : null, c.prebuilt ? 'prebuild' : null].filter(Boolean).join(' · '),
      createdAt: c.created_at ? Date.parse(c.created_at) : null,
      expiresAt: null
    }));
    return { ok: true, vms };
  },

  async action(apiKey, meta, vmId, action) {
    const map = { stop: 'stop', start: 'start', delete: '' };
    if (!(action in map)) return { ok: false, error: 'Aksi gak dikenal' };
    let r;
    if (action === 'delete') {
      r = await fetchJson(`https://api.github.com/user/codespaces/${encodeURIComponent(vmId)}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'vm-manager' }
      });
    } else {
      r = await fetchJson(`https://api.github.com/user/codespaces/${encodeURIComponent(vmId)}/${action}`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'vm-manager', 'Content-Length': '0' }
      });
    }
    if (r.status === 401 || r.status === 403) return { ok: false, error: `GitHub ${r.status} — cek PAT/scope` };
    if (!r.ok && r.status !== 304 && r.status !== 202) return { ok: false, error: `GitHub HTTP ${r.status}` };
    return { ok: true };
  }
};

// ---------- Daytona ----------
const daytona = {
  id: 'daytona',
  label: 'Daytona',
  keyHint: 'API key dari app.daytona.io → Settings → API Keys',
  freeTier: 'Kredit gratis ±$200 saat daftar',
  docsUrl: 'https://app.daytona.io',
  BASES: ['https://api.daytona.io/api', 'https://app.daytona.io/api', 'https://api.daytona.com'],
  basePath(base) { return base.endsWith('/api') ? '/sandbox' : '/sandboxes'; },

  async list(apiKey, meta = {}) {
    const bases = meta.base ? [meta.base, ...this.BASES.filter(b => b !== meta.base)] : this.BASES;
    let lastErr = '';
    for (const base of bases) {
      const r = await fetchJson(`${base}${this.basePath(base)}`, {
        headers: { 'Authorization': `Bearer ${apiKey}` }
      });
      if (r.status === 401 || r.status === 403) return { ok: false, error: `API key ditolak Daytona (${r.status})` };
      if (r.status === 404) { lastErr = `${base}${this.basePath(base)} → 404`; continue; }
      if (!r.ok) return { ok: false, error: `Daytona HTTP ${r.status}: ${String(r.body).slice(0, 120)}` };
      const arr = Array.isArray(r.body) ? r.body : (Array.isArray(r.body?.items) ? r.body.items : []);
      const vms = arr.map(s => ({
        id: String(s.id || s.sandboxId || s.sandbox_id),
        name: s.name || s.id || String(s.id).slice(0, 12),
        state: normalizeState(s.state || s.status),
        meta: [s.snapshot, s.region].filter(Boolean).join(' · '),
        createdAt: s.createdAt ? Date.parse(s.createdAt) : (s.created_at ? Date.parse(s.created_at) : null),
        expiresAt: null
      }));
      return { ok: true, vms, base };
    }
    return { ok: false, error: lastErr || 'Daytona endpoint gak ditemukan' };
  },

  async action(apiKey, meta = {}, vmId, action) {
    if (!['stop', 'start', 'delete'].includes(action)) return { ok: false, error: 'Aksi gak dikenal' };
    const base = meta.base || this.BASES[0];
    const p = this.basePath(base);
    const r = await fetchJson(`${base}${p}/${encodeURIComponent(vmId)}${action === 'delete' ? '' : '/' + action}`, {
      method: action === 'delete' ? 'DELETE' : 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Length': '0' }
    });
    if (r.status === 401 || r.status === 403) return { ok: false, error: 'API key ditolak Daytona' };
    if (!r.ok && r.status !== 404) return { ok: false, error: `Daytona HTTP ${r.status}` };
    return { ok: true };
  }
};

// ---------- Freestyle ----------
const freestyle = {
  id: 'freestyle',
  label: 'Freestyle',
  keyHint: 'API key dari dash.freestyle.sh (Settings → API Keys), Bearer auth',
  freeTier: 'Plan Free $0 selamanya: 10 VM concurrent, kuota 200 vCPU-jam + 400 GiB-jam RAM + 50GB transfer per bulan (refresh)',
  docsUrl: 'https://dash.freestyle.sh',

  async list(apiKey) {
    const r = await fetchJson('https://api.freestyle.sh/v5/vms', {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    });
    if (r.status === 401 || r.status === 403) return { ok: false, error: `API key ditolak Freestyle (${r.status})` };
    if (!r.ok) return { ok: false, error: `Freestyle HTTP ${r.status}: ${String(r.body).slice(0, 120)}` };
    const arr = Array.isArray(r.body?.vms) ? r.body.vms : (Array.isArray(r.body) ? r.body : []);
    const vms = arr.map(s => {
      const res = s.resources || {};
      const resParts = [
        res.vcpu ? `${res.vcpu} vCPU` : (res.vcpus ? `${res.vcpus} vCPU` : null),
        (res.memoryGiB || res.memory) ? `${res.memoryGiB || res.memory} GiB` : null,
        (res.diskGiB || res.disk) ? `${res.diskGiB || res.disk} GB` : null
      ].filter(Boolean);
      return {
        id: String(s.id || s.slug),
        slug: s.slug || String(s.id),
        name: s.displayName || s.slug || String(s.id).slice(0, 12),
        state: normalizeState(s.state),
        meta: [s.image, ...resParts, s.egressIpv4 ? `ip:${s.egressIpv4}` : null].filter(Boolean).join(' · '),
        createdAt: s.createdAt ? Date.parse(s.createdAt) : null,
        expiresAt: null
      };
    });
    return { ok: true, vms };
  },

  async action(apiKey, meta, vmId, action) {
    if (!['start', 'stop', 'delete'].includes(action)) return { ok: false, error: 'Aksi gak dikenal' };
    let r;
    if (action === 'delete') {
      r = await fetchJson(`https://api.freestyle.sh/v5/vms/${encodeURIComponent(vmId)}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${apiKey}` }
      });
    } else if (action === 'stop') {
      r = await fetchJson(`https://api.freestyle.sh/v5/vms/${encodeURIComponent(vmId)}/pause`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Length': '0' }
      });
    } else {
      r = await fetchJson(`https://api.freestyle.sh/v5/vms/${encodeURIComponent(vmId)}/start`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Length': '0' }
      });
    }
    if (r.status === 401 || r.status === 403) return { ok: false, error: 'API key ditolak Freestyle' };
    if (!r.ok && r.status !== 404 && r.status !== 204) return { ok: false, error: `Freestyle HTTP ${r.status}` };
    return { ok: true };
  }
};

// ---------- smol machines ----------
const smol = {
  id: 'smol',
  label: 'smol machines',
  keyHint: 'API key dari smolmachines.com/console/keys (format smk_...)',
  freeTier: 'Kredit daftar sekali ($100), tanpa kartu; maks 4 mesin & 4 vCPU/mesin; filesystem persistent saat stop',
  docsUrl: 'https://smolmachines.com/console/keys',
  BASE: 'https://api.smolmachines.com',

  async list(apiKey) {
    const r = await fetchJson(`${this.BASE}/v1/machines`, {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    });
    if (r.status === 401 || r.status === 403) return { ok: false, error: `API key ditolak smol (${r.status})` };
    if (!r.ok) return { ok: false, error: `smol HTTP ${r.status}: ${String(r.body).slice(0, 120)}` };
    const arr = Array.isArray(r.body) ? r.body : (Array.isArray(r.body?.data) ? r.body.data : (Array.isArray(r.body?.machines) ? r.body.machines : []));
    const vms = arr.map(s => {
      const res = s.resources || {};
      return {
        id: String(s.id || s.machineId),
        name: s.name || String(s.id).slice(0, 14),
        state: normalizeState(s.state),
        meta: [res.cpus ? `${res.cpus} vCPU` : null, res.memoryMb ? `${res.memoryMb} MB` : null, s.ready === true ? 'ready' : null, s.image?.reference || s.image].filter(Boolean).join(' · '),
        createdAt: s.createdAt ? Date.parse(s.createdAt) : (s.created_at ? Date.parse(s.created_at) : null),
        expiresAt: null
      };
    });
    return { ok: true, vms };
  },

  async action(apiKey, meta, vmId, action) {
    if (!['stop', 'start', 'delete'].includes(action)) return { ok: false, error: 'Aksi gak dikenal' };
    const method = action === 'delete' ? 'DELETE' : 'POST';
    const r = await fetchJson(`${this.BASE}/v1/machines/${encodeURIComponent(vmId)}${action === 'delete' ? '' : '/' + action}`, {
      method,
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Length': '0' }
    });
    if (r.status === 401 || r.status === 403) return { ok: false, error: 'API key ditolak smol' };
    if (!r.ok && r.status !== 404 && r.status !== 204) return { ok: false, error: `smol HTTP ${r.status}` };
    return { ok: true };
  }
};

// ---------- Prized ----------
const prized = {
  id: 'prized',
  label: 'Prized',
  keyHint: 'API key dari prized.dev/dashboard/workspace/api-keys (format dcp_...)',
  freeTier: '$30 kredit tanpa kartu (1 box); Nano 2 vCPU/2GB = $9.86/30 hari 24/7 — setara ±90 hari dari credit',
  docsUrl: 'https://prized.dev/dashboard/workspace/api-keys',
  BASE: 'https://api.prized.dev/api/v1',

  async list(apiKey) {
    const r = await fetchJson(`${this.BASE}/boxes`, {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    });
    if (r.status === 401 || r.status === 403) return { ok: false, error: `API key ditolak Prized (${r.status})` };
    if (!r.ok) return { ok: false, error: `Prized HTTP ${r.status}: ${String(r.body).slice(0, 120)}` };
    const arr = Array.isArray(r.body) ? r.body : (Array.isArray(r.body?.boxes) ? r.body.boxes : []);
    const stateMap = { running: 'running', requested: 'starting', provisioning: 'starting', paused: 'stopped', suspended: 'stopped', asleep: 'stopped', terminated: 'stopped', deleting: 'stopped' };
    const vms = arr.map(s => ({
      id: String(s.id),
      name: s.name || String(s.id).slice(0, 12),
      state: stateMap[(s.observedState || s.state || '').toLowerCase()] || 'unknown',
      meta: [s.tier, s.region].filter(Boolean).join(' · '),
      createdAt: s.createdAt ? Date.parse(s.createdAt) : (s.created_at ? Date.parse(s.created_at) : null),
      expiresAt: null
    }));
    return { ok: true, vms };
  },

  async action(apiKey, meta, vmId, action) {
    if (!['stop', 'start', 'delete'].includes(action)) return { ok: false, error: 'Aksi gak dikenal' };
    const ep = action === 'stop' ? 'suspend' : (action === 'start' ? 'wake' : '');
    const r = await fetchJson(`${this.BASE}/boxes/${encodeURIComponent(vmId)}${ep ? '/' + ep : ''}`, {
      method: action === 'delete' ? 'DELETE' : 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Length': '0' }
    });
    if (r.status === 401 || r.status === 403) return { ok: false, error: 'API key ditolak Prized' };
    if (!r.ok && r.status !== 202 && r.status !== 204 && r.status !== 404) return { ok: false, error: `Prized HTTP ${r.status}` };
    return { ok: true };
  }
};

// ---------- Managed hosting (tanpa API — directory) ----------
const DIRECTORY = [
  { id: 'agent37', label: 'Agent37', url: 'https://www.agent37.com', rank: 1, freeTier: 'Free 1 vCPU/4GB tanpa kartu (tidur saat idle); Pro 2 vCPU/8GB $29.99/bulan', note: 'Managed, tanpa API' },
  { id: 'chelar', label: 'Chelar', url: 'https://chelar.ai', rank: 2, freeTier: 'Trial 14 hari tanpa kartu - OpenClaw hosting, Starter tidur setelah 72 jam idle', note: 'Managed, tanpa API' },
  { id: 'novita', label: 'Novita Sandbox', url: 'https://novita.ai/sandbox', rank: 3, freeTier: 'Free 2 vCPU/4GB (sesi maks 1 jam); kredit promo $100 perlu konfirmasi akun', note: 'API cuma lewat SDK/CLI novita-sandbox - REST path gak kepetakan' },
  { id: 'boxcompute', label: 'BoxCompute', url: 'https://boxcompute.ai', rank: 4, freeTier: '$5 credit 14 hari tanpa kartu; VM cloud buat agent (Malaysia)', note: 'Beta; MCP + VM, belom ada REST publik' },
  { id: 'anyscale', label: 'Anyscale', url: 'https://anyscale.com/pricing', rank: 5, freeTier: '$100 credit akun baru tanpa kartu (FAQ: no card needed, bayar cuma setelah credit habis)', note: 'Ray workloads CPU/GPU, bukan VM SSH; REST gak kepetakan' }
];
// Dibuang (wajib kartu / payment method on file): ClawPilot (trial = card required),
// LightVela (trial 1 bulan = checkout berbayar), Modal ($30/bln butuh payment method),
// Docker Sandboxes ($250 promo wajib kartu pas daftar).

// ---------- InstaBox ----------
const instabox = {
  id: 'instabox',
  label: 'InstaBox',
  keyHint: 'API key dari dashboard.instabox.sh/dashboard/api-keys (format ibk_...)',
  freeTier: 'Free permanen: 1 machine 4 vCPU/8 GiB, disk 20 GiB, pause otomatis 30 menit idle',
  docsUrl: 'https://instabox.sh/docs/security/api-keys.md',

  async list(apiKey) {
    const r = await fetchJson('https://api.instabox.sh/v1/machines', {
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Accept': 'application/json' }
    });
    if (r.status === 401 || r.status === 403) return { ok: false, error: `API key ditolak InstaBox (${r.status})` };
    if (!r.ok) return { ok: false, error: `InstaBox HTTP ${r.status}: ${String(r.body).slice(0, 120)}` };
    const arr = Array.isArray(r.body) ? r.body : (Array.isArray(r.body?.machines) ? r.body.machines : (Array.isArray(r.body?.data) ? r.body.data : []));
    const vms = arr.map(s => {
      const spec = s.spec || s.size || {};
      return {
        id: String(s.id || s.machineId),
        name: s.name || String(s.id).slice(0, 14),
        state: normalizeState(s.state || s.status),
        meta: [spec.vcpus ? `${spec.vcpus} vCPU` : null, spec.memMiB ? `${spec.memMiB} MB` : (spec.memoryGiB ? `${spec.memoryGiB} GiB` : null), s.templateId].filter(Boolean).join(' · '),
        createdAt: s.createdAt ? Date.parse(s.createdAt) : (s.created_at ? Date.parse(s.created_at) : null),
        expiresAt: null
      };
    });
    return { ok: true, vms };
  },

  async action(apiKey, meta, vmId, action) {
    if (!['stop', 'start', 'resume', 'suspend', 'delete'].includes(action)) return { ok: false, error: 'Aksi gak dikenal' };
    // InstaBox: suspend=pause (files+memory kept), resume, DELETE /v1/machines/{id} + X-Confirm-Delete
    const H = { 'Authorization': `Bearer ${apiKey}`, 'Idempotency-Key': `mgr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` };
    let method = 'POST', path = '';
    if (action === 'delete') { method = 'DELETE'; H['X-Confirm-Delete'] = String(vmId); }
    else if (action === 'stop' || action === 'suspend') path = '/suspend';
    else path = '/resume';
    const r = await fetchJson(`https://api.instabox.sh/v1/machines/${encodeURIComponent(vmId)}${path}`, {
      method, headers: H, body: method === 'POST' ? '{}' : undefined
    });
    if (r.status === 401 || r.status === 403) return { ok: false, error: 'API key ditolak InstaBox' };
    if (r.status === 409 && action === 'delete') return { ok: false, error: 'InstaBox: konfirmasi delete ditolak (409)' };
    if (!r.ok && r.status !== 404 && r.status !== 204) return { ok: false, error: `InstaBox HTTP ${r.status}` };
    return { ok: true };
  }
};

// ---------- Oblien ----------
const oblien = {
  id: 'oblien',
  label: 'Oblien',
  keyHint: 'Client ID + Client Secret dari oblien.com/dashboard → Settings → API Credentials',
  freeTier: 'Free tier no-card; workspaces microVM (CPU 0.1-12, RAM 128MB-64GB, sesuai plan)',
  docsUrl: 'https://oblien.com/docs/api',

  async list(apiKey) {
    // apiKey = "clientId:clientSecret" (disimpan combined)
    const [clientId, ...rest] = String(apiKey || '').split(':');
    const clientSecret = rest.join(':');
    if (!clientId || !clientSecret) return { ok: false, error: 'Format key Oblien: clientId:clientSecret' };
    const r = await fetchJson('https://api.oblien.com/v1/vms?limit=50', {
      headers: { 'X-Client-ID': clientId, 'X-Client-Secret': clientSecret, 'Accept': 'application/json' }
    });
    if (r.status === 401 || r.status === 403) return { ok: false, error: `Credentials ditolak Oblien (${r.status})` };
    if (!r.ok) return { ok: false, error: `Oblien HTTP ${r.status}: ${String(r.body).slice(0, 120)}` };
    const j = r.body || {};
    const arr = Array.isArray(j.vms) ? j.vms : (Array.isArray(j.workspaces) ? j.workspaces : (Array.isArray(j.data) ? j.data : []));
    const vms = arr.map(s => ({
      id: String(s.id || s.vmId),
      name: s.name || s.slug || String(s.id).slice(0, 14),
      state: normalizeState(s.state || s.status),
      meta: [s.config?.cpus ? `${s.config.cpus} vCPU` : null, s.config?.memory_mb ? `${s.config.memory_mb} MB` : null, s.mode, s.image].filter(Boolean).join(' · '),
      createdAt: s.createdAt ? Date.parse(s.createdAt) : (s.created_at ? Date.parse(s.created_at) : null),
      expiresAt: null
    }));
    return { ok: true, vms };
  },

  async action(apiKey, meta, vmId, action) {
    if (!['stop', 'start', 'delete'].includes(action)) return { ok: false, error: 'Aksi gak dikenal' };
    const [clientId, ...rest] = String(apiKey || '').split(':');
    const clientSecret = rest.join(':');
    const H = { 'X-Client-ID': clientId, 'X-Client-Secret': clientSecret };
    const method = action === 'delete' ? 'DELETE' : 'POST';
    const path = action === 'delete' ? '' : `/${action}`;
    const r = await fetchJson(`https://api.oblien.com/v1/vms/${encodeURIComponent(vmId)}${path}`, {
      method, headers: H, body: method === 'POST' ? '{}' : undefined
    });
    if (r.status === 401 || r.status === 403) return { ok: false, error: 'Credentials ditolak Oblien' };
    if (!r.ok && r.status !== 404 && r.status !== 204) return { ok: false, error: `Oblien HTTP ${r.status}` };
    return { ok: true };
  }
};

// ---------- The Vibe Hosting ----------
const vibehosting = {
  id: 'vibehosting',
  label: 'The Vibe Hosting',
  keyHint: 'API key vibe_... dari POST /create (anonymous OK, no card, no captcha)',
  freeTier: '$0.90/bulan free credit anonim; 256 MB RAM ceiling (2 GB kalau verified); RAM $0.005/GB-hr',
  docsUrl: 'https://thevibehosting.com/api',

  async list(apiKey) {
    const r = await fetchJson('https://thevibehosting.com/servers', {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    });
    if (r.status === 401 || r.status === 403) return { ok: false, error: `API key ditolak VibeHosting (${r.status})` };
    if (!r.ok) return { ok: false, error: `VibeHosting HTTP ${r.status}: ${String(r.body).slice(0, 120)}` };
    const arr = Array.isArray(r.body) ? r.body : (Array.isArray(r.body?.servers) ? r.body.servers : []);
    const vms = arr.map(s => ({
      id: String(s.id),
      name: s.subdomain || String(s.id).slice(0, 14),
      state: normalizeState(s.suspended ? 'suspended' : (s.state || 'unknown')),
      meta: [s.never_sleep ? 'never-sleep' : 'sleeps', s.usage?.disk_mb_used != null ? `disk ${s.usage.disk_mb_used} MB` : null].filter(Boolean).join(' · '),
      createdAt: s.created_at ? Date.parse(s.created_at) : null,
      expiresAt: null
    }));
    return { ok: true, vms };
  },

  async action(apiKey, meta, vmId, action) {
    if (!['stop', 'start', 'delete'].includes(action)) return { ok: false, error: 'Aksi gak dikenal' };
    let method, path;
    if (action === 'delete') { method = 'DELETE'; path = ''; }
    else if (action === 'stop') { method = 'POST'; path = '/sleep'; }
    else { method = 'POST'; path = '/wake'; }
    const r = await fetchJson(`https://thevibehosting.com/servers/${encodeURIComponent(vmId)}${path}`, {
      method,
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Length': '0' }
    });
    if (r.status === 401 || r.status === 403) return { ok: false, error: 'API key ditolak VibeHosting' };
    if (!r.ok && r.status !== 404 && r.status !== 204) return { ok: false, error: `VibeHosting HTTP ${r.status}` };
    return { ok: true };
  }
};

function listDirectory() { return DIRECTORY; }

// ============ CAPS + CREATE + SSH INFO (layer multi-provider) ============
// Aturan: cuma provider yang ngasih akses ke mesin Linux persistent (SSH langsung,
// atau exec API + raw TCP tunnel) yang masuk katalog. Sandbox ephemeral & PaaS udah dibuang.
const CAPS = {
  codespaces:  { ssh: true, exec: true,  note: 'SSH lewat `gh codespace ssh`; butuh repo' },
  daytona:     { ssh: true, exec: true,  note: 'ssh-access endpoint: sshCommand + token' },
  freestyle:   { ssh: true, exec: true,  note: 'ssh <slug>:<token>@beta-ssh.freestyle.sh' },
  prized:      { ssh: true, exec: true,  note: 'SSH cert via CLI `prized ssh <box>`; exec REST ada' },
  instabox:    { ssh: true, exec: true,  note: 'ssh-tokens: ssh -p <port> <token>@<host>' },
  oblien:      { ssh: true, exec: true,  note: 'ssh_access di config + /vms/:id/ssh' },
  vibehosting: { ssh: true, exec: true,  note: 'root Linux penuh; GET /servers/{id}/ssh' },
  // smol cloud: exec API + published port cuma HTTP ingress, gak ada raw TCP/SSH.
  smol:        { ssh: false, exec: true, note: 'Cuma exec API + HTTP ingress — gak bisa SSH kayak boxd' }
};

const SIZES = {
  codespaces: [
    { id: 'basicLinux32gb',    label: '2 vCPU · 8 GB · 32 GB disk' },
    { id: 'standardLinux32gb', label: '4 vCPU · 16 GB · 32 GB disk' }
  ],
  daytona: [
    { id: 'cpu-1', label: '1 vCPU', cpu: 1 },
    { id: 'cpu-2', label: '2 vCPU', cpu: 2 },
    { id: 'cpu-4', label: '4 vCPU', cpu: 4 }
  ],
  freestyle: [
    { id: 'freestyle/ubuntu-sm', label: '2 vCPU · 4 GiB · 16 GB (Ubuntu)' },
    { id: 'freestyle/ubuntu',    label: '4 vCPU · 8 GiB · 32 GB (default, plafon Free)' },
    { id: 'freestyle/ubuntu-lg', label: '8 vCPU · 16 GiB · 64 GB' },
    { id: 'freestyle/kali',      label: '4 vCPU · 8 GiB · 32 GB (Kali 2026.3)' },
    { id: 'freestyle/busybox',   label: '1 vCPU · 128 MiB · 1 GB (minimal)' }
  ],
  prized: [
    { id: 'nano',  label: 'nano (terkecil)' },
    { id: 'micro', label: 'micro' },
    { id: 'lite',  label: 'lite' },
    { id: 'flow',  label: 'flow' },
    { id: 'pro',   label: 'pro' },
    { id: 'max',   label: 'max' },
    { id: 'ultra', label: 'ultra' }
  ],
  instabox: [
    { id: '2x4096',  label: '2 vCPU · 4 GiB', vcpus: 2, memMiB: 4096 },
    { id: '4x8192',  label: '4 vCPU · 8 GiB (default Free)', vcpus: 4, memMiB: 8192 },
    { id: '8x16384', label: '8 vCPU · 16 GiB', vcpus: 8, memMiB: 16384 }
  ],
  oblien: [
    { id: '1x1024', label: '1 vCPU · 1024 MB', cpus: 1, memory_mb: 1024 },
    { id: '2x2048', label: '2 vCPU · 2048 MB', cpus: 2, memory_mb: 2048 },
    { id: '4x4096', label: '4 vCPU · 4096 MB', cpus: 4, memory_mb: 4096 }
  ],
  vibehosting: [
    { id: 'default', label: 'Auto (RAM ikut ceiling tier akun)' }
  ],
  smol: [
    { id: '1x256',  label: '1 vCPU · 256 MB · 10 GB disk', cpus: 1, memoryMb: 256,  diskGb: 10 },
    { id: '1x1024', label: '1 vCPU · 1 GB · 20 GB disk',   cpus: 1, memoryMb: 1024, diskGb: 20 },
    { id: '2x2048', label: '2 vCPU · 2 GB · 20 GB disk',   cpus: 2, memoryMb: 2048, diskGb: 20 },
    { id: '4x4096', label: '4 vCPU · 4 GB · 40 GB disk (plafon no-card)', cpus: 4, memoryMb: 4096, diskGb: 40 }
  ]
};

function pickSize(adapter, spec) {
  const list = SIZES[adapter] || [];
  if (!list.length) return null;
  return list.find(s => s.id === (spec.size || spec.sizeId)) || list[0];
}

const CREATE = {
  // smol machines — POST /v1/machines (source OCI image, machine:create scope)
  async smol(apiKey, meta, spec) {
    const size = pickSize('smol', spec);
    const body = {
      source: { type: 'image', reference: spec.image || 'alpine' },
      resources: { cpus: size ? size.cpus : 1, memoryMb: size ? size.memoryMb : 256 },
      network: { mode: 'open' }
    };
    if (size && size.diskGb) body.resources.diskGb = size.diskGb;
    const nm = slugify(spec.name);
    if (nm) body.name = nm;
    if (spec.workdir) body.workdir = spec.workdir;
    if (spec.autoStopSeconds != null) body.autoStopSeconds = spec.autoStopSeconds;
    if (spec.ttlSeconds != null) body.ttlSeconds = spec.ttlSeconds;
    if (spec.command) body.command = spec.command;
    const r = await fetchJson('https://api.smolmachines.com/v1/machines', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (r.status === 403) return { ok: false, error: 'smol 403 — API key gak punya scope machine:create' };
    if (r.status === 402) return { ok: false, error: 'smol 402 — kredit habis / tenant suspended' };
    if (r.status === 409) return { ok: false, error: 'smol 409 — nama mesin udah dipakai' };
    if (r.status === 422) return { ok: false, error: `smol 422 — kuota/capacity: ${errMsg(r.body, r.status)}` };
    if (!r.ok && ![200, 201].includes(r.status)) return { ok: false, error: errMsg(r.body, r.status) };
    const m = r.body?.machine || r.body || {};
    const id = String(m.id || m.machineId || '');
    if (!id) return { ok: false, error: 'smol: gak ada machine id di respons create' };
    return {
      ok: true,
      vm: {
        id,
        name: m.name || nm || id.slice(0, 14),
        state: normalizeState(m.state || 'stopped'),
        meta: [body.resources.cpus + ' vCPU', body.resources.memoryMb + ' MB', body.source.reference].filter(Boolean).join(' · '),
        raw: m
      }
    };
  },

  // The Vibe Hosting — POST /create (Bearer = bikin server baru di akun yang sama)
  async vibehosting(apiKey, meta, spec) {
    const body = {};
    if (spec.neverSleep) body.never_sleep = true;
    const r = await fetchJson('https://thevibehosting.com/create', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!r.ok) return { ok: false, error: errMsg(r.body, r.status) };
    const j = r.body || {};
    const srv = j.server || j;
    const id = String(srv.id || j.id || '');
    if (!id) return { ok: false, error: 'VibeHosting: gak ada id di respons create' };
    return {
      ok: true,
      vm: {
        id,
        name: srv.subdomain || spec.name || id.slice(0, 14),
        state: normalizeState(srv.state || 'running'),
        meta: [srv.subdomain, srv.never_sleep ? 'never-sleep' : null].filter(Boolean).join(' · '),
        raw: srv
      },
      secret: srv.ssh_private_key || j.ssh_private_key || null,
      ssh: srv.ssh || j.ssh || null
    };
  },

  // Freestyle — POST /v5/vms (firewall wajib; resource nempel di snapshot)
  async freestyle(apiKey, meta, spec) {
    const size = pickSize('freestyle', spec);
    const body = {
      firewall: { rules: [{ action: 'allow', source: {}, destination: { public: true } }] }
    };
    if (size) body.snapshotId = size.id;
    const slug = slugify(spec.name);
    if (slug) body.slug = slug;
    if (spec.displayName) body.displayName = spec.displayName;
    if (spec.idleTimeoutSeconds != null) body.idleTimeoutSeconds = spec.idleTimeoutSeconds;
    if (spec.ttlSeconds != null) body.ttlSeconds = spec.ttlSeconds;
    const r = await fetchJson('https://api.freestyle.sh/v5/vms', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!r.ok && ![200, 201, 202].includes(r.status)) return { ok: false, error: errMsg(r.body, r.status) };
    const j = r.body || {};
    const vm = j.vm || j;
    const id = String(vm.id || vm.vmId || '');
    if (!id) return { ok: false, error: 'Freestyle: gak ada vm id di respons create' };
    return {
      ok: true,
      vm: {
        id,
        slug: vm.slug || slug || null,
        name: vm.displayName || vm.slug || id.slice(0, 14),
        state: normalizeState(vm.state || 'starting'),
        meta: [size ? `${size.vcpu || '?'} vCPU` : null, vm.snapshotId || (size && size.id)].filter(Boolean).join(' · '),
        raw: vm
      }
    };
  },

  // Prized — POST /api/v1/boxes (butuh Idempotency-Key)
  async prized(apiKey, meta, spec) {
    const size = pickSize('prized', spec);
    const body = {};
    if (size) body.tier = size.id;
    const nm = slugify(spec.name);
    if (nm) body.name = nm;
    if (spec.region) body.region = spec.region;
    if (spec.ttlMinutes != null) body.ttlMinutes = spec.ttlMinutes;
    if (spec.autoPauseMin != null) body.autoPauseMin = spec.autoPauseMin;
    const r = await fetchJson('https://api.prized.dev/api/v1/boxes', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idemKey('prized')
      },
      body: JSON.stringify(body)
    });
    if (!r.ok && ![200, 201, 202].includes(r.status)) return { ok: false, error: errMsg(r.body, r.status) };
    const j = r.body || {};
    const box = j.box || j;
    const id = String(box.id || '');
    if (!id) return { ok: false, error: 'Prized: gak ada box id di respons create' };
    return {
      ok: true,
      vm: {
        id,
        name: box.hostname || box.name || nm || id.slice(0, 14),
        state: normalizeState(box.observedState || box.state || 'requested'),
        meta: [box.tier || (size && size.id), box.region].filter(Boolean).join(' · '),
        raw: box
      }
    };
  },

  // InstaBox — POST /v1/machines + ssh token beneran (raw SSH)
  async instabox(apiKey, meta, spec) {
    const size = pickSize('instabox', spec);
    const body = { desiredState: 'running' };
    const nm = slugify(spec.name);
    if (nm) body.name = nm;
    if (size) { body.vcpus = size.vcpus; body.memMiB = size.memMiB; }
    if (spec.templateId) body.templateId = spec.templateId;
    if (spec.persistentDiskGiB != null) body.persistentDiskGiB = spec.persistentDiskGiB;
    if (spec.autoSuspendAfterSeconds != null) body.autoSuspendAfterSeconds = spec.autoSuspendAfterSeconds;
    const r = await fetchJson('https://api.instabox.sh/v1/machines', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idemKey('instabox')
      },
      body: JSON.stringify(body)
    });
    if (!r.ok && ![200, 201, 202].includes(r.status)) return { ok: false, error: errMsg(r.body, r.status) };
    const j = r.body || {};
    const m = j.machine || j;
    const id = String(m.id || '');
    if (!id) return { ok: false, error: 'InstaBox: gak ada machine id di respons create' };
    return {
      ok: true,
      vm: {
        id,
        name: m.name || nm || id.slice(0, 14),
        state: normalizeState(m.state || m.desiredState || 'starting'),
        meta: [size ? `${size.vcpus} vCPU · ${size.memMiB} MB` : null, m.templateId].filter(Boolean).join(' · '),
        raw: m
      }
    };
  },

  // Oblien — POST /v1/vms (clientId:clientSecret, ssh_access di config)
  async oblien(apiKey, meta, spec) {
    const [clientId, ...rest] = String(apiKey || '').split(':');
    const clientSecret = rest.join(':');
    if (!clientId || !clientSecret) return { ok: false, error: 'Format key Oblien: clientId:clientSecret' };
    const size = pickSize('oblien', spec);
    const cfg = { ssh_access: true, restart_policy: 'always' };
    if (size) { cfg.cpus = size.cpus; cfg.memory_mb = size.memory_mb; }
    if (spec.diskSizeMb != null) cfg.disk_size_mb = spec.diskSizeMb;
    const body = { name: spec.name || `zuxin-${Date.now().toString(36)}`, mode: 'permanent', config: cfg };
    if (spec.image) body.image = spec.image;
    if (spec.namespace) body.namespace = spec.namespace;
    const r = await fetchJson('https://api.oblien.com/v1/vms', {
      method: 'POST',
      headers: { 'X-Client-ID': clientId, 'X-Client-Secret': clientSecret, 'Content-Type': 'application/json', 'Idempotency-Key': idemKey('oblien') },
      body: JSON.stringify(body)
    });
    if (!r.ok && ![200, 201, 202].includes(r.status)) return { ok: false, error: errMsg(r.body, r.status) };
    const j = r.body || {};
    const vm = j.vm || j;
    const id = String(vm.id || vm.vmId || '');
    if (!id) return { ok: false, error: 'Oblien: gak ada vm id di respons create' };
    return {
      ok: true,
      vm: {
        id,
        name: vm.name || vm.slug || body.name,
        state: normalizeState(vm.state || vm.status || 'queued'),
        meta: [size ? `${size.cpus} vCPU · ${size.memory_mb} MB` : null, vm.mode || 'permanent'].filter(Boolean).join(' · '),
        raw: vm
      }
    };
  },

  // Daytona — POST /sandbox (base dinamis dari meta)
  async daytona(apiKey, meta, spec) {
    const base = meta.base || 'https://api.daytona.io/api';
    const size = pickSize('daytona', spec);
    const body = {};
    if (spec.name) body.name = spec.name;
    if (spec.snapshot) body.snapshot = spec.snapshot;
    if (size && size.cpu) body.cpu = size.cpu;
    if (spec.target) body.target = spec.target;
    const path = base.endsWith('/api') ? '/sandbox' : '/sandboxes';
    const r = await fetchJson(`${base}${path}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!r.ok && ![200, 201, 202].includes(r.status)) return { ok: false, error: errMsg(r.body, r.status) };
    const j = r.body || {};
    const sb = j.sandbox || j;
    const id = String(sb.id || sb.sandboxId || '');
    if (!id) return { ok: false, error: 'Daytona: gak ada sandbox id di respons create' };
    return {
      ok: true,
      vm: {
        id,
        name: sb.name || spec.name || id.slice(0, 14),
        state: normalizeState(sb.state || sb.status || 'creating'),
        meta: [sb.snapshot, sb.target || sb.region, size ? `${size.cpu} vCPU` : null].filter(Boolean).join(' · '),
        raw: sb
      }
    };
  },

  // GitHub Codespaces — butuh repo (owner/repo) + ref
  async codespaces(apiKey, meta, spec) {
    const repo = String(spec.repo || meta.repo || '').trim();
    if (!repo || !repo.includes('/')) return { ok: false, error: 'Codespaces: wajib isi repo (owner/repo)' };
    const size = pickSize('codespaces', spec);
    const body = { ref: spec.ref || 'main' };
    // GitHub API nerima `machine` sebagai NAMA string (mis. basicLinux32gb), bukan objek preset.
    if (size) body.machine = size.id;
    if (spec.devcontainerProfile) body.devcontainer_profile = spec.devcontainerProfile;
    const r = await fetchJson(`https://api.github.com/repos/${repo}/codespaces`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'vm-manager' },
      body: JSON.stringify(body)
    });
    if (!r.ok && ![200, 201, 202].includes(r.status)) return { ok: false, error: errMsg(r.body, r.status) };
    const cs = r.body || {};
    const id = String(cs.name || cs.id || '');
    if (!id) return { ok: false, error: 'Codespaces: gak ada nama codespace di respons' };
    return {
      ok: true,
      vm: {
        id,
        name: cs.name || id,
        state: normalizeState(cs.state || 'Starting'),
        meta: [cs.repository?.full_name, size ? size.label : null].filter(Boolean).join(' · '),
        raw: cs
      }
    };
  }
};

const SSH_INFO = {
  // Freestyle: mint identity scoped ke VM, terus token → ssh <slug>:<token>@beta-ssh.freestyle.sh
  async freestyle(apiKey, meta, vm) {
    const H = { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
    const ident = await fetchJson('https://api.freestyle.sh/v5/identities', {
      method: 'POST', headers: H, body: JSON.stringify({ managed: false })
    });
    if (!ident.ok) return { ok: false, error: `Freestyle identity gagal: ${errMsg(ident.body, ident.status)}` };
    const identityId = ident.body?.identity?.id || ident.body?.id;
    if (!identityId) return { ok: false, error: 'Freestyle: gak ada identity id' };
    const grant = await fetchJson(`https://api.freestyle.sh/v5/identities/${identityId}/permissions/vm`, {
      method: 'POST', headers: H, body: JSON.stringify({ vmId: vm.id })
    });
    if (!grant.ok) return { ok: false, error: `Freestyle grant VM gagal: ${errMsg(grant.body, grant.status)}` };
    const tok = await fetchJson(`https://api.freestyle.sh/v5/identities/${identityId}/tokens`, {
      method: 'POST', headers: H, body: JSON.stringify({})
    });
    if (!tok.ok) return { ok: false, error: `Freestyle token gagal: ${errMsg(tok.body, tok.status)}` };
    const token = tok.body?.token || tok.body?.accessToken?.value;
    if (!token) return { ok: false, error: 'Freestyle: token gak ada di respons' };
    const host = vm.slug || vm.id;
    return {
      ok: true,
      user: host,
      host: 'beta-ssh.freestyle.sh',
      port: 22,
      token,
      command: `ssh ${host}:${token}@beta-ssh.freestyle.sh`,
      note: 'Token cuma muncul sekali. User Linux lain: ssh <slug>+<user>:<token>@beta-ssh.freestyle.sh'
    };
  },

  // Vibe Hosting: GET /servers/{id}/ssh udah balikin perintah lengkap
  async vibehosting(apiKey, meta, vm) {
    const r = await fetchJson(`https://thevibehosting.com/servers/${encodeURIComponent(vm.id)}/ssh`, {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    });
    if (!r.ok) return { ok: false, error: errMsg(r.body, r.status) };
    const j = r.body || {};
    return {
      ok: true,
      user: j.user || 'root',
      host: j.host || null,
      port: j.port || 22,
      command: j.ssh || j.command || (j.host ? `ssh -p ${j.port || 22} ${j.user || 'root'}@${j.host}` : null),
      note: j.subdomain ? `Subdomain: ${j.subdomain}` : null
    };
  },

  // InstaBox: token SSH beneran (ssh -p <port> <token>@<host>)
  async instabox(apiKey, meta, vm) {
    const r = await fetchJson(`https://api.instabox.sh/v1/machines/${encodeURIComponent(vm.id)}/ssh-tokens`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'zuxin-manager', ttlSeconds: 2592000 })
    });
    if (!r.ok) return { ok: false, error: errMsg(r.body, r.status) };
    const j = r.body || {};
    const t = j.token || j;
    return {
      ok: true,
      user: t.token || null,
      host: t.host || null,
      port: t.port || 22,
      token: t.token || null,
      command: t.command || (t.host ? `ssh -p ${t.port || 22} ${t.token}@${t.host}` : null),
      expiresAt: t.expiresAt ? Date.parse(t.expiresAt) : null,
      fingerprint: t.hostKeyFingerprint || null,
      note: 'Token maksimal 30 hari.'
    };
  },

  // Daytona: ssh-access balikin sshCommand + token
  async daytona(apiKey, meta, vm) {
    const base = meta.base || 'https://api.daytona.io/api';
    const path = base.endsWith('/api') ? '/sandbox' : '/sandboxes';
    const r = await fetchJson(`${base}${path}/${encodeURIComponent(vm.id)}/ssh-access`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: '{}'
    });
    if (!r.ok) return { ok: false, error: errMsg(r.body, r.status) };
    const j = r.body || {};
    const a = j.sshAccess || j;
    return {
      ok: true,
      user: a.token ? 'token' : null,
      host: a.host || null,
      port: a.port || 22,
      token: a.token || null,
      command: a.sshCommand || a.command || null,
      expiresAt: a.expiresAt ? Date.parse(a.expiresAt) : null,
      note: 'Akses SSH bisa dicabut lewat DELETE /ssh-access.'
    };
  },

  // Oblien: status SSH + enable kalau belum nyala
  async oblien(apiKey, meta, vm) {
    const [clientId, ...rest] = String(apiKey || '').split(':');
    const clientSecret = rest.join(':');
    if (!clientId || !clientSecret) return { ok: false, error: 'Format key Oblien: clientId:clientSecret' };
    const H = { 'X-Client-ID': clientId, 'X-Client-Secret': clientSecret, 'Content-Type': 'application/json' };
    let st = await fetchJson(`https://api.oblien.com/v1/vms/${encodeURIComponent(vm.id)}/ssh`, { headers: H });
    if (st.status === 404 || (st.ok && st.body && st.body.enabled === false)) {
      await fetchJson(`https://api.oblien.com/v1/vms/${encodeURIComponent(vm.id)}/ssh/enable`, { method: 'POST', headers: H, body: '{}' });
      st = await fetchJson(`https://api.oblien.com/v1/vms/${encodeURIComponent(vm.id)}/ssh`, { headers: H });
    }
    if (!st.ok) return { ok: false, error: errMsg(st.body, st.status) };
    const j = st.body || {};
    const s = j.ssh || j;
    return {
      ok: true,
      user: s.user || 'root',
      host: s.host || s.ip || vm.raw?.ip || null,
      port: s.port || 22,
      command: s.command || (s.host || s.ip ? `ssh -p ${s.port || 22} ${s.user || 'root'}@${s.host || s.ip}` : null),
      note: 'Password/authorized key bisa di-set via POST /vms/:id/ssh/password dan /ssh/key.'
    };
  },

  // Prized: SSH lewat CLI + cert, exec REST juga ada
  async prized(apiKey, meta, vm) {
    const name = vm.name || vm.raw?.hostname || vm.id;
    return {
      ok: true,
      user: 'root',
      host: null,
      port: 22,
      command: `prized ssh ${name}`,
      note: 'Prized pakai SSH certificate via CLI (`prized login --token-stdin` dulu). REST-nya cuma exec (`POST /exec`), gak ada endpoint token SSH.'
    };
  },

  // Codespaces: SSH lewat gh CLI
  async codespaces(apiKey, meta, vm) {
    return {
      ok: true,
      user: 'codespace',
      host: null,
      port: 22,
      command: `gh codespace ssh -c ${vm.slug || vm.id}`,
      note: 'Butuh GitHub CLI login (gh auth login / GH_TOKEN) + SSH key yang terdaftar di GitHub. Untuk remote cmd: gh codespace ssh -c <name> -- "<cmd>".'
    };
  }
};

// Hanya provider yang ngasih akses ke mesin Linux persistent (SSH, atau exec API),
// DAN yang free tier-nya jalan tanpa kartu. Yang dibuang:
//  - sandbox ephemeral / PaaS: E2B, Blaxel, Sprites, Tensorlake, Vercel, Render, HF Spaces, Railway, Isorun
//  - Morph: tier Free = 0 MCU (harus beli credit / kartu dulu buat bisa compute)
const ADAPTERS = { smol, vibehosting, prized, daytona, freestyle, instabox, oblien, codespaces };

// Field ekstra per provider buat form create VM (selain nama + ukuran).
// Route server cuma nerima key yang didaftar di sini — sisanya di-drop.
const CREATE_FIELDS = {
  codespaces: [
    { key: 'repo', label: 'Repo (owner/repo)', required: true, placeholder: 'owner/repo' },
    { key: 'ref', label: 'Ref', placeholder: 'main' }
  ],
  daytona: [
    { key: 'snapshot', label: 'Snapshot', placeholder: 'ubuntu' },
    { key: 'target', label: 'Target/region', placeholder: 'us' }
  ],
  smol: [
    { key: 'image', label: 'Image OCI', placeholder: 'alpine / python:3.12-alpine' },
    { key: 'autoStopSeconds', label: 'Auto-stop (detik)', type: 'number', placeholder: 'kosong = nyala terus' }
  ],
  prized: [
    { key: 'region', label: 'Region', placeholder: 'kosong = default provider' },
    { key: 'ttlMinutes', label: 'TTL (menit)', type: 'number', placeholder: 'kosong = tanpa TTL' }
  ],
  instabox: [
    { key: 'templateId', label: 'Template ID', placeholder: 'kosong = default' }
  ],
  oblien: [
    { key: 'image', label: 'Image', placeholder: 'ubuntu-24.04' },
    { key: 'namespace', label: 'Namespace', placeholder: 'kosong = default' }
  ],
  vibehosting: [
    { key: 'neverSleep', label: 'Never sleep', type: 'checkbox' }
  ]
};

// Tempel caps/sizes/create/sshInfo/createFields ke tiap adapter
Object.entries(ADAPTERS).forEach(([id, a]) => {
  a.caps = CAPS[id] || { ssh: false, exec: false, note: 'Kemampuan belum dipetakan' };
  a.sizes = SIZES[id] || [];
  a.createFields = CREATE_FIELDS[id] || [];
  if (CREATE[id]) a.create = (apiKey, meta, spec) => CREATE[id](apiKey, meta, spec);
  if (SSH_INFO[id]) a.sshInfo = (apiKey, meta, vm) => SSH_INFO[id](apiKey, meta, vm);
});

function getAdapter(id) {
  return ADAPTERS[id] || null;
}

function listAdapters() {
  return Object.values(ADAPTERS).map(a => ({
    id: a.id,
    label: a.label,
    keyHint: a.keyHint,
    freeTier: a.freeTier,
    docsUrl: a.docsUrl,
    ssh: !!(a.caps && a.caps.ssh),
    exec: !!(a.caps && a.caps.exec),
    creatable: typeof a.create === 'function',
    sizes: a.sizes || [],
    createFields: a.createFields || [],
    capsNote: (a.caps && a.caps.note) || null
  }));
}

module.exports = { getAdapter, listAdapters, listDirectory, normalizeState };