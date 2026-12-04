'use strict';

// Pure planning logic for replacing one EBYS website batch with several new ones.
// No DB access here: see replaceEbysBatch.cjs for the transactional runner.

function parseTalepNo(ref) {
  const m = /^(\d{2})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(String(ref || '').trim());
  if (!m) throw new Error(`Geçersiz Talep No: ${ref}`);
  const [, yy, mo, dd, hh, mi, ss] = m;
  return { requestDate: `20${yy}-${mo}-${dd}`, requestedAt: `20${yy}-${mo}-${dd} ${hh}:${mi}:${ss}` };
}

// oldRows: purchases of the batch being removed. batches: { newRef: { itemCode: qty } }.
// Every old row must be used exactly once and every planned code must exist exactly once.
function buildReplacePlan(oldRows, batches) {
  const byCode = new Map();
  for (const row of oldRows) {
    const code = String(row.itemCode || '').trim();
    if (!code) throw new Error(`Eski satırda itemCode yok: ${row.requestNumber}`);
    if (byCode.has(code)) throw new Error(`Eski pakette aynı kod iki kez var: ${code}`);
    byCode.set(code, row);
  }
  const used = new Set();
  const result = [];
  const qtyChanges = [];
  for (const [ref, lines] of Object.entries(batches)) {
    parseTalepNo(ref);
    const planned = [];
    for (const [code, qty] of Object.entries(lines)) {
      const old = byCode.get(code);
      if (!old) throw new Error(`${ref}: '${code}' kodu eski pakette yok`);
      if (used.has(code)) throw new Error(`${ref}: '${code}' birden fazla formda geçiyor`);
      if (!Number.isInteger(qty) || qty <= 0) throw new Error(`${ref}: '${code}' miktarı geçersiz`);
      used.add(code);
      planned.push({ old, qty });
      if (Number(old.requestedQty) !== qty) {
        qtyChanges.push({ ref, code, name: old.itemName, from: Number(old.requestedQty), to: qty });
      }
    }
    result.push({ ref, lines: planned });
  }
  const unused = [...byCode.keys()].filter((code) => !used.has(code));
  if (unused.length) throw new Error(`Eski paketteki şu kalemler hiçbir yeni formda yok: ${unused.join(', ')}`);
  return { batches: result, qtyChanges };
}

module.exports = { parseTalepNo, buildReplacePlan };
