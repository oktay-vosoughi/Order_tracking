-- ============================================================================
-- Ortak CEP DEPO havuzu: Moleküler Mikro + Moleküler Genetik (7 kalem)
-- Date: 2026-11-30.  Run on PRODUCTION AFTER deploying the code that adds
-- item_definitions.cepPoolDepartment (server boot creates the column — restart pm2 first).
-- Review the step-1 SELECTs before running the rest. Idempotent (safe to re-run).
-- ============================================================================

-- 1) INSPECT — expect 7 items. If a code is missing, fix the list below before continuing.
SELECT id, code, name, department, isGlobal FROM item_definitions
WHERE code IN ('30389225','30389239','30389254','5042022C','F171301','F171803','F171303');
SELECT b.department, i.code, i.name, b.packQty, b.unitQty, b.status
FROM cep_depo_balances b JOIN item_definitions i ON i.id = b.itemId
WHERE i.code IN ('30389225','30389239','30389254','5042022C','F171301','F171803','F171303')
ORDER BY i.code, b.department;
SELECT department, COUNT(*) AS users FROM user_departments
WHERE department IN ('Moleküler Mikro','Moleküler Genetik') GROUP BY department;

START TRANSACTION;

-- 2) Register the shared pool department.
INSERT IGNORE INTO departments (id, name, active) VALUES (LOWER(REPLACE(UUID(),'-','')), 'Ortak', 1);

-- 3) Route these items to the shared pool (code reads cepPoolDepartment).
UPDATE item_definitions SET cepPoolDepartment = 'Ortak'
WHERE code IN ('30389225','30389239','30389254','5042022C','F171301','F171803','F171303');

-- 4) Visibility: tag items to Ortak + both labs (keeps them visible in Stok / LOT Stok).
INSERT IGNORE INTO item_departments (itemDefinitionId, department)
SELECT i.id, d.name FROM item_definitions i
JOIN (SELECT 'Ortak' AS name UNION SELECT 'Moleküler Mikro' UNION SELECT 'Moleküler Genetik') d
WHERE i.code IN ('30389225','30389239','30389254','5042022C','F171301','F171803','F171303');

-- 5) Users of both labs may see the Ortak pool in CEP DEPO.
INSERT IGNORE INTO user_departments (userId, department)
SELECT DISTINCT userId, 'Ortak' FROM user_departments
WHERE department IN ('Moleküler Mikro','Moleküler Genetik');

-- 6) Merge existing Mikro + Genetik balances for these items into the Ortak row, then remove the old rows.
INSERT INTO cep_depo_balances (id, department, itemId, packQty, unitQty, status, consumptionUnitType)
SELECT LOWER(REPLACE(UUID(),'-','')), 'Ortak', b.itemId, SUM(b.packQty), SUM(b.unitQty),
       CASE WHEN SUM(b.packQty) > 0 OR SUM(b.unitQty) > 0 THEN 'ACTIVE' ELSE 'ZERO' END,
       MAX(b.consumptionUnitType)
FROM cep_depo_balances b JOIN item_definitions i ON i.id = b.itemId
WHERE b.department IN ('Moleküler Mikro','Moleküler Genetik')
  AND i.code IN ('30389225','30389239','30389254','5042022C','F171301','F171803','F171303')
GROUP BY b.itemId
ON DUPLICATE KEY UPDATE packQty = packQty + VALUES(packQty), unitQty = unitQty + VALUES(unitQty),
  status = IF(packQty > 0 OR unitQty > 0, 'ACTIVE', 'ZERO');

DELETE b FROM cep_depo_balances b JOIN item_definitions i ON i.id = b.itemId
WHERE b.department IN ('Moleküler Mikro','Moleküler Genetik')
  AND i.code IN ('30389225','30389239','30389254','5042022C','F171301','F171803','F171303');

-- 7) VERIFY
SELECT b.department, i.code, i.name, b.packQty, b.unitQty, b.status
FROM cep_depo_balances b JOIN item_definitions i ON i.id = b.itemId
WHERE i.code IN ('30389225','30389239','30389254','5042022C','F171301','F171803','F171303')
ORDER BY i.code, b.department;

COMMIT;  -- if step 7 looks wrong, run ROLLBACK instead (before COMMIT).

-- ROLLBACK (after COMMIT; needs the step-1 balance output saved):
--   UPDATE item_definitions SET cepPoolDepartment = NULL WHERE code IN (...same 7...);
--   re-insert the Mikro/Genetik balance rows from the saved step-1 output; DELETE the 'Ortak' rows.
