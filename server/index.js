const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs/promises');

require('dotenv').config({ path: path.join(__dirname, '.env') });

const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { buildUnitCorrectionValues, resolveCepCorrectionTarget } = require('./unitCorrection.cjs');
const { validateLotSplit } = require('./lotSplit.cjs');
const { isBypassRole, buildItemDepartmentFilter, buildDeptInClause, buildStockDepartmentFilter } = require('./departmentScope.cjs');
const { resolveDepoGroup, buildLotPoolFilter } = require('./depoGroup.cjs');
const { samePool, poolMembers, expandDepartments } = require('./sharedStockPool.cjs');
const { assertOwnPendingCepRequest, buildDepartmentPurchaseFilter, evaluateStockJustification } = require('./purchaseRequestPolicy.cjs');
const { assertApprovableEbysBatch, resolveEbysExportBatchId, resolveEbysRedownloadReference } = require('./ebysBatchPolicy.cjs');
const { buildMedipolTalepNo, populateMedipolWorkbook } = require('./ebysWorkbook.cjs');
const { assertReturnLot, assertConsumableLot } = require('./stockPolicy.cjs');
const { buildIsoRows, fillIsoCountForm } = require('./isoCountForm.cjs');
const { buildTrackingRows, buildDistributionRows, buildMgWorkbook } = require('./mgTrackingForm.cjs');
const { parseGs1, lookupKeys } = require('./gs1');
const { isReadOnlyAuditRole, isReadOnlyWriteBlocked } = require('./readOnlyRole.cjs');
const { normalizeImportDepartment } = require('./importDepartment.cjs');
const { createStockWriteScope } = require('./stockWriteScope.cjs');
const { registerTenderReceipts, ensureTenderReceiptsTable } = require('./tenderReceipts.cjs');

const PORT = process.env.PORT || 4000;

const MYSQL_HOST = process.env.MYSQL_HOST || 'localhost';
const MYSQL_PORT = Number(process.env.MYSQL_PORT || 3306);
const MYSQL_USER = process.env.MYSQL_USER || 'root';
const MYSQL_PASSWORD = process.env.MYSQL_PASSWORD || '';
const MYSQL_DATABASE = process.env.MYSQL_DATABASE || 'order_Tracking';

const DEFAULT_JWT_SECRET = 'change-this-in-production';
const JWT_SECRET = process.env.JWT_SECRET || DEFAULT_JWT_SECRET;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

// Fail fast in production if the JWT signing key was never configured.
// A known/default secret lets anyone forge admin tokens.
if (IS_PRODUCTION && (!process.env.JWT_SECRET || JWT_SECRET === DEFAULT_JWT_SECRET)) {
  console.error('FATAL: JWT_SECRET must be set to a strong unique value in production. Refusing to start.');
  process.exit(1);
}
if (!IS_PRODUCTION && JWT_SECRET === DEFAULT_JWT_SECRET) {
  console.warn('[security] JWT_SECRET is unset — using the insecure development default. Set JWT_SECRET before deploying.');
}

const ROLES = {
  ADMIN: 'ADMIN',
  SATINAL: 'SATINAL',
  SATINAL_LOJISTIK: 'SATINAL_LOJISTIK',
  KURUMSAL: 'KURUMSAL',
  OBSERVER: 'OBSERVER',
  LAB_TECHNICIAN: 'LAB_TECHNICIAN',
  // Full read visibility everywhere, zero operational mutation rights.
  // Deliberately absent from write allowlists; the frontend mirrors this by
  // showing audit pages without dead action buttons.
  KALITE: 'KALITE'
};

const ALL_ROLES = [
  ROLES.ADMIN,
  ROLES.SATINAL,
  ROLES.SATINAL_LOJISTIK,
  ROLES.KURUMSAL,
  ROLES.OBSERVER,
  ROLES.LAB_TECHNICIAN,
  ROLES.KALITE
];

// Department vocabulary is intentionally closed. Historical spelling variants
// are consolidated by server/migrations/2026-09-24-canonical-departments.sql.
const CANONICAL_DEPARTMENTS = Object.freeze([
  'Moleküler Genetik',
  'Moleküler Mikro',
  'SİTOGENETİK',
  'Numune Kabul'
]);
const CANONICAL_DEPARTMENT_SET = new Set(CANONICAL_DEPARTMENTS);
const isCanonicalDepartment = (value) =>
  value == null || value === '' || CANONICAL_DEPARTMENT_SET.has(String(value).trim());

const pool = mysql.createPool({
  host: MYSQL_HOST,
  port: MYSQL_PORT,
  user: MYSQL_USER,
  password: MYSQL_PASSWORD,
  database: MYSQL_DATABASE,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
});

const all = async (connOrPool, sql, params = []) => {
  const [rows] = await connOrPool.query(sql, params);
  return rows;
};

const run = async (connOrPool, sql, params = []) => {
  const [result] = await connOrPool.execute(sql, params);
  return result;
};

