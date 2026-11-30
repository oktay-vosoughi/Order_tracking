# UPDATE 2026-11-30 — Shared "Ortak" CEP DEPO pool (Moleküler Mikro + Moleküler Genetik)

**Summary:** Selected items can now share one CEP DEPO pool across departments via
`item_definitions.cepPoolDepartment`. First use: 7 consumables (RT LTS 20/200/300µL, DNA saklama kutusu,
D200ST, DF1200ST, DF30ST) pooled under department `Ortak` for Mikro + Genetik.

**Files:** `server/index.js` (new `resolveCepPoolDept`, applied in receive-goods, `/cep-depo/distribute`,
request-block check, `/cep-depo/consume`, `/cep-depo/return`; boot `ensureColumn`),
`server/migrations/2026-11-30-shared-ortak-pool-mikro-genetik.sql` (prod data script).

**DB:** `item_definitions.cepPoolDepartment VARCHAR(150) NULL` (auto-added at boot); data per SQL script.

**Rollback:** `UPDATE item_definitions SET cepPoolDepartment=NULL ...`; restore balances from saved step-1 output.
Code is inert for items with NULL cepPoolDepartment.

**Test:** run SQL step 1 and confirm 7 items; run script; as Mikro user and as Genetik user open CEP DEPO →
see Ortak rows; consume from each → one balance decreases; new distribution to either lab lands in Ortak.

**Risks:** Sitogenetik not included. Item codes assumed = system codes from the PDF import (30389225 for 20µL
is inferred from the transition report). History rows of old distributions keep their original department.
Consumption history shows `Ortak` as department, with the acting technician still recorded.
