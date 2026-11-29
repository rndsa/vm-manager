const dbHelper = require('./db');
const { encryptSecret, decryptSecret } = require('./auth');

const db = dbHelper.db;

db.exec(`
  CREATE TABLE IF NOT EXISTS provider_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    label TEXT,
    api_key_enc TEXT NOT NULL,
    meta TEXT DEFAULT '{}',
    created_at INTEGER NOT NULL,
    last_check INTEGER,
    last_error TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_provider_accounts_provider ON provider_accounts(provider);
`);

function maskKey(key) {
  const k = String(key || '');
  if (k.length <= 10) return k.slice(0, 3) + '***';
  return k.slice(0, 6) + '***' + k.slice(-4);
}

function listAccounts() {
  return db.prepare('SELECT id, provider, label, api_key_enc, meta, created_at, last_check, last_error FROM provider_accounts ORDER BY id DESC').all()
    .map(r => {
      const raw = decryptSecret(r.api_key_enc) || '';
      return {
        id: r.id,
        provider: r.provider,
        label: r.label || r.provider,
        keyMasked: maskKey(raw),
        meta: JSON.parse(r.meta || '{}'),
        createdAt: r.created_at,
        lastCheck: r.last_check,
        lastError: r.last_error
      };
    });
}

function addAccount({ provider, label, apiKey, meta = {} }) {
  const enc = encryptSecret(apiKey);
  if (!enc) throw new Error('API key kosong');
  const info = db.prepare('INSERT INTO provider_accounts (provider, label, api_key_enc, meta, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(provider, label || provider, enc, JSON.stringify(meta), Date.now());
  return info.lastInsertRowid;
}

function deleteAccount(id) {
  db.prepare('DELETE FROM provider_accounts WHERE id = ?').run(id);
}

function getAccount(id) {
  const r = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(id);
  if (!r) return null;
  return {
    id: r.id,
    provider: r.provider,
    label: r.label,
    apiKey: decryptSecret(r.api_key_enc) || '',
    meta: JSON.parse(r.meta || '{}'),
    createdAt: r.created_at
  };
}

function touchAccount(id, { lastCheck, lastError }) {
  db.prepare('UPDATE provider_accounts SET last_check = ?, last_error = ? WHERE id = ?')
    .run(lastCheck || Date.now(), lastError || null, id);
}

function countAccounts() {
  return db.prepare('SELECT COUNT(*) AS n FROM provider_accounts').get().n;
}

module.exports = { listAccounts, addAccount, deleteAccount, getAccount, touchAccount, countAccounts, maskKey };
