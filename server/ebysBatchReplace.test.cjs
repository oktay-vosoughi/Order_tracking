'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { parseTalepNo, buildReplacePlan } = require('./ebysBatchReplace.cjs');
const cfg = require('./data/ebys-replace-261119-110157.json');

const PML = new Set(['672123', '672213', '672313']);
const oldRows = Object.values(cfg.batches).flatMap((lines) => Object.entries(lines).map(([code, qty], i) => ({
  id: `id-${code}`, requestNumber: `REQ-${code}`, itemCode: code, itemName: `Item ${code}`, requestedQty: PML.has(code) ? 1 : qty
})));

test('parseTalepNo reads date and time', () => {
  assert.deepEqual(parseTalepNo('261120-170219'), { requestDate: '2026-11-20', requestedAt: '2026-11-20 17:02:19' });
  assert.throws(() => parseTalepNo('abc'));
});

test('plan covers all 61 old rows once and reports only the 3 PML-RARA changes', () => {
  const plan = buildReplacePlan(oldRows, cfg.batches);
  assert.equal(oldRows.length, 61);
  assert.deepEqual(plan.batches.map((b) => b.lines.length), [12, 10, 12, 13, 14]);
  assert.deepEqual(plan.qtyChanges.map((c) => [c.code, c.from, c.to]).sort(), [['672123', 1, 2], ['672213', 1, 2], ['672313', 1, 2]]);
});

test('plan rejects leftover, unknown and duplicated codes', () => {
  assert.throws(() => buildReplacePlan(oldRows, { '261120-145726': { AB1298: 3 } }), /hiçbir yeni formda yok/);
  assert.throws(() => buildReplacePlan(oldRows, { ...cfg.batches, '261120-999999': { NOPE: 1 } }), /eski pakette yok/);
  assert.throws(() => buildReplacePlan(oldRows, { ...cfg.batches, '261120-999999': { AB1298: 1 } }), /birden fazla/);
});

test('execute replaces the batch inside a rolled-back transaction', async (t) => {
  let conn;
  try {
    require('dotenv').config({ path: path.join(__dirname, '.env') });
    const mysql = require('mysql2/promise');
    conn = await mysql.createConnection({ host: process.env.MYSQL_HOST, port: process.env.MYSQL_PORT, user: process.env.MYSQL_USER, password: process.env.MYSQL_PASSWORD, database: process.env.MYSQL_DATABASE });
  } catch { return t.skip('MySQL yok'); }
  const { execute } = require('./replaceEbysBatch.cjs');
  await conn.beginTransaction();
  try {
    await conn.query("INSERT INTO item_definitions (id, code, name) VALUES ('test-item-x', 'TEST-ITEM-X', 'Test item')");
    await conn.query("INSERT INTO ebys_batches (id, ebysReference, createdBy) VALUES ('TEST-OLD-BATCH', '261119-110157', 'nilgun')");
    for (const r of oldRows) {
      await conn.query("INSERT INTO purchases (id, requestNumber, itemId, itemCode, itemName, department, requestedQty, requestedBy, requestDate, status, ebysBatchId, ebysReference, customData) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [r.id, `TST-${r.itemCode}`.slice(0, 60), 'test-item-x', r.itemCode, r.itemName, 'Moleküler Genetik', r.requestedQty, 'nilgun', '2026-11-19', 'TALEP_EDILDI', 'TEST-OLD-BATCH', '261119-110157', JSON.stringify({ a: 1 })]);
    }
    const res = await execute(conn, { ...cfg, oldBatchId: 'TEST-OLD-BATCH' });
    assert.equal(res.created.length, 5);
    const [rows] = await conn.query("SELECT ebysReference, COUNT(*) n, MIN(requestDate) d FROM purchases WHERE ebysBatchId IN (?) GROUP BY ebysReference ORDER BY ebysReference", [res.created.map((c) => c.batchId)]);
    assert.deepEqual(rows.map((r) => r.n), [12, 10, 12, 13, 14]);
    const [[cd]] = await conn.query("SELECT customData FROM purchases WHERE ebysBatchId = ? LIMIT 1", [res.created[0].batchId]);
    assert.deepEqual(cd.customData, { a: 1 });
    const [[{ n }]] = await conn.query("SELECT COUNT(*) n FROM purchases WHERE ebysBatchId='TEST-OLD-BATCH'");
    assert.equal(n, 0);
  } finally { await conn.rollback(); await conn.end(); }
});
