# UPDATE 2026-12-06 — Moleküler Mikro ana depo sıfırlama + yeni LY-F064 sayımı

## Summary
Prod (`order_Tracking`, medistok sunucusu) üzerinde Moleküler Mikro ana depo LOT'ları silindi ve
`02122026_Malzeme Sayım ve Stok Takip` sayım dosyası Lot sekmesinden yüklendi.
Kod değişikliği yok; sadece veri işlemi.

## Files touched
Yok (kod değişmedi). Yüklenen dosya: `02122026_Malzeme Sayım ve Stok Takip_duzeltilmis.xlsx`
(sıra 63 `BS-SY-MX24L-100` SKT hücresi `01.2027X36xn(12rxn) 12.2026X(12rxn)` →
`01.2027X36rxn 12.2026X(12rxn)`; `xn` yazım hatası, parser reddediyordu. Orijinal dosya değişmedi).

## DB changes
Yedek: `~/order_Tracking_pre-mikro-reset_20261206-192335.sql` (mysqldump --single-transaction, 2.7 MB).
Silme (tek transaction):
```sql
DELETE FROM lots WHERE department='Moleküler Mikro';   -- 138 satır
```
CASCADE ile giden: `distribution_lots` (22), `lot_adjustments` (4), `usage_records` (0), `counting_records`.
SET NULL: `receipts.lotId`, `waste_records.lotId`.
Dokunulmayanlar: `item_definitions` (Mikro 68 kalem kaldı), Genetik/Sitogenetik/Numune Kabul lotları,
tüm CEP DEPO tabloları (`cep_depo_balances` 228 satır öncesi/sonrası aynı; dağıtım 761, dağıtım-lot 790, tüketim 1008).
Yükleme sonrası: Mikro 79 lot, 65 kalem, toplam 3755 (Excel ile satır satır eşleşti).

## Rollback SQL
Tam geri dönüş (yükleme sonrası yazılan tüm veriyi de geri alır, dikkat):
```
mysql -u root -p order_Tracking < ~/order_Tracking_pre-mikro-reset_20261206-192335.sql
```
Hedefli geri dönüş (sadece Mikro lotları): yedekten `lots`, `distribution_lots`, `lot_adjustments`
tablolarını geçici DB'ye yükle, önce yeni Mikro lotlarını sil
(`DELETE FROM lots WHERE department='Moleküler Mikro'`), sonra eski Mikro lotlarını ve bağlı satırları
geçici DB'den INSERT ... SELECT ile geri kopyala (lots → distribution_lots/lot_adjustments sırasıyla).

## Test steps
1. `SELECT COUNT(*), SUM(currentQuantity) FROM lots WHERE department='Moleküler Mikro';` → 79 / 3755.
2. Kod+SKT+miktar karşılaştırması Excel ile yapıldı, fark yok.
3. CEP DEPO bakiye sayısı 228 (yedekle aynı).

## Risks
- Silinen Mikro lotlarına bağlı 22 `distribution_lots` ve 4 `lot_adjustments` kaydı geçmişten kayboldu
  (dağıtım kayıtlarının kendisi duruyor, "hangi lottan" bilgisi yok). Geri dönüş yedekten.
- Kodu olmayan kalemler addan üretilen kodla açıldı: `KODSUZ-O-NLU-K` (Önlük, 660),
  `KODSUZ-PURIFICATION-COLUMN-GML`.
- Sunucuda yedek ve `~/mikro_lots_after_import.tsv` duruyor; doğrulama süresi sonunda silinebilir.
