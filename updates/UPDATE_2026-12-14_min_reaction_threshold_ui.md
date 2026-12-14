# UPDATE 2026-12-14 — Min Reaksiyon Eşiği UI'da etkisizdi

## Özet
"Düzelt" diyaloğundan girilen Min Reaksiyon Eşiği DB'ye kaydediliyordu, fakat
`GET /api/unified-stock` bu kolonu döndürmüyordu. Sonuç:
- CEP DEPO "Malzeme İste" ekranı eşiği hep varsayılan 3 kabul ediyordu; kalan reaksiyon
  ≥ 3 ise "Talebi Oluştur" butonu kapalı kalıyordu (sunucu aslında izin verecekti).
- Düzelt diyaloğu tekrar açıldığında eşik alanı boş geliyordu (kaydedilmemiş gibi görünüyordu).

## Değişiklik
- `server/index.js` — `/api/unified-stock` SELECT'ine `id.minReactionThreshold` eklendi.

## DB
Yok.

## Rollback
Eklenen satırı kaldırın.

## Test
1. Admin: reaksiyon birimli bir malzemede Düzelt → eşik 10 → kaydet; tekrar açınca 10 görünmeli.
2. Lab teknisyeni: bölüm CEP DEPO'da 5 reaksiyon kalan bu malzeme için Malzeme İste →
   "Kalan 5 reaksiyon · Talep eşiği 10", buton aktif, talep oluşmalı.

## Risk
Düşük; yalnızca okuma sorgusuna bir kolon eklendi.

---

# Ek: SİTOGENETİK, Ortak havuzlu malzemeleri (ör. D200ST) talep edemiyordu

## Özet
`resolveCepPoolDept` için `cepPoolDepartment='Ortak'` olan malzemeler HER bölümü Ortak havuza
yönlendiriyordu. SİTOGENETİK'in kendi CEP DEPO'su 0 olsa bile talep kontrolü Ortak bakiyesine
(Mikro+Genetik stoğu) bakıp `CEP_DEPO_HAS_STOCK` dönüyordu. Ortak havuz yalnızca Mikro+Genetik
için tasarlanmıştı (UPDATE_2026-11-30: "Sitogenetik not included").

## Değişiklik
- `server/index.js` `resolveCepPoolDept`: yalnızca shared stock grubundaki bölümler
  (`poolMembers(dept).length >= 2` → Moleküler Genetik, Moleküler Mikro) Ortak'a yönlendirilir.
  SİTOGENETİK / Numune Kabul kendi bölüm bakiyesini kullanır (talep, dağıtım, tüketim, iade).

## Veri kontrolü (prod)
30.11'den beri SİTOGENETİK'e yapılmış dağıtım/tüketim Ortak'a yazılmış olabilir:
```sql
SELECT m.createdAt, m.movementType, i.code, m.packQty, m.unitQty, u.username, u.department
FROM stock_movements m
JOIN item_definitions i ON i.id = m.itemId
LEFT JOIN users u ON u.id = m.labTechnicianId
WHERE m.department = 'Ortak' AND u.department NOT IN ('Moleküler Genetik','Moleküler Mikro')
ORDER BY m.createdAt;
```
Satır dönerse o miktarlar Ortak'tan SİTOGENETİK bakiyesine elle taşınmalı.

## Rollback
`resolveCepPoolDept` ilk satırını `if (!itemId) return dept;` olarak geri alın.
