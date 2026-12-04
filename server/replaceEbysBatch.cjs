'use strict';

// One-off: replace one EBYS website batch (all lines still TALEP_EDILDI) with several new
// batches that carry the real EBYS Talep No values. Plan: server/data/ebys-replace-*.json
//   node server/replaceEbysBatch.cjs --plan server/data/ebys-replace-261119-110157.json            # dry-run (rolls back)
//   node server/replaceEbysBatch.cjs --plan server/data/ebys-replace-261119-110157.json --apply    # commit
// audit_log is never touched. Old rows are written to a JSON backup before --apply commits.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseTalepNo, buildReplacePlan } = require('./ebysBatchReplace.cjs');

const uuid = () => crypto.randomUUID();
const newBatchId = () => `TALEP-${uuid().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
const WANTED_COPY_COLS = ['itemId', 'itemCode', 'itemName', 'department', 'requestedBy', 'requestedFor', 'overrideReason', 'isCepDepoRequest', 'urgency', 'notes', 'customData'];

async function q(conn, sql, params = []) { const [rows] = await conn.query(sql, params); return rows; }

async function uniqueRequestNumber(conn, taken) {
  for (let i = 0; i < 50; i += 1) {
    const n = `REQ-${String(crypto.randomInt(0, 1000000)).padStart(6, '0')}`;
    if (taken.has(n)) continue;
    if ((await q(conn, 'SELECT 1 FROM purchases WHERE requestNumber = ? LIMIT 1', [n])).length) continue;
    taken.add(n);
    return n;
  }
  throw new Error('Benzersiz requestNumber üretilemedi');
}

// Runs inside a transaction owned by the caller (caller commits or rolls back).
async function execute(conn, cfg, actor = 'oktay') {
  const oldRows = await q(conn, 'SELECT * FROM purchases WHERE ebysBatchId = ? FOR UPDATE', [cfg.oldBatchId]);
  if (oldRows.length !== cfg.expectedOldRows) throw new Error(`Eski pakette ${oldRows.length} satır var, ${cfg.expectedOldRows} bekleniyordu`);
  const bad = oldRows.filter((r) => r.status !== 'TALEP_EDILDI' || r.isCepDepoRequest || r.ebysReference !== cfg.oldReference);
  if (bad.length) throw new Error(`Durumu/Talep No'su beklenenden farklı satırlar: ${bad.map((r) => r.requestNumber).join(', ')}`);
  const ids = oldRows.map((r) => r.id);
  const marks = ids.map(() => '?').join(',');
  const deps = {
    receipts: (await q(conn, `SELECT COUNT(*) n FROM receipts WHERE purchaseId IN (${marks})`, ids))[0].n,
    lots: (await q(conn, `SELECT COUNT(*) n FROM lots WHERE purchaseId IN (${marks})`, ids))[0].n,
    cepDistributions: (await q(conn, `SELECT COUNT(*) n FROM cep_depo_distributions WHERE purchaseId IN (${marks})`, ids))[0].n
  };
  if (deps.receipts || deps.lots || deps.cepDistributions) throw new Error(`Bağlı kayıt var, silinmez: ${JSON.stringify(deps)}`);
  const oldBatch = (await q(conn, 'SELECT * FROM ebys_batches WHERE id = ? FOR UPDATE', [cfg.oldBatchId]))[0];
  if (!oldBatch) throw new Error('Eski ebys_batches kaydı yok');
  if (oldBatch.approvedAt) throw new Error('Eski paket EBYS onaylı, değiştirilmez');

  // Prod schema can be older than dev: copy only columns that actually exist.
  const COPY_COLS = WANTED_COPY_COLS.filter((c) => c in oldRows[0]);
  const plan = buildReplacePlan(oldRows, cfg.batches);
  for (const { ref } of plan.batches) {
    const dup = (await q(conn, 'SELECT 1 FROM ebys_batches WHERE ebysReference = ? UNION SELECT 1 FROM purchases WHERE ebysReference = ? AND ebysBatchId <> ?', [ref, ref, cfg.oldBatchId])).length;
    if (dup) throw new Error(`Talep No zaten kullanılıyor: ${ref}`);
  }

  await q(conn, 'DELETE FROM purchases WHERE ebysBatchId = ?', [cfg.oldBatchId]);
  await q(conn, 'DELETE FROM ebys_batches WHERE id = ?', [cfg.oldBatchId]);

  const taken = new Set();
  const created = [];
  for (const { ref, lines } of plan.batches) {
    const batchId = newBatchId();
    const { requestDate, requestedAt } = parseTalepNo(ref);
    await q(conn, 'INSERT INTO ebys_batches (id, ebysReference, createdBy, createdAt) VALUES (?, ?, ?, ?)', [batchId, ref, oldBatch.createdBy || actor, requestedAt]);
    for (const { old, qty } of lines) {
      const requestNumber = await uniqueRequestNumber(conn, taken);
      const vals = COPY_COLS.map((c) => (old[c] !== null && typeof old[c] === 'object' ? JSON.stringify(old[c]) : old[c]));
      await q(conn, `INSERT INTO purchases (id, requestNumber, ${COPY_COLS.join(', ')}, requestedQty, requestedAt, requestDate, createdAt, status, ebysBatchId, ebysReference)
        VALUES (?, ?, ${COPY_COLS.map(() => '?').join(', ')}, ?, ?, ?, ?, 'TALEP_EDILDI', ?, ?)`,
        [uuid(), requestNumber, ...vals, qty, requestedAt, requestDate, requestedAt, batchId, ref]);
    }
    created.push({ ref, batchId, lines: lines.length });
  }
  const after = {
    oldRemaining: (await q(conn, 'SELECT COUNT(*) n FROM purchases WHERE ebysBatchId = ?', [cfg.oldBatchId]))[0].n,
    oldBatchRemaining: (await q(conn, 'SELECT COUNT(*) n FROM ebys_batches WHERE id = ?', [cfg.oldBatchId]))[0].n,
    newRows: (await q(conn, 'SELECT COUNT(*) n FROM purchases WHERE ebysBatchId IN (?)', [created.map((c) => c.batchId)]))[0].n
  };
  if (after.oldRemaining || after.oldBatchRemaining || after.newRows !== oldRows.length) throw new Error(`Sonuç doğrulaması başarısız: ${JSON.stringify(after)}`);
  return { copyCols: COPY_COLS, oldRows, oldBatch, created, qtyChanges: plan.qtyChanges, notes: [...new Set(oldRows.map((r) => r.notes || ''))] };
}

