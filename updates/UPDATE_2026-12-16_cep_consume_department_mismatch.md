# UPDATE 2026-12-16 — CEP DEPO tüketim: "İşlem, alıcı ve sipariş departmanları aynı olmalıdır"

## Özet
Birden fazla bölüme üye teknisyen (ör. users.department = Moleküler Genetik, ayrıca Moleküler
Mikro üyesi), kendi ana bölümü dışındaki bir bölümün CEP DEPO kartından tüketim kaydedince
`stockWriteScope` gövdedeki `department` (Mikro) ile `users.department`'ı (Genetik) karşılaştırıp
409 `DEPARTMENT_MISMATCH` dönüyordu. 2026-11-11 düzeltmesi yalnızca route'u değiştirmişti;
istek route'a hiç ulaşmıyordu. Aynı sebeple "Ortak" havuz satırlarından tüketim de başarısızdı.

## Değişiklik
- `server/stockWriteScope.cjs` (`/api/cep-depo/consume`, `/api/cep-depo/return`):
  gövdedeki `department` çağıranın üyeliklerinden biriyse (veya ADMIN ise) o bölüm kullanılır;
  değilse eski davranış (users.department; farklıysa 409).
  `Ortak` gibi gerçek bölüm olmayan havuz adı, çağıranın Genetik/Mikro üyeliğine çevrilir;
  route `resolveCepPoolDept` ile tekrar Ortak bakiyesine yönlendirir.
- `server/stockWriteScope.test.cjs`: 2 yeni test.

## DB
Yok.

## Rollback
`git revert` bu commit.

## Test
1. Genetik + Mikro üyesi teknisyen → Tüketim Kaydet → Mikro kartı (ör. Artus EBV) → 1 kutu → başarılı,
   yalnızca Mikro bakiyesi düşer.
2. Aynı teknisyen Ortak satırından (ör. D200ST) tüketim → Ortak bakiyesi düşer.
3. Üye olmadığı bölüm gönderilirse hâlâ reddedilir.

## Risk
Düşük. İade ekranı bölüm göndermiyor; çoklu bölümlü teknisyenin iadesi hâlâ users.department
bakiyesine yazılır (ayrı konu).
