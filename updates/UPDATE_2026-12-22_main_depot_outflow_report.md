# 2026-12-22 — Son 3 ay ana depo çıkışı raporu (kit bazında)

## Özet
ADMIN, SATINAL ve SATINAL_LOJISTIK için yeni "Son 3 Ay Çıkış" sekmesi: her malzeme için son 3 ayda ana depodan
çıkan miktar (koli/paket cinsinden), aylık ortalama, kaynak kırılımı, güncel stok ve son çıkış tarihi. Excel çıktısı var.

## Çıkış kaynakları (tekrar sayılmaz)
1. `distributions` (iptal hariç) — `/api/distribute` ile bölüme / CEP DEPO'ya verilenler
2. `cep_depo_distributions` — `/api/cep-depo/distribute` ile doğrudan verilenler; `distributions` üzerinden
   geçenler (`purpose LIKE '%[CEP DEPO]%'`, aynı kullanıcı/miktar, ±10 sn) hariç tutulur
3. `usage_records` — `/api/consume` ile ana depodan doğrudan tüketim

## Yetki / bölüm kuralı
`GET /api/reports/main-depot-outflow` → ADMIN, SATINAL, SATINAL_LOJISTIK (diğer roller 403).
ADMIN ve SATINAL_LOJISTIK tüm bölümleri görür; SATINAL yalnızca `user_departments` üyelikleri
(ortak Genetik/Mikro havuzu genişletilerek) kadarını görür.

## Bölüme göre ayrım
`?department=<bölüm>` ile tek bölüme daraltılır (arayüzde bölüm seçici). Çıkışlar tam bölüm adıyla, ana depo stoğu ortak Genetik/Mikro havuzu
genişletilerek hesaplanır. Yetkisiz bölüm istenirse 403 `FORBIDDEN_DEPARTMENT`. Yanıt, kullanıcının görebildiği bölüm listesini de döner.

## Dosyalar
`server/index.js`, `src/api.js` (`fetchMainDepotOutflow`), `src/MainDepotOutflow.jsx` (yeni), `src/App.jsx` (sekme + menü).

## DB değişikliği / rollback
Yok (salt okuma). Rollback: commit'i geri al.

## Test
Yerelde ADMIN → 200 (5 malzeme çıkışlı), SATINAL (üyeliksiz) → boş liste, LAB_TECHNICIAN → 403.
Elle: Son 3 Ay Çıkış sekmesinde toplamları Dağıtım/CEP DEPO kayıtlarıyla karşılaştır.

## Riskler
Dedupe sezgisel (aynı saniye civarı + aynı miktar); nadir durumda ikisi çakışırsa CEP kalemi bir kez eksik sayılabilir.
Miktar paket/koli cinsinden; reaksiyon alt birimi ayrı gösterilmiyor.