async function main() {
  const args = process.argv.slice(2);
  const planPath = args[args.indexOf('--plan') + 1];
  if (!args.includes('--plan') || !planPath) { console.error('--plan <dosya> zorunlu'); process.exit(1); }
  const apply = args.includes('--apply');
  require('dotenv').config({ path: path.join(__dirname, '.env') });
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2/promise');
  const cfg = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const conn = await mysql.createConnection({
    host: process.env.MYSQL_HOST, port: process.env.MYSQL_PORT, user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD, database: process.env.MYSQL_DATABASE, timezone: 'local', dateStrings: false
  });
  await conn.beginTransaction();
  try {
    const result = await execute(conn, cfg);
    console.log(`Eski paket: ${cfg.oldReference} (${cfg.oldBatchId}) — ${result.oldRows.length} satır silinecek`);
    result.created.forEach((c) => console.log(`  Yeni paket ${c.ref}  ${c.batchId}  ${c.lines} kalem`));
    console.log('Kopyalanan sütunlar:', result.copyCols.join(', '));
    console.log('Miktar farkları:'); result.qtyChanges.forEach((c) => console.log(`  ${c.ref} ${c.code} ${c.name}: ${c.from} -> ${c.to}`));
    console.log('Eski satırlardaki notes değerleri (yeni satırlara kopyalanır):', JSON.stringify(result.notes));
    if (!apply) { await conn.rollback(); console.log('\nDENEME: her şey geri alındı, veritabanı değişmedi. Uygulamak için --apply ekleyin.'); }
    else {
      const backup = path.join(process.cwd(), `ebys-replace-backup-${cfg.oldReference}.json`);
      fs.writeFileSync(backup, JSON.stringify({ oldBatch: result.oldBatch, oldRows: result.oldRows }, null, 2));
      await conn.commit();
      console.log(`\nUYGULANDI. Eski satırların yedeği: ${backup}`);
    }
  } catch (e) { await conn.rollback(); console.error('HATA, geri alındı:', e.message); process.exitCode = 1; }
  finally { await conn.end(); }
}

if (require.main === module) main();
module.exports = { execute };
