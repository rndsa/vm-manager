const dbHelper = require('./db');

const db = dbHelper.db;

db.exec(`
  CREATE TABLE IF NOT EXISTS provider_sessions (
    provider TEXT PRIMARY KEY,
    cookie_enc TEXT NOT NULL,
    last_verified_at INTEGER,
    last_error TEXT,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS free_vps (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    hostname TEXT,
    os TEXT,
    dc TEXT,
    ssh_ip TEXT,
    ssh_port INTEGER DEFAULT 22,
    ssh_user TEXT DEFAULT 'root',
    password_enc TEXT,
    expires_at INTEGER,
    last_renewed_at INTEGER,
    last_checked_at INTEGER,
    last_renew_result TEXT,
    status TEXT DEFAULT 'active',
    notes TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_free_vps_provider ON free_vps(provider);
  CREATE INDEX IF NOT EXISTS idx_free_vps_expires ON free_vps(expires_at);

  CREATE TABLE IF NOT EXISTS manager_kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);

function getKv(key) {
  const r = db.prepare('SELECT value FROM manager_kv WHERE key = ?').get(key);
  return r ? r.value : null;
}

function setKv(key, value) {
  db.prepare(`INSERT INTO manager_kv (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(key, String(value), Date.now());
}

function safeJsonArray(val, fallback = []) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : fallback;
    } catch (e) { return fallback; }
  }
  return fallback;
}

// ============ SESSIONS ============

function getSession(provider) {
  const row = db.prepare('SELECT * FROM provider_sessions WHERE provider = ?').get(provider);
  if (!row) return null;
  const auth = require('./auth');
  return {
    provider: row.provider,
    cookie: row.cookie_enc ? auth.decryptSecret(row.cookie_enc) : null,
    cookieEnc: row.cookie_enc,
    lastVerifiedAt: row.last_verified_at,
    lastError: row.last_error,
    updatedAt: row.updated_at
  };
}

function getRawSessionCookie(provider) {
  const row = db.prepare('SELECT cookie_enc FROM provider_sessions WHERE provider = ?').get(provider);
  if (!row) return null;
  const auth = require('./auth');
  return auth.decryptSecret(row.cookie_enc);
}

function saveSession(provider, cookie) {
  const auth = require('./auth');
  const enc = auth.encryptSecret(String(cookie || ''));
  const now = Date.now();
  db.prepare(`
    INSERT INTO provider_sessions (provider, cookie_enc, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(provider) DO UPDATE SET cookie_enc = excluded.cookie_enc, updated_at = excluded.updated_at
  `).run(provider, enc, now);
  return getSession(provider);
}

function updateSessionStatus(provider, { verifiedAt, error } = {}) {
  db.prepare(`
    UPDATE provider_sessions
    SET last_verified_at = COALESCE(?, last_verified_at),
        last_error = ?
    WHERE provider = ?
  `).run(verifiedAt || null, error || null, provider);
}

function deleteSession(provider) {
  db.prepare('DELETE FROM provider_sessions WHERE provider = ?').run(provider);
}

// ============ FREE VPS ============

function listFreeVps() {
  return db.prepare('SELECT * FROM free_vps ORDER BY provider, hostname').all().map(fmt);
}

function getFreeVps(id) {
  const row = db.prepare('SELECT * FROM free_vps WHERE id = ?').get(id);
  return row ? fmt(row) : null;
}

function upsertFreeVps({ id, provider, hostname, os, dc, expiresAt, status, notes }) {
  const now = Date.now();
  const vid = id || ('fvp_' + require('crypto').randomBytes(6).toString('hex'));
  const existing = db.prepare('SELECT id FROM free_vps WHERE id = ?').get(vid) ||
    db.prepare('SELECT id FROM free_vps WHERE provider = ? AND hostname = ?').get(provider, hostname || '');
  if (existing) {
    db.prepare(`
      UPDATE free_vps SET
        hostname = COALESCE(?, hostname),
        os = COALESCE(?, os),
        dc = COALESCE(?, dc),
        expires_at = COALESCE(?, expires_at),
        status = COALESCE(?, status),
        notes = COALESCE(?, notes),
        updated_at = ?
      WHERE id = ?
    `).run(hostname || null, os || null, dc || null, expiresAt || null, status || null, notes || null, now, existing.id);
    return getFreeVps(existing.id);
  }
  db.prepare(`
    INSERT INTO free_vps (id, provider, hostname, os, dc, expires_at, status, notes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(vid, provider, hostname || null, os || null, dc || null, expiresAt || null, status || 'active', notes || null, now, now);
  return getFreeVps(vid);
}

function updateFreeVps(id, fields) {
  const allowed = ['hostname', 'os', 'dc', 'ssh_ip', 'ssh_port', 'ssh_user', 'password_enc', 'expires_at', 'last_renewed_at', 'last_checked_at', 'last_renew_result', 'status', 'notes'];
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(fields || {})) {
    if (!allowed.includes(k)) continue;
    sets.push(`${k} = ?`);
    vals.push(v === undefined ? null : v);
  }
  if (sets.length === 0) return getFreeVps(id);
  sets.push('updated_at = ?');
  vals.push(Date.now(), id);
  db.prepare(`UPDATE free_vps SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return getFreeVps(id);
}

function deleteFreeVps(id) {
  db.prepare('DELETE FROM free_vps WHERE id = ?').run(id);
}

function getVpsSshCredentials(id) {
  const auth = require('./auth');
  const row = db.prepare('SELECT ssh_ip, ssh_port, ssh_user, password_enc FROM free_vps WHERE id = ?').get(id);
  if (!row) return null;
  return {
    host: row.ssh_ip,
    port: row.ssh_port || 22,
    username: row.ssh_user || 'root',
    password: row.password_enc ? auth.decryptSecret(row.password_enc) : null
  };
}

function fmt(row) {
  return {
    id: row.id,
    provider: row.provider,
    hostname: row.hostname,
    os: row.os,
    dc: row.dc,
    sshIp: row.ssh_ip,
    sshPort: row.ssh_port,
    sshUser: row.ssh_user,
    hasSshPassword: !!row.password_enc,
    expiresAt: row.expires_at,
    lastRenewedAt: row.last_renewed_at,
    lastCheckedAt: row.last_checked_at,
    lastRenewResult: row.last_renew_result,
    status: row.status,
    notes: row.notes,
    updatedAt: row.updated_at
  };
}

module.exports = {
  safeJsonArray,
  getSession,
  getRawSessionCookie,
  saveSession,
  updateSessionStatus,
  deleteSession,
  listFreeVps,
  getFreeVps,
  upsertFreeVps,
  updateFreeVps,
  deleteFreeVps,
  getVpsSshCredentials,
  getKv,
  setKv
};
