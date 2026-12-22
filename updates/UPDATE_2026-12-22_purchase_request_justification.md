# 2026-12-22 — Stok ideal seviyenin altında değilken satın alma talebi: zorunlu gerekçe

## Davranış
- `POST /api/purchases` (CEP DEPO dışı satın alma talepleri): talebin bölümündeki kullanılabilir stok
  (ACTIVE, SKT geçmemiş lotlar) `ideal_stock` (yoksa `minStock`) seviyesinin altında DEĞİLSE ve stok 0 değilse,
  `stockJustification` zorunludur. Yoksa `409 JUSTIFICATION_REQUIRED` döner.
- Arayüz bu hatayı yakalar ve "Gerekçe zorunlu" penceresini açar; gerekçeyle talep tekrar gönderilir.
- CEP DEPO talepleri (lab teknisyeni / başkası adına) bu kuraldan etkilenmez.

## Kayıt
- `purchases` tablosuna (açılışta `ensureColumn` ile eklenir): `stockJustification` TEXT, `stockAtRequest`, `idealAtRequest`.

## Görüntüleme
- Talepler sekmesi → "Gerekçeli talepler (N)" butonu (`quickView = 'justified'`); gerekçe ve talep anı stok/ideal
  değerleri satırlarda da gösterilir.

## Testler
- `server/purchaseRequestPolicy.test.cjs` (`evaluateStockJustification`), `src/mobileUi.test.mjs`.
