# 2026-12-22 — SATINAL/ADMIN için "Depo Çıkış Talebi" (Satın Alma Talebi'nden ayrı)

## Özet
Satın Alma Talebi (tedarikçiden sipariş) yanında, ana depodan bölüme malzeme çıkışı için ayrı "Depo Çıkış Talebi".
Teknisyen CEP DEPO talebiyle aynı akış: `POST /api/purchases` (isCepDepoRequest, requestedFor=teslim alacak teknisyen).
Ekranlarda iki tür farklı adlandırıldı (butonlar, modal başlıkları, stok listesi).

## Dosyalar
`src/App.jsx` (requestMode, butonlar, modal), `server/index.js` (`GET /api/lab-technicians` artık `departments` döner).

## DB değişikliği / rollback
Yok. Rollback: commit'i geri al.

## Test
ADMIN ile requestedFor=tekniker, bölüm=SİTOGENETİK → talep CEP talebi olarak oluştu; yanlış bölüm → 409. Elle: SATINAL ile
Depo Çıkış Talebi aç → CEP DEPO/Dağıtım'da görünmeli.

## Riskler
Başkası adına talepte sunucu gerekçe istediği için boşsa varsayılan gerekçe yazılır; REQUEST_OVERRIDE hareketi loglanır.
