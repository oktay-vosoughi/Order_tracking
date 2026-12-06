# UPDATE 2026-12-03 — LOT numarası düzenleme

## Summary
Lot Envanteri'ndeki "SKT Düzenle" penceresine LOT numarası alanı eklendi (başlık: "LOT / SKT Düzenle"). Sunucu `PUT /api/lots/:id` zaten `lotNumber` destekliyordu; UI hep `null` gönderiyordu. Değişmediyse `null` gönderilir (COALESCE ile eski değer kalır).

## Files touched
- src/LotInventory.jsx

## DB changes
Yok.

## Rollback
`git checkout src/LotInventory.jsx` (veya bu dosyadaki editLotNumberValue değişikliklerini geri al), frontend'i yeniden deploy et.

## Test steps
1. Lot Envanteri → malzeme → LOT detayı → Düzenle.
2. LOT numarasını değiştir, Kaydet; tabloda yeni numara görünmeli.
3. LOT numarasını boş bırak → Kaydet pasif olmalı.

## Risks
- Yetki: ADMIN / SATINAL_LOJISTIK / canReceive (değişmedi), departman kapsamı sunucuda uygulanır.
- LY-F064 import lot numarasını `LYF064-<kod>-<SKT>` ile eşleştirir; elle değiştirilen lot, sonraki Excel yüklemesinde eşleşmez ve yeni lot açılır (çift stok görünebilir).