const toMySQLDateTime = (value) => {
  if (!value) return null;

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;

    const isoDateTime = trimmed.match(
      /^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z)?$/i
    );
    if (isoDateTime) {
      return `${isoDateTime[1]} ${isoDateTime[2]}`;
    }

    const dateOnly = trimmed.match(/^(\d{4}-\d{2}-\d{2})$/);
    if (dateOnly) {
      return `${dateOnly[1]} 00:00:00`;
    }
  }

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  const pad = (num) => String(num).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(
    date.getUTCDate()
  )} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(
    date.getUTCSeconds()
  )}`;
};

const withTransaction = async (callback) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await callback(conn);
    await conn.commit();
    return result;
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
};

const ensureUsersTable = async () => {
  await pool.execute(
    `CREATE TABLE IF NOT EXISTS users (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      username VARCHAR(100) NOT NULL,
      passwordHash VARCHAR(255) NOT NULL,
      role VARCHAR(20) NOT NULL,
      can_receive TINYINT(1) NOT NULL DEFAULT 0,
      can_view_prices TINYINT(1) NOT NULL DEFAULT 0,
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      createdBy VARCHAR(100) NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uniq_users_username (username)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`
  );
  await pool.execute('ALTER TABLE users ADD COLUMN can_receive TINYINT(1) NOT NULL DEFAULT 0').catch(() => {});
  await pool.execute('ALTER TABLE users ADD COLUMN can_view_prices TINYINT(1) NOT NULL DEFAULT 0').catch(() => {});
};

const authRequired = async (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) {
    res.status(401).json({ error: 'UNAUTHORIZED' });
    return;
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = payload;
    if (isReadOnlyWriteBlocked({ role: payload.role, method: req.method, path: req.path })) {
      return res.status(403).json({
        error: 'READ_ONLY_ROLE',
        message: `${payload.role} rolü salt görüntüleme modundadır; bu işlem gerçekleştirilemez.`
      });
    }
    next();
  } catch {
    res.status(401).json({ error: 'UNAUTHORIZED' });
  }
};

const adminRequired = (req, res, next) => {
  if (req.user?.role !== 'ADMIN') {
    res.status(403).json({ error: 'FORBIDDEN' });
    return;
  }
  next();
};

// Role-based middleware helpers
const requireRole = (allowedRoles) => (req, res, next) => {
  if (!allowedRoles.includes(req.user?.role)) {
    res.status(403).json({ error: 'FORBIDDEN' });
    return;
  }
  next();
};

const canViewUsers = (req, res, next) =>
  requireRole([ROLES.ADMIN, ROLES.KURUMSAL, ROLES.KALITE])(req, res, next);

// Capability checks (aligned with updated SATINAL roles)
const canApprove = (req, res, next) =>
  requireRole([ROLES.ADMIN, ROLES.SATINAL])(req, res, next);
const canApproveEbysBatch = (req, res, next) =>
  requireRole([ROLES.ADMIN, ROLES.SATINAL_LOJISTIK])(req, res, next);
const canCreateEbysBatch = (req, res, next) =>
  requireRole([ROLES.ADMIN, ROLES.SATINAL, ROLES.SATINAL_LOJISTIK])(req, res, next);
const canOrder = (req, res, next) =>
  requireRole([ROLES.ADMIN, ROLES.SATINAL_LOJISTIK])(req, res, next);
const canReceiveGoods = (req, res, next) => {
  const u = req.user;
  if (!isReadOnlyAuditRole(u?.role) && (u?.role === ROLES.ADMIN || u?.role === ROLES.SATINAL_LOJISTIK || u?.canReceive === true)) {
    return next();
  }
  res.status(403).json({ error: 'FORBIDDEN' });
};
// Barcode lookup is shared by receiving and distribution. Keep registration
// restricted to receiving roles, but allow every role that may distribute to
// resolve an already-registered barcode.
const canLookupBarcode = (req, res, next) => {
  const u = req.user;
  if (
    u?.canReceive === true ||
    [ROLES.ADMIN, ROLES.SATINAL, ROLES.SATINAL_LOJISTIK, ROLES.KURUMSAL, ROLES.KALITE].includes(u?.role)
  ) {
    return next();
  }
  res.status(403).json({ error: 'FORBIDDEN' });
};
// Single-company feature toggles (mirror of the frontend). Stored in app_settings
// as `module.<key>`. Barcode modules default OFF (opt-in). getSetting is a hoisted
// function declaration, so it is available when these middlewares run per-request.
const FEATURE_DEFAULTS = { barcode_receiving: false, barcode_distribution: false };
async function isFeatureEnabled(key) {
  const raw = await getSetting('module.' + key, null);
  if (raw === null || raw === undefined || raw === '') return FEATURE_DEFAULTS[key] === true;
  return raw === '1';
}
// Allow the request if ANY of the given features is enabled (barcode lookup/enroll
// is shared by the receiving and distribution modules).
const requireAnyFeature = (...keys) => async (req, res, next) => {
  try {
    for (const k of keys) { if (await isFeatureEnabled(k)) return next(); }
    return res.status(403).json({ error: 'MODULE_DISABLED', modules: keys });
  } catch (e) {
    console.error('Feature check error', e);
    return res.status(500).json({ error: 'SERVER_ERROR' });
  }
};

const canDistribute = (req, res, next) =>
  requireRole([ROLES.ADMIN, ROLES.SATINAL, ROLES.SATINAL_LOJISTIK])(req, res, next);
const canRequest = (req, res, next) =>
  requireRole([ROLES.ADMIN, ROLES.SATINAL, ROLES.SATINAL_LOJISTIK])(req, res, next);
const canReject = (req, res, next) =>
  requireRole([ROLES.ADMIN, ROLES.SATINAL, ROLES.SATINAL_LOJISTIK])(req, res, next);

const canManageItems = (req, res, next) =>
  requireRole([ROLES.ADMIN, ROLES.SATINAL, ROLES.SATINAL_LOJISTIK])(req, res, next);
// Who can assign user<->department and item<->department memberships (distinct
// from canManageItems, which is broader — SATINAL manages item catalog fields
// but not department assignment scope).
const canManageDepartmentMemberships = (req, res, next) =>
  requireRole([ROLES.ADMIN, ROLES.SATINAL_LOJISTIK])(req, res, next);
// Who can export the controlled ISO count form (LY-F064). Restricted to
// ADMIN and SATINAL_LOJISTIK only (NOT SATINAL) per the design decision.
// KALITE and KURUMSAL are also allowed because exports do not mutate data.
const canExportIsoForm = (req, res, next) =>
  requireRole([ROLES.ADMIN, ROLES.SATINAL_LOJISTIK, ROLES.KURUMSAL, ROLES.KALITE])(req, res, next);
const canViewPrices = (req, res, next) => {
  const u = req.user;
  if (u?.role === ROLES.ADMIN || isReadOnlyAuditRole(u?.role) || u?.canViewPrices === true) return next();
  res.status(403).json({ error: 'FORBIDDEN' });
};
const canEditPrices = (req, res, next) => {
  const u = req.user;
  if (!isReadOnlyAuditRole(u?.role) && (u?.role === ROLES.ADMIN || u?.canViewPrices === true)) return next();
  res.status(403).json({ error: 'FORBIDDEN' });
};

// CEP DEPO capability helpers
const canDistributeToCepDepo = (req, res, next) =>
  requireRole([ROLES.ADMIN, ROLES.SATINAL, ROLES.SATINAL_LOJISTIK])(req, res, next);
const canOverrideRequestBlock = (role) =>
  role === ROLES.ADMIN || role === ROLES.SATINAL;
const isLabTechnicianRole = (role) => role === ROLES.LAB_TECHNICIAN;

const countUsers = async () => {
  const rows = await all(pool, 'SELECT COUNT(*) AS cnt FROM users');
  return Number(rows?.[0]?.cnt || 0);
};

const countAdmins = async () => {
  const rows = await all(pool, "SELECT COUNT(*) AS cnt FROM users WHERE role = 'ADMIN'");
  return Number(rows?.[0]?.cnt || 0);
};

const sanitizeUser = (u) => ({
  id: u.id,
  username: u.username,
  role: u.role,
  canReceive: u.can_receive === 1 || u.can_receive === true || u.can_receive === '1',
  canViewPrices: u.can_view_prices === 1 || u.can_view_prices === true || u.can_view_prices === '1',
  department: u.department || null,
  departments: Array.isArray(u.departments) ? u.departments : [],
  createdAt: u.createdAt,
  createdBy: u.createdBy
});

const buildStateResponse = async () => {
  // Note: items table no longer exists - using unified LOT system
  // Return empty items array for backward compatibility
  const [purchases, receipts, distributions, wasteRecords] = await Promise.all([
    all(pool, 'SELECT * FROM purchases ORDER BY requestedAt ASC'),
    all(pool, 'SELECT * FROM receipts ORDER BY receivedAt ASC'),
    all(pool, 'SELECT * FROM distributions ORDER BY distributedDate ASC'),
    all(pool, 'SELECT * FROM waste_records ORDER BY disposedDate ASC')
  ]);
  const items = []; // Legacy compatibility - use /api/unified-stock instead

  const receiptsByPurchase = receipts.reduce((acc, r) => {
    if (!acc[r.purchaseId]) acc[r.purchaseId] = [];
    acc[r.purchaseId].push({
      receiptId: r.receiptId,
      receivedAt: r.receivedAt,
      receivedBy: r.receivedBy,
      receivedQty: r.receivedQty,
      lotNo: r.lotNo,
      expiryDate: r.expiryDate,
      invoiceNo: r.invoiceNo,
      attachmentUrl: r.attachmentUrl,
      attachmentName: r.attachmentName
    });
    return acc;
  }, {});

  const purchasesWithReceipts = purchases.map((p) => ({
    ...p,
    receipts: receiptsByPurchase[p.id] || []
  }));

  return { items, purchases: purchasesWithReceipts, distributions, wasteRecords };
};

const app = express();
// SATINAL is department-scoped like staff; only these roles see every department.
const CROSS_DEPARTMENT_ROLES = [ROLES.ADMIN, ROLES.SATINAL_LOJISTIK, 'KURUMSAL', 'KALITE'];
const stockWriteScope = createStockWriteScope({ all, pool, getSetting });

// Restrict CORS to an explicit allowlist in production (CORS_ORIGIN=comma,separated).
// In development, reflect any origin so the Vite dev server / LAN testing keeps working.
const CORS_ORIGINS = String(process.env.CORS_ORIGIN || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

if (IS_PRODUCTION && !CORS_ORIGINS.length) {
  console.error('FATAL: CORS_ORIGIN must be set in production. Refusing to start with unrestricted CORS.');
  process.exit(1);
} else if (IS_PRODUCTION) {
  app.use(cors({
    origin: (origin, cb) => {
      // Allow same-origin / non-browser callers (no Origin header) and allowlisted origins.
      if (!origin || CORS_ORIGINS.includes(origin)) return cb(null, true);
      return cb(new Error('CORS_NOT_ALLOWED'));
    }
  }));
} else {
  app.use(cors());
}

app.use(express.json({ limit: '5mb' }));

// Lightweight in-memory brute-force throttle for auth endpoints.
// Not a substitute for a real rate limiter (resets on restart, per-process),
// but stops trivial password-guessing without adding a dependency.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const loginAttempts = new Map();

const authThrottle = (req, res, next) => {
  const key = `${req.ip}`;
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (entry && now - entry.first < LOGIN_WINDOW_MS && entry.count >= LOGIN_MAX_ATTEMPTS) {
    res.status(429).json({ error: 'TOO_MANY_ATTEMPTS', message: 'Çok fazla deneme. Lütfen birkaç dakika sonra tekrar deneyin.' });
    return;
  }
  next();
};

const recordFailedAuth = (req) => {
  const key = `${req.ip}`;
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || now - entry.first >= LOGIN_WINDOW_MS) {
    loginAttempts.set(key, { first: now, count: 1 });
  } else {
    entry.count += 1;
  }
};

const clearAuthAttempts = (req) => {
  loginAttempts.delete(`${req.ip}`);
};

// Admin-only: inspect currently throttled IPs (does not reveal usernames/passwords).
app.get('/api/auth/lockouts', authRequired, adminRequired, (_req, res) => {
  const now = Date.now();
  const lockouts = [];
  for (const [ip, entry] of loginAttempts.entries()) {
    const isLocked = now - entry.first < LOGIN_WINDOW_MS && entry.count >= LOGIN_MAX_ATTEMPTS;
    lockouts.push({
      ip,
      attempts: entry.count,
      firstAttemptAt: new Date(entry.first).toISOString(),
      locked: isLocked,
      unlocksAt: new Date(entry.first + LOGIN_WINDOW_MS).toISOString(),
    });
  }
  res.json({ lockouts });
});

// Admin-only: clear the throttle for a given IP (or all IPs if none provided) so a
// locked-out user can log in again without waiting for the window to expire or
// requiring a server restart.
app.post('/api/auth/unlock', authRequired, adminRequired, (req, res) => {
  const { ip } = req.body || {};
  if (ip) {
    loginAttempts.delete(String(ip));
  } else {
    loginAttempts.clear();
  }
  res.json({ ok: true });
});

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.post('/api/auth/bootstrap', authThrottle, async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    res.status(400).json({ error: 'INVALID_INPUT' });
    return;
  }
  if (String(password).length < 8) {
    res.status(400).json({ error: 'WEAK_PASSWORD', message: 'Şifre en az 8 karakter olmalı' });
    return;
  }

  try {
    const passwordHash = await bcrypt.hash(String(password), 10);
    const created = await withTransaction(async (conn) => {
      // A named database lock serializes first-admin creation across every app
      // process without relying on an in-memory mutex.
      const locks = await all(conn, "SELECT GET_LOCK('order_tracking_bootstrap', 5) AS acquired");
      if (Number(locks[0]?.acquired) !== 1) throw { status: 503, error: 'BOOTSTRAP_BUSY' };
      try {
        const rows = await all(conn, "SELECT COUNT(*) AS count FROM users WHERE role = 'ADMIN'");
        if (Number(rows[0]?.count) > 0) throw { status: 409, error: 'BOOTSTRAP_NOT_ALLOWED' };
        await run(conn, 'INSERT INTO users (username, passwordHash, role, createdBy) VALUES (?, ?, ?, ?)', [String(username), passwordHash, 'ADMIN', String(username)]);
      } finally {
        await all(conn, "SELECT RELEASE_LOCK('order_tracking_bootstrap')");
      }
      return true;
    });
    if (!created) return;
    const rows = await all(pool, 'SELECT * FROM users WHERE username = ?', [String(username)]);
    const user = rows?.[0];
    const deptRows = await all(pool, 'SELECT department FROM user_departments WHERE userId = ?', [user.id]);
    user.departments = deptRows.map((r) => r.department);
    const token = jwt.sign({ id: user.id, username: user.username, role: user.role, canReceive: user.can_receive === 1 || user.can_receive === true, canViewPrices: user.can_view_prices === 1 || user.can_view_prices === true }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user: sanitizeUser(user) });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.error, message: error.message });
    console.error('Bootstrap error', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

app.patch('/api/users/:id', authRequired, adminRequired, async (req, res) => {
  const { username, role, password, canReceive, canViewPrices, department } = req.body || {};
  if (!username && !role && !password && canReceive === undefined && canViewPrices === undefined && department === undefined) {
    res.status(400).json({ error: 'INVALID_INPUT' });
    return;
  }

  const updates = [];
  const params = [];

  if (department !== undefined) {
    if (!isCanonicalDepartment(department)) {
      return res.status(400).json({ error: 'INVALID_DEPARTMENT', message: 'Geçersiz departman.' });
    }
    updates.push('department = ?');
    params.push(department ? String(department).trim() : null);
  }

  if (username) {
    updates.push('username = ?');
    params.push(String(username));
  }

  if (role) {
    if (!ALL_ROLES.includes(role)) {
      res.status(400).json({ error: 'INVALID_ROLE' });
      return;
    }
    updates.push('role = ?');
    params.push(String(role));
  }

  if (canReceive !== undefined) {
    updates.push('can_receive = ?');
    params.push(canReceive ? 1 : 0);
  }

  if (canViewPrices !== undefined) {
    updates.push('can_view_prices = ?');
    params.push(canViewPrices ? 1 : 0);
  }

  if (password) {
    if (String(password).length < 8) {
      res.status(400).json({ error: 'WEAK_PASSWORD', message: 'Şifre en az 8 karakter olmalı' });
      return;
    }
    const passwordHash = await bcrypt.hash(String(password), 10);
    updates.push('passwordHash = ?');
    params.push(passwordHash);
  }

  params.push(req.params.id);

  try {
    await run(pool, `UPDATE users SET ${updates.join(', ')} WHERE id = ?`, params);
    const users = await all(pool, 'SELECT id, username, role, department, can_receive, can_view_prices, createdAt, createdBy FROM users ORDER BY createdAt DESC');
    const deptRows = await all(pool, 'SELECT userId, department FROM user_departments');
    const deptsByUser = new Map();
    for (const row of deptRows) {
      if (!deptsByUser.has(row.userId)) deptsByUser.set(row.userId, []);
      deptsByUser.get(row.userId).push(row.department);
    }
    for (const u of users) u.departments = deptsByUser.get(u.id) || [];
    res.json({ users: users.map(sanitizeUser) });
  } catch (error) {
    if (String(error?.code) === 'ER_DUP_ENTRY') {
      res.status(409).json({ error: 'USERNAME_EXISTS' });
      return;
    }
    console.error('Update user error', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// PUT /api/users/:id/departments — replace a user's department memberships wholesale.
app.put('/api/users/:id/departments', authRequired, canManageDepartmentMemberships, async (req, res) => {
  const { departments } = req.body || {};
  if (!Array.isArray(departments)) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'departments must be an array' });
  }
  const cleaned = [...new Set(departments.map((d) => String(d).trim()).filter(Boolean))];
  if (cleaned.some((department) => !CANONICAL_DEPARTMENT_SET.has(department))) {
    return res.status(400).json({ error: 'INVALID_DEPARTMENT', message: 'Geçersiz departman.' });
  }
  try {
    await withTransaction(async (conn) => {
      await run(conn, 'DELETE FROM user_departments WHERE userId = ?', [req.params.id]);
      for (const dept of cleaned) {
        await run(conn, 'INSERT INTO user_departments (userId, department) VALUES (?, ?)', [req.params.id, dept]);
      }
      // Keep the legacy scalar in sync so CEP DEPO write paths (distribute/consume/return),
      // which still key off users.department directly, keep working for users managed
      // through the multi-select checkbox UI.
      await run(conn, 'UPDATE users SET department = ? WHERE id = ?', [cleaned[0] || null, req.params.id]);
    });
    res.json({ ok: true, departments: cleaned });
  } catch (error) {
    console.error('Failed to update user departments', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

app.post('/api/auth/login', authThrottle, async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    res.status(400).json({ error: 'INVALID_INPUT' });
    return;
  }

  try {
    const existingCount = await countUsers();
    if (existingCount === 0) {
      res.status(409).json({ error: 'NO_USERS' });
      return;
    }

    const rows = await all(pool, 'SELECT * FROM users WHERE username = ?', [String(username)]);
    const user = rows?.[0];
    if (!user) {
      recordFailedAuth(req);
      res.status(401).json({ error: 'INVALID_CREDENTIALS' });
      return;
    }

    const ok = await bcrypt.compare(String(password), String(user.passwordHash));
    if (!ok) {
      recordFailedAuth(req);
      res.status(401).json({ error: 'INVALID_CREDENTIALS' });
      return;
    }

    clearAuthAttempts(req);
    const token = jwt.sign({ id: user.id, username: user.username, role: user.role, canReceive: user.can_receive === 1 || user.can_receive === true, canViewPrices: user.can_view_prices === 1 || user.can_view_prices === true }, JWT_SECRET, { expiresIn: '7d' });
    const deptRows = await all(pool, 'SELECT department FROM user_departments WHERE userId = ?', [user.id]);
    user.departments = deptRows.map((r) => r.department);
    res.json({ token, user: sanitizeUser(user) });
  } catch (error) {
    console.error('Login error', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

app.post('/api/account/change-password', authRequired, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) {
    res.status(400).json({ error: 'INVALID_INPUT', message: 'Şifreler zorunludur' });
    return;
  }
  if (String(newPassword).length < 8) {
    res.status(400).json({ error: 'WEAK_PASSWORD', message: 'Yeni şifre en az 8 karakter olmalı' });
    return;
  }

  try {
    const rows = await all(pool, 'SELECT * FROM users WHERE id = ?', [req.user.id]);
    const user = rows?.[0];
    if (!user) {
      res.status(404).json({ error: 'USER_NOT_FOUND' });
      return;
    }

    const matches = await bcrypt.compare(String(currentPassword), String(user.passwordHash));
    if (!matches) {
      res.status(400).json({ error: 'INVALID_CREDENTIALS', message: 'Mevcut şifre hatalı' });
      return;
    }

    const newHash = await bcrypt.hash(String(newPassword), 10);
    await run(pool, 'UPDATE users SET passwordHash = ? WHERE id = ?', [newHash, user.id]);
    res.json({ status: 'PASSWORD_UPDATED' });
  } catch (error) {
    console.error('Change password error', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

app.get('/api/auth/me', authRequired, async (req, res) => {
  try {
    const rows = await all(pool, 'SELECT * FROM users WHERE id = ?', [req.user.id]);
    const user = rows?.[0];
    if (!user) {
      res.status(401).json({ error: 'UNAUTHORIZED' });
      return;
    }
    const deptRows = await all(pool, 'SELECT department FROM user_departments WHERE userId = ?', [user.id]);
    user.departments = deptRows.map((r) => r.department);
    res.json({ user: sanitizeUser(user) });
  } catch (error) {
    console.error('Me error', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

app.get('/api/users', authRequired, canViewUsers, async (_req, res) => {
  try {
    const users = await all(pool, 'SELECT id, username, role, department, can_receive, can_view_prices, createdAt, createdBy FROM users ORDER BY createdAt DESC');
    const deptRows = await all(pool, 'SELECT userId, department FROM user_departments');
    const deptsByUser = new Map();
    for (const row of deptRows) {
      if (!deptsByUser.has(row.userId)) deptsByUser.set(row.userId, []);
      deptsByUser.get(row.userId).push(row.department);
    }
    for (const u of users) u.departments = deptsByUser.get(u.id) || [];
    res.json({ users: users.map(sanitizeUser) });
  } catch (error) {
    console.error('List users error', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

app.post('/api/users', authRequired, adminRequired, async (req, res) => {
  const { username, password, role, department } = req.body || {};
  if (!username || !password || !role) {
    res.status(400).json({ error: 'INVALID_INPUT' });
    return;
  }
  if (String(password).length < 8) {
    res.status(400).json({ error: 'WEAK_PASSWORD', message: 'Şifre en az 8 karakter olmalı' });
    return;
  }
  if (!ALL_ROLES.includes(role)) {
    res.status(400).json({ error: 'INVALID_ROLE' });
    return;
  }
  if (!isCanonicalDepartment(department)) {
    return res.status(400).json({ error: 'INVALID_DEPARTMENT', message: 'Geçersiz departman.' });
  }

  try {
    const passwordHash = await bcrypt.hash(String(password), 10);
    await run(pool, 'INSERT INTO users (username, passwordHash, role, department, createdBy) VALUES (?, ?, ?, ?, ?)', [String(username), passwordHash, String(role), department ? String(department) : null, String(req.user.username)]);
    const users = await all(pool, 'SELECT id, username, role, department, can_receive, can_view_prices, createdAt, createdBy FROM users ORDER BY createdAt DESC');
    const deptRows = await all(pool, 'SELECT userId, department FROM user_departments');
    const deptsByUser = new Map();
    for (const row of deptRows) {
      if (!deptsByUser.has(row.userId)) deptsByUser.set(row.userId, []);
      deptsByUser.get(row.userId).push(row.department);
    }
    for (const u of users) u.departments = deptsByUser.get(u.id) || [];
    res.json({ users: users.map(sanitizeUser) });
  } catch (error) {
    if (String(error?.code) === 'ER_DUP_ENTRY') {
      res.status(409).json({ error: 'USERNAME_EXISTS' });
      return;
    }
    console.error('Create user error', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

app.get('/api/state', authRequired, async (_req, res) => {
  try {
    const payload = await buildStateResponse();
    res.json(payload);
  } catch (error) {
    console.error('Failed to read state', error);
    res.status(500).json({ error: 'Failed to read state' });
  }
});

app.post('/api/state', authRequired, adminRequired, async (req, res) => {
  const { items = [], purchases = [], distributions = [], wasteRecords = [] } = req.body || {};
  try {
    await withTransaction(async (conn) => {
      // Delete in correct order: children before parents (FK constraints)
      await run(conn, 'DELETE FROM distribution_lots');
      await run(conn, 'DELETE FROM receipts');
      await run(conn, 'DELETE FROM purchases');
      await run(conn, 'DELETE FROM distributions');
      await run(conn, 'DELETE FROM waste_records');
      // Note: 'items' table no longer exists - using unified LOT system with item_definitions and lots tables
      // Legacy items insert is skipped - use /api/item-definitions and /api/lots endpoints instead
      // for (const item of items) { ... }

      for (const p of purchases) {
        await run(
          conn,
          `INSERT INTO purchases (
            id, requestNumber, itemId, itemCode, itemName, department, requestedQty, requestedBy, requestedAt, requestDate, status, approvedBy, approvedAt, approvedDate, approvalNote,
            orderedBy, orderedAt, supplierName, poNumber, orderedQty, receivedQtyTotal, notes, urgency, rejectionReason, rejectedBy, rejectedDate
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          , [
            p.id,
            p.requestNumber || null,
            p.itemId,
            p.itemCode || '',
            p.itemName || '',
            p.department || '',
            p.requestedQty ?? 0,
            p.requestedBy || '',
            toMySQLDateTime(p.requestedAt) || null,
            toMySQLDateTime(p.requestDate) || null,
            p.status || '',
            p.approvedBy || '',
            toMySQLDateTime(p.approvedAt) || null,
            toMySQLDateTime(p.approvedDate) || null,
            p.approvalNote || '',
            p.orderedBy || '',
            toMySQLDateTime(p.orderedAt) || null,
            p.supplierName || '',
            p.poNumber || '',
            p.orderedQty ?? 0,
            p.receivedQtyTotal ?? 0,
            p.notes || '',
            p.urgency || '',
            p.rejectionReason || '',
            p.rejectedBy || '',
            toMySQLDateTime(p.rejectedDate) || null
          ]
        );

        if (p.receipts && Array.isArray(p.receipts)) {
          for (const r of p.receipts) {
            await run(
              conn,
              `INSERT INTO receipts (receiptId, purchaseId, receivedAt, receivedBy, receivedQty, lotNo, expiryDate, invoiceNo, attachmentUrl, attachmentName)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              , [
                r.receiptId,
                p.id,
                r.receivedAt || null,
                r.receivedBy || '',
                r.receivedQty ?? 0,
                r.lotNo || '',
                r.expiryDate || '',
                r.invoiceNo || '',
                r.attachmentUrl || '',
                r.attachmentName || ''
              ]
            );
          }
        }
      }

      for (const d of distributions) {
        await run(
          conn,
          `INSERT INTO distributions (
            id, itemId, itemCode, itemName, department, quantity, distributedBy, distributedDate, receivedBy, purpose, completedDate, completedBy
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          , [
            d.id,
            d.itemId,
            d.itemCode || '',
            d.itemName || '',
            d.department || '',
            d.quantity ?? 0,
            d.distributedBy || '',
            d.distributedDate || null,
            d.receivedBy || '',
            d.purpose || '',
            d.completedDate || null,
            d.completedBy || ''
          ]
        );
      }

      for (const w of wasteRecords) {
        await run(
          conn,
          `INSERT INTO waste_records (
            id, itemId, itemCode, itemName, quantity, wasteType, reason, disposalMethod, disposedBy, disposedDate, certificationNo
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          , [
            w.id,
            w.itemId,
            w.itemCode || '',
            w.itemName || '',
            w.quantity ?? 0,
            w.wasteType || '',
            w.reason || '',
            w.disposalMethod || '',
            w.disposedBy || '',
            w.disposedDate || null,
            w.certificationNo || ''
          ]
        );
      }
    });

    res.json({ status: 'saved' });
  } catch (error) {
    console.error('Failed to persist state', error);
    res.status(500).json({ error: 'Failed to persist state' });
  }
});

// ============================================================
// LOT-BASED INVENTORY MANAGEMENT ENDPOINTS
// ============================================================

// Helper: Generate UUID
const generateId = () => {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
};

// --- Item Definitions ---

// Case/space-insensitive de-dupe; first spelling wins, master supplier first.
const mergeSupplierNames = (master, others = []) => {
  const seen = new Map();
  for (const name of [master, ...others]) {
    const clean = String(name ?? '').trim().replace(/\s+/g, ' ');
    if (!clean) continue;
    const key = clean.toLocaleLowerCase('tr-TR');
    if (!seen.has(key)) seen.set(key, clean);
  }
  return [...seen.values()];
};

const attachBarcodesToItems = async (items) => {
  if (!items.length) return items;
  const itemIds = items.map((item) => item.id);
  const placeholders = itemIds.map(() => '?').join(',');
  const barcodeRows = await all(pool, `
    SELECT itemId, barcode
    FROM item_barcodes
    WHERE itemId IN (${placeholders})
    ORDER BY createdAt ASC
  `, itemIds);
  const barcodesByItem = new Map();
  for (const row of barcodeRows) {
    if (!barcodesByItem.has(row.itemId)) barcodesByItem.set(row.itemId, []);
    barcodesByItem.get(row.itemId).push(row.barcode);
  }
  return items.map((item) => ({
    ...item,
    barcodes: barcodesByItem.get(item.id) || []
  }));
};

// Get all item definitions with aggregated stock info
app.get('/api/item-definitions', authRequired, async (_req, res) => {
  try {
    const items = await all(pool, `
      SELECT
        id.*,
        COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' AND (l.expiryDate IS NULL OR l.expiryDate >= CURDATE()) THEN l.currentQuantity ELSE 0 END), 0) AS totalStock,
        COUNT(DISTINCT CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 THEN l.id END) AS activeLotCount
      FROM item_definitions id
      LEFT JOIN lots l ON id.id = l.itemId
      GROUP BY id.id
      ORDER BY id.name ASC
    `);
    const deptRows = await all(pool, 'SELECT itemDefinitionId, department FROM item_departments');
    const deptsByItem = new Map();
    for (const row of deptRows) {
      if (!deptsByItem.has(row.itemDefinitionId)) deptsByItem.set(row.itemDefinitionId, []);
      deptsByItem.get(row.itemDefinitionId).push(row.department);
    }
    const mapped = items.map((item) => ({
      ...item,
      isGlobal: !!item.isGlobal,
      departments: deptsByItem.get(item.id) || [],
    }));
    res.json({ items: await attachBarcodesToItems(mapped) });
  } catch (error) {
    console.error('Failed to get item definitions', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Get single item definition with its lots
app.get('/api/item-definitions/:id', authRequired, async (req, res) => {
  try {
    const items = await all(pool, 'SELECT * FROM item_definitions WHERE id = ?', [req.params.id]);
    if (!items.length) {
      return res.status(404).json({ error: 'NOT_FOUND' });
    }
    const lots = await all(pool, `
      SELECT * FROM lots 
      WHERE itemId = ? 
      ORDER BY 
        CASE WHEN status = 'ACTIVE' THEN 0 ELSE 1 END,
        expiryDate ASC, 
        receivedDate ASC
    `, [req.params.id]);
    res.json({ item: items[0], lots });
  } catch (error) {
    console.error('Failed to get item definition', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Create item definition
app.post('/api/item-definitions', authRequired, canManageItems, stockWriteScope, async (req, res) => {
  const {
    code, name, category, department, unit, minStock, ideal_stock, max_stock,
    supplier, catalogNo, brand, storageLocation, storageTemp, chemicalType,
    msdsUrl, notes,
    packageUnit, consumptionUnit, unitsPerPackage, consumptionUnitType, minReactionThreshold
  } = req.body || {};
  if (!code || !name) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Code and name are required' });
  }
  if (!isCanonicalDepartment(department)) {
    return res.status(400).json({ error: 'INVALID_DEPARTMENT', message: 'Geçersiz departman.' });
  }
  const mrt = (minReactionThreshold != null && minReactionThreshold !== '' && Number(minReactionThreshold) >= 0)
    ? Math.floor(Number(minReactionThreshold)) : 3;

  // Normalize CEP DEPO unit fields.
  const pkgUnit = packageUnit ? String(packageUnit).trim() || null : null;
  const conUnit = consumptionUnit ? String(consumptionUnit).trim() || null : null;
  const upp = unitsPerPackage != null && unitsPerPackage !== '' ? Number(unitsPerPackage) : null;
  if (upp != null && (!Number.isFinite(upp) || upp <= 0)) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'unitsPerPackage must be a positive number' });
  }
  const cutRaw = consumptionUnitType ? String(consumptionUnitType).trim().toUpperCase() : null;
  const cut = (cutRaw && ['PACK', 'UNIT', 'TEST'].includes(cutRaw)) ? cutRaw : 'PACK';
  // Enforce the business rule: if a sub-unit is declared, a conversion factor is required.
  if (conUnit && (upp == null)) {
    return res.status(400).json({
      error: 'CONVERSION_FACTOR_REQUIRED',
      message: 'Alt birim tanımlandığında 1 ana birim kaç alt birime eşit olduğunu (unitsPerPackage) belirtmelisiniz.'
    });
  }

  try {
    const id = generateId();
    await run(pool, `
      INSERT INTO item_definitions (id, code, name, category, department, unit, minStock, ideal_stock, max_stock, supplier, catalogNo, brand, storageLocation, storageTemp, chemicalType, msdsUrl, notes, packageUnit, consumptionUnit, unitsPerPackage, consumptionUnitType, minReactionThreshold, status, createdBy)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)
    `, [id, code, name, category || '', department || '', unit || '', minStock || 0, ideal_stock || null, max_stock || null, supplier || '', catalogNo || '', brand || '', storageLocation || '', storageTemp || '', chemicalType || '', msdsUrl || '', notes || '', pkgUnit, conUnit, upp, cut, mrt, req.user.username]);
    
    const items = await all(pool, 'SELECT * FROM item_definitions WHERE id = ?', [id]);
    res.json({ item: items[0] });
  } catch (error) {
    if (String(error?.code) === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'DUPLICATE_CODE', message: 'Item code already exists' });
    }
    console.error('Failed to create item definition', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Update item definition
app.put('/api/item-definitions/:id', authRequired, canManageItems, stockWriteScope, async (req, res) => {
  const {
    code, name, category, department, unit, minStock, ideal_stock, max_stock,
    supplier, catalogNo, brand, storageLocation, storageTemp, chemicalType,
    msdsUrl, notes, status,
    packageUnit, consumptionUnit, unitsPerPackage, consumptionUnitType, minReactionThreshold
  } = req.body || {};

  if (!isCanonicalDepartment(department)) {
    return res.status(400).json({ error: 'INVALID_DEPARTMENT', message: 'Geçersiz departman.' });
  }

  const mrt = (minReactionThreshold !== undefined && minReactionThreshold !== null && minReactionThreshold !== '' && Number(minReactionThreshold) >= 0)
    ? Math.floor(Number(minReactionThreshold)) : null;

  // Normalize CEP DEPO unit fields. `undefined` means "do not change" (COALESCE keeps old value).
  const pkgUnit = packageUnit === undefined ? null
    : (packageUnit === null || packageUnit === '' ? null : String(packageUnit).trim());
  const conUnit = consumptionUnit === undefined ? null
    : (consumptionUnit === null || consumptionUnit === '' ? null : String(consumptionUnit).trim());
  let upp = null;
  if (unitsPerPackage !== undefined && unitsPerPackage !== null && unitsPerPackage !== '') {
    upp = Number(unitsPerPackage);
    if (!Number.isFinite(upp) || upp <= 0) {
      return res.status(400).json({ error: 'INVALID_INPUT', message: 'unitsPerPackage must be a positive number' });
    }
  }
  let cut = null;
  if (consumptionUnitType !== undefined && consumptionUnitType !== null && consumptionUnitType !== '') {
    const v = String(consumptionUnitType).trim().toUpperCase();
    if (!['PACK', 'UNIT', 'TEST'].includes(v)) {
      return res.status(400).json({ error: 'INVALID_INPUT', message: 'consumptionUnitType must be PACK, UNIT, or TEST' });
    }
    cut = v;
  }
  // If caller declares a sub-unit on this edit, a factor must be supplied (either now or already set on the row).
  if (conUnit && upp == null) {
    const existing = await all(pool, 'SELECT unitsPerPackage FROM item_definitions WHERE id = ?', [req.params.id]);
    const existingUpp = existing?.[0]?.unitsPerPackage;
    if (!(existingUpp && Number(existingUpp) > 0)) {
      return res.status(400).json({
        error: 'CONVERSION_FACTOR_REQUIRED',
        message: 'Alt birim tanımlandığında 1 ana birim kaç alt birime eşit olduğunu (unitsPerPackage) belirtmelisiniz.'
      });
    }
  }

  try {
    await run(pool, `
      UPDATE item_definitions SET 
        code = COALESCE(?, code),
        name = COALESCE(?, name),
        category = COALESCE(?, category),
        department = COALESCE(?, department),
        unit = COALESCE(?, unit),
        minStock = COALESCE(?, minStock),
        ideal_stock = COALESCE(?, ideal_stock),
        max_stock = COALESCE(?, max_stock),
        supplier = COALESCE(?, supplier),
        catalogNo = COALESCE(?, catalogNo),
        brand = COALESCE(?, brand),
        storageLocation = COALESCE(?, storageLocation),
        storageTemp = COALESCE(?, storageTemp),
        chemicalType = COALESCE(?, chemicalType),
        msdsUrl = COALESCE(?, msdsUrl),
        notes = COALESCE(?, notes),
        status = COALESCE(?, status),
        packageUnit = COALESCE(?, packageUnit),
        consumptionUnit = COALESCE(?, consumptionUnit),
        unitsPerPackage = COALESCE(?, unitsPerPackage),
        consumptionUnitType = COALESCE(?, consumptionUnitType),
        minReactionThreshold = COALESCE(?, minReactionThreshold),
        updatedBy = ?
      WHERE id = ?
    `, [
      // mysql2 rejects `undefined` bind params (requires explicit `null`); the SQL's
      // COALESCE(?, existingColumn) is what actually implements "unset field = keep
      // current value" for partial updates like the Birim (unit-fields-only) save —
      // ?? null is what makes that COALESCE reachable instead of crashing first.
      code ?? null, name ?? null, category ?? null, department ?? null, unit ?? null,
      minStock ?? null, ideal_stock ?? null, max_stock ?? null, supplier ?? null,
      catalogNo ?? null, brand ?? null, storageLocation ?? null, storageTemp ?? null,
      chemicalType ?? null, msdsUrl ?? null, notes ?? null, status ?? null,
      pkgUnit, conUnit, upp, cut, mrt, req.user.username, req.params.id
    ]);
    
    const items = await all(pool, 'SELECT * FROM item_definitions WHERE id = ?', [req.params.id]);
    const updated = items[0];

    // If unitsPerPackage changed, recalculate unitQty in any existing CEP DEPO balances
    if (updated?.unitsPerPackage && Number(updated.unitsPerPackage) > 0) {
      await run(pool,
        `UPDATE cep_depo_balances
           SET unitQty = packQty * ?
         WHERE itemId = ? AND status != 'ZERO'`,
        [Number(updated.unitsPerPackage), req.params.id]
      );
    }

    res.json({ item: updated });
  } catch (error) {
    console.error('Failed to update item definition', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// PUT /api/item-definitions/:id/departments — replace an item's department tags + global flag.
app.put('/api/item-definitions/:id/departments', authRequired, canManageDepartmentMemberships, stockWriteScope, async (req, res) => {
  const { departments, isGlobal } = req.body || {};
  if (!Array.isArray(departments)) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'departments must be an array' });
  }
  const cleaned = [...new Set(departments.map((d) => String(d).trim()).filter(Boolean))];
  if (cleaned.some((department) => !CANONICAL_DEPARTMENT_SET.has(department))) {
    return res.status(400).json({ error: 'INVALID_DEPARTMENT', message: 'Geçersiz departman.' });
  }
  try {
    await withTransaction(async (conn) => {
      await run(conn, 'UPDATE item_definitions SET isGlobal = ? WHERE id = ?', [isGlobal ? 1 : 0, req.params.id]);
      await run(conn, 'DELETE FROM item_departments WHERE itemDefinitionId = ?', [req.params.id]);
      for (const dept of cleaned) {
        await run(conn, 'INSERT INTO item_departments (itemDefinitionId, department) VALUES (?, ?)', [req.params.id, dept]);
      }
    });
    res.json({ ok: true, departments: cleaned, isGlobal: !!isGlobal });
  } catch (error) {
    console.error('Failed to update item departments', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

app.post('/api/item-definitions/:id/unit-stock-correction', authRequired, adminRequired, async (req, res) => {
  let values;
  try {
    values = buildUnitCorrectionValues(req.body || {});
  } catch (error) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: error.message });
  }

  try {
    const result = await withTransaction(async (conn) => {
      const itemRows = await all(conn, 'SELECT * FROM item_definitions WHERE id = ? FOR UPDATE', [req.params.id]);
      const item = itemRows?.[0];
      if (!item) throw { status: 404, error: 'ITEM_NOT_FOUND', message: 'Malzeme bulunamadı.' };

      const lotRows = await all(conn, `
        SELECT *
        FROM lots
        WHERE itemId = ? AND status IN ('ACTIVE', 'DEPLETED')
        ORDER BY
          CASE WHEN currentQuantity > 0 THEN 0 ELSE 1 END,
          receivedDate DESC,
          createdAt DESC
        FOR UPDATE
      `, [req.params.id]);
      // Main-warehouse correction is scoped to ONE department: lots of other
      // departments are never touched. Without an explicit department this is only
      // allowed when all of the item's lots belong to a single department.
      const mainDepartment = String(req.body?.mainDepartment ?? '').trim() || null;
      const lotDepartments = [...new Set(lotRows.map((lot) => lot.department || ''))];
      if (values.mainStock !== null && !mainDepartment && lotDepartments.length > 1) {
        throw { status: 400, error: 'MAIN_DEPARTMENT_REQUIRED', message: 'Bu malzemenin LOT\'ları birden fazla bölümde. Düzeltilecek ana depo bölümünü seçin.' };
      }
      const scopedLots = mainDepartment ? lotRows.filter((lot) => lot.department === mainDepartment) : lotRows;
      const positiveLots = scopedLots.filter((lot) => lot.status === 'ACTIVE' && Number(lot.currentQuantity) > 0);

      const balanceRows = await all(conn, `
        SELECT *
        FROM cep_depo_balances
        WHERE itemId = ?
        FOR UPDATE
      `, [req.params.id]);

      await run(conn, `
        UPDATE item_definitions
        SET
          unit = ?,
          packageUnit = ?,
          consumptionUnit = ?,
          unitsPerPackage = ?,
          consumptionUnitType = ?,
          ideal_stock = ?,
          max_stock = ?,
          storageLocation = COALESCE(?, storageLocation),
          minReactionThreshold = COALESCE(?, minReactionThreshold),
          updatedBy = ?
        WHERE id = ?
      `, [
        values.unit,
        values.packageUnit,
        values.consumptionUnit,
        values.unitsPerPackage,
        values.consumptionUnitType,
        values.idealStock,
        values.maxStock,
        values.storageLocation,
        values.minReactionThreshold,
        req.user.username,
        req.params.id
      ]);

      let correctedLotId = null;
      if (values.mainStock !== null) {
        let targetLot;
        if (req.body?.targetLotId) {
          targetLot = scopedLots.find((lot) => lot.id === req.body.targetLotId);
          if (!targetLot) {
            throw { status: 400, error: 'INVALID_INPUT', message: 'Seçilen LOT bu malzemeye ve seçilen bölüme ait değil.' };
          }
        } else {
          if (positiveLots.length > 1) {
            throw {
              status: 409,
              error: 'MULTIPLE_ACTIVE_LOTS',
              message: 'Bu malzemede birden fazla aktif LOT var. Düzeltilecek LOT\'u seçin.'
            };
          }
          targetLot = positiveLots[0] || scopedLots[0];
        }
        if (targetLot) {
          correctedLotId = targetLot.id;
          await run(conn, `
            UPDATE lots
            SET
              initialQuantity = ?,
              currentQuantity = ?,
              packageUnit = NULL,
              unitsPerPackage = NULL,
              consumptionUnitType = NULL,
              status = CASE WHEN ? > 0 THEN 'ACTIVE' ELSE 'DEPLETED' END,
              updatedBy = ?
            WHERE id = ?
          `, [values.mainStock, values.mainStock, values.mainStock, req.user.username, targetLot.id]);
        } else if (values.mainStock > 0) {
          correctedLotId = generateId();
          await run(conn, `
            INSERT INTO lots
              (id, itemId, lotNumber, receivedDate, initialQuantity, currentQuantity, status, notes, createdBy, department)
            VALUES (?, ?, ?, CURDATE(), ?, ?, 'ACTIVE', ?, ?, ?)
          `, [
            correctedLotId,
            req.params.id,
            `MANUAL-${item.code}-${Date.now().toString().slice(-6)}`,
            values.mainStock,
            values.mainStock,
            'Admin birim/stok düzeltmesi',
            req.user.username,
            mainDepartment
          ]);
        }
      }

      let correctedBalanceId = null;
      let correctedBalanceDepartment = null;
      let cepTarget = { department: null, balance: null };
      if (values.cepUnitQty !== null) {
        try {
          cepTarget = resolveCepCorrectionTarget(balanceRows, req.body?.cepDepartment);
        } catch (error) {
          if (error.code === 'CEP_DEPARTMENT_REQUIRED') {
            throw { status: 400, error: error.code, message: error.message };
          }
          throw error;
        }
      }

      if (values.cepUnitQty !== null && cepTarget.balance) {
        correctedBalanceId = cepTarget.balance.id;
        correctedBalanceDepartment = cepTarget.department;
        await run(conn, `
          UPDATE cep_depo_balances
          SET
            packQty = ?,
            unitQty = ?,
            consumptionUnitType = ?,
            status = CASE WHEN ? > 0 OR ? > 0 THEN 'ACTIVE' ELSE 'ZERO' END
          WHERE id = ?
        `, [
          values.cepPackQty,
          values.cepUnitQty,
          values.consumptionUnitType,
          values.cepPackQty,
          values.cepUnitQty,
          cepTarget.balance.id
        ]);
      } else if (values.cepUnitQty !== null && cepTarget.department) {
        const departmentRows = await all(conn, 'SELECT name FROM departments WHERE name = ? AND active = 1', [cepTarget.department]);
        if (!departmentRows.length) {
          throw {
            status: 400,
            error: 'INVALID_CEP_DEPARTMENT',
            message: 'Seçilen CEP DEPO bölümü aktif değil veya bulunamadı.'
          };
        }

        // Explicit department targeting makes this safe for items that were never
        // distributed there. ON DUPLICATE KEY also covers a concurrent first
        // distribution and reactivates an existing ZERO row instead of failing.
        const proposedBalanceId = generateId();
        await run(conn, `
          INSERT INTO cep_depo_balances (id, department, itemId, packQty, unitQty, consumptionUnitType, status)
          VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? > 0 OR ? > 0 THEN 'ACTIVE' ELSE 'ZERO' END)
          ON DUPLICATE KEY UPDATE
            packQty = VALUES(packQty),
            unitQty = VALUES(unitQty),
            consumptionUnitType = VALUES(consumptionUnitType),
            status = VALUES(status)
        `, [
          proposedBalanceId,
          cepTarget.department,
          req.params.id,
          values.cepPackQty,
          values.cepUnitQty,
          values.consumptionUnitType,
          values.cepPackQty,
          values.cepUnitQty
        ]);
        const correctedRows = await all(conn,
          'SELECT id FROM cep_depo_balances WHERE department = ? AND itemId = ?',
          [cepTarget.department, req.params.id]);
        correctedBalanceId = correctedRows[0]?.id || proposedBalanceId;
        correctedBalanceDepartment = cepTarget.department;
      } else if (values.cepUnitQty !== null && values.cepUnitQty > 0) {
        throw {
          status: 400,
          error: 'CEP_DEPARTMENT_REQUIRED',
          message: 'Bu malzeme için CEP DEPO kaydı yok. Hangi bölüm için oluşturulacağını seçin.'
        };
      }

      await run(conn, `
        INSERT INTO stock_movements
          (id, movementType, itemId, fromLocation, toLocation, packQty, unitQty,
           performedByUserId, performedByUsername, department, refId, notes)
        VALUES (?, 'ADMIN_CORRECTION', ?, 'MANUAL', 'MANUAL', ?, ?, ?, ?, ?, ?, ?)
      `, [
        generateId(),
        req.params.id,
        values.mainStock || 0,
        values.cepUnitQty || 0,
        req.user.id,
        req.user.username,
        correctedBalanceDepartment,
        correctedLotId || correctedBalanceId || req.params.id,
        'Admin birim/stok düzeltmesi'
      ]);

      const updatedItems = await all(conn, 'SELECT * FROM item_definitions WHERE id = ?', [req.params.id]);
      return { item: updatedItems[0], correctedLotId, correctedBalanceId, correctedBalanceDepartment };
    });

    res.json(result);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.error, message: error.message });
    console.error('Failed to apply unit stock correction', error);
    res.status(500).json({ error: 'SERVER_ERROR', message: error?.message });
  }
});

// Delete item definition (hard delete with cascading lot removal)
app.delete('/api/item-definitions/:id', authRequired, adminRequired, async (req, res) => {
  try {
    await withTransaction(async (conn) => {
      await run(conn, 'DELETE FROM lots WHERE itemId = ?', [req.params.id]);
      await run(conn, 'DELETE FROM item_definitions WHERE id = ?', [req.params.id]);
    });
    res.json({ status: 'deleted' });
  } catch (error) {
    console.error('Failed to delete item definition', error);
    res.status(500).json({ error: 'SERVER_ERROR', message: error.message });
  }
});

// --- Lots ---

// Get all lots (with item info)
app.get('/api/lots', authRequired, async (req, res) => {
  try {
    const departments = await getStockViewDepartments(req.user.id, req.user.role);
    const deptFilter = buildItemDepartmentFilter(expandLotDepartments(departments));
    const lotFilter = buildStockDepartmentFilter(expandLotDepartments(departments), 'l.department', { itemAlias: 'id' });
    const { itemId, status, expiringSoon } = req.query;
    let sql = `
      SELECT l.*, id.name AS itemName, id.code AS itemCode, id.unit AS itemUnit
      FROM lots l
      JOIN item_definitions id ON l.itemId = id.id
      WHERE 1=1
    `;
    const params = [];
    
    if (itemId) {
      sql += ' AND l.itemId = ?';
      params.push(itemId);
    }
    if (status) {
      sql += ' AND l.status = ?';
      params.push(status);
    }
    if (expiringSoon === 'true') {
      sql += ' AND l.expiryDate IS NOT NULL AND l.expiryDate <= DATE_ADD(CURDATE(), INTERVAL 30 DAY) AND l.expiryDate >= CURDATE()';
    }
    if (deptFilter.clause) {
      sql += ` ${deptFilter.clause}`;
      params.push(...deptFilter.params);
    }

    sql += ` ${lotFilter.clause} ORDER BY l.expiryDate ASC, l.receivedDate ASC`;
    params.push(...lotFilter.params);
    
    const lots = await all(pool, sql, params);
    res.json({ lots });
  } catch (error) {
    console.error('Failed to get lots', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Create lot (receive stock)
app.post('/api/lots', authRequired, canReceiveGoods, stockWriteScope, async (req, res) => {
  const { itemId, lotNumber, manufacturer, catalogNo, expiryDate, receivedDate, initialQuantity, department, location, storageLocation, invoiceNo, attachmentUrl, attachmentName, notes } = req.body || {};
  
  if (!itemId || !lotNumber || !initialQuantity || initialQuantity <= 0) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Item ID, lot number, and quantity are required' });
  }
  if (!isCanonicalDepartment(department)) {
    return res.status(400).json({ error: 'INVALID_DEPARTMENT', message: 'Geçersiz departman.' });
  }

  try {
    // Check if item exists
    const items = await all(pool, 'SELECT * FROM item_definitions WHERE id = ?', [itemId]);
    if (!items.length) {
      return res.status(404).json({ error: 'ITEM_NOT_FOUND' });
    }

    const id = generateId();
    await run(pool, `
      INSERT INTO lots (id, itemId, lotNumber, manufacturer, catalogNo, expiryDate, receivedDate, initialQuantity, currentQuantity, department, location, storageLocation, invoiceNo, attachmentUrl, attachmentName, notes, createdBy)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [id, itemId, lotNumber, manufacturer || '', catalogNo || '', expiryDate || null, receivedDate || new Date().toISOString().split('T')[0], initialQuantity, initialQuantity, department || '', location || '', storageLocation || '', invoiceNo || '', attachmentUrl || '', attachmentName || '', notes || '', req.user.username]);
    
    const lots = await all(pool, 'SELECT * FROM lots WHERE id = ?', [id]);
    res.json({ lot: lots[0] });
  } catch (error) {
    if (String(error?.code) === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'DUPLICATE_LOT', message: 'This lot number already exists for this item' });
    }
    console.error('Failed to create lot', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Update lot
app.put('/api/lots/:id', authRequired, canReceiveGoods, stockWriteScope, async (req, res) => {
  const { lotNumber, manufacturer, catalogNo, expiryDate, department, location, storageLocation, invoiceNo, attachmentUrl, attachmentName, notes, status } = req.body || {};
  if (!isCanonicalDepartment(department)) {
    return res.status(400).json({ error: 'INVALID_DEPARTMENT', message: 'Geçersiz departman.' });
  }
  
  try {
    const updatedLot = await withTransaction(async (conn) => {
    const locked = await all(conn, 'SELECT * FROM lots WHERE id = ? FOR UPDATE', [req.params.id]);
    req.assertStockLot(locked[0], null);
    if (department !== undefined) req.assertStockDepartment(department);
    await run(conn, `
      UPDATE lots SET 
        lotNumber = COALESCE(?, lotNumber),
        manufacturer = COALESCE(?, manufacturer),
        catalogNo = COALESCE(?, catalogNo),
        expiryDate = COALESCE(?, expiryDate),
        department = COALESCE(?, department),
        location = COALESCE(?, location),
        storageLocation = COALESCE(?, storageLocation),
        invoiceNo = COALESCE(?, invoiceNo),
        attachmentUrl = COALESCE(?, attachmentUrl),
        attachmentName = COALESCE(?, attachmentName),
        notes = COALESCE(?, notes),
        status = COALESCE(?, status),
        updatedBy = ?
      WHERE id = ?
    `, [lotNumber, manufacturer, catalogNo, expiryDate, department, location, storageLocation, invoiceNo, attachmentUrl, attachmentName, notes, status, req.user.username, req.params.id]);

    const lots = await all(conn, 'SELECT * FROM lots WHERE id = ?', [req.params.id]);
    return lots[0];
    });
    res.json({ lot: updatedLot });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.error, message: error.message });
    console.error('Failed to update lot', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Split a lot's current quantity into multiple new lots with their own lot numbers/SKTs
app.post('/api/lots/:id/split', authRequired, adminRequired, async (req, res) => {
  try {
    const result = await withTransaction(async (conn) => {
      const lots = await all(conn, 'SELECT * FROM lots WHERE id = ? FOR UPDATE', [req.params.id]);
      const lot = lots[0];
      if (!lot) throw { status: 404, error: 'LOT_NOT_FOUND' };

      let splits;
      try {
        splits = validateLotSplit(lot, req.body?.splits);
      } catch (error) {
        throw { status: 400, error: error.code || 'INVALID_INPUT', message: error.message };
      }

      const keptSplit = splits.find((s) => s.lotNumber === lot.lotNumber);
      const newSplits = splits.filter((s) => s !== keptSplit);
      const originalQuantity = lot.currentQuantity;

      const newLotIds = [];
      for (const split of newSplits) {
        const newId = generateId();
        newLotIds.push(newId);
        await run(conn, `
          INSERT INTO lots
            (id, itemId, lotNumber, manufacturer, catalogNo, expiryDate, receivedDate,
             initialQuantity, currentQuantity, status, department, location, storageLocation,
             invoiceNo, attachmentUrl, attachmentName, notes, createdBy)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          newId, lot.itemId, split.lotNumber, lot.manufacturer, lot.catalogNo, split.expiryDate,
          lot.receivedDate, split.quantity, split.quantity, lot.department, lot.location,
          lot.storageLocation, lot.invoiceNo, lot.attachmentUrl, lot.attachmentName, lot.notes,
          req.user.username
        ]);
      }

      if (keptSplit) {
        // This portion stays under the original lot number, so it keeps the
        // original's own SKT too — a lot number can't span two expiry dates.
        await run(conn, `
          UPDATE lots SET currentQuantity = ?, status = 'ACTIVE', updatedBy = ? WHERE id = ?
        `, [keptSplit.quantity, req.user.username, lot.id]);
      } else {
        await run(conn, `
          UPDATE lots SET currentQuantity = 0, status = 'DEPLETED', updatedBy = ? WHERE id = ?
        `, [req.user.username, lot.id]);
      }

      const splitSummary = newSplits.map((s) => `${s.lotNumber} (${s.quantity})`).join(', ');
      const reason = keptSplit ? 'LOT kısmen bölündü' : 'LOT bölündü';
      const notes = keptSplit
        ? `${lot.lotNumber} altında ${keptSplit.quantity} kaldı; yeni LOT'lar: ${splitSummary}`
        : `Yeni LOT'lar: ${splitSummary}`;
      await run(conn, `
        INSERT INTO lot_adjustments (id, lotId, adjustmentType, quantityChange, reason, adjustedBy, notes)
        VALUES (?, ?, 'TRANSFER', ?, ?, ?, ?)
      `, [
        generateId(), lot.id, -(originalQuantity - (keptSplit ? keptSplit.quantity : 0)), reason,
        req.user.username, notes
      ]);

      const originalLotRows = await all(conn, 'SELECT * FROM lots WHERE id = ?', [lot.id]);
      const newLotRows = await all(
        conn,
        `SELECT * FROM lots WHERE id IN (${newLotIds.map(() => '?').join(',')})`,
        newLotIds
      );

      return { originalLot: originalLotRows[0], newLots: newLotRows };
    });

    res.json(result);
  } catch (error) {
    if (String(error?.code) === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'DUPLICATE_LOT', message: 'Bu LOT numarası bu malzeme için zaten kullanılıyor.' });
    }
    if (error.status) return res.status(error.status).json({ error: error.error, message: error.message });
    console.error('Failed to split lot', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// --- Consumption (Usage) with FEFO Logic ---

// Consume from item (FEFO auto-selection or manual lot selection)
app.post('/api/consume', authRequired, canDistribute, stockWriteScope, async (req, res) => {
  const { itemId, lotId, quantity, department, purpose, notes, receivedBy } = req.body || {};
  const quantityNum = Number(quantity);
  
  if (!itemId || !Number.isInteger(quantityNum) || quantityNum <= 0) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Item ID and quantity are required' });
  }

  try {
    const result = await withTransaction(async (conn) => {
      const usageRecords = [];
      let remainingQty = quantityNum;

      if (lotId) {
        // Manual lot selection
        const lots = await all(conn, 'SELECT * FROM lots WHERE id = ? AND itemId = ? FOR UPDATE', [lotId, itemId]);
        if (!lots.length) {
          throw { status: 404, error: 'LOT_NOT_FOUND' };
        }
        const lot = lots[0];
        assertConsumableLot(lot);
        req.assertStockLot(lot);
        if (lot.currentQuantity < quantityNum) {
          throw { status: 400, error: 'INSUFFICIENT_STOCK', message: `LOT ${lot.lotNumber} has only ${lot.currentQuantity} available` };
        }

        // Deduct from selected lot
        await run(conn, 'UPDATE lots SET currentQuantity = currentQuantity - ?, status = CASE WHEN currentQuantity - ? <= 0 THEN "DEPLETED" ELSE status END, updatedBy = ? WHERE id = ?', [quantityNum, quantityNum, req.user.username, lotId]);
        
        const usageId = generateId();
        await run(conn, `
          INSERT INTO usage_records (id, lotId, itemId, quantityUsed, usedBy, receivedBy, department, purpose, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [usageId, lotId, itemId, quantityNum, req.user.username, receivedBy || '', department || '', purpose || '', notes || '']);
        
        usageRecords.push({ usageId, lotId, lotNumber: lot.lotNumber, quantityUsed: quantityNum });
      } else {
        // FEFO always stays within the operation's department.
        const poolFilter = buildLotPoolFilter(resolveDepoGroup(department), 'l');
        const availableLots = await all(conn, `
          SELECT l.* FROM lots l
          WHERE l.itemId = ? AND l.status = 'ACTIVE' AND l.currentQuantity > 0
          ${poolFilter.clause}
          ORDER BY
            CASE WHEN l.expiryDate IS NULL THEN 1 ELSE 0 END,
            l.expiryDate ASC,
            l.receivedDate ASC
          FOR UPDATE
        `, [itemId, ...poolFilter.params]);

        if (!availableLots.length) {
          throw { status: 400, error: 'NO_STOCK_AVAILABLE' };
        }

        const totalAvailable = availableLots.reduce((sum, l) => sum + l.currentQuantity, 0);
        if (totalAvailable < quantityNum) {
          throw { status: 400, error: 'INSUFFICIENT_TOTAL_STOCK', message: `Total available: ${totalAvailable}, requested: ${quantity}` };
        }

        // Consume from lots in FEFO order
        for (const lot of availableLots) {
          if (remainingQty <= 0) break;

          const deductQty = Math.min(lot.currentQuantity, remainingQty);
          const newQty = lot.currentQuantity - deductQty;
          const newStatus = newQty <= 0 ? 'DEPLETED' : lot.status;

          await run(conn, 'UPDATE lots SET currentQuantity = ?, status = ?, updatedBy = ? WHERE id = ?', [newQty, newStatus, req.user.username, lot.id]);
          
          const usageId = generateId();
          await run(conn, `
            INSERT INTO usage_records (id, lotId, itemId, quantityUsed, usedBy, receivedBy, department, purpose, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `, [usageId, lot.id, itemId, deductQty, req.user.username, receivedBy || '', department || '', purpose || '', notes || '']);
          
          usageRecords.push({ usageId, lotId: lot.id, lotNumber: lot.lotNumber, quantityUsed: deductQty });
          remainingQty -= deductQty;
        }
      }

      return { usageRecords, totalConsumed: quantityNum };
    });

    res.json(result);
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: error.error, message: error.message });
    }
    console.error('Failed to consume', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Get usage records
app.get('/api/usage-records', authRequired, async (req, res) => {
  try {
    const { itemId, lotId, startDate, endDate } = req.query;
    let sql = `
      SELECT ur.*, l.lotNumber, id.name AS itemName, id.code AS itemCode, id.unit AS itemUnit
      FROM usage_records ur
      JOIN lots l ON ur.lotId = l.id
      JOIN item_definitions id ON ur.itemId = id.id
      WHERE 1=1
    `;
    const params = [];
    
    if (itemId) {
      sql += ' AND ur.itemId = ?';
      params.push(itemId);
    }
    if (lotId) {
      sql += ' AND ur.lotId = ?';
      params.push(lotId);
    }
    if (startDate) {
      sql += ' AND ur.usedAt >= ?';
      params.push(startDate);
    }
    if (endDate) {
      sql += ' AND ur.usedAt <= ?';
      params.push(endDate);
    }
    
    sql += ' ORDER BY ur.usedAt DESC';
    
    const records = await all(pool, sql, params);
    res.json({ records });
  } catch (error) {
    console.error('Failed to get usage records', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// --- Lot Adjustments (for corrections, waste, etc.) ---

app.post('/api/lot-adjustments', authRequired, canDistribute, stockWriteScope, async (req, res) => {
  const { lotId, adjustmentType, quantityChange, reason, notes } = req.body || {};
  
  if (!lotId || !adjustmentType || quantityChange === undefined) {
    return res.status(400).json({ error: 'INVALID_INPUT' });
  }

  try {
    await withTransaction(async (conn) => {
      const lots = await all(conn, 'SELECT * FROM lots WHERE id = ? FOR UPDATE', [lotId]);
      if (!lots.length) {
        throw { status: 404, error: 'LOT_NOT_FOUND' };
      }
      req.assertStockLot(lots[0]);
      const newQty = Number(lots[0].currentQuantity) + Number(quantityChange);
      if (newQty < 0) {
        throw { status: 400, error: 'NEGATIVE_QUANTITY', message: 'Adjustment would result in negative quantity' };
      }

      const newStatus = newQty <= 0 ? 'DEPLETED' : (lots[0].status === 'DEPLETED' ? 'ACTIVE' : lots[0].status);
      await run(conn, 'UPDATE lots SET currentQuantity = ?, status = ?, updatedBy = ? WHERE id = ?', [newQty, newStatus, req.user.username, lotId]);
      
      const id = generateId();
      await run(conn, `
        INSERT INTO lot_adjustments (id, lotId, adjustmentType, quantityChange, reason, adjustedBy, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, [id, lotId, adjustmentType, quantityChange, reason || '', req.user.username, notes || '']);
    });

    const lots = await all(pool, 'SELECT * FROM lots WHERE id = ?', [lotId]);
    res.json({ lot: lots[0] });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: error.error, message: error.message });
    }
    console.error('Failed to adjust lot', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// --- Reports ---

// Stock summary report
app.get('/api/reports/stock-summary', authRequired, async (_req, res) => {
  try {
    const summary = await all(pool, `
      SELECT 
        id.id,
        id.code,
        id.name,
        id.category,
        id.department,
        id.unit,
        id.packageUnit,
        id.consumptionUnit,
        id.unitsPerPackage,
        id.consumptionUnitType,
        id.minStock,
        id.ideal_stock,
        id.max_stock,
        COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' AND (l.expiryDate IS NULL OR l.expiryDate >= CURDATE()) THEN l.currentQuantity ELSE 0 END), 0) AS totalStock,
        COUNT(DISTINCT CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 THEN l.id END) AS activeLotCount,
        MIN(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 THEN l.expiryDate END) AS nearestExpiry
      FROM item_definitions id
      LEFT JOIN lots l ON id.id = l.itemId
      GROUP BY id.id
      ORDER BY id.name ASC
    `);
    res.json({ summary });
  } catch (error) {
    console.error('Failed to get stock summary', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Expiry report
app.get('/api/reports/expiry', authRequired, async (req, res) => {
  try {
    const { days = 30 } = req.query;
    const lots = await all(pool, `
      SELECT l.*, id.name AS itemName, id.code AS itemCode, id.unit AS itemUnit
      FROM lots l
      JOIN item_definitions id ON l.itemId = id.id
      WHERE l.status = 'ACTIVE' 
        AND l.currentQuantity > 0 
        AND l.expiryDate IS NOT NULL 
        AND l.expiryDate <= DATE_ADD(CURDATE(), INTERVAL ? DAY)
      ORDER BY l.expiryDate ASC
    `, [parseInt(days)]);
    res.json({ lots });
  } catch (error) {
    console.error('Failed to get expiry report', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Low stock report
app.get('/api/reports/low-stock', authRequired, async (_req, res) => {
  try {
    const items = await all(pool, `
      SELECT 
        id.*,
        COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' AND (l.expiryDate IS NULL OR l.expiryDate >= CURDATE()) THEN l.currentQuantity ELSE 0 END), 0) AS totalStock
      FROM item_definitions id
      LEFT JOIN lots l ON id.id = l.itemId
      GROUP BY id.id, id.minStock, id.ideal_stock
      HAVING totalStock < COALESCE(id.ideal_stock, id.minStock)
      ORDER BY (totalStock / NULLIF(COALESCE(id.ideal_stock, id.minStock), 0)) ASC
    `);
    res.json({ items });
  } catch (error) {
    console.error('Failed to get low stock report', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Department stock report
app.get('/api/reports/department-stock', authRequired, async (_req, res) => {
  try {
    const report = await all(pool, `
      SELECT 
        COALESCE(l.department, 'Belirtilmemiş') AS department,
        COUNT(DISTINCT l.itemId) AS uniqueItems,
        COUNT(DISTINCT l.id) AS totalLots,
        SUM(l.currentQuantity) AS totalQuantity
      FROM lots l
      WHERE l.status = 'ACTIVE' AND l.currentQuantity > 0
      GROUP BY l.department
      ORDER BY totalQuantity DESC
    `);
    res.json({ report });
  } catch (error) {
    console.error('Failed to get department stock report', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// ============================================================
// UNIFIED STOCK VIEW - Aggregated from LOTs
// ============================================================

// Get unified stock view (items with aggregated lot data)
app.get('/api/unified-stock', authRequired, async (req, res) => {
  try {
    const departments = await getStockViewDepartments(req.user.id, req.user.role);
    const deptFilter = buildItemDepartmentFilter(expandLotDepartments(departments));
    const lotFilter = buildStockDepartmentFilter(expandLotDepartments(departments), 'l.department', { itemAlias: 'id' });
    const purchaseFilter = buildStockDepartmentFilter(departments, 'p.department');
    const balanceFilter = buildStockDepartmentFilter(departments, 'b.department');
    const items = await all(pool, `
      SELECT
        id.id,
        id.code,
        id.name,
        id.category,
        id.department,
        id.unit,
        id.packageUnit,
        id.consumptionUnit,
        id.unitsPerPackage,
        id.consumptionUnitType,
        id.minReactionThreshold,
        id.minStock,
        id.ideal_stock,
        id.max_stock,
        id.supplier,
        id.catalogNo,
        id.brand,
        id.storageLocation,
        id.storageTemp,
        id.chemicalType,
        id.msdsUrl,
        id.notes,
        id.status AS itemStatus,
        id.createdAt,
        id.createdBy,
        id.isGlobal,
        (SELECT GROUP_CONCAT(department SEPARATOR '||') FROM item_departments WHERE itemDefinitionId = id.id) AS departmentsRaw,
        COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 THEN l.currentQuantity ELSE 0 END), 0) AS totalStock,
        COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 AND (l.expiryDate IS NULL OR l.expiryDate >= CURDATE()) THEN l.currentQuantity ELSE 0 END), 0) AS availableStock,
        COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 AND l.expiryDate < CURDATE() THEN l.currentQuantity ELSE 0 END), 0) AS expiredStock,
        COUNT(DISTINCT CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 THEN l.id END) AS activeLotCount,
        MIN(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 AND l.expiryDate >= CURDATE() THEN l.expiryDate END) AS nearestExpiry,
        COALESCE(
          (SELECT SUM(p.orderedQty - COALESCE(p.receivedQtyTotal, 0))
           FROM purchases p
           WHERE p.itemId = id.id AND p.status IN ('ONAYLANDI', 'SIPARIS_VERILDI', 'KISMI_TESLIM')
             AND p.orderedQty > COALESCE(p.receivedQtyTotal, 0)
             ${purchaseFilter.clause}
          ), 0
        ) AS pendingOrderQty,
        COALESCE(
          (SELECT SUM(b.packQty)
           FROM cep_depo_balances b
           WHERE b.itemId = id.id AND b.status = 'ACTIVE'
             ${balanceFilter.clause}
          ), 0
        ) AS cepDepoTotal,
        COALESCE(
          (SELECT SUM(b.unitQty)
           FROM cep_depo_balances b
           WHERE b.itemId = id.id AND b.status = 'ACTIVE'
             ${balanceFilter.clause}
          ), 0
        ) AS cepDepoUnitTotal,
        CASE 
          WHEN COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 AND (l.expiryDate IS NULL OR l.expiryDate >= CURDATE()) THEN l.currentQuantity ELSE 0 END), 0) = 0 THEN 'STOK_YOK'
          WHEN COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 AND (l.expiryDate IS NULL OR l.expiryDate >= CURDATE()) THEN l.currentQuantity ELSE 0 END), 0) < COALESCE(id.ideal_stock, id.minStock) THEN 'SATIN_AL'
          WHEN MIN(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 THEN l.expiryDate END) <= DATE_ADD(CURDATE(), INTERVAL 30 DAY) THEN 'SKT_YAKIN'
          WHEN COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 AND l.expiryDate < CURDATE() THEN l.currentQuantity ELSE 0 END), 0) > 0 THEN 'SKT_GECMIS'
          ELSE 'STOKTA'
        END AS stockStatus
      FROM item_definitions id
      LEFT JOIN lots l ON id.id = l.itemId ${lotFilter.clause}
      WHERE id.status = 'ACTIVE'
      ${deptFilter.clause}
      GROUP BY id.id
      ORDER BY id.name ASC
    `, [...purchaseFilter.params, ...balanceFilter.params, ...balanceFilter.params, ...lotFilter.params, ...deptFilter.params]);

    // Per-department depo pools — every department works like its own lab with
    // its own stock and its own buying process (see server/depoGroup.cjs).
    // Two small grouped queries (not per-item N+1) build a department → totals
    // map for every item at once; untagged legacy rows collapse into UNASSIGNED_POOL.
    const [lotPoolRows, pendingPoolRows, pendingDetailRows] = await Promise.all([
      all(pool, `
        SELECT
          l.itemId,
          l.department,
          COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 THEN l.currentQuantity ELSE 0 END), 0) AS total,
          COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 AND (l.expiryDate IS NULL OR l.expiryDate >= CURDATE()) THEN l.currentQuantity ELSE 0 END), 0) AS available,
          COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 AND l.expiryDate < CURDATE() THEN l.currentQuantity ELSE 0 END), 0) AS expired,
          COUNT(DISTINCT CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 THEN l.id END) AS activeLotCount,
          MIN(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 AND l.expiryDate >= CURDATE() THEN l.expiryDate END) AS nearestExpiry
        FROM lots l
        JOIN item_definitions id ON id.id = l.itemId
        WHERE 1 = 1 ${lotFilter.clause}
        GROUP BY l.itemId, l.department
      `, lotFilter.params),
      all(pool, `
        SELECT p.itemId, p.department, SUM(p.orderedQty - COALESCE(p.receivedQtyTotal, 0)) AS pendingOrderQty
        FROM purchases p
        WHERE p.status IN ('ONAYLANDI', 'SIPARIS_VERILDI', 'KISMI_TESLIM')
          AND p.orderedQty > COALESCE(p.receivedQtyTotal, 0)
          ${purchaseFilter.clause}
        GROUP BY p.itemId, p.department
      `, purchaseFilter.params),
      // Which requests the "beklemede" quantity comes from (hover tooltip in the stock list).
      all(pool, `
        SELECT p.itemId, p.department, p.requestNumber, p.ebysReference, p.status,
               p.orderedQty, COALESCE(p.receivedQtyTotal, 0) AS receivedQty, p.requestedAt
        FROM purchases p
        WHERE p.status IN ('ONAYLANDI', 'SIPARIS_VERILDI', 'KISMI_TESLIM')
          AND p.orderedQty > COALESCE(p.receivedQtyTotal, 0)
          ${purchaseFilter.clause}
        ORDER BY p.requestedAt ASC
      `, purchaseFilter.params),
    ]);

    // Every supplier ever named for an item (master field, order, receipt) so
    // the stock card can show all of them. Scoped by the same purchase filter.
    const supplierRows = await all(pool, `
      SELECT p.itemId, TRIM(p.supplierName) AS supplier
      FROM purchases p
      WHERE p.supplierName IS NOT NULL AND TRIM(p.supplierName) <> '' ${purchaseFilter.clause}
      UNION
      SELECT p.itemId, TRIM(r.supplierFirmName) AS supplier
      FROM receipts r
      JOIN purchases p ON p.id = r.purchaseId
      WHERE r.supplierFirmName IS NOT NULL AND TRIM(r.supplierFirmName) <> '' ${purchaseFilter.clause}
    `, [...purchaseFilter.params, ...purchaseFilter.params]);
    const suppliersByItem = new Map();
    for (const row of supplierRows) {
      if (!suppliersByItem.has(row.itemId)) suppliersByItem.set(row.itemId, []);
      suppliersByItem.get(row.itemId).push(row.supplier);
    }

    const lotPoolsByItem = new Map();
    for (const row of lotPoolRows) {
      if (Number(row.total) === 0 && Number(row.activeLotCount) === 0) continue;
      const group = resolveDepoGroup(row.department);
      if (!lotPoolsByItem.has(row.itemId)) lotPoolsByItem.set(row.itemId, new Map());
      lotPoolsByItem.get(row.itemId).set(group, row);
    }
    const pendingPoolsByItem = new Map();
    for (const row of pendingPoolRows) {
      if (Number(row.pendingOrderQty) === 0) continue;
      const group = resolveDepoGroup(row.department);
      if (!pendingPoolsByItem.has(row.itemId)) pendingPoolsByItem.set(row.itemId, new Map());
      pendingPoolsByItem.get(row.itemId).set(group, Number(row.pendingOrderQty));
    }

    const pendingDetailsByItem = new Map();
    for (const row of pendingDetailRows) {
      if (!pendingDetailsByItem.has(row.itemId)) pendingDetailsByItem.set(row.itemId, []);
      pendingDetailsByItem.get(row.itemId).push({
        pool: resolveDepoGroup(row.department),
        department: row.department || null,
        talepNo: row.ebysReference || row.requestNumber,
        requestNumber: row.requestNumber,
        status: row.status,
        orderedQty: Number(row.orderedQty),
        receivedQty: Number(row.receivedQty),
        pendingQty: Number(row.orderedQty) - Number(row.receivedQty),
        requestedAt: row.requestedAt,
      });
    }

    // Mirrors the SQL `stockStatus` CASE above, parameterized so it can be reused
    // per depo pool.
    const computeStockStatus = (available, idealOrMin, nearestExpiry, expired) => {
      if (available === 0) return 'STOK_YOK';
      if (available < idealOrMin) return 'SATIN_AL';
      if (nearestExpiry && new Date(nearestExpiry) <= new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)) return 'SKT_YAKIN';
      if (expired > 0) return 'SKT_GECMIS';
      return 'STOKTA';
    };

    const mapped = items.map((item) => {
      const { departmentsRaw, ...rest } = item;
      const idealOrMin = item.ideal_stock ?? item.minStock;
      const lotPools = lotPoolsByItem.get(item.id) || new Map();
      const pendingPools = pendingPoolsByItem.get(item.id) || new Map();
      const poolKeys = new Set([...lotPools.keys(), ...pendingPools.keys()]);
      const poolsObj = {};
      for (const key of poolKeys) {
        const lotRow = lotPools.get(key);
        const available = Number(lotRow?.available ?? 0);
        const expired = Number(lotRow?.expired ?? 0);
        const nearestExpiryForPool = lotRow?.nearestExpiry ?? null;
        poolsObj[key] = {
          total: Number(lotRow?.total ?? 0),
          available,
          expired,
          activeLotCount: Number(lotRow?.activeLotCount ?? 0),
          nearestExpiry: nearestExpiryForPool,
          pendingOrderQty: pendingPools.get(key) || 0,
          pendingDetails: (pendingDetailsByItem.get(item.id) || []).filter((d) => d.pool === key),
          status: computeStockStatus(available, idealOrMin, nearestExpiryForPool, expired),
        };
      }
      return {
        ...rest,
        isGlobal: !!item.isGlobal,
        department: departments === null || departments.includes(item.department) ? item.department : '',
        departments: (departmentsRaw ? departmentsRaw.split('||') : []).filter((department) => departments === null || departments.includes(department)),
        pools: poolsObj,
        pendingDetails: pendingDetailsByItem.get(item.id) || [],
        suppliers: mergeSupplierNames(item.supplier, suppliersByItem.get(item.id)),
      };
    });
    res.json({ items: await attachBarcodesToItems(mapped) });
  } catch (error) {
    console.error('[/api/unified-stock] ERROR:', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Get item lots (for drill-down)
app.get('/api/unified-stock/:itemId/lots', authRequired, async (req, res) => {
  try {
    const departments = await getStockViewDepartments(req.user.id, req.user.role);
    const deptFilter = buildItemDepartmentFilter(expandLotDepartments(departments));
    const lotFilter = buildStockDepartmentFilter(expandLotDepartments(departments), 'l.department', { itemAlias: 'id' });
    const params = [req.params.itemId];
    let sql = `
      SELECT l.*,
        CASE
          WHEN l.expiryDate < CURDATE() THEN 'EXPIRED'
          WHEN l.expiryDate <= DATE_ADD(CURDATE(), INTERVAL 30 DAY) THEN 'EXPIRING_SOON'
          ELSE 'OK'
        END AS expiryStatus
      FROM lots l
      JOIN item_definitions id ON l.itemId = id.id
      WHERE l.itemId = ?
    `;
    if (deptFilter.clause) {
      sql += ` ${deptFilter.clause}`;
      params.push(...deptFilter.params);
    }
    params.push(...lotFilter.params);
    sql += ` ${lotFilter.clause}
      ORDER BY
        CASE WHEN l.status = 'ACTIVE' THEN 0 ELSE 1 END,
        CASE WHEN l.expiryDate IS NULL THEN 1 ELSE 0 END,
        l.expiryDate ASC,
        l.receivedDate ASC
    `;
    const lots = await all(pool, sql, params);
    res.json({ lots });
  } catch (error) {
    console.error('Failed to get item lots', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// ============================================================
// ISO MALZEME SAYIM FORMU (LY-F064) — controlled count-form export
// ============================================================
// Generates the controlled ISO stock-count .xlsx pre-filled from live stock,
// scoped to one department per file. ADMIN / SATINAL_LOJISTIK only.
app.get('/api/iso-count-form', authRequired, canExportIsoForm, async (req, res) => {
  try {
    const department = typeof req.query.department === 'string' ? req.query.department.trim() : '';
    if (!department) {
      return res.status(400).json({ error: 'DEPARTMENT_REQUIRED' });
    }

    // Department-access check. Both allowed roles are bypass roles (see
    // everything), but validate defensively so a future role change is safe.
    const userDepartments = await getUserDepartments(req.user.id, req.user.role);
    if (userDepartments !== null && !userDepartments.includes(department)) {
      return res.status(403).json({ error: 'DEPARTMENT_FORBIDDEN' });
    }

    // Active items scoped to the department: explicit membership or a global item.
    const items = await all(pool, `
      SELECT
        id.id,
        id.code,
        id.catalogNo,
        id.name,
        id.brand,
        id.unit,
        id.storageLocation,
        id.storageTemp,
        id.minStock,
        id.ideal_stock,
        id.max_stock,
        COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 THEN l.currentQuantity ELSE 0 END), 0) AS shelfQty
      FROM item_definitions id
      LEFT JOIN lots l ON id.id = l.itemId
      WHERE id.status = 'ACTIVE'
        AND (
          id.isGlobal = 1
          OR EXISTS (
            SELECT 1 FROM item_departments d
            WHERE d.itemDefinitionId = id.id AND d.department = ?
          )
        )
      GROUP BY id.id
      ORDER BY id.name ASC
    `, [department]);

    // Per-lot expiry breakdown over ACTIVE lots with qty > 0 (incl. expired),
    // FEFO order (null expiry last). Fetched once, grouped in JS.
    const itemIds = items.map((it) => it.id);
    const lotsByItem = new Map();
    if (itemIds.length > 0) {
      const placeholders = itemIds.map(() => '?').join(',');
      const lotRows = await all(pool, `
        SELECT itemId, expiryDate, currentQuantity
        FROM lots
        WHERE status = 'ACTIVE' AND currentQuantity > 0
          AND itemId IN (${placeholders})
        ORDER BY CASE WHEN expiryDate IS NULL THEN 1 ELSE 0 END, expiryDate ASC
      `, itemIds);
      for (const lot of lotRows) {
        if (!lotsByItem.has(lot.itemId)) lotsByItem.set(lot.itemId, []);
        lotsByItem.get(lot.itemId).push(lot);
      }
    }

    const rows = buildIsoRows(
      items.map((it) => ({ ...it, lots: lotsByItem.get(it.id) || [] }))
    );

    const buffer = await fillIsoCountForm({ countDate: new Date(), rows });

    const dateStr = new Date().toISOString().slice(0, 10);
    // The Unicode name (Turkish chars like İ, ü) goes in the RFC 5987 filename*
    // parameter. The plain filename= fallback must be ASCII only — HTTP header
    // values are Latin-1, and chars such as İ (U+0130) throw ERR_INVALID_CHAR.
    const safeDept = department.replace(/[^\p{L}\p{N}_-]+/gu, '_');
    const filename = `Malzeme_Sayim_LY-F064_${safeDept}_${dateStr}.xlsx`;
    const asciiFilename = filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(filename)}`
    );
    res.send(Buffer.from(buffer));
  } catch (error) {
    console.error('[/api/iso-count-form] ERROR:', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// ============================================================
// ISO MALZEME TAKİP LİSTESİ (MG-F069) — purchase lifecycle export
// ============================================================
// Two sheets per department (talep tracking + dağıtım), scoped to a year.
// department=__ALL__ produces one workbook with a separate sheet-pair per
// department. ADMIN / SATINAL_LOJISTIK only.
const MG_ALL_DEPARTMENTS = '__ALL__';

// Builds the tracking + distribution rows for one department + year.
async function fetchMgGroup(department, filterYear) {
  // Sheet 1 — every talep for the department + year, one row each, with status.
  // No distribution join here (that detail is on sheet 2). Department resolves
  // to the purchase's own department, falling back to its item's department
  // when blank, so requests with an empty department are not dropped.
  const trackingRecords = await all(pool, `
    SELECT
      p.requestNumber, p.itemCode, p.itemName, p.requestedQty, p.requestedAt,
      p.receivedDate, p.receivedQtyTotal, p.expiryDate, p.lotNo, p.supplierName,
      p.receivedBy, p.approvedBy, p.status
    FROM purchases p
    LEFT JOIN item_definitions i ON i.id = p.itemId
    WHERE COALESCE(NULLIF(p.department, ''), i.department) = ?
      AND YEAR(p.requestedAt) = ?
    ORDER BY p.requestedAt ASC, p.requestNumber ASC
  `, [department, filterYear]);

  // Sheet 2 — every CEP DEPO distribution (dağıt) for the department + year.
  // Quantity is packQty (the stock unit that leaves the depot). The linked
  // talep is resolved via the real purchaseId FK (no heuristic).
  const distributionRecords = await all(pool, `
    SELECT
      cd.distributedAt,
      i.code AS itemCode,
      i.name AS itemName,
      cd.packQty,
      COALESCE(i.packageUnit, i.unit) AS unit,
      cd.distributedBy,
      cd.labTechnicianUsername AS recipient,
      p.requestNumber,
      cd.notes
    FROM cep_depo_distributions cd
    LEFT JOIN item_definitions i ON i.id = cd.itemId
    LEFT JOIN purchases p ON p.id = cd.purchaseId
    WHERE cd.department = ?
      AND YEAR(cd.distributedAt) = ?
    ORDER BY cd.distributedAt ASC
  `, [department, filterYear]);

  return {
    department,
    trackingRows: buildTrackingRows(trackingRecords),
    distributionRows: buildDistributionRows(distributionRecords),
  };
}

// Distinct departments that have any talep or distribution in the given year,
// resolving a purchase's department the same way fetchMgGroup does.
async function listMgDepartments(filterYear) {
  const rows = await all(pool, `
    SELECT DISTINCT dept FROM (
      SELECT COALESCE(NULLIF(p.department, ''), i.department) AS dept
        FROM purchases p LEFT JOIN item_definitions i ON i.id = p.itemId
        WHERE YEAR(p.requestedAt) = ?
      UNION
      SELECT department AS dept
        FROM cep_depo_distributions
        WHERE YEAR(distributedAt) = ?
    ) t
    WHERE dept IS NOT NULL AND dept <> ''
    ORDER BY dept ASC
  `, [filterYear, filterYear]);
  return rows.map((r) => r.dept);
}

app.get('/api/mg-tracking-form', authRequired, canExportIsoForm, async (req, res) => {
  try {
    const department = typeof req.query.department === 'string' ? req.query.department.trim() : '';
    if (!department) {
      return res.status(400).json({ error: 'DEPARTMENT_REQUIRED' });
    }
    const year = Number.parseInt(req.query.year, 10);
    const filterYear = Number.isInteger(year) ? year : new Date().getFullYear();
    const isAll = department === MG_ALL_DEPARTMENTS;

    const userDepartments = await getUserDepartments(req.user.id, req.user.role);

    // Resolve which departments to include.
    let departments;
    if (isAll) {
      departments = await listMgDepartments(filterYear);
      if (userDepartments !== null) {
        departments = departments.filter((d) => userDepartments.includes(d));
      }
    } else {
      if (userDepartments !== null && !userDepartments.includes(department)) {
        return res.status(403).json({ error: 'DEPARTMENT_FORBIDDEN' });
      }
      departments = [department];
    }

    // Always emit at least one (possibly empty) group so the file is valid.
    const targetDepartments = departments.length > 0 ? departments : [isAll ? 'Departman Yok' : department];
    const groups = [];
    for (const dept of targetDepartments) {
      groups.push(await fetchMgGroup(dept, filterYear));
    }

    const buffer = await buildMgWorkbook({ year: filterYear, groups });

    const labelForFile = isAll ? 'Tum_Departmanlar' : department;
    const safeDept = labelForFile.replace(/[^\p{L}\p{N}_-]+/gu, '_');
    const filename = `Malzeme_Takip_MG-F069_${safeDept}_${filterYear}.xlsx`;
    const asciiFilename = filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(filename)}`
    );
    res.send(Buffer.from(buffer));
  } catch (error) {
    console.error('[/api/mg-tracking-form] ERROR:', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// ============================================================
// TESLIM AL - Receive goods and create LOT
// ============================================================

// Receive goods (PROCUREMENT + ADMIN)
app.post('/api/receive-goods', authRequired, canReceiveGoods, stockWriteScope, async (req, res) => {
  const {
    purchaseId,
    receiptId,
    itemId,
    lotNumber,
    quantity,
    expiryDate,
    invoiceNo,
    attachmentUrl,
    attachmentName,
    notes,
    receivedBy,
    receivedAt,
    price,
    supplierFirmName
  } = req.body || {};
  
  if (!purchaseId || !itemId || !lotNumber || !quantity || quantity <= 0) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Purchase ID, item ID, lot number, and quantity are required' });
  }

  try {
    const result = await withTransaction(async (conn) => {
      // Verify item exists in item_definitions
      const items = await all(conn, 'SELECT * FROM item_definitions WHERE id = ?', [itemId]);
      if (!items.length) {
        throw { status: 404, error: 'ITEM_NOT_FOUND' };
      }
      const item = items[0];

      // Verify purchase exists
      const purchases = await all(conn, 'SELECT * FROM purchases WHERE id = ?', [purchaseId]);
      if (!purchases.length) {
        throw { status: 404, error: 'PURCHASE_NOT_FOUND' };
      }
      const purchase = purchases[0];
      req.assertStockDepartment(purchase.department);
      if (String(purchase.itemId) !== String(itemId)) throw { status: 409, error: 'ITEM_MISMATCH', message: 'Sipariş ve malzeme eşleşmiyor.' };

      const normalizedReceiptId = receiptId || generateId();
      const receiptTimestamp = toMySQLDateTime(receivedAt) || toMySQLDateTime(new Date());

      // Check if lot already exists for this item (FOR UPDATE prevents concurrent receive race)
      const existingLots = await all(conn, 'SELECT * FROM lots WHERE itemId = ? AND lotNumber = ? FOR UPDATE', [item.id, lotNumber]);

      let lotId;
      if (existingLots.length) {
        req.assertStockLot(existingLots[0], purchase.department);
        // Add to existing lot — its department (depo pool) was fixed at creation, don't touch it here.
        lotId = existingLots[0].id;
        await run(conn, `
          UPDATE lots SET
            currentQuantity = currentQuantity + ?,
            initialQuantity = initialQuantity + ?,
            status = 'ACTIVE',
            updatedBy = ?
          WHERE id = ?
        `, [quantity, quantity, req.user.username, lotId]);
      } else {
        // Create new lot, tagged with the purchase's own department — every
        // department's stock lands in its own depo pool (see server/depoGroup.cjs).
        // Untagged purchases (legacy / no department on file) leave the lot
        // departmentless, same as before this feature existed.
        lotId = generateId();
        const lotDepartment = purchase.department || null;
        await run(conn, `
          INSERT INTO lots (id, itemId, purchaseId, receiptId, lotNumber, expiryDate, receivedDate, initialQuantity, currentQuantity, department, invoiceNo, attachmentUrl, attachmentName, notes, createdBy)
          VALUES (?, ?, ?, ?, ?, ?, CURDATE(), ?, ?, ?, ?, ?, ?, ?, ?)
        `, [lotId, item.id, purchaseId, normalizedReceiptId, lotNumber, expiryDate || null, quantity, quantity, lotDepartment, invoiceNo || '', attachmentUrl || '', attachmentName || '', notes || '', req.user.username]);
      }

      // Insert or update receipt record
      await run(conn, `
        INSERT INTO receipts (receiptId, purchaseId, receivedAt, receivedBy, receivedQty, lotNo, expiryDate, invoiceNo, attachmentUrl, attachmentName, price, supplierFirmName)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          receivedAt = VALUES(receivedAt),
          receivedBy = VALUES(receivedBy),
          receivedQty = VALUES(receivedQty),
          lotNo = VALUES(lotNo),
          expiryDate = VALUES(expiryDate),
          invoiceNo = VALUES(invoiceNo),
          attachmentUrl = VALUES(attachmentUrl),
          attachmentName = VALUES(attachmentName),
          price = VALUES(price),
          supplierFirmName = VALUES(supplierFirmName)
      `, [
        normalizedReceiptId,
        purchaseId,
        receiptTimestamp,
        receivedBy || req.user.username,
        quantity,
        lotNumber,
        expiryDate || null,
        invoiceNo || '',
        attachmentUrl || '',
        attachmentName || '',
        price ? Number(price) : null,
        supplierFirmName || null
      ]);

      await run(conn, 'UPDATE receipts SET lotId = ? WHERE receiptId = ?', [lotId, normalizedReceiptId]);

      const newReceivedTotal = (purchase.receivedQtyTotal || 0) + quantity;
      const orderedQty = purchase.orderedQty || purchase.requestedQty || 0;
      const newStatus = newReceivedTotal >= orderedQty ? 'TESLIM_ALINDI' : 'KISMI_TESLIM';

      await run(conn, `
        UPDATE purchases
        SET receivedQtyTotal = ?, status = ?, receivedBy = ?, receivedDate = ?, lotNo = ?, expiryDate = ?
        WHERE id = ?
      `, [
        newReceivedTotal,
        newStatus,
        receivedBy || req.user.username,
        receiptTimestamp,
        lotNumber,
        expiryDate || null,
        purchaseId
      ]);

      const lotRecord = (await all(conn, 'SELECT * FROM lots WHERE id = ?', [lotId]))[0];
      const receiptRecord = (await all(conn, 'SELECT * FROM receipts WHERE receiptId = ?', [normalizedReceiptId]))[0];
      const updatedPurchase = (await all(conn, 'SELECT * FROM purchases WHERE id = ?', [purchaseId]))[0];

      return { lot: lotRecord, receipt: receiptRecord, purchase: updatedPurchase };
    });

    res.json(result);
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: error.error, message: error.message });
    }
    console.error('Failed to receive goods', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// --- Barcode lookup & registration (scan-based receiving) ---

app.get('/api/barcodes/:code', authRequired, requireAnyFeature('barcode_receiving','barcode_distribution'), canLookupBarcode, async (req, res) => {
  const parsed = parseGs1(String(req.params.code || ''));
  const keys = lookupKeys(parsed);
  if (!keys.length) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Barcode is required' });
  }
  try {
    const placeholders = keys.map(() => '?').join(',');
    let itemId = null;
    let matchedBy = null;

    const mapped = await all(pool, `SELECT itemId FROM item_barcodes WHERE barcode IN (${placeholders}) LIMIT 1`, keys);
    if (mapped.length) {
      itemId = mapped[0].itemId;
      matchedBy = 'barcode';
    } else {
      const byCatalog = await all(pool, `SELECT id FROM item_definitions WHERE catalogNo IN (${placeholders}) LIMIT 1`, keys);
      if (byCatalog.length) {
        itemId = byCatalog[0].id;
        matchedBy = 'catalogNo';
      }
    }

    if (!itemId) {
      return res.status(404).json({ error: 'BARCODE_NOT_FOUND', parsed });
    }

    const item = (await all(pool, 'SELECT * FROM item_definitions WHERE id = ?', [itemId]))[0];
    const openPurchases = await all(pool, `
      SELECT * FROM purchases
      WHERE itemId = ? AND status IN ('SIPARIS_VERILDI', 'KISMI_TESLIM')
      ORDER BY requestedAt DESC
    `, [itemId]);

    res.json({ item, parsed, openPurchases, matchedBy });
  } catch (error) {
    console.error('Barcode lookup failed', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

app.post('/api/barcodes', authRequired, requireAnyFeature('barcode_receiving','barcode_distribution'), canReceiveGoods, stockWriteScope, async (req, res) => {
  const { barcode, itemId, barcodeType } = req.body || {};
  const normalized = typeof barcode === 'string' ? barcode.trim() : '';
  if (!normalized || !itemId) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Barcode and item ID are required' });
  }
  try {
    const items = await all(pool, 'SELECT id, name FROM item_definitions WHERE id = ?', [itemId]);
    if (!items.length) {
      return res.status(404).json({ error: 'ITEM_NOT_FOUND' });
    }

    const existing = await all(pool, 'SELECT * FROM item_barcodes WHERE barcode = ?', [normalized]);
    if (existing.length) {
      if (existing[0].itemId === itemId) {
        return res.json(existing[0]); // idempotent re-registration
      }
      const mappedItem = (await all(pool, 'SELECT id, name FROM item_definitions WHERE id = ?', [existing[0].itemId]))[0] || null;
      return res.status(409).json({ error: 'BARCODE_EXISTS', mappedItem });
    }

    const type = barcodeType === 'GTIN' ? 'GTIN' : 'OTHER';
    const id = generateId();
    await run(pool, `
      INSERT INTO item_barcodes (id, itemId, barcode, barcodeType, createdBy)
      VALUES (?, ?, ?, ?, ?)
    `, [id, itemId, normalized, type, req.user.username]);

    res.json({ id, itemId, barcode: normalized, barcodeType: type });
  } catch (error) {
    console.error('Barcode registration failed', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// List all barcode→item mappings (for the enrollment screen)
app.get('/api/item-barcodes', authRequired, requireAnyFeature('barcode_receiving','barcode_distribution'), canLookupBarcode, async (_req, res) => {
  try {
    const rows = await all(pool, 'SELECT id, itemId, barcode, barcodeType FROM item_barcodes ORDER BY createdAt DESC');
    res.json({ barcodes: rows });
  } catch (error) {
    console.error('Failed to list item barcodes', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Remove one barcode mapping (fix a mis-scan during enrollment)
app.delete('/api/barcodes/:id', authRequired, requireAnyFeature('barcode_receiving','barcode_distribution'), canReceiveGoods, stockWriteScope, async (req, res) => {
  try {
    const result = await run(pool, 'DELETE FROM item_barcodes WHERE id = ?', [req.params.id]);
    if (!result.affectedRows) {
      return res.status(404).json({ error: 'BARCODE_NOT_FOUND' });
    }
    res.json({ ok: true });
  } catch (error) {
    console.error('Failed to delete barcode', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// ============================================================
// DISTRIBUTION - Lot-traceable with FEFO
// ============================================================

// Distribute (LAB_MANAGER + PROCUREMENT + ADMIN)
app.post('/api/distribute', authRequired, canDistribute, stockWriteScope, async (req, res) => {
  const { itemId, quantity, receivedBy, department, purpose, useFefo = true, lotId, purchaseId, labTechnicianId, lots } = req.body || {};
  
  if (!itemId || !quantity || quantity <= 0 || !receivedBy) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Item ID, quantity, and receiver are required' });
  }
  if (!isCanonicalDepartment(department)) {
    return res.status(400).json({ error: 'INVALID_DEPARTMENT', message: 'Geçersiz departman.' });
  }

  try {
    const result = await withTransaction(async (conn) => {
      const distributionId = generateId();
      const distributionLots = [];
      let remainingQty = quantity;

      // Get item info
      const items = await all(conn, 'SELECT * FROM item_definitions WHERE id = ?', [itemId]);
      if (!items.length) {
        throw { status: 404, error: 'ITEM_NOT_FOUND' };
      }
      const item = items[0];

      if (lots && Array.isArray(lots) && lots.length > 0) {
        // Explicit multi-lot: validate and deduct exactly the specified quantities, no spillover.
        const totalRequested = lots.reduce((s, r) => s + Number(r.qty), 0);
        if (Math.abs(totalRequested - quantity) > 0.001) {
          throw { status: 400, error: 'LOT_QTY_MISMATCH', message: `Parti toplamı (${totalRequested}) talep edilen miktarla (${quantity}) eşleşmiyor.` };
        }
        for (const row of lots) {
          const rowQty = Number(row.qty);
          if (!row.lotId || !(rowQty > 0)) throw { status: 400, error: 'INVALID_LOT_ROW', message: 'Her satır için geçerli parti ve miktar gerekli.' };
          const lotRow = await all(conn,
            "SELECT * FROM lots WHERE id = ? AND itemId = ? AND status = 'ACTIVE' FOR UPDATE",
            [row.lotId, itemId]);
          const lot = lotRow?.[0];
          if (!lot) throw { status: 404, error: 'LOT_NOT_FOUND', message: 'Parti bulunamadı veya aktif değil.' };
          req.assertStockLot(lot);
          if (Number(lot.currentQuantity) < rowQty) throw { status: 400, error: 'INSUFFICIENT_LOT_STOCK', message: `Parti ${lot.lotNumber}: mevcut ${lot.currentQuantity}, istenen ${rowQty}.` };
          const newQty = Number(lot.currentQuantity) - rowQty;
          await run(conn, 'UPDATE lots SET currentQuantity = ?, status = ?, updatedBy = ? WHERE id = ?',
            [newQty, newQty <= 0 ? 'DEPLETED' : lot.status, req.user.username, lot.id]);
          distributionLots.push({ lotId: lot.id, lotNumber: lot.lotNumber, quantityUsed: rowQty });
          remainingQty -= rowQty;
        }
      } else if (lotId && !useFefo) {
        // Manual primary-lot selection with spillover to other lots if needed.
        const lots = await all(conn, 'SELECT * FROM lots WHERE id = ? AND itemId = ? FOR UPDATE', [lotId, itemId]);
        if (!lots.length) throw { status: 404, error: 'LOT_NOT_FOUND' };
        const lot = lots[0];
        req.assertStockLot(lot);

        const takeFromSelected = Math.min(Number(lot.currentQuantity), quantity);
        let remaining = quantity - takeFromSelected;

        let otherLots = [];
        if (remaining > 0) {
          otherLots = await all(conn,
            `SELECT * FROM lots WHERE itemId = ? AND id != ? AND department IN (${poolMembers(department).map(() => '?').join(',')}) AND status = 'ACTIVE' AND currentQuantity > 0 ORDER BY CASE WHEN expiryDate IS NULL THEN 1 ELSE 0 END, expiryDate ASC, receivedDate ASC FOR UPDATE`,
            [itemId, lotId, ...poolMembers(department)]);
          const otherAvailable = otherLots.reduce((s, l) => s + Number(l.currentQuantity), 0);
          if (takeFromSelected + otherAvailable < quantity) {
            throw { status: 400, error: 'INSUFFICIENT_TOTAL_STOCK', message: `Total available: ${takeFromSelected + otherAvailable}, requested: ${quantity}` };
          }
        }

        await run(conn, 'UPDATE lots SET currentQuantity = currentQuantity - ?, status = CASE WHEN currentQuantity - ? <= 0 THEN "DEPLETED" ELSE status END, updatedBy = ? WHERE id = ?',
          [takeFromSelected, takeFromSelected, req.user.username, lotId]);
        distributionLots.push({ lotId: lot.id, lotNumber: lot.lotNumber, quantityUsed: takeFromSelected });
        remainingQty -= takeFromSelected;

        for (const otherLot of otherLots) {
          if (remainingQty <= 0) break;
          const take = Math.min(Number(otherLot.currentQuantity), remainingQty);
          const newQty = Number(otherLot.currentQuantity) - take;
          await run(conn, 'UPDATE lots SET currentQuantity = ?, status = ?, updatedBy = ? WHERE id = ?',
            [newQty, newQty <= 0 ? 'DEPLETED' : otherLot.status, req.user.username, otherLot.id]);
          distributionLots.push({ lotId: otherLot.id, lotNumber: otherLot.lotNumber, quantityUsed: take });
          remainingQty -= take;
        }
      } else {
        // FEFO always stays within the operation's department.
        const poolFilter = buildLotPoolFilter(resolveDepoGroup(department), 'l');
        const availableLots = await all(conn, `
          SELECT l.* FROM lots l
          WHERE l.itemId = ? AND l.status = 'ACTIVE' AND l.currentQuantity > 0
          ${poolFilter.clause}
          ORDER BY
            CASE WHEN l.expiryDate IS NULL THEN 1 ELSE 0 END,
            l.expiryDate ASC,
            l.receivedDate ASC
          FOR UPDATE
        `, [itemId, ...poolFilter.params]);

        if (!availableLots.length) {
          throw { status: 400, error: 'NO_STOCK_AVAILABLE' };
        }

        const totalAvailable = availableLots.reduce((sum, l) => sum + l.currentQuantity, 0);
        if (totalAvailable < quantity) {
          throw { status: 400, error: 'INSUFFICIENT_TOTAL_STOCK', message: `Total available: ${totalAvailable}, requested: ${quantity}` };
        }

        for (const lot of availableLots) {
          if (remainingQty <= 0) break;

          const deductQty = Math.min(lot.currentQuantity, remainingQty);
          const newQty = lot.currentQuantity - deductQty;
          const newStatus = newQty <= 0 ? 'DEPLETED' : lot.status;

          await run(conn, 'UPDATE lots SET currentQuantity = ?, status = ?, updatedBy = ? WHERE id = ?', [newQty, newStatus, req.user.username, lot.id]);
          distributionLots.push({ lotId: lot.id, lotNumber: lot.lotNumber, quantityUsed: deductQty });
          remainingQty -= deductQty;
        }
      }

      // Create distribution record
      await run(conn, `
        INSERT INTO distributions (id, itemId, itemCode, itemName, department, quantity, useFefo, status, distributedBy, distributedDate, receivedBy, purpose)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, NOW(), ?, ?)
      `, [distributionId, itemId, item.code, item.name, department || '', quantity, useFefo ? 1 : 0, req.user.username, receivedBy, purpose || '']);

      // Create distribution_lots records
      for (const dl of distributionLots) {
        const dlId = generateId();
        await run(conn, `
          INSERT INTO distribution_lots (id, distributionId, lotId, lotNumber, quantityUsed)
          VALUES (?, ?, ?, ?, ?)
        `, [dlId, distributionId, dl.lotId, dl.lotNumber, dl.quantityUsed]);
      }

      // -----------------------------------------------------------
      // CEP DEPO auto-routing
      // If the receiver is a LAB_TECHNICIAN (either via explicit
      // labTechnicianId, or because `receivedBy` resolves to a user
      // with that role), mirror this distribution into CEP DEPO:
      //   - upsert cep_depo_balances
      //   - write a DISTRIBUTE_CEP stock_movements row
      //   - record a cep_depo_distributions header + lot lines
      //   - mark the linked purchase as TESLIM_ALINDI (if purchaseId)
      // -----------------------------------------------------------
      let targetTech = null;
      if (labTechnicianId) {
        const rows = await all(conn, 'SELECT id, username, role, department FROM users WHERE id = ?', [labTechnicianId]);
        if (rows?.[0] && isLabTechnicianRole(rows[0].role)) targetTech = rows[0];
      }
      if (!targetTech && receivedBy) {
        const rows = await all(conn, 'SELECT id, username, role, department FROM users WHERE username = ?', [String(receivedBy)]);
        if (rows?.[0] && isLabTechnicianRole(rows[0].role)) targetTech = rows[0];
      }

      let cepResult = null;
      if (targetTech) {
        const techDept = targetTech.department;
        if (!techDept) throw { status: 400, error: 'NO_DEPARTMENT', message: 'Teknisyenin bağlı olduğu bölüm yok. Önce kullanıcıya bir bölüm atayın.' };
        req.assertStockDepartment(techDept);
        if (techDept !== department && !samePool(techDept, department)) throw { status: 409, error: 'DEPARTMENT_MISMATCH', message: 'Alıcı ve LOT departmanı eşleşmiyor.' };
        const targetDept = await resolveCepPoolDept(conn, itemId, techDept);
        // Idempotency guard (same rule as /api/cep-depo/distribute).
        if (purchaseId) {
          const prows = await all(conn, 'SELECT id, status FROM purchases WHERE id = ? FOR UPDATE', [purchaseId]);
          const purchase = prows?.[0];
          if (!purchase) throw { status: 404, error: 'PURCHASE_NOT_FOUND' };
          if (purchase.status === 'TESLIM_ALINDI') {
            throw { status: 409, error: 'ALREADY_DISTRIBUTED', message: 'Bu talep zaten dağıtılmış.' };
          }
          if (purchase.status === 'REDDEDILDI') {
            throw { status: 409, error: 'REQUEST_REJECTED', message: 'Reddedilmiş talep dağıtılamaz.' };
          }
        }

        const factor = resolveUnitFactor(item, null);
        let totalUnitQty = 0;
        const cepDistributionId = generateId();
        // When the two-step receipt-confirmation feature is on, leave the
        // distribution awaiting the technician's acknowledgement (NULL confirmedAt).
        const confirmOn = (await getSetting('dist_receipt_confirmation', '0')) === '1';

        for (const dl of distributionLots) {
          const lotRows = await all(conn, 'SELECT unitsPerPackage, consumptionUnitType FROM lots WHERE id = ?', [dl.lotId]);
          const lotFactor = resolveUnitFactor(item, lotRows?.[0] || null);
          const unitForThisLot = dl.quantityUsed * lotFactor;
          totalUnitQty += unitForThisLot;
          await run(conn, `
            INSERT INTO cep_depo_distribution_lots (id, cepDistributionId, lotId, lotNumber, packQty, unitQty)
            VALUES (?, ?, ?, ?, ?, ?)
          `, [generateId(), cepDistributionId, dl.lotId, dl.lotNumber, dl.quantityUsed, unitForThisLot]);
        }

        await run(conn, `
          INSERT INTO cep_depo_distributions
            (id, labTechnicianId, labTechnicianUsername, recipientTechnicianId, department, itemId, packQty, unitQty, purchaseId, distributedBy, notes, receivedConfirmedAt, receivedConfirmedBy)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${confirmOn ? 'NULL' : 'NOW()'}, ?)
        `, [cepDistributionId, targetTech.id, targetTech.username, targetTech.id, targetDept, itemId, quantity, totalUnitQty, purchaseId || null, req.user.username, purpose || null, confirmOn ? null : req.user.username]);

        await run(conn, `
          INSERT INTO cep_depo_balances
            (id, department, itemId, packQty, unitQty, status, lastDistributedAt, lastDistributionId)
          VALUES (?, ?, ?, ?, ?, 'ACTIVE', NOW(), ?)
          ON DUPLICATE KEY UPDATE
            packQty = packQty + VALUES(packQty),
            unitQty = unitQty + VALUES(unitQty),
            status = 'ACTIVE',
            lastDistributedAt = VALUES(lastDistributedAt),
            lastDistributionId = VALUES(lastDistributionId)
        `, [generateId(), targetDept, itemId, quantity, totalUnitQty, cepDistributionId]);

        await run(conn, `
          INSERT INTO stock_movements
            (id, movementType, itemId, fromLocation, toLocation, packQty, unitQty,
             performedByUserId, performedByUsername, labTechnicianId, department, requestId, refId, notes)
          VALUES (?, 'DISTRIBUTE_CEP', ?, 'MAIN_DEPOT', 'CEP_DEPO', ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [generateId(), itemId, quantity, totalUnitQty, req.user.id, req.user.username, targetTech.id, targetDept, purchaseId || null, cepDistributionId, purpose || null]);

        if (purchaseId) {
          await run(conn,
            "UPDATE purchases SET status = 'TESLIM_ALINDI', receivedQtyTotal = COALESCE(receivedQtyTotal, 0) + ?, receivedBy = ?, receivedDate = NOW() WHERE id = ?",
            [quantity, targetTech.username, purchaseId]);
        }

        // Mark the department-level distribution row as COMPLETED so the
        // legacy "pending distribution" list doesn't keep showing it.
        await run(conn,
          "UPDATE distributions SET status = 'COMPLETED', completedDate = NOW(), completedBy = ?, purpose = CONCAT(COALESCE(purpose,''), ' [CEP DEPO]') WHERE id = ?",
          [req.user.username, distributionId]);

        cepResult = {
          routedToCepDepo: true,
          cepDistributionId,
          labTechnicianId: targetTech.id,
          labTechnicianUsername: targetTech.username,
          packQty: quantity,
          unitQty: totalUnitQty
        };
      }

      return { distributionId, distributionLots, totalDistributed: quantity, cep: cepResult };
    });

    res.json(result);
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: error.error, message: error.message });
    }
    console.error('Failed to distribute', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Confirm distribution (LAB_MANAGER + PROCUREMENT + ADMIN)
app.post('/api/distribute/:id/confirm', authRequired, canDistribute, stockWriteScope, async (req, res) => {
  try {
    await run(pool, `
      UPDATE distributions SET status = 'COMPLETED', completedDate = NOW(), completedBy = ?
      WHERE id = ?
    `, [req.user.username, req.params.id]);

    const distributions = await all(pool, 'SELECT * FROM distributions WHERE id = ?', [req.params.id]);
    if (!distributions.length) return res.status(404).json({ error: 'NOT_FOUND' });
    res.json({ distribution: distributions[0] });
  } catch (error) {
    console.error('Failed to confirm distribution', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Create purchase request
//   - LAB_TECHNICIAN may request only if their CEP DEPO balance for the item is zero.
//   - ADMIN / SATINAL may file on behalf of a lab tech with { requestedFor, overrideReason }
//     in which case the block is bypassed and a REQUEST_OVERRIDE movement is logged.
app.post('/api/purchases', authRequired, stockWriteScope, async (req, res) => {
  const {
    itemId, itemCode, itemName, department,
    requestedQty, notes, urgency, supplierName,
    requestedFor, overrideReason, isCepDepoRequest, stockJustification
  } = req.body || {};

  if (!itemId || !requestedQty || requestedQty <= 0) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Item ID and quantity are required' });
  }
  if (!isCanonicalDepartment(department)) {
    return res.status(400).json({ error: 'INVALID_DEPARTMENT', message: 'Geçersiz departman.' });
  }

  const role = req.user?.role;
  const requesterUsername = req.user?.username || '';
  const isLabTech = isLabTechnicianRole(role);
  const isPrivileged = role === ROLES.ADMIN || role === ROLES.SATINAL || role === ROLES.SATINAL_LOJISTIK;

  if (!isLabTech && !isPrivileged) {
    return res.status(403).json({ error: 'FORBIDDEN' });
  }

  // Determine the effective lab technician this request is for.
  let effectiveLabTechUsername = null;
  let effectiveLabTechId = null;
  let effectiveRequestDepartment = department || '';
  let usedOverride = false;

  try {
    if (requestedFor && requestedFor !== requesterUsername) {
      // On-behalf flow → must be ADMIN or SATINAL
      if (!canOverrideRequestBlock(role)) {
        return res.status(403).json({ error: 'OVERRIDE_FORBIDDEN', message: 'Sadece ADMIN veya SATINAL başkası adına talep oluşturabilir.' });
      }
      if (!overrideReason || !String(overrideReason).trim()) {
        return res.status(400).json({ error: 'OVERRIDE_REASON_REQUIRED', message: 'Override için gerekçe zorunludur.' });
      }
      const targetRows = await all(pool, 'SELECT id, username, role, department FROM users WHERE username = ?', [String(requestedFor)]);
      const target = targetRows?.[0];
      if (!target) {
        return res.status(404).json({ error: 'TARGET_USER_NOT_FOUND' });
      }
      if (!isLabTechnicianRole(target.role)) {
        return res.status(400).json({ error: 'LAB_TECHNICIAN_REQUIRED', message: 'Hedef kullanıcı LAB_TECHNICIAN değil.' });
      }
      effectiveLabTechUsername = target.username;
      effectiveLabTechId = target.id;
      effectiveRequestDepartment = effectiveRequestDepartment || target.department;
      usedOverride = true;
    } else if (isLabTech) {
      effectiveLabTechUsername = requesterUsername;
      effectiveLabTechId = req.user.id;
      // Block based on the DEPARTMENT'S shared CEP DEPO pool.
      const deptName = effectiveRequestDepartment;
      if (!deptName) {
        return res.status(409).json({ error: 'NO_DEPARTMENT', message: 'Talep oluşturmadan önce bir bölüme atanmalısınız.' });
      }
      effectiveRequestDepartment = deptName;
      const poolDept = await resolveCepPoolDept(pool, itemId, deptName);
      const balRows = await all(pool,
        'SELECT packQty, unitQty FROM cep_depo_balances WHERE department = ? AND itemId = ?',
        [poolDept, itemId]);
      const bal = balRows?.[0];
      if (bal) {
        const itemRows = await all(pool, 'SELECT consumptionUnit, minReactionThreshold FROM item_definitions WHERE id = ?', [itemId]);
        const itemDef = itemRows?.[0] || {};
        // Reaction sub-units are written as "reax", "reaksyon" or "reaksiyon" (excludes "reaktif").
        const isReaction = /reax|reaks|reaction/.test(String(itemDef.consumptionUnit || '').toLowerCase());
        if (isReaction) {
          // Reaction items: may request only when remaining reactions are below the item's threshold.
          const threshold = Number(itemDef.minReactionThreshold) > 0 ? Number(itemDef.minReactionThreshold) : 3;
          const remainingReactions = Number(bal.unitQty) || 0;
          if (remainingReactions >= threshold) {
            return res.status(409).json({
              error: 'CEP_DEPO_HAS_STOCK',
              message: `Bölüm CEP DEPO stoğu yeterli (kalan ${remainingReactions} reaksiyon, eşik ${threshold}). Stok eşiğin altına inince yeni talep oluşturabilirsiniz.`,
              remainingReactions,
              threshold
            });
          }
        } else if (Number(bal.packQty) > 0 || Number(bal.unitQty) > 0) {
          // Non-reaction items: any remaining stock blocks a new request.
          return res.status(409).json({
            error: 'CEP_DEPO_HAS_STOCK',
            message: 'Bu ürün için bölüm CEP DEPO stoğu mevcut. Yeni talep oluşturmadan önce mevcut stoğu tüketmeli veya iade etmelisiniz.',
            remainingPackQty: Number(bal.packQty),
            remainingUnitQty: Number(bal.unitQty)
          });
        }
      }
    }

    const cepFlag = (effectiveLabTechUsername || isLabTech || isCepDepoRequest) ? 1 : 0;

    // Satın alma talebi (CEP DEPO dışı): bölümün güncel stoğu ideal stoğun altında değilse
    // zorunlu gerekçe istenir. Stok/ideal değerleri talep anında kayda işlenir.
    let justification = null;
    let stockAtRequest = null;
    let idealAtRequest = null;
    if (!cepFlag) {
      const poolFilter = buildLotPoolFilter(resolveDepoGroup(effectiveRequestDepartment), 'l');
      const [stockRow] = await all(pool, `
        SELECT COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 AND (l.expiryDate IS NULL OR l.expiryDate >= CURDATE()) THEN l.currentQuantity ELSE 0 END), 0) AS available
        FROM lots l WHERE l.itemId = ? ${poolFilter.clause}
      `, [itemId, ...poolFilter.params]);
      const [defRow] = await all(pool, 'SELECT ideal_stock, minStock FROM item_definitions WHERE id = ?', [itemId]);
      const check = evaluateStockJustification({ available: stockRow?.available, idealStock: defRow?.ideal_stock, minStock: defRow?.minStock });
      stockAtRequest = check.stock;
      idealAtRequest = check.target;
      if (check.required) {
        justification = String(stockJustification || '').trim();
        if (!justification) {
          return res.status(409).json({
            error: 'JUSTIFICATION_REQUIRED',
            message: `Güncel stok (${check.stock}) ideal stoğun (${check.target}) altında değil. Talep için gerekçe yazmalısınız.`,
            currentStock: check.stock,
            idealStock: check.target
          });
        }
      }
    }

    const purchaseId = generateId();
    const requestNumber = 'REQ-' + Date.now().toString().slice(-6);

    await withTransaction(async (conn) => {
      await run(conn, `
        INSERT INTO purchases (
          id, requestNumber, itemId, itemCode, itemName, department,
          requestedQty, requestedBy, requestedFor, overrideReason, isCepDepoRequest,
          stockJustification, stockAtRequest, idealAtRequest,
          requestedAt, requestDate,
          status, supplierName, orderedQty, notes, urgency
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), CURDATE(), 'TALEP_EDILDI', ?, ?, ?, ?)
      `, [
        purchaseId, requestNumber, itemId, itemCode || '', itemName || '', effectiveRequestDepartment,
        requestedQty, requesterUsername,
        effectiveLabTechUsername || null,
        usedOverride ? String(overrideReason).trim() : null,
        cepFlag,
        justification, stockAtRequest, idealAtRequest,
        supplierName || '', requestedQty, notes || '', urgency || 'normal'
      ]);

      if (usedOverride) {
        await run(conn, `
          INSERT INTO stock_movements (
            id, movementType, itemId, fromLocation, toLocation,
            packQty, unitQty, performedByUserId, performedByUsername,
            labTechnicianId, requestId, notes
          ) VALUES (?, 'REQUEST_OVERRIDE', ?, 'NONE', 'NONE', 0, 0, ?, ?, ?, ?, ?)
        `, [generateId(), itemId, req.user.id, requesterUsername, effectiveLabTechId, purchaseId, String(overrideReason).trim()]);
      }
    });

    const purchases = await all(pool, 'SELECT * FROM purchases WHERE id = ?', [purchaseId]);
    res.json({ purchase: purchases[0] });
  } catch (error) {
    console.error('Failed to create purchase request', error);
    res.status(500).json({ error: 'SERVER_ERROR', message: error?.message || 'Purchase creation failed' });
  }
});

// Get all purchases. Optional filters:
//   ?for=me          Only rows where the caller is requester or `requestedFor` target.
//   LAB_TECHNICIAN callers see all requests belonging to their department(s).
//   ?status=CSV      One or more statuses (e.g. "ONAYLANDI" or "TALEP_EDILDI,ONAYLANDI").
//   ?scope=cep       Only CEP DEPO requests (isCepDepoRequest=1 OR requestedFor IS NOT NULL).
app.get('/api/purchases', authRequired, async (req, res) => {
  try {
    const role = req.user.role;
    const wantsMine = req.query.for === 'me';
    const scopeCep = req.query.scope === 'cep';
    const statusCsv = typeof req.query.status === 'string' ? req.query.status : '';
    const statuses = statusCsv.split(',').map((s) => s.trim()).filter(Boolean);

    const where = [];
    const params = [];
    if (isLabTechnicianRole(role)) {
      const departments = await getUserDepartments(req.user.id, role);
      const departmentFilter = buildDepartmentPurchaseFilter(departments, 'p');
      where.push(departmentFilter.clause);
      params.push(...departmentFilter.params);
    } else if (wantsMine) {
      where.push('(p.requestedBy = ? OR p.requestedFor = ?)');
      params.push(req.user.username, req.user.username);
    } else if (!CROSS_DEPARTMENT_ROLES.includes(role)) {
      // CEP DEPO requests belong to a department; other roles only see their own memberships'.
      const departments = await getUserDepartments(req.user.id, role);
      const departmentFilter = buildDepartmentPurchaseFilter(departments, 'p');
      where.push(`(NOT (p.isCepDepoRequest = 1 OR p.requestedFor IS NOT NULL) OR ${departmentFilter.clause})`);
      params.push(...departmentFilter.params);
    }
    if (scopeCep) {
      where.push('(p.isCepDepoRequest = 1 OR p.requestedFor IS NOT NULL)');
    }
    if (statuses.length) {
      where.push(`p.status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const [purchases, receipts] = await Promise.all([
      all(pool, `SELECT p.* FROM purchases p ${whereSql} ORDER BY p.requestedAt DESC`, params),
      all(pool, 'SELECT * FROM receipts ORDER BY receivedAt DESC')
    ]);

    const receiptsByPurchase = receipts.reduce((acc, receipt) => {
      if (!acc[receipt.purchaseId]) acc[receipt.purchaseId] = [];
      acc[receipt.purchaseId].push(receipt);
      return acc;
    }, {});

    const purchasesWithReceipts = purchases.map((purchase) => ({
      ...purchase,
      receipts: receiptsByPurchase[purchase.id] || []
    }));

    res.json({ purchases: purchasesWithReceipts });
  } catch (error) {
    console.error('Failed to get purchases', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Lab technicians may correct the quantity of their own pending CEP DEPO request.
app.patch('/api/purchases/:id/requested-quantity', authRequired, requireRole([ROLES.LAB_TECHNICIAN]), stockWriteScope, async (req, res) => {
  const requestedQty = Number(req.body?.requestedQty);
  if (!Number.isInteger(requestedQty) || requestedQty <= 0) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Talep miktarı pozitif bir tam sayı olmalıdır.' });
  }

  try {
    const purchase = await withTransaction(async (conn) => {
      const purchases = await all(conn, 'SELECT * FROM purchases WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!purchases.length) throw { status: 404, error: 'NOT_FOUND' };

      assertOwnPendingCepRequest(purchases[0], req.user);
      await run(conn, 'UPDATE purchases SET requestedQty = ?, orderedQty = ? WHERE id = ?', [requestedQty, requestedQty, req.params.id]);
      return (await all(conn, 'SELECT * FROM purchases WHERE id = ?', [req.params.id]))[0];
    });

    res.json({ purchase });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: error.error, message: error.message });
    }
    console.error('Failed to update CEP DEPO request quantity', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Cancellation keeps an audit-visible history row but removes the request from pending queues.
app.post('/api/purchases/:id/cancel', authRequired, requireRole([ROLES.LAB_TECHNICIAN]), stockWriteScope, async (req, res) => {
  try {
    const purchase = await withTransaction(async (conn) => {
      const purchases = await all(conn, 'SELECT * FROM purchases WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!purchases.length) throw { status: 404, error: 'NOT_FOUND' };

      assertOwnPendingCepRequest(purchases[0], req.user);
      await run(conn, "UPDATE purchases SET status = 'IPTAL' WHERE id = ?", [req.params.id]);
      return (await all(conn, 'SELECT * FROM purchases WHERE id = ?', [req.params.id]))[0];
    });

    res.json({ purchase });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: error.error, message: error.message });
    }
    console.error('Failed to cancel CEP DEPO request', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Distributors (ADMIN / SATINAL / SATINAL_LOJISTIK) can cancel any CEP DEPO request that has
// not been handed out yet (wrong or not accepted). The row stays as IPTAL history with who/why.
app.post('/api/purchases/:id/cancel-cep-request', authRequired, canDistribute, stockWriteScope, async (req, res) => {
  const reason = String(req.body?.reason || '').trim() || 'Dağıtım yetkilisi tarafından iptal edildi';
  try {
    const purchase = await withTransaction(async (conn) => {
      const rows = await all(conn, 'SELECT * FROM purchases WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!rows.length) throw { status: 404, error: 'NOT_FOUND' };
      const row = rows[0];
      const isCep = Number(row.isCepDepoRequest) === 1 || Boolean(row.requestedFor);
      if (!isCep) throw { status: 400, error: 'NOT_CEP_REQUEST', message: 'Bu kayıt bir CEP DEPO talebi değildir.' };
      if (!['TALEP_EDILDI', 'ONAYLANDI'].includes(row.status) || Number(row.receivedQtyTotal || 0) > 0) {
        throw { status: 409, error: 'INVALID_STATUS', message: 'Yalnızca henüz dağıtılmamış talepler iptal edilebilir.' };
      }
      await run(conn, `UPDATE purchases SET status = 'IPTAL', rejectedBy = ?, rejectedAt = NOW(), rejectedDate = CURDATE(),
        rejectionReason = ? WHERE id = ?`, [req.user.username, reason, req.params.id]);
      return (await all(conn, 'SELECT * FROM purchases WHERE id = ?', [req.params.id]))[0];
    });
    res.json({ purchase });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.error, message: error.message });
    console.error('Failed to cancel CEP DEPO request (distributor)', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Cancel an ordered (SIPARIS_VERILDI) request that will never arrive. Same roles as
// "Teslim Al". Only untouched orders (nothing received yet) can be cancelled; the row is
// kept as IPTAL history and leaves the pending/beklemede queues. No stock is touched.
app.post('/api/purchases/:id/cancel-order', authRequired, canReceiveGoods, stockWriteScope, async (req, res) => {
  try {
    const purchase = await withTransaction(async (conn) => {
      const rows = await all(conn, 'SELECT * FROM purchases WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!rows.length) throw { status: 404, error: 'NOT_FOUND' };
      const row = rows[0];
      if (row.status !== 'SIPARIS_VERILDI' || Number(row.receivedQtyTotal || 0) > 0) {
        throw { status: 409, error: 'INVALID_STATUS', message: 'Yalnızca henüz teslim alınmamış sipariş edilmiş talepler iptal edilebilir.' };
      }
      await run(conn, `UPDATE purchases SET status = 'IPTAL', rejectedBy = ?, rejectedAt = NOW(), rejectedDate = CURDATE(),
        rejectionReason = 'Sipariş iptal edildi (teslim alınamadı)' WHERE id = ?`, [req.user.username, req.params.id]);
      return (await all(conn, 'SELECT * FROM purchases WHERE id = ?', [req.params.id]))[0];
    });
    res.json({ purchase });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.error, message: error.message });
    console.error('Failed to cancel ordered purchase', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Approve purchase request (LAB_MANAGER + ADMIN + SATINAL_YONETICI)
// When supplierName + orderedQty are provided, jumps directly to SIPARIS_VERILDI
app.post('/api/purchases/:id/approve', authRequired, canApprove, stockWriteScope, async (req, res) => {
  const { approvalNote, autoOrder, supplierName, poNumber, orderedQty, unitPrice } = req.body || {};
  
  try {
    let updateResult;
    if (autoOrder) {
      // Approve + auto-order in one step → SIPARIS_VERILDI (no supplier info required here)
      updateResult = await run(pool, `
        UPDATE purchases SET 
          status = 'SIPARIS_VERILDI',
          approvedBy = ?,
          approvedAt = NOW(),
          approvedDate = CURDATE(),
          approvalNote = ?,
          orderedBy = ?,
          orderedAt = NOW(),
          orderedDate = CURDATE()
        WHERE id = ? AND status = 'TALEP_EDILDI'
      `, [req.user.username, approvalNote || '', req.user.username, req.params.id]);
    } else if (supplierName && orderedQty && Number(orderedQty) > 0) {
      // Legacy: approve + order with full supplier info (backward compat)
      updateResult = await run(pool, `
        UPDATE purchases SET 
          status = 'SIPARIS_VERILDI',
          approvedBy = ?,
          approvedAt = NOW(),
          approvedDate = CURDATE(),
          approvalNote = ?,
          orderedBy = ?,
          orderedAt = NOW(),
          orderedDate = CURDATE(),
          supplierName = ?,
          poNumber = ?,
          orderedQty = ?,
          unitPrice = ?
        WHERE id = ? AND status = 'TALEP_EDILDI'
      `, [req.user.username, approvalNote || '', req.user.username, supplierName, poNumber || '', Number(orderedQty), unitPrice ? Number(unitPrice) : null, req.params.id]);
    } else {
      // Standard approval only → ONAYLANDI (backward compat for CEP DEPO etc.)
      updateResult = await run(pool, `
        UPDATE purchases SET 
          status = 'ONAYLANDI',
          approvedBy = ?,
          approvedAt = NOW(),
          approvedDate = CURDATE(),
          approvalNote = ?
        WHERE id = ? AND status = 'TALEP_EDILDI'
      `, [req.user.username, approvalNote || '', req.params.id]);
    }

    if (!updateResult.affectedRows) {
      const purchases = await all(pool, 'SELECT status FROM purchases WHERE id = ?', [req.params.id]);
      if (!purchases.length) return res.status(404).json({ error: 'NOT_FOUND' });
      return res.status(409).json({
        error: 'INVALID_STATUS',
        message: 'Yalnızca onay bekleyen talepler onaylanabilir.'
      });
    }

    const purchases = await all(pool, 'SELECT * FROM purchases WHERE id = ?', [req.params.id]);
    res.json({ purchase: purchases[0] });
  } catch (error) {
    console.error('Failed to approve purchase', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Attach the reference returned by EBYS and approve every buying request in
// the website batch as one atomic operation. EBYS approval is also the order
// transition in the current workflow, so all lines go directly to SIPARIS_VERILDI.
app.post('/api/purchases/ebys-batches/:batchId/approve', authRequired, canApproveEbysBatch, stockWriteScope, async (req, res) => {
  const batchId = String(req.params.batchId || '').trim();
  const ebysReference = String(req.body?.ebysReference || '').trim();
  const supplierName = String(req.body?.supplierName || '').trim();
  const poNumber = String(req.body?.poNumber || '').trim();
  const estimatedDelivery = req.body?.estimatedDelivery || null;

  if (!batchId || !ebysReference) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'EBYS referans kodu zorunludur.' });
  }

  try {
    const result = await withTransaction(async (conn) => {
      const rows = await all(conn, `
        SELECT id, status
        FROM purchases
        WHERE ebysBatchId = ?
          AND (isCepDepoRequest = 0 OR isCepDepoRequest IS NULL)
        FOR UPDATE
      `, [batchId]);
      assertApprovableEbysBatch(rows);
      await run(conn, 'INSERT IGNORE INTO ebys_batches (id, createdBy) VALUES (?, ?)', [batchId, req.user.username]);
      const batchUpdate = await run(conn, `
        UPDATE ebys_batches
        SET ebysReference = ?, approvedBy = ?, approvedAt = NOW()
        WHERE id = ? AND (ebysReference IS NULL OR ebysReference = ?)
      `, [ebysReference, req.user.username, batchId, ebysReference]);
      if (!batchUpdate.affectedRows) {
        throw { status: 409, error: 'BATCH_ALREADY_APPROVED', message: 'Bu paket farklı bir EBYS referansıyla daha önce onaylandı.' };
      }

      await run(conn, `
        UPDATE purchases SET
          ebysReference = ?,
          status = 'SIPARIS_VERILDI',
          approvedBy = ?, approvedAt = NOW(), approvedDate = CURDATE(),
          orderedBy = ?, orderedAt = NOW(), orderedDate = CURDATE(),
          supplierName = CASE WHEN ? = '' THEN supplierName ELSE ? END,
          poNumber = CASE WHEN ? = '' THEN poNumber ELSE ? END,
          estimatedDelivery = COALESCE(?, estimatedDelivery),
          orderedQty = COALESCE(orderedQty, requestedQty)
        WHERE ebysBatchId = ?
          AND status = 'TALEP_EDILDI'
          AND (isCepDepoRequest = 0 OR isCepDepoRequest IS NULL)
      `, [
        ebysReference,
        req.user.username,
        req.user.username,
        supplierName, supplierName,
        poNumber, poNumber,
        estimatedDelivery,
        batchId
      ]);

      const changed = await all(conn, 'SELECT ROW_COUNT() AS affected');
      const affected = Number(changed[0]?.affected || 0);
      if (affected !== rows.length) throw { status: 409, error: 'BATCH_CHANGED', message: 'Paket işlem sırasında değişti; yeniden deneyin.' };
      return { batchId, ebysReference, affected };
    });
    res.json({ success: true, ...result });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.error, message: error.message });
    if (String(error?.code) === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'DUPLICATE_EBYS_REFERENCE', message: 'Bu EBYS referans kodu başka bir pakette kullanılıyor.' });
    }
    console.error('Failed to approve EBYS batch', error);
    res.status(500).json({ error: 'SERVER_ERROR', message: error.message });
  }
});

// Reject purchase request (LAB_MANAGER + ADMIN)
app.post('/api/purchases/:id/reject', authRequired, canReject, stockWriteScope, async (req, res) => {
  const { rejectionReason } = req.body || {};
  
  if (!rejectionReason) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Rejection reason is required' });
  }
  
  try {
    const updateResult = await run(pool, `
      UPDATE purchases SET 
        status = 'REDDEDILDI',
        rejectedBy = ?,
        rejectedDate = NOW(),
        rejectionReason = ?
      WHERE id = ? AND status = 'TALEP_EDILDI'
    `, [req.user.username, rejectionReason, req.params.id]);

    if (!updateResult.affectedRows) {
      const purchases = await all(pool, 'SELECT status FROM purchases WHERE id = ?', [req.params.id]);
      if (!purchases.length) return res.status(404).json({ error: 'NOT_FOUND' });
      return res.status(409).json({
        error: 'INVALID_STATUS',
        message: 'Yalnızca onay bekleyen talepler reddedilebilir.'
      });
    }

    const purchases = await all(pool, 'SELECT * FROM purchases WHERE id = ?', [req.params.id]);
    res.json({ purchase: purchases[0] });
  } catch (error) {
    console.error('Failed to reject purchase', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Mark purchase as ordered (PROCUREMENT + ADMIN)
app.post('/api/purchases/:id/order', authRequired, canOrder, stockWriteScope, async (req, res) => {
  const { supplierName, poNumber, orderedQty } = req.body || {};
  
  if (!supplierName || !orderedQty || orderedQty <= 0) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Supplier name and ordered quantity are required' });
  }
  
  try {
    const updateResult = await run(pool, `
      UPDATE purchases SET 
        status = 'SIPARIS_VERILDI',
        orderedBy = ?,
        orderedAt = NOW(),
        supplierName = ?,
        poNumber = ?,
        orderedQty = ?
      WHERE id = ? AND status = 'ONAYLANDI'
    `, [req.user.username, supplierName, poNumber || '', orderedQty, req.params.id]);
    
    const purchases = await all(pool, 'SELECT * FROM purchases WHERE id = ?', [req.params.id]);
    if (!purchases.length) return res.status(404).json({ error: 'NOT_FOUND' });
    if (!updateResult.affectedRows) return res.status(409).json({ error: 'INVALID_STATUS', message: 'Yalnızca onaylanmış talepler siparişe dönüştürülebilir.' });
    res.json({ purchase: purchases[0] });
  } catch (error) {
    console.error('Failed to mark as ordered', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Delete a purchase request (ADMIN only; only allowed in TALEP_EDILDI or REDDEDILDI status)
app.delete('/api/purchases/:id', authRequired, adminRequired, async (req, res) => {
  try {
    const purchases = await all(pool, 'SELECT * FROM purchases WHERE id = ?', [req.params.id]);
    if (!purchases.length) return res.status(404).json({ error: 'NOT_FOUND' });

    const purchase = purchases[0];
    const deletableStatuses = ['TALEP_EDILDI', 'REDDEDILDI'];
    if (!deletableStatuses.includes(purchase.status)) {
      return res.status(400).json({
        error: 'INVALID_STATUS',
        message: `Yalnızca ${deletableStatuses.join(' veya ')} durumundaki talepler silinebilir`
      });
    }

    await withTransaction(async (conn) => {
      await run(conn, 'DELETE FROM receipts WHERE purchaseId = ?', [req.params.id]);
      await run(conn, 'DELETE FROM purchases WHERE id = ?', [req.params.id]);
    });

    res.json({ status: 'DELETED' });
  } catch (error) {
    console.error('Failed to delete purchase', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Get all distributions
app.get('/api/distributions', authRequired, async (_req, res) => {
  try {
    const distributions = await all(pool, `
      SELECT d.*,
        (SELECT GROUP_CONCAT(CONCAT(dl.lotNumber, ' (', dl.quantityUsed, ')') SEPARATOR ', ')
           FROM distribution_lots dl WHERE dl.distributionId = d.id) AS lotDetails
      FROM distributions d
      ORDER BY d.distributedDate DESC
    `);
    res.json({ distributions });
  } catch (error) {
    console.error('Failed to get distributions', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Get all waste records
app.get('/api/waste-records', authRequired, async (_req, res) => {
  try {
    const wasteRecords = await all(pool, 'SELECT * FROM waste_records ORDER BY disposedDate DESC');
    res.json({ wasteRecords });
  } catch (error) {
    console.error('Failed to get waste records', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Get distributions with lot details
app.get('/api/distributions-detailed', authRequired, async (_req, res) => {
  try {
    const distributions = await all(pool, `
      SELECT d.*, 
        GROUP_CONCAT(CONCAT(dl.lotNumber, ':', dl.quantityUsed) SEPARATOR ', ') AS lotDetails
      FROM distributions d
      LEFT JOIN distribution_lots dl ON d.id = dl.distributionId
      GROUP BY d.id
      ORDER BY d.distributedDate DESC
    `);
    res.json({ distributions });
  } catch (error) {
    console.error('Failed to get distributions', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// ============================================================
// WASTE - Lot-traceable
// ============================================================

// Record waste (LAB_MANAGER + PROCUREMENT + ADMIN)
app.post('/api/waste-with-lot', authRequired, canDistribute, stockWriteScope, async (req, res) => {
  const { itemId, lotId, quantity, wasteType, reason, disposalMethod, notes } = req.body || {};
  
  if (!itemId || !quantity || quantity <= 0 || !wasteType) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Item ID, quantity, and waste type are required' });
  }

  try {
    const result = await withTransaction(async (conn) => {
      // Get item info
      const items = await all(conn, 'SELECT * FROM item_definitions WHERE id = ?', [itemId]);
      if (!items.length) {
        throw { status: 404, error: 'ITEM_NOT_FOUND' };
      }
      const item = items[0];

      let lotNumber = null;
      let actualLotId = lotId;

      if (lotId) {
        // Specific lot waste
        const lots = await all(conn, 'SELECT * FROM lots WHERE id = ? FOR UPDATE', [lotId]);
        if (!lots.length) {
          throw { status: 404, error: 'LOT_NOT_FOUND' };
        }
        const lot = lots[0];
        req.assertStockLot(lot);
        if (lot.currentQuantity < quantity) {
          throw { status: 400, error: 'INSUFFICIENT_STOCK', message: `LOT ${lot.lotNumber} has only ${lot.currentQuantity}` };
        }
        
        lotNumber = lot.lotNumber;
        await run(conn, 'UPDATE lots SET currentQuantity = currentQuantity - ?, status = CASE WHEN currentQuantity - ? <= 0 THEN "DEPLETED" ELSE status END, updatedBy = ? WHERE id = ?', [quantity, quantity, req.user.username, lotId]);
      } else {
        // Use FEFO to select lots for waste (e.g., expired items first)
        const expiredLots = await all(conn, `
          SELECT * FROM lots 
          WHERE itemId = ? AND department IN (${poolMembers(req.stockDepartment).map(() => '?').join(',')}) AND status = 'ACTIVE' AND currentQuantity > 0
          ORDER BY 
            CASE WHEN expiryDate IS NOT NULL AND expiryDate < CURDATE() THEN 0 ELSE 1 END,
            expiryDate ASC
          FOR UPDATE
        `, [itemId, ...poolMembers(req.stockDepartment)]);

        if (!expiredLots.length) {
          throw { status: 400, error: 'NO_STOCK_AVAILABLE' };
        }

        let remainingQty = quantity;
        const totalAvailable = expiredLots.reduce((sum, l) => sum + l.currentQuantity, 0);
        if (totalAvailable < quantity) {
          throw { status: 400, error: 'INSUFFICIENT_STOCK' };
        }

        for (const lot of expiredLots) {
          if (remainingQty <= 0) break;
          const deductQty = Math.min(lot.currentQuantity, remainingQty);
          await run(conn, 'UPDATE lots SET currentQuantity = currentQuantity - ?, status = CASE WHEN currentQuantity - ? <= 0 THEN "DEPLETED" ELSE status END, updatedBy = ? WHERE id = ?', [deductQty, deductQty, req.user.username, lot.id]);
          remainingQty -= deductQty;
          if (!actualLotId) actualLotId = lot.id;
          if (!lotNumber) lotNumber = lot.lotNumber;
        }
      }

      // Create waste record
      const wasteId = generateId();
      await run(conn, `
        INSERT INTO waste_records (id, itemId, lotId, lotNumber, itemCode, itemName, quantity, wasteType, reason, disposalMethod, disposedBy, disposedDate)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
      `, [wasteId, itemId, actualLotId, lotNumber, item.code, item.name, quantity, wasteType, reason || '', disposalMethod || '', req.user.username]);

      return { wasteId, lotNumber, quantity };
    });

    res.json(result);
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: error.error, message: error.message });
    }
    console.error('Failed to record waste', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// ============================================================
// ATTACHMENTS
// ============================================================

app.get('/api/attachments/:entityType/:entityId', authRequired, async (req, res) => {
  try {
    const { entityType, entityId } = req.params;
    
    // For lots, get from lots table directly
    if (entityType === 'lot') {
      const lots = await all(pool, 'SELECT attachmentUrl, attachmentName FROM lots WHERE id = ?', [entityId]);
      if (lots.length && lots[0].attachmentUrl) {
        return res.json({ attachments: [{ fileName: lots[0].attachmentName, fileData: lots[0].attachmentUrl }] });
      }
    }
    
    // For receipts
    if (entityType === 'receipt') {
      const receipts = await all(pool, 'SELECT attachmentUrl, attachmentName FROM receipts WHERE receiptId = ?', [entityId]);
      if (receipts.length && receipts[0].attachmentUrl) {
        return res.json({ attachments: [{ fileName: receipts[0].attachmentName, fileData: receipts[0].attachmentUrl }] });
      }
    }
    
    // General attachments table
    const attachments = await all(pool, 'SELECT * FROM attachments WHERE entityType = ? AND entityId = ?', [entityType, entityId]);
    res.json({ attachments });
  } catch (error) {
    console.error('Failed to get attachments', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// ============================================================
// EXCEL IMPORT - Items with optional initial stock
// ============================================================

app.post('/api/import-items', authRequired, canManageItems, stockWriteScope, async (req, res) => {
  const { items } = req.body || {};

  if (!items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Items array is required' });
  }

  const invalidDepartmentRows = items.flatMap((item, index) =>
    normalizeImportDepartment(item?.department) === null
      ? [`Satır ${index + 1}: ${String(item.department)}`] : []);
  if (invalidDepartmentRows.length) {
    return res.status(400).json({
      error: 'INVALID_DEPARTMENT',
      message: `Yalnızca SİTOGENETİK, Moleküler Genetik, Moleküler Mikro ve Numune Kabul kullanılabilir.\n${invalidDepartmentRows.join('\n')}`
    });
  }

  const normalizeString = (value) => (value === undefined || value === null ? '' : String(value).trim());
  const parseDecimal = (value) => {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const normalized = String(value).trim().replace(',', '.');
    const num = Number(normalized);
    return Number.isFinite(num) ? num : null;
  };
  const parseInteger = (value) => {
    const decimal = parseDecimal(value);
    return decimal === null ? null : Math.round(decimal);
  };
  const parseDate = (value) => {
    if (!value) return null;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return null;
      const date = new Date(trimmed);
      if (Number.isNaN(date.getTime())) return null;
      return date.toISOString().slice(0, 10);
    }
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return value.toISOString().slice(0, 10);
    }
    return null;
  };

  try {
    const result = await withTransaction(async (conn) => {
      let created = 0;
      let updated = 0;
      let lotsCreated = 0;
      let lotsUpdated = 0;
      let departmentsCreated = 0;
      const errors = [];

      // Normalize rows and group by code
      const itemsByCode = Object.create(null);
      items.forEach((raw, idx) => {
        const code = normalizeString(raw.code);
        const name = normalizeString(raw.name);
        const lotNumber = normalizeString(raw.lotNumber || raw.lotNo);

        if (!code || !name) {
          errors.push(`Row ${idx + 1}: missing code or name`);
          return;
        }
        if (!lotNumber) {
          errors.push(`Row ${idx + 1}: missing lot number for item ${code}`);
          return;
        }

        // CEP DEPO unit fields
        const rawPkgUnit = normalizeString(raw.packageUnit);
        const rawConUnit = normalizeString(raw.consumptionUnit);
        const rawUpp = parseDecimal(raw.unitsPerPackage);
        const rawCutRaw = normalizeString(raw.consumptionUnitType).toUpperCase();
        const rawCut = ['PACK', 'UNIT', 'TEST'].includes(rawCutRaw) ? rawCutRaw : (rawConUnit ? 'UNIT' : 'PACK');

        const normalizedRow = {
          code,
          name,
          category: normalizeString(raw.category),
          department: normalizeImportDepartment(raw.department),
          unit: normalizeString(raw.unit) || 'adet',
          minStock: parseInteger(raw.minStock) ?? 0,
          ideal_stock: parseDecimal(raw.ideal_stock),
          max_stock: parseDecimal(raw.max_stock),
          supplier: normalizeString(raw.supplier),
          catalogNo: normalizeString(raw.catalogNo),
          brand: normalizeString(raw.brand),
          storageLocation: normalizeString(raw.storageLocation),
          lotLocation: normalizeString(raw.lotLocation),
          lotStorageLocation: normalizeString(raw.lotStorageLocation || raw.storageLocation),
          storageTemp: normalizeString(raw.storageTemp),
          chemicalType: normalizeString(raw.chemicalType),
          notes: normalizeString(raw.notes),
          lotNumber,
          initialStock: parseDecimal(raw.initialStock) ?? 1,
          expiryDate: parseDate(raw.expiryDate),
          receivedDate: parseDate(raw.receivedDate) || new Date().toISOString().slice(0, 10),
          packageUnit: rawPkgUnit || null,
          consumptionUnit: rawConUnit || null,
          unitsPerPackage: rawUpp && rawUpp > 0 ? rawUpp : null,
          consumptionUnitType: rawCut
        };

        if (process.env.DEBUG_IMPORTS === '1') console.debug('[ImportItems] row=%d expiryParsed=%s', idx + 1, normalizedRow.expiryDate);

        if (!itemsByCode[code]) {
          itemsByCode[code] = [];
        }
        itemsByCode[code].push(normalizedRow);
      });

      for (const [code, itemRows] of Object.entries(itemsByCode)) {
        const masterItem = itemRows[0];

        const existing = await all(conn, 'SELECT * FROM item_definitions WHERE code = ? FOR UPDATE', [code]);
        // A count form does not contain every master-data field. Preserve
        // fields absent from the upload when updating an existing material.
        if (existing.length) {
          const previous = existing[0];
          for (const field of ['category', 'supplier', 'catalogNo', 'storageTemp', 'chemicalType', 'notes']) {
            if (!masterItem[field]) masterItem[field] = previous[field];
          }
        }

        let itemId;
        if (existing.length) {
          itemId = existing[0].id;
          await run(conn, `
            UPDATE item_definitions SET 
              name = ?, category = ?, department = ?, unit = ?, minStock = ?, 
              ideal_stock = ?, max_stock = ?, supplier = ?, catalogNo = ?, brand = ?, storageLocation = ?, 
              storageTemp = ?, chemicalType = ?, status = 'ACTIVE', notes = ?,
              packageUnit = COALESCE(?, packageUnit),
              consumptionUnit = COALESCE(?, consumptionUnit),
              unitsPerPackage = COALESCE(?, unitsPerPackage),
              consumptionUnitType = COALESCE(?, consumptionUnitType),
              updatedBy = ?
            WHERE id = ?
          `, [
            masterItem.name,
            masterItem.category || '',
            masterItem.department || '',
            masterItem.unit || '',
            masterItem.minStock || 0,
            masterItem.ideal_stock,
            masterItem.max_stock,
            masterItem.supplier || '',
            masterItem.catalogNo || '',
            masterItem.brand || '',
            masterItem.storageLocation || '',
            masterItem.storageTemp || '',
            masterItem.chemicalType || '',
            masterItem.notes || '',
            masterItem.packageUnit,
            masterItem.consumptionUnit,
            masterItem.unitsPerPackage,
            masterItem.consumptionUnitType,
            req.user.username,
            itemId
          ]);
          // Recalculate CEP DEPO balance unitQty if unitsPerPackage is now set
          if (masterItem.unitsPerPackage && Number(masterItem.unitsPerPackage) > 0) {
            const balResult = await run(conn,
              `UPDATE cep_depo_balances SET unitQty = packQty * ?, consumptionUnitType = ? WHERE itemId = ? AND department = ? AND status != 'ZERO'`,
              [Number(masterItem.unitsPerPackage), masterItem.consumptionUnitType || 'PACK', itemId, masterItem.department]
            );
            if (process.env.DEBUG_IMPORTS === '1') console.debug(`[ImportItems] CEP rows updated=${balResult?.affectedRows ?? 0}`);
          }

          if (process.env.DEBUG_IMPORTS === '1') console.debug('[ImportItems] item updated');
          updated++;
        } else {
          itemId = generateId();
          await run(conn, `
            INSERT INTO item_definitions (id, code, name, category, department, unit, minStock, ideal_stock, max_stock, supplier, catalogNo, brand, storageLocation, storageTemp, chemicalType, status, notes, packageUnit, consumptionUnit, unitsPerPackage, consumptionUnitType, createdBy)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?)
          `, [
            itemId,
            code,
            masterItem.name,
            masterItem.category || '',
            masterItem.department || '',
            masterItem.unit || '',
            masterItem.minStock || 0,
            masterItem.ideal_stock,
            masterItem.max_stock,
            masterItem.supplier || '',
            masterItem.catalogNo || '',
            masterItem.brand || '',
            masterItem.storageLocation || '',
            masterItem.storageTemp || '',
            masterItem.chemicalType || '',
            masterItem.notes || '',
            masterItem.packageUnit,
            masterItem.consumptionUnit,
            masterItem.unitsPerPackage,
            masterItem.consumptionUnitType || 'PACK',
            req.user.username
          ]);
          created++;
        }

        for (const department of new Set(itemRows.map((row) => row.department).filter(Boolean))) {
          const known = await all(conn, 'SELECT id FROM departments WHERE name = ?', [department]);
          if (!known.length) {
            await run(conn, 'INSERT INTO departments (id, name, active) VALUES (?, ?, 1)', [generateId(), department]);
            departmentsCreated++;
          }
          await run(conn,
            'INSERT IGNORE INTO item_departments (itemDefinitionId, department) VALUES (?, ?)',
            [itemId, department]
          );
        }

        for (const item of itemRows) {
          const lotNumber = item.lotNumber;
          if (!lotNumber) {
            errors.push(`Item ${code} row skipped: missing Lot No`);
            continue;
          }

          const qty = Math.max(item.initialStock || 0, 0);
          const status = qty > 0 ? 'ACTIVE' : 'DEPLETED';
          const existingLot = await all(conn, `
            SELECT * FROM lots
            WHERE itemId = ? AND lotNumber = ?
              AND (department = ? OR department IS NULL OR department = '')
            ORDER BY CASE WHEN department = ? THEN 0 ELSE 1 END
            LIMIT 1
            FOR UPDATE
          `, [itemId, lotNumber, item.department, item.department]);

          if (existingLot.length) {
            const repairsUntaggedLot = req.user?.role === 'ADMIN' && !existingLot[0].department && item.department;
            if (!repairsUntaggedLot) req.assertStockLot(existingLot[0], item.department, itemId);
            const lotId = existingLot[0].id;
            await run(conn, `
              UPDATE lots SET 
                currentQuantity = ?,
                initialQuantity = ?,
                expiryDate = ?,
                receivedDate = COALESCE(?, receivedDate),
                department = ?,
                status = ?,
                updatedBy = ?,
                location = COALESCE(NULLIF(?, ''), location),
                storageLocation = COALESCE(NULLIF(?, ''), storageLocation),
                notes = COALESCE(NULLIF(?, ''), notes)
              WHERE id = ?
            `, [
              qty,
              qty,
              item.expiryDate,
              item.receivedDate,
              item.department || '',
              status,
              req.user.username,
              item.lotLocation,
              item.lotStorageLocation,
              item.notes,
              lotId
            ]);
            lotsUpdated++;
          } else {
            const lotId = generateId();
            await run(conn, `
              INSERT INTO lots (id, itemId, lotNumber, expiryDate, receivedDate, initialQuantity, currentQuantity, department, notes, createdBy, status, location, storageLocation)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
              lotId,
              itemId,
              lotNumber,
              item.expiryDate,
              item.receivedDate,
              qty,
              qty,
              item.department || '',
              item.notes || 'Excel import',
              req.user.username,
              status,
              item.lotLocation,
              item.lotStorageLocation
            ]);
            lotsCreated++;
          }
        }
      }

      return { created, updated, lotsCreated, lotsUpdated, departmentsCreated, errors };
    });

    res.json({ success: true, ...result });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.error, message: error.message });
    console.error('Failed to import items', error);
    res.status(500).json({ error: 'SERVER_ERROR', message: error.message });
  }
});

// ============================================================
// ANALYTICS - For Genel Stok Görünümü
// ============================================================

app.get('/api/analytics/overview', authRequired, async (_req, res) => {
  try {
    const [stockSummary, expiryAlerts, lowStock, recentActivity, departmentStats] = await Promise.all([
      // Total stock summary
      all(pool, `
        SELECT 
          COUNT(DISTINCT id.id) AS totalItems,
          COUNT(DISTINCT CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 THEN l.id END) AS totalActiveLots,
          COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' THEN l.currentQuantity ELSE 0 END), 0) AS totalStock
        FROM item_definitions id
        LEFT JOIN lots l ON id.id = l.itemId
        WHERE id.status = 'ACTIVE'
      `),
      // Expiry alerts (30 days)
      all(pool, `
        SELECT COUNT(*) AS count, 
          SUM(l.currentQuantity) AS quantity
        FROM lots l
        WHERE l.status = 'ACTIVE' 
          AND l.currentQuantity > 0 
          AND l.expiryDate IS NOT NULL 
          AND l.expiryDate <= DATE_ADD(CURDATE(), INTERVAL 30 DAY)
          AND l.expiryDate >= CURDATE()
      `),
      // Low stock items
      all(pool, `
        SELECT COUNT(*) AS count FROM (
          SELECT id.id, id.minStock, id.ideal_stock
          FROM item_definitions id
          LEFT JOIN lots l ON id.id = l.itemId
          WHERE id.status = 'ACTIVE'
          GROUP BY id.id, id.minStock, id.ideal_stock
          HAVING COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' AND (l.expiryDate IS NULL OR l.expiryDate >= CURDATE()) THEN l.currentQuantity ELSE 0 END), 0) < COALESCE(id.ideal_stock, id.minStock)
        ) AS low_stock
      `),
      // Recent activity
      all(pool, `
        SELECT 'distribution' AS type, d.distributedDate AS date, d.itemName, d.quantity, d.receivedBy AS person
        FROM distributions d
        WHERE d.distributedDate >= DATE_SUB(NOW(), INTERVAL 7 DAY)
        UNION ALL
        SELECT 'waste' AS type, w.disposedDate AS date, w.itemName, w.quantity, w.disposedBy AS person
        FROM waste_records w
        WHERE w.disposedDate >= DATE_SUB(NOW(), INTERVAL 7 DAY)
        UNION ALL
        SELECT 'receipt' AS type, l.createdAt AS date, id.name AS itemName, l.initialQuantity AS quantity, l.createdBy AS person
        FROM lots l
        JOIN item_definitions id ON l.itemId = id.id
        WHERE l.createdAt >= DATE_SUB(NOW(), INTERVAL 7 DAY)
        ORDER BY date DESC
        LIMIT 20
      `),
      // Department stats
      all(pool, `
        SELECT 
          COALESCE(id.department, 'Belirtilmemiş') AS department,
          COUNT(DISTINCT id.id) AS itemCount,
          COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' THEN l.currentQuantity ELSE 0 END), 0) AS totalStock
        FROM item_definitions id
        LEFT JOIN lots l ON id.id = l.itemId
        WHERE id.status = 'ACTIVE'
        GROUP BY id.department
        ORDER BY totalStock DESC
      `)
    ]);

    res.json({
      summary: stockSummary[0],
      expiryAlerts: expiryAlerts[0],
      lowStockCount: lowStock[0]?.count || 0,
      recentActivity,
      departmentStats
    });
  } catch (error) {
    console.error('Failed to get analytics', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// ============================================================
// EXCEL EXPORT ENDPOINTS - For Action Tracking Tabs
// ============================================================

// Export Purchase Requests (Satın Alma Talepleri)
app.get('/api/export/purchases', authRequired, async (req, res) => {
  try {
    const { status } = req.query;
    let sql = `
      SELECT 
        p.requestNumber AS 'Talep No',
        p.itemCode AS 'Malzeme Kodu',
        p.itemName AS 'Malzeme Adı',
        p.requestedQty AS 'Talep Miktarı',
        p.requestedBy AS 'Talep Eden',
        p.requestedAt AS 'Talep Tarihi',
        p.status AS 'Durum',
        p.approvedBy AS 'Onaylayan',
        p.approvedAt AS 'Onay Tarihi',
        p.orderedBy AS 'Sipariş Veren',
        p.orderedAt AS 'Sipariş Tarihi',
        p.supplierName AS 'Tedarikçi',
        p.poNumber AS 'PO No',
        p.orderedQty AS 'Sipariş Miktarı',
        p.receivedQtyTotal AS 'Teslim Alınan',
        p.notes AS 'Notlar'
      FROM purchases p
      WHERE 1=1
    `;
    
    if (status) {
      sql += ` AND p.status = ?`;
      const purchases = await all(pool, sql, [status]);
      return res.json({ purchases });
    }
    
    const purchases = await all(pool, sql);
    res.json({ purchases });
  } catch (error) {
    console.error('Export purchases error:', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Export Receipts (Teslim Kayıtları)
app.get('/api/export/receipts', authRequired, async (req, res) => {
  try {
    const receipts = await all(pool, `
      SELECT 
        r.receiptId AS 'Teslim No',
        p.requestNumber AS 'Talep No',
        p.itemCode AS 'Malzeme Kodu',
        p.itemName AS 'Malzeme Adı',
        r.lotNo AS 'LOT No',
        r.receivedQty AS 'Miktar',
        r.receivedBy AS 'Teslim Alan',
        r.receivedAt AS 'Teslim Tarihi',
        r.expiryDate AS 'SKT',
        r.invoiceNo AS 'Fatura No',
        l.receivedDate AS 'Alım Tarihi',
        p.supplierName AS 'Tedarikçi'
      FROM receipts r
      LEFT JOIN purchases p ON r.purchaseId = p.id
      LEFT JOIN lots l ON r.lotId = l.id
      ORDER BY r.receivedAt DESC
    `);
    res.json({ receipts });
  } catch (error) {
    console.error('Export receipts error:', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Export Distributions (Dağıtım Kayıtları)
app.get('/api/export/distributions', authRequired, async (req, res) => {
  try {
    const distributions = await all(pool, `
      SELECT 
        d.id AS 'Dağıtım No',
        d.itemCode AS 'Malzeme Kodu',
        d.itemName AS 'Malzeme Adı',
        d.lotNumber AS 'LOT No',
        d.quantity AS 'Miktar',
        d.distributedBy AS 'Dağıtan',
        d.distributedDate AS 'Dağıtım Tarihi',
        d.receivedBy AS 'Teslim Alan',
        u.department AS 'Departman',
        d.purpose AS 'Amaç',
        d.status AS 'Durum'
      FROM distributions d
      LEFT JOIN usage_records u ON d.itemId = u.itemId AND d.distributedDate = u.usedAt
      ORDER BY d.distributedDate DESC
    `);
    res.json({ distributions });
  } catch (error) {
    console.error('Export distributions error:', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Export Waste Records (Atık Kayıtları)
app.get('/api/export/waste', authRequired, async (req, res) => {
  try {
    const waste = await all(pool, `
      SELECT 
        w.id AS 'Atık No',
        w.itemCode AS 'Malzeme Kodu',
        w.itemName AS 'Malzeme Adı',
        w.lotNumber AS 'LOT No',
        w.quantity AS 'Miktar',
        w.wasteType AS 'Atık Tipi',
        w.reason AS 'Sebep',
        w.disposalMethod AS 'İmha Yöntemi',
        w.certificationNo AS 'Sertifika No',
        w.disposedBy AS 'Kaydeden',
        w.disposedDate AS 'Kayıt Tarihi',
        w.notes AS 'Notlar'
      FROM waste_records w
      ORDER BY w.disposedDate DESC
    `);
    res.json({ waste });
  } catch (error) {
    console.error('Export waste error:', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Export Usage Records (Kullanım Kayıtları)
app.get('/api/export/usage', authRequired, async (req, res) => {
  try {
    const usage = await all(pool, `
      SELECT 
        u.id AS 'Kullanım No',
        id.code AS 'Malzeme Kodu',
        id.name AS 'Malzeme Adı',
        l.lotNumber AS 'LOT No',
        u.quantityUsed AS 'Miktar',
        u.usedBy AS 'Kullanan',
        u.receivedBy AS 'Teslim Alan',
        u.department AS 'Departman',
        u.purpose AS 'Amaç',
        u.usedAt AS 'Kullanım Tarihi',
        u.notes AS 'Notlar'
      FROM usage_records u
      LEFT JOIN lots l ON u.lotId = l.id
      LEFT JOIN item_definitions id ON u.itemId = id.id
      ORDER BY u.usedAt DESC
    `);
    res.json({ usage });
  } catch (error) {
    console.error('Export usage error:', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Export Stock (Stok Takip)
app.get('/api/export/stock', authRequired, async (req, res) => {
  try {
    const stock = await all(pool, `
      SELECT 
        id.code AS 'Malzeme Kodu',
        id.name AS 'Malzeme Adı',
        id.category AS 'Kategori',
        id.department AS 'Departman',
        id.unit AS 'Birim',
        id.minStock AS 'Min Stok',
        COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' THEN l.currentQuantity ELSE 0 END), 0) AS 'Mevcut Stok',
        id.storageLocation AS 'Depo Lokasyonu',
        id.supplier AS 'Tedarikçi',
        id.catalogNo AS 'Katalog No',
        id.brand AS 'Marka',
        id.storageTemp AS 'Saklama Sıcaklığı',
        MIN(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 THEN l.expiryDate END) AS 'En Yakın SKT',
        COUNT(DISTINCT CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 THEN l.id END) AS 'Aktif LOT Sayısı'
      FROM item_definitions id
      LEFT JOIN lots l ON id.id = l.itemId
      WHERE id.status = 'ACTIVE'
      GROUP BY id.id
      ORDER BY id.code
    `);
    res.json({ stock });
  } catch (error) {
    console.error('Export stock error:', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Export Talepler — EBYS format (kategori, Urun, birim, miktar)
// GET /api/export/talep-ebys?date=YYYY-MM-DD[&department=XXX]
app.get('/api/export/talep-ebys', authRequired, async (req, res) => {
  try {
    const { date, department } = req.query;
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'INVALID_INPUT', message: 'date parametresi zorunludur (YYYY-MM-DD)' });
    }

    const params = [date];
    const deptClause = department ? 'AND p.department = ?' : '';
    if (department) params.push(department);

    const rows = await all(pool, `
      SELECT
        COALESCE(id.category, '') AS kategori,
        CONCAT(COALESCE(id.name, p.itemName), ', ', COALESCE(id.code, p.itemCode)) AS Urun,
        COALESCE(NULLIF(TRIM(id.packageUnit), ''), id.unit, '') AS birim,
        p.requestedQty AS miktar
      FROM purchases p
      LEFT JOIN item_definitions id ON id.id = p.itemId
      WHERE COALESCE(p.requestDate, DATE(p.requestedAt)) = ?
        AND (p.isCepDepoRequest = 0 OR p.isCepDepoRequest IS NULL)
        ${deptClause}
      ORDER BY COALESCE(id.category, ''), COALESCE(id.name, p.itemName)
    `, params);

    res.json({ rows });
  } catch (error) {
    console.error('Export talep-ebys error:', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// Create (or safely reuse) the website-side batch represented by one EBYS
// spreadsheet export. The external EBYS reference is attached after the user
// submits that spreadsheet in EBYS.
app.post('/api/export/talep-ebys-batch', authRequired, canCreateEbysBatch, async (req, res) => {
  const { date, department } = req.body || {};
  const purchaseIds = Array.isArray(req.body?.purchaseIds)
    ? [...new Set(req.body.purchaseIds.map((id) => String(id).trim()).filter(Boolean))]
    : [];
  if (!purchaseIds.length && (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date))) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Talep tarihi zorunludur.' });
  }

  try {
    const templatePath = path.join(__dirname, '..', 'Medigen_SatınAlmaTalepFormu.xlsm');
    const templateBuffer = await fs.readFile(templatePath);
    const result = await withTransaction(async (conn) => {
      const params = [];
      let selectionClause;
      if (purchaseIds.length) {
        selectionClause = `p.id IN (${purchaseIds.map(() => '?').join(',')})`;
        params.push(...purchaseIds);
      } else {
        selectionClause = 'COALESCE(p.requestDate, DATE(p.requestedAt)) = ?';
        params.push(date);
        if (department) {
          selectionClause += ' AND p.department = ?';
          params.push(department);
        }
      }
      const purchases = await all(conn, `
        SELECT p.id, p.ebysBatchId, p.ebysReference,
          COALESCE(id.category, '') AS kategori,
          CONCAT(COALESCE(id.name, p.itemName), ', ', COALESCE(id.code, p.itemCode)) AS Urun,
          COALESCE(NULLIF(TRIM(id.packageUnit), ''), id.unit, '') AS birim,
          p.requestedQty AS miktar
        FROM purchases p
        LEFT JOIN item_definitions id ON id.id = p.itemId
        WHERE ${selectionClause}
          AND p.status = 'TALEP_EDILDI'
          AND (p.isCepDepoRequest = 0 OR p.isCepDepoRequest IS NULL)
        ORDER BY COALESCE(id.category, ''), COALESCE(id.name, p.itemName), p.id
        FOR UPDATE
      `, params);

      const { batchId, isNew } = resolveEbysExportBatchId(
        purchases,
        () => `TALEP-${generateId().slice(0, 12).toUpperCase()}`
      );
      const existingReferences = [...new Set(purchases.map((row) => row.ebysReference).filter(Boolean))];
      if (existingReferences.length > 1) {
        throw { status: 409, error: 'MIXED_EBYS_REFERENCES', message: 'Paket kalemlerinde farklı Talep No değerleri var.' };
      }
      const talepNo = existingReferences[0] || buildMedipolTalepNo();
      if (isNew) {
        await run(conn, 'INSERT INTO ebys_batches (id, ebysReference, createdBy) VALUES (?, ?, ?)', [batchId, talepNo, req.user.username]);
        await run(conn, `UPDATE purchases SET ebysBatchId = ?, ebysReference = ? WHERE id IN (${purchases.map(() => '?').join(',')})`, [batchId, talepNo, ...purchases.map((row) => row.id)]);
      } else if (!existingReferences.length) {
        await run(conn, 'UPDATE ebys_batches SET ebysReference = ? WHERE id = ? AND ebysReference IS NULL', [talepNo, batchId]);
        await run(conn, 'UPDATE purchases SET ebysReference = ? WHERE ebysBatchId = ? AND ebysReference IS NULL', [talepNo, batchId]);
      }
      const rows = purchases.map(({ kategori, Urun, birim, miktar }) => ({ kategori, Urun, birim, miktar }));
      const workbook = await populateMedipolWorkbook(templateBuffer, { talepNo, rows });
      return {
        batchId,
        talepNo,
        workbook
      };
    });
    const filename = `Medigen_SatınAlmaTalepFormu_${result.talepNo}.xlsm`;
    res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.macroEnabled.12');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.setHeader('X-EBYS-Batch-Id', result.batchId);
    res.setHeader('X-EBYS-Talep-No', result.talepNo);
    res.send(result.workbook);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.error, message: error.message });
    if (String(error?.code) === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'TALEP_NO_COLLISION', message: 'Aynı saniyede başka bir Talep No oluşturuldu. Lütfen tekrar deneyin.' });
    }
    console.error('Failed to create EBYS export batch', error);
    res.status(500).json({ error: 'SERVER_ERROR', message: error.message });
  }
});

// Rebuild an existing EBYS workbook with its original website batch and Talep
// No. All statuses are allowed so an archived/approved form remains available.
app.get('/api/export/talep-ebys-batches/:batchId/download', authRequired, canCreateEbysBatch, async (req, res) => {
  try {
    const batchId = String(req.params.batchId || '').trim();
    if (!batchId) {
      return res.status(400).json({ error: 'INVALID_INPUT', message: 'Web paketi zorunludur.' });
    }

    const purchases = await all(pool, `
      SELECT p.id,
        COALESCE(p.ebysReference, b.ebysReference) AS ebysReference,
        COALESCE(id.category, '') AS kategori,
        CONCAT(COALESCE(id.name, p.itemName), ', ', COALESCE(id.code, p.itemCode)) AS Urun,
        COALESCE(NULLIF(TRIM(id.packageUnit), ''), id.unit, '') AS birim,
        p.requestedQty AS miktar
      FROM purchases p
      LEFT JOIN ebys_batches b ON b.id = p.ebysBatchId
      LEFT JOIN item_definitions id ON id.id = p.itemId
      WHERE p.ebysBatchId = ?
        AND (p.isCepDepoRequest = 0 OR p.isCepDepoRequest IS NULL)
      ORDER BY COALESCE(id.category, ''), COALESCE(id.name, p.itemName), p.id
    `, [batchId]);

    const talepNo = resolveEbysRedownloadReference(purchases);
    const rows = purchases.map(({ kategori, Urun, birim, miktar }) => ({ kategori, Urun, birim, miktar }));
    const templatePath = path.join(__dirname, '..', 'Medigen_SatınAlmaTalepFormu.xlsm');
    const workbook = await populateMedipolWorkbook(await fs.readFile(templatePath), { talepNo, rows });
    const filename = `Medigen_SatınAlmaTalepFormu_${talepNo}.xlsm`;

    res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.macroEnabled.12');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.setHeader('X-EBYS-Batch-Id', batchId);
    res.setHeader('X-EBYS-Talep-No', talepNo);
    res.send(workbook);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.error, message: error.message });
    console.error('Failed to re-download EBYS export batch', error);
    res.status(500).json({ error: 'SERVER_ERROR', message: error.message });
  }
});

// Clear all data endpoint (for "Tümünü Temizle" button)
app.post('/api/clear-all', authRequired, adminRequired, async (req, res) => {
  try {
    await withTransaction(async (conn) => {
      // Delete all data from all tables (skip missing tables gracefully)
      const truncateTables = [
        'distribution_lots',
        'usage_records',
        'counting_records',
        'distributions',
        'receipts',
        'waste_records',
        'purchases',
        'lots'
      ];

      for (const table of truncateTables) {
        try {
          await run(conn, `DELETE FROM \`${table}\``);
        } catch (tableError) {
          if (tableError?.code === 'ER_NO_SUCH_TABLE') {
            console.warn(`[clear-all] Skipping missing table: ${table}`);
            continue;
          }
          throw tableError;
        }
      }

      // Reset item definitions if the table/columns exist in current schema
      try {
        const columns = await all(conn, 'SHOW COLUMNS FROM item_definitions');
        const available = new Set(columns.map((col) => col.Field));
        const updateClauses = [];

        if (available.has('status')) {
          updateClauses.push("status = 'INACTIVE'");
        }
        if (available.has('totalStock')) {
          updateClauses.push('totalStock = 0');
        }
        if (available.has('activeLotCount')) {
          updateClauses.push('activeLotCount = 0');
        }

        if (updateClauses.length > 0) {
          await run(conn, `UPDATE item_definitions SET ${updateClauses.join(', ')}`);
        }
      } catch (itemDefErr) {
        if (itemDefErr?.code === 'ER_NO_SUCH_TABLE') {
          console.warn('[clear-all] item_definitions table not found, skipping reset');
        } else {
          throw itemDefErr;
        }
      }
    });
    res.json({ status: 'cleared' });
  } catch (error) {
    console.error('Failed to clear all data', error);
    res.status(500).json({ error: 'SERVER_ERROR', message: error.message });
  }
});

// ============================================================
// CEP DEPO SYSTEM
// See docs/audit/CEP_DEPO_DESIGN.md
// ============================================================

const ensureCepDepoTables = async () => {
  // item_definitions extensions
  const ensureColumn = async (table, column, ddl) => {
    const [rows] = await pool.query(
      'SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
      [table, column]
    );
    if (Number(rows?.[0]?.cnt || 0) === 0) {
      await pool.query(`ALTER TABLE \`${table}\` ADD COLUMN ${ddl}`);
    }
  };

  try {
    await ensureColumn('item_definitions', 'packageUnit', '`packageUnit` VARCHAR(50) NULL');
    await ensureColumn('item_definitions', 'consumptionUnit', '`consumptionUnit` VARCHAR(50) NULL');
    await ensureColumn('item_definitions', 'unitsPerPackage', '`unitsPerPackage` INT NULL');
    await ensureColumn('item_definitions', 'consumptionUnitType', "`consumptionUnitType` VARCHAR(16) NOT NULL DEFAULT 'PACK'");
  } catch (e) { console.warn('[ensureCepDepo] item_definitions ALTER skipped:', e?.code || e?.message); }

  try {
    await ensureColumn('lots', 'packageUnit', '`packageUnit` VARCHAR(50) NULL');
    await ensureColumn('lots', 'unitsPerPackage', '`unitsPerPackage` INT NULL');
    await ensureColumn('lots', 'consumptionUnitType', '`consumptionUnitType` VARCHAR(16) NULL');
  } catch (e) { console.warn('[ensureCepDepo] lots ALTER skipped:', e?.code || e?.message); }

  try {
    await ensureColumn('purchases', 'requestedFor', '`requestedFor` VARCHAR(100) NULL');
    await ensureColumn('purchases', 'overrideReason', '`overrideReason` TEXT NULL');
    await ensureColumn('purchases', 'stockJustification', '`stockJustification` TEXT NULL');
    await ensureColumn('purchases', 'stockAtRequest', '`stockAtRequest` DECIMAL(12,2) NULL');
    await ensureColumn('purchases', 'idealAtRequest', '`idealAtRequest` DECIMAL(12,2) NULL');
    await ensureColumn('purchases', 'isCepDepoRequest', '`isCepDepoRequest` TINYINT(1) NOT NULL DEFAULT 0');
  } catch (e) { console.warn('[ensureCepDepo] purchases ALTER skipped:', e?.code || e?.message); }

  await pool.query(`CREATE TABLE IF NOT EXISTS cep_depo_balances (
    id VARCHAR(64) NOT NULL,
    labTechnicianId BIGINT UNSIGNED NOT NULL,
    labTechnicianUsername VARCHAR(100) NOT NULL,
    itemId VARCHAR(64) NOT NULL,
    packQty DECIMAL(12,2) NOT NULL DEFAULT 0,
    unitQty DECIMAL(14,2) NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
    consumptionUnitType VARCHAR(20) NULL,
    lastDistributedAt DATETIME NULL,
    lastDistributionId VARCHAR(64) NULL,
    createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
    updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uniq_cep_balance_tech_item (labTechnicianId, itemId),
    INDEX idx_cep_balance_item (itemId),
    INDEX idx_cep_balance_tech (labTechnicianId)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);

  await pool.query(`CREATE TABLE IF NOT EXISTS cep_depo_distributions (
    id VARCHAR(64) NOT NULL,
    labTechnicianId BIGINT UNSIGNED NOT NULL,
    labTechnicianUsername VARCHAR(100) NOT NULL,
    itemId VARCHAR(64) NOT NULL,
    packQty DECIMAL(12,2) NOT NULL,
    unitQty DECIMAL(14,2) NOT NULL,
    purchaseId VARCHAR(64) NULL,
    distributedBy VARCHAR(100) NOT NULL,
    distributedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
    notes TEXT NULL,
    PRIMARY KEY (id),
    INDEX idx_cep_dist_tech (labTechnicianId),
    INDEX idx_cep_dist_item (itemId),
    INDEX idx_cep_dist_purchase (purchaseId)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);

  await pool.query(`CREATE TABLE IF NOT EXISTS cep_depo_distribution_lots (
    id VARCHAR(64) NOT NULL,
    cepDistributionId VARCHAR(64) NOT NULL,
    lotId VARCHAR(64) NOT NULL,
    lotNumber VARCHAR(100) NULL,
    packQty DECIMAL(12,2) NOT NULL,
    unitQty DECIMAL(14,2) NOT NULL,
    createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    INDEX idx_cep_distlot_dist (cepDistributionId),
    INDEX idx_cep_distlot_lot (lotId)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);

  await pool.query(`CREATE TABLE IF NOT EXISTS cep_depo_consumptions (
    id VARCHAR(64) NOT NULL,
    labTechnicianId BIGINT UNSIGNED NOT NULL,
    labTechnicianUsername VARCHAR(100) NOT NULL,
    itemId VARCHAR(64) NOT NULL,
    consumptionUnitType VARCHAR(16) NOT NULL,
    quantity DECIMAL(14,2) NOT NULL,
    packDelta DECIMAL(12,2) NOT NULL,
    unitDelta DECIMAL(14,2) NOT NULL,
    testCount INT NULL,
    notes TEXT NULL,
    performedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    INDEX idx_cep_cons_tech (labTechnicianId),
    INDEX idx_cep_cons_item (itemId)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);

  await pool.query(`CREATE TABLE IF NOT EXISTS stock_movements (
    id VARCHAR(64) NOT NULL,
    movementType VARCHAR(32) NOT NULL,
    itemId VARCHAR(64) NOT NULL,
    fromLocation VARCHAR(32) NOT NULL,
    toLocation VARCHAR(32) NOT NULL,
    packQty DECIMAL(12,2) NOT NULL DEFAULT 0,
    unitQty DECIMAL(14,2) NOT NULL DEFAULT 0,
    performedByUserId BIGINT UNSIGNED NULL,
    performedByUsername VARCHAR(100) NULL,
    labTechnicianId BIGINT UNSIGNED NULL,
    requestId VARCHAR(64) NULL,
    refId VARCHAR(64) NULL,
    notes TEXT NULL,
    createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    INDEX idx_sm_item (itemId),
    INDEX idx_sm_type (movementType),
    INDEX idx_sm_tech (labTechnicianId),
    INDEX idx_sm_request (requestId),
    INDEX idx_sm_created (createdAt)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);

  await pool.query(`CREATE TABLE IF NOT EXISTS departments (
    id VARCHAR(64) NOT NULL,
    name VARCHAR(150) NOT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
    updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uniq_department_name (name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);

  // Upgrade path: ensure tracking columns exist on pre-existing cep_depo_balances tables.
  try {
    await ensureColumn('cep_depo_balances', 'lastDistributedAt', '`lastDistributedAt` DATETIME NULL');
    await ensureColumn('cep_depo_balances', 'lastDistributionId', '`lastDistributionId` VARCHAR(64) NULL');
    await ensureColumn('cep_depo_balances', 'consumptionUnitType', '`consumptionUnitType` VARCHAR(20) NULL');
  } catch (e) { console.warn('[ensureCepDepo] cep_depo_balances upgrade skipped:', e?.code || e?.message); }

  // Department-shared CEP DEPO: additive columns. `department` stores the
  // department NAME string (same vocabulary as item_definitions.department /
  // src/labDepartments.mjs). The unique-key swap happens in the one-time
  // migration server/migrations/2026-07-01-shared-cep-depo.sql.
  // Each table has its own try so a not-yet-created table doesn't cascade-skip the others.
  try {
    await ensureColumn('users', 'department', '`department` VARCHAR(150) NULL');
  } catch (e) { console.warn('[ensureCepDepo] users.department skipped:', e?.code || e?.message); }
  try {
    await ensureColumn('item_definitions', 'minReactionThreshold', '`minReactionThreshold` INT NOT NULL DEFAULT 3');
  } catch (e) { console.warn('[ensureCepDepo] item_definitions.minReactionThreshold skipped:', e?.code || e?.message); }
  try {
    await ensureColumn('cep_depo_balances', 'department', '`department` VARCHAR(150) NULL');
    await ensureColumn('cep_depo_distributions', 'department', '`department` VARCHAR(150) NULL');
    await ensureColumn('cep_depo_distributions', 'recipientTechnicianId', '`recipientTechnicianId` BIGINT UNSIGNED NULL');
    await ensureColumn('cep_depo_consumptions', 'department', '`department` VARCHAR(150) NULL');
    await ensureColumn('stock_movements', 'department', '`department` VARCHAR(150) NULL');
  } catch (e) { console.warn('[ensureCepDepo] cep department columns skipped:', e?.code || e?.message); }

  // Seed the department registry from the canonical list if empty (ADMIN can add more at runtime).
  try {
    const [seedRows] = await pool.query('SELECT COUNT(*) AS n FROM departments');
    if (!seedRows?.[0]?.n) {
      const seed = CANONICAL_DEPARTMENTS;
      for (const name of seed) {
        await pool.query('INSERT IGNORE INTO departments (id, name, active) VALUES (?, ?, 1)', [generateId(), name]);
      }
    }
  } catch (e) { console.warn('[ensureCepDepo] department seed skipped:', e?.code || e?.message); }

  // Multi-department membership (user_departments / item_departments) — see
  // docs/superpowers/specs/2026-07-06-multi-department-visibility-design.md
  await pool.query(`CREATE TABLE IF NOT EXISTS user_departments (
    userId BIGINT UNSIGNED NOT NULL,
    department VARCHAR(150) NOT NULL,
    createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (userId, department),
    FOREIGN KEY (userId) REFERENCES users(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);

  await pool.query(`CREATE TABLE IF NOT EXISTS item_departments (
    itemDefinitionId VARCHAR(64) NOT NULL,
    department VARCHAR(150) NOT NULL,
    createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (itemDefinitionId, department),
    FOREIGN KEY (itemDefinitionId) REFERENCES item_definitions(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);

  await ensureColumn('item_definitions', 'isGlobal', 'isGlobal TINYINT(1) NOT NULL DEFAULT 0');
  // Shared CEP DEPO pool: when set, every department's distribute/consume/return/request-block for this item
  // is routed to this pool department (e.g. 'Ortak'). NULL = normal per-department pools.
  await ensureColumn('item_definitions', 'cepPoolDepartment', 'cepPoolDepartment VARCHAR(150) NULL');

  // Backfill from the legacy scalar columns (idempotent — INSERT IGNORE skips rows already migrated)
  await pool.query(`
    INSERT IGNORE INTO user_departments (userId, department)
    SELECT id, department FROM users WHERE department IS NOT NULL AND department <> ''
  `);
  await pool.query(`
    INSERT IGNORE INTO item_departments (itemDefinitionId, department)
    SELECT id, department FROM item_definitions WHERE department IS NOT NULL AND department <> ''
  `);

  // Per-department depo-pool backfill — see server/migrations/2026-08-08-depo-pool-backfill.sql
  // and server/depoGroup.cjs. Only the unambiguous case (item belongs to exactly
  // one department, not global, no other department tagged) is backfilled; a
  // shared/global item's existing NULL lots stay in the UNASSIGNED pool until
  // someone tags a specific batch going forward. Idempotent — matches 0 rows once set.
  try {
    await pool.query(`
      UPDATE lots l
      JOIN item_definitions id ON id.id = l.itemId
      SET l.department = id.department
      WHERE l.department IS NULL
        AND id.isGlobal = 0
        AND id.department IS NOT NULL AND id.department <> ''
        AND NOT EXISTS (
          SELECT 1 FROM item_departments idp
          WHERE idp.itemDefinitionId = id.id AND idp.department <> id.department
        )
    `);
    const [idxRows] = await pool.query(
      "SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lots' AND INDEX_NAME = 'idx_lots_department'"
    );
    if (!idxRows?.[0]?.n) {
      await pool.query('CREATE INDEX idx_lots_department ON lots (department)');
    }
  } catch (e) { console.warn('[ensureCepDepo] depo-pool backfill skipped:', e?.code || e?.message); }

  // Two-step distribution receipt confirmation (toggleable via app_settings).
  // NULL receivedConfirmedAt = the recipient technician has not acknowledged yet.
  try {
    await ensureColumn('cep_depo_distributions', 'receivedConfirmedAt', '`receivedConfirmedAt` DATETIME NULL');
    await ensureColumn('cep_depo_distributions', 'receivedConfirmedBy', '`receivedConfirmedBy` VARCHAR(100) NULL');
  } catch (e) { console.warn('[ensureCepDepo] confirmation columns skipped:', e?.code || e?.message); }

  // Barcode → item mapping (self-heal at boot so the barcode feature works even
  // when the optional migration prompt is skipped during deploy). Wrapped in
  // try/catch because the FK requires item_definitions to already exist.
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS item_barcodes (
      id VARCHAR(64) NOT NULL,
      itemId VARCHAR(64) NOT NULL,
      barcode VARCHAR(128) NOT NULL,
      barcodeType VARCHAR(16) NOT NULL DEFAULT 'OTHER',
      createdBy VARCHAR(255) NOT NULL,
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_item_barcodes_barcode (barcode),
      KEY idx_item_barcodes_item (itemId),
      CONSTRAINT fk_item_barcodes_item FOREIGN KEY (itemId) REFERENCES item_definitions(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);
  } catch (e) { console.warn('[ensureCepDepo] item_barcodes skipped:', e?.code || e?.message); }

  // Simple key/value settings store for per-install feature flags.
  await pool.query(`CREATE TABLE IF NOT EXISTS app_settings (
    settingKey VARCHAR(100) NOT NULL PRIMARY KEY,
    settingValue TEXT NULL,
    updatedBy VARCHAR(100) NULL,
    updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);
  await pool.query("INSERT IGNORE INTO app_settings (settingKey, settingValue) VALUES ('dist_receipt_confirmation', '0')");
  // SİTOGENETİK depo-pool split — gates FEFO lot scoping in /api/consume,
  // /api/distribute, /api/cep-depo/distribute. Off by default (today's behavior).
  await pool.query("INSERT IGNORE INTO app_settings (settingKey, settingValue) VALUES ('depo_pool_split', '1')");

  // One-time backfill: rows that predate this feature have NULL receivedConfirmedAt.
  // Treat them as already confirmed so enabling the toggle later does not resurface
  // every historical distribution as "awaiting confirmation". Marker-gated so it
  // runs exactly once and never re-confirms genuinely-pending rows on a later boot.
  try {
    const [m] = await pool.query("SELECT settingValue FROM app_settings WHERE settingKey = 'dist_confirmation_backfilled'");
    if (!m?.[0]) {
      await pool.query('UPDATE cep_depo_distributions SET receivedConfirmedAt = distributedAt, receivedConfirmedBy = distributedBy WHERE receivedConfirmedAt IS NULL');
      await pool.query("INSERT IGNORE INTO app_settings (settingKey, settingValue) VALUES ('dist_confirmation_backfilled', '1')");
    }
  } catch (e) { console.warn('[ensureCepDepo] confirmation backfill skipped:', e?.code || e?.message); }
};

// Helper: resolve effective pack/unit factor (lot override > item default > 1)
const resolveUnitFactor = (item, lot) => {
  const fromLot = lot && Number(lot.unitsPerPackage) > 0 ? Number(lot.unitsPerPackage) : null;
  const fromItem = item && Number(item.unitsPerPackage) > 0 ? Number(item.unitsPerPackage) : null;
  return fromLot || fromItem || 1;
};

const resolveConsumptionUnitType = (item, lot) =>
  (lot && lot.consumptionUnitType) || (item && item.consumptionUnitType) || 'PACK';

// Read a feature-flag style setting from app_settings; returns the stored
// string value, or `def` if the key is missing or the table isn't ready yet.
async function getSetting(key, def = null) {
  try {
    const rows = await all(pool, 'SELECT settingValue FROM app_settings WHERE settingKey = ?', [key]);
    return rows?.[0] ? rows[0].settingValue : def;
  } catch { return def; }
}
// Resolve a caller's department memberships — null means "no filter" (bypass role).
// Always resolved fresh from the DB per request; never trust JWT or query params.
// Items with item_definitions.cepPoolDepartment set use one shared CEP DEPO pool — but only for
// departments inside a shared stock group (Moleküler Genetik + Moleküler Mikro). Every other
// department (e.g. SİTOGENETİK) keeps its own per-department CEP DEPO balance for the same item.
async function resolveCepPoolDept(db, itemId, dept) {
  if (!itemId || !dept || poolMembers(dept).length < 2) return dept;
  const rows = await all(db, 'SELECT cepPoolDepartment FROM item_definitions WHERE id = ?', [itemId]);
  const pool = rows?.[0]?.cepPoolDepartment;
  return pool ? String(pool) : dept;
}

async function getUserDepartments(userId, role) {
  if (CROSS_DEPARTMENT_ROLES.includes(role)) return null;
  const rows = await all(pool, 'SELECT department FROM user_departments WHERE userId = ?', [userId]);
  return rows.map((r) => r.department);
}

// Main-warehouse lots (and the items they belong to) are shared inside a stock
// group (sharedStockPool.cjs). CEP DEPO balances and purchases are NOT — callers
// keep using the plain memberships for those.
const expandLotDepartments = (departments) => (departments === null ? null : expandDepartments(departments));

// Stock views show all departments to ADMIN and SATINAL_LOJISTIK (who distributes
// to every department). Other users see the sum of their current memberships,
// resolved from the database on every request.
async function getStockViewDepartments(userId, role) {
  if (role === ROLES.ADMIN || role === ROLES.SATINAL_LOJISTIK) return null;
  const rows = await all(pool, 'SELECT department FROM user_departments WHERE userId = ?', [userId]);
  return [...new Set(rows.map((row) => row.department).filter(Boolean))];
}

// GET /api/cep-depo/balances — shared department pools. Department scoping is
// always resolved server-side from the caller's identity (getUserDepartments);
// bypass roles (including read-only KURUMSAL/KALITE) see all departments.
app.get('/api/cep-depo/balances', authRequired, async (req, res) => {
  try {
    const departments = await getUserDepartments(req.user.id, req.user.role);
    if (departments !== null && departments.length === 0) return res.json({ balances: [] });
    const deptFilter = buildDeptInClause(departments, 'b.department');
    const sql = `
      SELECT b.*, i.code AS itemCode, i.name AS itemName, i.packageUnit, i.consumptionUnit, i.unitsPerPackage, i.consumptionUnitType
      FROM cep_depo_balances b
      LEFT JOIN item_definitions i ON i.id = b.itemId
      WHERE 1=1 ${deptFilter.clause}
      ORDER BY b.department, i.name
    `;
    const balances = await all(pool, sql, deptFilter.params);
    res.json({ balances });
  } catch (error) {
    console.error('Failed to list cep-depo balances', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// GET /api/cep-depo/my-balances — the caller's own department pool.
app.get('/api/cep-depo/my-balances', authRequired, async (req, res) => {
  try {
    const departments = await getUserDepartments(req.user.id, req.user.role);
    if (departments !== null && departments.length === 0) return res.json({ balances: [] });
    const deptFilter = buildDeptInClause(departments, 'b.department');
    const balances = await all(pool, `
      SELECT b.*, i.code AS itemCode, i.name AS itemName, i.packageUnit, i.consumptionUnit, i.unitsPerPackage, i.consumptionUnitType
      FROM cep_depo_balances b
      LEFT JOIN item_definitions i ON i.id = b.itemId
      WHERE 1=1 ${deptFilter.clause}
      ORDER BY i.name
    `, deptFilter.params);
    res.json({ balances });
  } catch (error) {
    console.error('Failed to list my cep-depo balances', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// POST /api/cep-depo/distribute — Main Depot → Lab Technician's CEP DEPO
//   Body: { labTechnicianId, itemId, packQty, purchaseId?, notes?, lotId? }
//   Uses FEFO across active lots of itemId; deducts lots; upserts cep_depo_balances.
app.post('/api/cep-depo/distribute', authRequired, canDistributeToCepDepo, stockWriteScope, async (req, res) => {
  const { labTechnicianId, itemId, packQty, purchaseId, notes, lotId, lots } = req.body || {};
  const packQtyNum = Number(packQty);
  if (!labTechnicianId || !itemId || !(packQtyNum > 0)) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'labTechnicianId, itemId ve packQty (>0) zorunludur.' });
  }

  try {
    const result = await withTransaction(async (conn) => {
      const techRows = await all(conn, 'SELECT id, username, role, department FROM users WHERE id = ?', [labTechnicianId]);
      const tech = techRows?.[0];
      if (!tech) throw { status: 404, error: 'TECHNICIAN_NOT_FOUND' };
      if (!isLabTechnicianRole(tech.role)) throw { status: 400, error: 'LAB_TECHNICIAN_REQUIRED' };
      // stockWriteScope resolves a linked request's explicit department and
      // verifies that the recipient is currently a member of that department.
      const dept = req.stockDepartment || tech.department;
      if (!dept) throw { status: 400, error: 'NO_DEPARTMENT', message: 'Teknisyenin bağlı olduğu bölüm yok. Önce kullanıcıya bir bölüm atayın.' };
      req.assertStockDepartment(dept);
      const cepDept = await resolveCepPoolDept(conn, itemId, dept); // shared CEP pool (e.g. 'Ortak'); lots keep using dept

      // Idempotency guard: if a purchaseId is supplied and that purchase is already
      // in a terminal "delivered" state, reject to prevent duplicate CEP DEPO distribution.
      if (purchaseId) {
        const prows = await all(conn, 'SELECT id, status FROM purchases WHERE id = ? FOR UPDATE', [purchaseId]);
        const purchase = prows?.[0];
        if (!purchase) throw { status: 404, error: 'PURCHASE_NOT_FOUND' };
        if (purchase.status === 'TESLIM_ALINDI') {
          throw { status: 409, error: 'ALREADY_DISTRIBUTED', message: 'Bu talep zaten dağıtılmış.' };
        }
        if (purchase.status === 'REDDEDILDI') {
          throw { status: 409, error: 'REQUEST_REJECTED', message: 'Reddedilmiş talep dağıtılamaz.' };
        }
      }

      const itemRows = await all(conn, 'SELECT * FROM item_definitions WHERE id = ?', [itemId]);
      const item = itemRows?.[0];
      if (!item) throw { status: 404, error: 'ITEM_NOT_FOUND' };

      // Two-step receipt confirmation toggle (see /api/distribute for the mirror path).
      const confirmOn = (await getSetting('dist_receipt_confirmation', '0')) === '1';
      const cepDistributionId = generateId();
      let totalUnitQty = 0;
      const splits = [];

      if (lots && Array.isArray(lots) && lots.length > 0) {
        // Explicit multi-lot: validate and deduct exactly the specified quantities, no spillover.
        const totalRequested = lots.reduce((s, r) => s + Number(r.qty), 0);
        if (Math.abs(totalRequested - packQtyNum) > 0.001) {
          throw { status: 400, error: 'LOT_QTY_MISMATCH', message: `Parti toplamı (${totalRequested}) talep edilen miktarla (${packQtyNum}) eşleşmiyor.` };
        }
        for (const row of lots) {
          const rowQty = Number(row.qty);
          if (!row.lotId || !(rowQty > 0)) throw { status: 400, error: 'INVALID_LOT_ROW', message: 'Her satır için geçerli parti ve miktar gerekli.' };
          const lotRow = await all(conn,
            "SELECT * FROM lots WHERE id = ? AND itemId = ? AND status = 'ACTIVE' FOR UPDATE",
            [row.lotId, itemId]);
          const lot = lotRow?.[0];
          if (!lot) throw { status: 404, error: 'LOT_NOT_FOUND', message: 'Parti bulunamadı veya aktif değil.' };
          req.assertStockLot(lot, dept);
          if (Number(lot.currentQuantity) < rowQty) throw { status: 409, error: 'INSUFFICIENT_LOT_STOCK', message: `Parti ${lot.lotNumber}: mevcut ${lot.currentQuantity}, istenen ${rowQty}.` };
          const factor = resolveUnitFactor(item, lot);
          const takeUnits = rowQty * factor;
          const newQty = Number(lot.currentQuantity) - rowQty;
          await run(conn, 'UPDATE lots SET currentQuantity = ?, status = ?, updatedBy = ? WHERE id = ?',
            [newQty, newQty <= 0 ? 'DEPLETED' : lot.status, req.user.username, lot.id]);
          await run(conn,
            'INSERT INTO cep_depo_distribution_lots (id, cepDistributionId, lotId, lotNumber, packQty, unitQty) VALUES (?, ?, ?, ?, ?, ?)',
            [generateId(), cepDistributionId, lot.id, lot.lotNumber, rowQty, takeUnits]);
          splits.push({ lot, take: rowQty, takeUnits });
          totalUnitQty += takeUnits;
        }
      } else if (lotId) {
        // Manual primary-lot selection: take from chosen lot first, then spill
        // into other active lots (FEFO order) for any remaining quantity.
        const lotRows = await all(conn,
          "SELECT * FROM lots WHERE id = ? AND itemId = ? AND status = 'ACTIVE' FOR UPDATE",
          [lotId, itemId]);
        const lot = lotRows?.[0];
        if (!lot) throw { status: 404, error: 'LOT_NOT_FOUND', message: 'Seçilen parti bulunamadı veya aktif değil.' };
        req.assertStockLot(lot, dept);

        const takeFromSelected = Math.min(Number(lot.currentQuantity), packQtyNum);
        let remaining = packQtyNum - takeFromSelected;

        // If selected lot alone is insufficient, lock the other lots and check total.
        let otherLots = [];
        if (remaining > 0) {
          otherLots = await all(conn,
            `SELECT * FROM lots WHERE itemId = ? AND id != ? AND department IN (${poolMembers(dept).map(() => '?').join(',')}) AND status = 'ACTIVE' AND currentQuantity > 0 ORDER BY CASE WHEN expiryDate IS NULL THEN 1 ELSE 0 END, expiryDate ASC, receivedDate ASC FOR UPDATE`,
            [itemId, lotId, ...poolMembers(dept)]);
          const otherAvailable = otherLots.reduce((s, l) => s + Number(l.currentQuantity), 0);
          if (takeFromSelected + otherAvailable < packQtyNum) {
            throw { status: 409, error: 'INSUFFICIENT_TOTAL_STOCK', message: `Toplam yeterli stok yok. Seçilen parti: ${takeFromSelected}, diğer lotlar: ${otherAvailable}, talep: ${packQtyNum}.` };
          }
        }

        // Decrement selected lot.
        const factor = resolveUnitFactor(item, lot);
        const takeUnitsSelected = takeFromSelected * factor;
        const newQtySelected = Number(lot.currentQuantity) - takeFromSelected;
        await run(conn,
          'UPDATE lots SET currentQuantity = ?, status = ?, updatedBy = ? WHERE id = ?',
          [newQtySelected, newQtySelected <= 0 ? 'DEPLETED' : lot.status, req.user.username, lot.id]);
        await run(conn, `
          INSERT INTO cep_depo_distribution_lots (id, cepDistributionId, lotId, lotNumber, packQty, unitQty)
          VALUES (?, ?, ?, ?, ?, ?)
        `, [generateId(), cepDistributionId, lot.id, lot.lotNumber, takeFromSelected, takeUnitsSelected]);
        splits.push({ lot, take: takeFromSelected, takeUnits: takeUnitsSelected });
        totalUnitQty += takeUnitsSelected;

        // Fill remainder from other lots in FEFO order.
        for (const otherLot of otherLots) {
          if (remaining <= 0) break;
          const take = Math.min(Number(otherLot.currentQuantity), remaining);
          const otherFactor = resolveUnitFactor(item, otherLot);
          const takeUnits = take * otherFactor;
          const newQty = Number(otherLot.currentQuantity) - take;
          await run(conn,
            'UPDATE lots SET currentQuantity = ?, status = ?, updatedBy = ? WHERE id = ?',
            [newQty, newQty <= 0 ? 'DEPLETED' : otherLot.status, req.user.username, otherLot.id]);
          await run(conn, `
            INSERT INTO cep_depo_distribution_lots (id, cepDistributionId, lotId, lotNumber, packQty, unitQty)
            VALUES (?, ?, ?, ?, ?, ?)
          `, [generateId(), cepDistributionId, otherLot.id, otherLot.lotNumber, take, takeUnits]);
          splits.push({ lot: otherLot, take, takeUnits });
          totalUnitQty += takeUnits;
          remaining -= take;
        }
      } else {
        // FEFO always stays within the recipient's department.
        const poolFilter = buildLotPoolFilter(resolveDepoGroup(dept), 'l');
        const lots = await all(conn, `
          SELECT l.* FROM lots l
          WHERE l.itemId = ? AND l.status = 'ACTIVE' AND l.currentQuantity > 0
          ${poolFilter.clause}
          ORDER BY CASE WHEN l.expiryDate IS NULL THEN 1 ELSE 0 END, l.expiryDate ASC, l.receivedDate ASC
          FOR UPDATE
        `, [itemId, ...poolFilter.params]);

        const totalAvailable = lots.reduce((s, l) => s + Number(l.currentQuantity), 0);
        if (totalAvailable < packQtyNum) {
          throw { status: 409, error: 'INSUFFICIENT_MAIN_STOCK', message: `Ana depoda yeterli stok yok. Mevcut: ${totalAvailable}, talep: ${packQtyNum}` };
        }

        let remaining = packQtyNum;
        for (const lot of lots) {
          if (remaining <= 0) break;
          const take = Math.min(Number(lot.currentQuantity), remaining);
          const factor = resolveUnitFactor(item, lot);
          const takeUnits = take * factor;

          const newQty = Number(lot.currentQuantity) - take;
          const newStatus = newQty <= 0 ? 'DEPLETED' : lot.status;
          await run(conn,
            'UPDATE lots SET currentQuantity = ?, status = ?, updatedBy = ? WHERE id = ?',
            [newQty, newStatus, req.user.username, lot.id]);

          splits.push({ lot, take, takeUnits });
          await run(conn, `
            INSERT INTO cep_depo_distribution_lots (id, cepDistributionId, lotId, lotNumber, packQty, unitQty)
            VALUES (?, ?, ?, ?, ?, ?)
          `, [generateId(), cepDistributionId, lot.id, lot.lotNumber, take, takeUnits]);

          remaining -= take;
          totalUnitQty += takeUnits;
        }
      }

      // Header — records the recipient technician and the target department pool.
      await run(conn, `
        INSERT INTO cep_depo_distributions
          (id, labTechnicianId, labTechnicianUsername, recipientTechnicianId, department, itemId, packQty, unitQty, purchaseId, distributedBy, notes, receivedConfirmedAt, receivedConfirmedBy)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${confirmOn ? 'NULL' : 'NOW()'}, ?)
      `, [cepDistributionId, tech.id, tech.username, tech.id, cepDept, itemId, packQtyNum, totalUnitQty, purchaseId || null, req.user.username, notes || null, confirmOn ? null : req.user.username]);

      // Upsert the shared department pool balance (keyed by department + item).
      await run(conn, `
        INSERT INTO cep_depo_balances
          (id, department, itemId, packQty, unitQty, status, lastDistributedAt, lastDistributionId)
        VALUES (?, ?, ?, ?, ?, 'ACTIVE', NOW(), ?)
        ON DUPLICATE KEY UPDATE
          packQty = packQty + VALUES(packQty),
          unitQty = unitQty + VALUES(unitQty),
          status = 'ACTIVE',
          lastDistributedAt = VALUES(lastDistributedAt),
          lastDistributionId = VALUES(lastDistributionId)
      `, [generateId(), cepDept, itemId, packQtyNum, totalUnitQty, cepDistributionId]);

      // Movement
      await run(conn, `
        INSERT INTO stock_movements
          (id, movementType, itemId, fromLocation, toLocation, packQty, unitQty,
           performedByUserId, performedByUsername, labTechnicianId, department, requestId, refId, notes)
        VALUES (?, 'DISTRIBUTE_CEP', ?, 'MAIN_DEPOT', 'CEP_DEPO', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [generateId(), itemId, packQtyNum, totalUnitQty, req.user.id, req.user.username, tech.id, cepDept, purchaseId || null, cepDistributionId, notes || null]);

      // If linked to a purchase request, mark it as distributed (best-effort)
      if (purchaseId) {
        await run(conn, "UPDATE purchases SET status = 'TESLIM_ALINDI', receivedQtyTotal = COALESCE(receivedQtyTotal, 0) + ? WHERE id = ?", [packQtyNum, purchaseId]);
      }

      return { cepDistributionId, packQty: packQtyNum, unitQty: totalUnitQty, splits: splits.length };
    });

    res.json(result);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.error, message: error.message });
    console.error('CEP DEPO distribute error', error);
    res.status(500).json({ error: 'SERVER_ERROR', message: error?.message });
  }
});

// ---------------------------------------------------------------------------
// App settings (feature flags) + two-step distribution receipt confirmation
// ---------------------------------------------------------------------------

// GET /api/settings — expose feature flags. Any authenticated user reads them
// (the client decides which UI to show based on the flags).
app.get('/api/settings', authRequired, async (_req, res) => {
  try {
    const rows = await all(pool, 'SELECT settingKey, settingValue FROM app_settings');
    const settings = {};
    for (const r of rows) settings[r.settingKey] = r.settingValue;
    settings.depo_pool_split = '1';
    res.json({ settings });
  } catch (error) {
    console.error('Failed to load settings', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// PUT /api/settings/:key — ADMIN only.
app.put('/api/settings/:key', authRequired, requireRole([ROLES.ADMIN]), async (req, res) => {
  const key = req.params.key;
  const value = req.body?.value;
  if (key === 'depo_pool_split' && String(value) !== '1') {
    return res.status(400).json({ error: 'DEPARTMENT_SCOPE_REQUIRED', message: 'Departman bazlı stok ayrımı zorunludur.' });
  }
  if (typeof value === 'undefined') return res.status(400).json({ error: 'INVALID_INPUT', message: 'value zorunludur.' });
  try {
    await run(pool, `
      INSERT INTO app_settings (settingKey, settingValue, updatedBy) VALUES (?, ?, ?)
      ON DUPLICATE KEY UPDATE settingValue = VALUES(settingValue), updatedBy = VALUES(updatedBy)
    `, [key, String(value), req.user.username]);
    res.json({ key, value: String(value) });
  } catch (error) {
    console.error('Failed to update setting', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// GET /api/cep-depo/pending-confirmations — CEP DEPO distributions awaiting the
// caller's receipt acknowledgement (two-step confirmation feature).
app.get('/api/cep-depo/pending-confirmations', authRequired, async (req, res) => {
  try {
    const rows = await all(pool, `
      SELECT d.id, d.itemId, d.packQty, d.unitQty, d.department, d.distributedBy, d.distributedAt, d.notes,
             i.code AS itemCode, i.name AS itemName, i.packageUnit, i.consumptionUnit
      FROM cep_depo_distributions d
      JOIN item_definitions i ON i.id = d.itemId
      WHERE d.recipientTechnicianId = ? AND d.receivedConfirmedAt IS NULL
      ORDER BY d.distributedAt DESC
    `, [req.user.id]);
    res.json({ pending: rows });
  } catch (error) {
    console.error('Failed to load pending confirmations', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// POST /api/cep-depo/distributions/:id/confirm — the recipient technician (or a
// privileged/bypass role) acknowledges receipt. Idempotent.
app.post('/api/cep-depo/distributions/:id/confirm', authRequired, stockWriteScope, async (req, res) => {
  try {
    const rows = await all(pool, 'SELECT * FROM cep_depo_distributions WHERE id = ?', [req.params.id]);
    const dist = rows?.[0];
    if (!dist) return res.status(404).json({ error: 'NOT_FOUND' });
    const isRecipient = String(dist.recipientTechnicianId) === String(req.user.id);
    if (!isRecipient && !isBypassRole(req.user.role)) {
      return res.status(403).json({ error: 'FORBIDDEN', message: 'Sadece teslim alan teknisyen veya yetkili onaylayabilir.' });
    }
    if (dist.receivedConfirmedAt) return res.json({ distribution: dist, alreadyConfirmed: true });
    await run(pool, 'UPDATE cep_depo_distributions SET receivedConfirmedAt = NOW(), receivedConfirmedBy = ? WHERE id = ?',
      [req.user.username, req.params.id]);
    res.json({ ok: true });
  } catch (error) {
    console.error('Failed to confirm distribution receipt', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// POST /api/cep-depo/consume — Lab tech records consumption
//   Body: { itemId, consumptionUnitType: 'PACK'|'UNIT'|'TEST', quantity, testCount?, notes? }
//   Lab tech can only consume their own; ADMIN may pass labTechnicianId to adjust on behalf.
app.post('/api/cep-depo/consume', authRequired, stockWriteScope, async (req, res) => {
  const role = req.user.role;
  const isLabTech = isLabTechnicianRole(role);
  const isAdmin = role === ROLES.ADMIN;
  if (!isLabTech && !isAdmin) {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Sadece LAB_TECHNICIAN veya ADMIN tüketim kaydedebilir.' });
  }

  const { itemId, consumptionUnitType, quantity, testCount, notes } = req.body || {};
  const targetTechId = isAdmin && req.body?.labTechnicianId ? req.body.labTechnicianId : req.user.id;
  const qtyNum = Number(quantity);
  if (!itemId || !consumptionUnitType || !(qtyNum > 0)) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'itemId, consumptionUnitType ve quantity (>0) zorunludur.' });
  }
  if (!['PACK', 'UNIT', 'TEST'].includes(consumptionUnitType)) {
    return res.status(400).json({ error: 'INVALID_UNIT_TYPE' });
  }

  try {
    const result = await withTransaction(async (conn) => {
      const techRows = await all(conn, 'SELECT id, username, role, department FROM users WHERE id = ?', [targetTechId]);
      const tech = techRows?.[0];
      if (!tech) throw { status: 404, error: 'TECHNICIAN_NOT_FOUND' };
      if (!isLabTechnicianRole(tech.role)) throw { status: 400, error: 'LAB_TECHNICIAN_REQUIRED' };
      // ADMIN may target a specific department pool directly; otherwise use the tech's department.
      let dept = tech.department;
      if (req.body?.department) {
        const requested = String(req.body.department);
        if (isAdmin) {
          dept = requested;
        } else {
          const allowed = await getUserDepartments(req.user.id, req.user.role);
          if (allowed === null || allowed.includes(requested)) dept = requested;
        }
      }
      if (!dept) throw { status: 400, error: 'NO_DEPARTMENT', message: 'Bir bölüme atanmış olmalısınız.' };
      req.assertStockDepartment(dept);
      const cepDept = await resolveCepPoolDept(conn, itemId, dept); // shared CEP pool (e.g. 'Ortak'); lots keep using dept

      const balRows = await all(conn,
        'SELECT * FROM cep_depo_balances WHERE department = ? AND itemId = ? FOR UPDATE',
        [cepDept, itemId]);
      const bal = balRows?.[0];
      if (!bal) throw { status: 409, error: 'INSUFFICIENT_CEP_BALANCE', message: 'Bu üründe bölüm CEP DEPO bakiyesi yok.' };

      const itemRows = await all(conn, 'SELECT * FROM item_definitions WHERE id = ?', [itemId]);
      const item = itemRows?.[0];
      const factor = resolveUnitFactor(item, null);

      // Convert requested consumption into pack & unit deltas
      let packDelta = 0;
      let unitDelta = 0;
      if (consumptionUnitType === 'PACK') {
        packDelta = qtyNum;
        unitDelta = qtyNum * factor;
      } else {
        // UNIT or TEST → consume from sub-units; pack count is recalculated below
        unitDelta = qtyNum;
        packDelta = factor > 1 ? qtyNum / factor : qtyNum;
      }

      // Validate available balance
      if (consumptionUnitType === 'PACK') {
        if (Number(bal.packQty) + 1e-9 < packDelta) {
          throw {
            status: 409,
            error: 'INSUFFICIENT_CEP_BALANCE',
            message: `CEP DEPO bakiyesi yetersiz. Mevcut: ${bal.packQty} ${item?.packageUnit || 'koli'}, talep: ${packDelta}.`
          };
        }
      } else {
        if (Number(bal.unitQty) + 1e-9 < unitDelta) {
          throw {
            status: 409,
            error: 'INSUFFICIENT_CEP_BALANCE',
            message: `CEP DEPO bakiyesi yetersiz. Mevcut: ${bal.unitQty} ${item?.consumptionUnit || 'birim'}, talep: ${unitDelta}.`
          };
        }
      }

      // Compute new balances
      let newPack, newUnit;
      if (consumptionUnitType === 'PACK') {
        newUnit = Math.max(0, Number(bal.unitQty) - unitDelta);
        newPack = Math.max(0, Number(bal.packQty) - packDelta);
      } else {
        // Consume sub-units; packQty = ceil(remaining units / factor) so packs decrement
        // only when a full pack's worth of units has been consumed
        newUnit = Math.max(0, Number(bal.unitQty) - unitDelta);
        newPack = newUnit > 0 && factor > 1 ? Math.ceil(newUnit / factor) : (factor <= 1 ? newUnit : 0);
      }
      const newStatus = (newPack <= 0 && newUnit <= 0) ? 'ZERO' : 'ACTIVE';
      await run(conn, 'UPDATE cep_depo_balances SET packQty = ?, unitQty = ?, status = ? WHERE id = ?',
        [newPack, newUnit, newStatus, bal.id]);

      const consumptionId = generateId();
      await run(conn, `
        INSERT INTO cep_depo_consumptions
          (id, labTechnicianId, labTechnicianUsername, department, itemId, consumptionUnitType, quantity, packDelta, unitDelta, testCount, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [consumptionId, tech.id, tech.username, cepDept, itemId, consumptionUnitType, qtyNum, packDelta, unitDelta, testCount || null, notes || null]);

      await run(conn, `
        INSERT INTO stock_movements
          (id, movementType, itemId, fromLocation, toLocation, packQty, unitQty,
           performedByUserId, performedByUsername, labTechnicianId, department, refId, notes)
        VALUES (?, 'CONSUME', ?, 'CEP_DEPO', 'CONSUMED', ?, ?, ?, ?, ?, ?, ?, ?)
      `, [generateId(), itemId, packDelta, unitDelta, req.user.id, req.user.username, tech.id, cepDept, consumptionId, notes || null]);

      return { consumptionId, balance: { packQty: newPack, unitQty: newUnit, status: newStatus } };
    });

    res.json(result);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.error, message: error.message });
    console.error('CEP DEPO consume error', error);
    res.status(500).json({ error: 'SERVER_ERROR', message: error?.message });
  }
});

// POST /api/cep-depo/return — Lab tech returns unused stock back to Main Depot
//   Body: { itemId, packQty, lotId? (target lot to credit; if absent, uses latest active lot or creates "RETURN" lot), notes? }
app.post('/api/cep-depo/return', authRequired, stockWriteScope, async (req, res) => {
  const role = req.user.role;
  const allowed = role === ROLES.ADMIN || role === ROLES.SATINAL || role === ROLES.SATINAL_LOJISTIK || isLabTechnicianRole(role);
  if (!allowed) return res.status(403).json({ error: 'FORBIDDEN' });

  const { itemId, packQty, lotId, notes } = req.body || {};
  const targetTechId = (role === ROLES.ADMIN && req.body?.labTechnicianId) ? req.body.labTechnicianId : req.user.id;
  const packQtyNum = Number(packQty);
  if (!itemId || !Number.isInteger(packQtyNum) || packQtyNum <= 0) {
    return res.status(400).json({ error: 'INVALID_INPUT' });
  }

  try {
    const result = await withTransaction(async (conn) => {
      const techRows = await all(conn, 'SELECT id, username, role, department FROM users WHERE id = ?', [targetTechId]);
      const tech = techRows?.[0];
      if (!tech || !isLabTechnicianRole(tech.role)) throw { status: 400, error: 'LAB_TECHNICIAN_REQUIRED' };
      const dept = (role === ROLES.ADMIN && req.body?.department) ? String(req.body.department) : tech.department;
      if (!dept) throw { status: 400, error: 'NO_DEPARTMENT', message: 'Bir bölüme atanmış olmalısınız.' };
      req.assertStockDepartment(dept);
      const cepDept = await resolveCepPoolDept(conn, itemId, dept); // shared CEP pool (e.g. 'Ortak'); lots keep using dept

      const balRows = await all(conn,
        'SELECT * FROM cep_depo_balances WHERE department = ? AND itemId = ? FOR UPDATE',
        [cepDept, itemId]);
      const bal = balRows?.[0];
      if (!bal || Number(bal.packQty) < packQtyNum) {
        throw { status: 409, error: 'INSUFFICIENT_CEP_BALANCE' };
      }

      const itemRows = await all(conn, 'SELECT * FROM item_definitions WHERE id = ?', [itemId]);
      const item = itemRows?.[0];
      if (!item) throw { status: 404, error: 'ITEM_NOT_FOUND' };
      const factor = resolveUnitFactor(item, null);
      const unitQtyNum = packQtyNum * factor;

      // Credit a lot
      let creditLotId = lotId || null;
      if (creditLotId) {
        const returnLots = await all(conn, 'SELECT id, itemId, department FROM lots WHERE id = ? AND itemId = ? FOR UPDATE', [creditLotId, itemId]);
        assertReturnLot(returnLots[0], itemId);
        req.assertStockLot(returnLots[0], dept);
        await run(conn, "UPDATE lots SET currentQuantity = currentQuantity + ?, status = 'ACTIVE', updatedBy = ? WHERE id = ?",
          [packQtyNum, req.user.username, creditLotId]);
      } else {
        // Pick latest active lot or create a RETURN lot
        const lots = await all(conn, "SELECT id FROM lots WHERE itemId = ? AND department = ? AND status IN ('ACTIVE','DEPLETED') ORDER BY receivedDate DESC LIMIT 1 FOR UPDATE", [itemId, dept]);
        if (lots.length) {
          creditLotId = lots[0].id;
          await run(conn, "UPDATE lots SET currentQuantity = currentQuantity + ?, status = 'ACTIVE', updatedBy = ? WHERE id = ?",
            [packQtyNum, req.user.username, creditLotId]);
        } else {
          creditLotId = generateId();
          await run(conn, `
            INSERT INTO lots (id, itemId, lotNumber, receivedDate, initialQuantity, currentQuantity, status, notes, createdBy, department)
            VALUES (?, ?, ?, CURDATE(), ?, ?, 'ACTIVE', ?, ?, ?)
          `, [creditLotId, itemId, 'RETURN-' + Date.now().toString().slice(-6), packQtyNum, packQtyNum, 'CEP DEPO return', req.user.username, dept]);
        }
      }

      const newPack = Math.max(0, Number(bal.packQty) - packQtyNum);
      const newUnit = Math.max(0, Number(bal.unitQty) - unitQtyNum);
      const newStatus = (newPack <= 0 && newUnit <= 0) ? 'ZERO' : 'ACTIVE';
      await run(conn, 'UPDATE cep_depo_balances SET packQty = ?, unitQty = ?, status = ? WHERE id = ?',
        [newPack, newUnit, newStatus, bal.id]);

      await run(conn, `
        INSERT INTO stock_movements
          (id, movementType, itemId, fromLocation, toLocation, packQty, unitQty,
           performedByUserId, performedByUsername, labTechnicianId, department, refId, notes)
        VALUES (?, 'RETURN_CEP', ?, 'CEP_DEPO', 'MAIN_DEPOT', ?, ?, ?, ?, ?, ?, ?, ?)
      `, [generateId(), itemId, packQtyNum, unitQtyNum, req.user.id, req.user.username, tech.id, cepDept, creditLotId, notes || null]);

      return { creditedLotId: creditLotId, balance: { packQty: newPack, unitQty: newUnit } };
    });

    res.json(result);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.error, message: error.message });
    console.error('CEP DEPO return error', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// GET /api/cep-depo/movements — unified ledger
app.get('/api/cep-depo/movements', authRequired, async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 500, 5000);
    const departments = await getUserDepartments(req.user.id, req.user.role);
    if (departments !== null && departments.length === 0) return res.json({ movements: [] });
    const deptFilter = buildDeptInClause(departments, 'm.department');
    const sql = `
      SELECT m.*, i.code AS itemCode, i.name AS itemName
      FROM stock_movements m
      LEFT JOIN item_definitions i ON i.id = m.itemId
      WHERE 1=1 ${deptFilter.clause}
      ORDER BY m.createdAt DESC
      LIMIT ${limit}
    `;
    const movements = await all(pool, sql, deptFilter.params);
    res.json({ movements });
  } catch (error) {
    console.error('Failed to list stock_movements', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// GET /api/cep-depo/distributions
app.get('/api/cep-depo/distributions', authRequired, async (req, res) => {
  try {
    const departments = await getUserDepartments(req.user.id, req.user.role);
    if (departments !== null && departments.length === 0) return res.json({ distributions: [] });
    const deptFilter = buildDeptInClause(departments, 'd.department');
    const sql = `
      SELECT d.*, i.code AS itemCode, i.name AS itemName
      FROM cep_depo_distributions d
      LEFT JOIN item_definitions i ON i.id = d.itemId
      WHERE 1=1 ${deptFilter.clause}
      ORDER BY d.distributedAt DESC
    `;
    const distributions = await all(pool, sql, deptFilter.params);
    res.json({ distributions });
  } catch (error) {
    console.error('Failed to list cep distributions', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// GET /api/cep-depo/consumptions
app.get('/api/cep-depo/consumptions', authRequired, async (req, res) => {
  try {
    const departments = await getUserDepartments(req.user.id, req.user.role);
    if (departments !== null && departments.length === 0) return res.json({ consumptions: [] });
    const deptFilter = buildDeptInClause(departments, 'c.department');
    const sql = `
      SELECT c.*, i.code AS itemCode, i.name AS itemName
      FROM cep_depo_consumptions c
      LEFT JOIN item_definitions i ON i.id = c.itemId
      WHERE 1=1 ${deptFilter.clause}
      ORDER BY c.performedAt DESC
    `;
    const consumptions = await all(pool, sql, deptFilter.params);
    res.json({ consumptions });
  } catch (error) {
    console.error('Failed to list cep consumptions', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// GET /api/lab-technicians — quick list of LAB_TECHNICIAN users (for distribute UI)
app.get('/api/lab-technicians', authRequired, async (_req, res) => {
  try {
    const users = await all(pool,
      "SELECT id, username, department FROM users WHERE role = 'LAB_TECHNICIAN' ORDER BY username");
    // Memberships (a technician may belong to several departments) so request forms can match the recipient.
    const memberRows = await all(pool, 'SELECT userId, department FROM user_departments');
    const byUser = new Map();
    for (const row of memberRows) {
      if (!byUser.has(row.userId)) byUser.set(row.userId, []);
      byUser.get(row.userId).push(row.department);
    }
    res.json({ users: users.map((u) => ({ ...u, departments: byUser.get(u.id) || [] })) });
  } catch (error) {
    console.error('Failed to list lab technicians', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// ============================================================
// DEPARTMENTS registry (runtime-editable name list; ADMIN manages)
// The stored value everywhere is the department NAME string.
// ============================================================

// GET /api/departments — list (all authed users; needed for dropdowns/labels)
app.get('/api/departments', authRequired, async (_req, res) => {
  try {
    const departments = await all(pool, 'SELECT id, name, active FROM departments ORDER BY name');
    res.json({ departments });
  } catch (error) {
    console.error('Failed to list departments', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// POST /api/departments — create a new department name (ADMIN)
app.post('/api/departments', authRequired, adminRequired, async (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'INVALID_INPUT', message: 'Bölüm adı zorunludur.' });
  if (!CANONICAL_DEPARTMENT_SET.has(name)) {
    return res.status(400).json({ error: 'INVALID_DEPARTMENT', message: 'Yalnızca tanımlı dört departman kullanılabilir.' });
  }
  try {
    const id = generateId();
    await run(pool, 'INSERT INTO departments (id, name, active) VALUES (?, ?, 1)', [id, name]);
    res.json({ department: { id, name, active: 1 } });
  } catch (error) {
    if (String(error?.code) === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'DEPARTMENT_EXISTS', message: 'Bu bölüm zaten var.' });
    console.error('Failed to create department', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// PUT /api/departments/:id — rename or activate/deactivate (ADMIN)
app.put('/api/departments/:id', authRequired, adminRequired, async (req, res) => {
  const { name, active } = req.body || {};
  const updates = [];
  const params = [];
  if (name !== undefined) {
    const cleanedName = String(name).trim();
    if (!CANONICAL_DEPARTMENT_SET.has(cleanedName)) {
      return res.status(400).json({ error: 'INVALID_DEPARTMENT', message: 'Yalnızca tanımlı dört departman kullanılabilir.' });
    }
    updates.push('name = ?');
    params.push(cleanedName);
  }
  if (active !== undefined) { updates.push('active = ?'); params.push(active ? 1 : 0); }
  if (!updates.length) return res.status(400).json({ error: 'INVALID_INPUT' });
  params.push(req.params.id);
  try {
    await run(pool, `UPDATE departments SET ${updates.join(', ')} WHERE id = ?`, params);
    res.json({ ok: true });
  } catch (error) {
    if (String(error?.code) === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'DEPARTMENT_EXISTS', message: 'Bu bölüm zaten var.' });
    console.error('Failed to update department', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// ============================================================
// RECEIPT PRICE EDIT (SATINAL_YONETICI + ADMIN)
// ============================================================

app.patch('/api/receipts/:receiptId', authRequired, canEditPrices, stockWriteScope, async (req, res) => {
  const { price, supplierFirmName } = req.body || {};
  try {
    await run(pool,
      'UPDATE receipts SET price = ?, supplierFirmName = ? WHERE receiptId = ?',
      [price != null ? Number(price) : null, supplierFirmName || null, req.params.receiptId]
    );
    const rows = await all(pool, 'SELECT * FROM receipts WHERE receiptId = ?', [req.params.receiptId]);
    if (!rows.length) return res.status(404).json({ error: 'NOT_FOUND' });
    res.json({ receipt: rows[0] });
  } catch (error) {
    console.error('Failed to update receipt price', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// ============================================================
// PRICE HISTORY (SATINAL_YONETICI + ADMIN)
// ============================================================

app.get('/api/price-history', authRequired, canViewPrices, async (req, res) => {
  const { itemId, startDate, endDate, supplierFirmName } = req.query;

  let sql = `
    SELECT
      r.receiptId,
      r.receivedAt,
      r.receivedBy,
      r.receivedQty,
      r.lotNo,
      r.expiryDate,
      r.invoiceNo,
      r.price,
      r.supplierFirmName,
      p.id AS purchaseId,
      p.requestNumber,
      p.itemId,
      p.itemName,
      p.itemCode,
      p.department,
      p.requestedBy,
      p.supplierName AS orderedSupplierName,
      p.poNumber,
      p.orderedQty,
      p.unitPrice AS orderedUnitPrice,
      p.status AS purchaseStatus,
      p.requestedAt
    FROM receipts r
    JOIN purchases p ON r.purchaseId = p.id
    WHERE 1=1
  `;
  const params = [];

  if (itemId) { sql += ' AND p.itemId = ?'; params.push(itemId); }
  if (startDate) { sql += ' AND r.receivedAt >= ?'; params.push(startDate); }
  if (endDate) { sql += ' AND r.receivedAt <= ?'; params.push(endDate + ' 23:59:59'); }
  if (supplierFirmName) { sql += ' AND r.supplierFirmName LIKE ?'; params.push('%' + supplierFirmName + '%'); }

  sql += ' ORDER BY r.receivedAt DESC';

  try {
    const records = await all(pool, sql, params);
    res.json({ records });
  } catch (error) {
    console.error('Failed to fetch price history', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// ============================================================
// USAGE SUMMARY — distribution-based, filterable by date range
// ============================================================

app.get('/api/usage-summary', authRequired, async (req, res) => {
  const { itemId, startDate, endDate, department } = req.query;

  let sql = `
    SELECT
      d.id,
      d.itemId,
      d.itemCode,
      d.itemName,
      d.department,
      d.quantity,
      d.receivedBy,
      d.purpose,
      d.distributedDate,
      d.distributedBy,
      d.status
    FROM distributions d
    WHERE d.status = 'COMPLETED'
  `;
  const params = [];

  if (itemId) { sql += ' AND d.itemId = ?'; params.push(itemId); }
  if (startDate) { sql += ' AND d.distributedDate >= ?'; params.push(startDate); }
  if (endDate) { sql += ' AND d.distributedDate <= ?'; params.push(endDate + ' 23:59:59'); }
  if (department) { sql += ' AND d.department = ?'; params.push(department); }

  sql += ' ORDER BY d.distributedDate DESC';

  try {
    const distributions = await all(pool, sql, params);

    const byItem = {};
    for (const row of distributions) {
      if (!byItem[row.itemId]) {
        byItem[row.itemId] = { itemId: row.itemId, itemCode: row.itemCode, itemName: row.itemName, totalQty: 0 };
      }
      byItem[row.itemId].totalQty += Number(row.quantity);
    }

    res.json({ distributions, summary: Object.values(byItem) });
  } catch (error) {
    console.error('Failed to fetch usage summary', error);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

// ============================================================
// SON 3 AY ANA DEPO ÇIKIŞI — her malzeme (kit) için ana depodan çıkan miktar
//   Kaynaklar (paket/kit cinsinden, lots üzerinden düşülenler):
//     1. distributions       → /api/distribute (bölüme veya CEP DEPO'ya yönlendirilen; İPTAL hariç)
//     2. cep_depo_distributions → /api/cep-depo/distribute ile doğrudan CEP DEPO'ya verilenler
//        (distributions üzerinden zaten geçenler tekrar sayılmaz)
//     3. usage_records       → /api/consume (ana depodan doğrudan tüketim)
//   Sadece ADMIN / SATINAL / SATINAL_LOJISTIK.
// ============================================================
app.get('/api/reports/main-depot-outflow', authRequired,
  requireRole([ROLES.ADMIN, ROLES.SATINAL, ROLES.SATINAL_LOJISTIK]),
  async (req, res) => {
    try {
      const months = 3;
      // ADMIN / SATINAL_LOJISTIK see every department; SATINAL only their own memberships.
      const memberships = await getUserDepartments(req.user.id, req.user.role);
      const allowedDepartments = memberships === null ? [...CANONICAL_DEPARTMENTS] : memberships;
      if (allowedDepartments.length === 0) {
        return res.json({ months, since: null, departments: [], department: null, items: [] });
      }
      // Optional ?department= narrows the report to one department (must be one the caller may see).
      const requested = typeof req.query.department === 'string' ? req.query.department.trim() : '';
      if (requested && !allowedDepartments.includes(requested)) {
        return res.status(403).json({ error: 'FORBIDDEN_DEPARTMENT', message: 'Bu bölümü görme yetkiniz yok.' });
      }
      // Outflow rows carry the exact department; main-warehouse stock is shared inside a pool group.
      const outDepts = requested ? [requested] : (memberships === null ? null : memberships);
      const stockDepts = requested ? expandLotDepartments([requested]) : expandLotDepartments(memberships);
      const scoped = (depts, col) => (depts === null ? '' : `AND ${col} IN (${depts.map(() => '?').join(',')})`);
      const inScope = (col) => scoped(col === 'l.department' ? stockDepts : outDepts, col);
      const paramsFor = (col) => (col === 'l.department' ? stockDepts : outDepts) || [];
      const rows = await all(pool, `
        SELECT
          id.id AS itemId, id.code, id.name, id.department, id.packageUnit, id.unit,
          COALESCE(dist.qty, 0) AS distributedQty,
          COALESCE(cep.qty, 0) AS cepDirectQty,
          COALESCE(cons.qty, 0) AS consumedQty,
          COALESCE(dist.qty, 0) + COALESCE(cep.qty, 0) + COALESCE(cons.qty, 0) AS totalQty,
          NULLIF(GREATEST(COALESCE(dist.lastAt, '1000-01-01'), COALESCE(cep.lastAt, '1000-01-01'), COALESCE(cons.lastAt, '1000-01-01')), '1000-01-01') AS lastOutAt,
          COALESCE(stk.available, 0) AS currentStock,
          id.ideal_stock, id.minStock
        FROM item_definitions id
        LEFT JOIN (
          SELECT d.itemId, SUM(d.quantity) AS qty, MAX(d.distributedDate) AS lastAt
          FROM distributions d
          WHERE d.status <> 'CANCELLED' AND d.distributedDate >= DATE_SUB(CURDATE(), INTERVAL ? MONTH) ${inScope('d.department')}
          GROUP BY d.itemId
        ) dist ON dist.itemId = id.id
        LEFT JOIN (
          SELECT c.itemId, SUM(c.packQty) AS qty, MAX(c.distributedAt) AS lastAt
          FROM cep_depo_distributions c
          WHERE c.distributedAt >= DATE_SUB(CURDATE(), INTERVAL ? MONTH) ${inScope('c.department')}
            AND NOT EXISTS (
              SELECT 1 FROM distributions d
              WHERE d.itemId = c.itemId
                AND d.purpose LIKE '%[CEP DEPO]%'
                AND d.distributedBy = c.distributedBy
                AND d.quantity = c.packQty
                AND ABS(TIMESTAMPDIFF(SECOND, d.distributedDate, c.distributedAt)) <= 10
            )
          GROUP BY c.itemId
        ) cep ON cep.itemId = id.id
        LEFT JOIN (
          SELECT u.itemId, SUM(u.quantityUsed) AS qty, MAX(u.usedAt) AS lastAt
          FROM usage_records u
          WHERE u.usedAt >= DATE_SUB(CURDATE(), INTERVAL ? MONTH) ${inScope('u.department')}
          GROUP BY u.itemId
        ) cons ON cons.itemId = id.id
        LEFT JOIN (
          SELECT l.itemId, SUM(CASE WHEN l.status = 'ACTIVE' AND l.currentQuantity > 0 AND (l.expiryDate IS NULL OR l.expiryDate >= CURDATE()) THEN l.currentQuantity ELSE 0 END) AS available
          FROM lots l WHERE 1 = 1 ${inScope('l.department')} GROUP BY l.itemId
        ) stk ON stk.itemId = id.id
        WHERE id.status = 'ACTIVE'
        ORDER BY totalQty DESC, id.name ASC
      `, [months, ...paramsFor('d.department'), months, ...paramsFor('c.department'), months, ...paramsFor('u.department'), ...paramsFor('l.department')]);

      const items = rows
        .filter((r) => outDepts === null || Number(r.totalQty) > 0 || Number(r.currentStock) > 0)
        .map((r) => ({
        ...r,
        distributedQty: Number(r.distributedQty),
        cepDirectQty: Number(r.cepDirectQty),
        consumedQty: Number(r.consumedQty),
        totalQty: Number(r.totalQty),
        monthlyAvg: Math.round((Number(r.totalQty) / months) * 100) / 100,
        currentStock: Number(r.currentStock)
      }));
      res.json({ months, departments: allowedDepartments, department: requested || null, since: new Date(new Date().setMonth(new Date().getMonth() - months)).toISOString().slice(0, 10), items });
    } catch (error) {
      console.error('Failed to build main depot outflow report', error);
      res.status(500).json({ error: 'SERVER_ERROR' });
    }
  });

// Serve frontend build in production
const distPath = path.join(__dirname, '..', 'dist');
app.use(express.static(distPath));
app.get('*', (req, res) => {
  if (!req.path.startsWith('/api')) {
    res.sendFile(path.join(distPath, 'index.html'));
  }
});

registerTenderReceipts(app, { pool, all, run, withTransaction, generateId, authRequired, isCanonicalDepartment });

const startServer = async () => {
  try {
    await ensureUsersTable();
    await pool.query('SELECT 1');
    // Fix any item_definitions rows with NULL status
    try {
      await pool.query("UPDATE item_definitions SET status = 'ACTIVE' WHERE status IS NULL");
    } catch (_) { /* ignore if table doesn't exist yet */ }
    // Price tracking columns (idempotent)
    await pool.execute('ALTER TABLE receipts ADD COLUMN price DECIMAL(12,4) NULL').catch(() => {});
    await pool.execute('ALTER TABLE receipts ADD COLUMN supplierFirmName VARCHAR(255) NULL').catch(() => {});
    await pool.execute('ALTER TABLE purchases ADD COLUMN unitPrice DECIMAL(12,4) NULL').catch(() => {});
    // One-time migration: ONAYLANDI → SIPARIS_VERILDI (order step removed)
    try {
      const [migResult] = await pool.query(
        "UPDATE purchases SET status = 'SIPARIS_VERILDI', orderedBy = approvedBy, orderedAt = approvedAt, orderedDate = approvedDate WHERE status = 'ONAYLANDI'"
      );
      if (migResult.affectedRows > 0) {
        console.log(`[migration] Converted ${migResult.affectedRows} ONAYLANDI → SIPARIS_VERILDI`);
      }
    } catch (e) { console.error('[migration] ONAYLANDI→SIPARIS_VERILDI failed:', e?.message); }
    // CEP DEPO tables / columns
    try { await ensureTenderReceiptsTable(pool); } catch (e) { console.error('[ensureTenderReceipts] failed:', e?.message || e); }
    try {
      await ensureCepDepoTables();
      console.log('[ensureCepDepo] CEP DEPO schema verified.');
    } catch (e) {
      console.error('[ensureCepDepo] Failed to ensure CEP DEPO schema:', e?.message || e);
    }
    console.log(`Connected to MySQL: ${MYSQL_HOST}:${MYSQL_PORT}/${MYSQL_DATABASE}`);
  } catch (error) {
    console.error('Failed to connect to MySQL. Check server/.env and ensure the database + tables exist.', error);
    process.exit(1);
  }

  app.listen(PORT, () => {
    console.log(`API server listening on port ${PORT}`);
  });
};

startServer();
