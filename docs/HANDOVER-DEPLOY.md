# Developer Handover — Deploy to Live

**Branch to deploy:** `claude/session-uqllzm`
**Repo:** `invetechs1/bassir-BOQ-AND-PROJECT-TRACKING-`
**Date:** 2026-11-29 · Bassir technical division

This is the single document to deploy all the work on the branch. Each feature was tested; details and per-feature notes are in the other files under `docs/`.

---

## How to deploy

```bash
git fetch origin
git checkout claude/session-uqllzm        # or merge it into your main branch
npm install                               # no new dependencies, safe to run
# restart the Node service (pm2 restart / systemctl restart ...)
```

- **`server.js` changed** → a real **service restart** is required (not just a browser refresh).
- Front-end files (`public/…`) are static → users should hard-refresh (Ctrl/Cmd+Shift+R).
- **No database/schema migration.** Storage stays as the existing JSON files; new data is additive and backward-safe (old records read with safe defaults).
- **No new npm dependencies.**

> Repo note: GitHub reports the repository moved to `bassir-BOQ-AND-PROJECT-TRACKING-`. Pushes still work via redirect; consider `git remote set-url origin https://github.com/invetechs1/bassir-BOQ-AND-PROJECT-TRACKING-.git`.

---

## Files changed

| File | What |
|---|---|
| `expenses/index.js` | **New module** — Project Costs / Expenses + profitability + **cumulative (incremental) approval & payment** + expense documents + material distribution; material expense can link to a warehouse material (`warehouseMaterialId`) |
| `public/expenses.html` | **New page** — expenses UI (entry, incremental approve/pay, charge-to, proof, 3 document slots, material distribution view); warehouse-material link on the material form; embed mode |
| `warehouse/index.js` | **New module** — Warehouse: materials, receipts (توريد), issues (صرف) per subcontractor/self, live stock, by-recipient, and invoice-vs-received reconciliation |
| `public/warehouse.html` | **New page** — warehouse UI (stock, movement ledger, receive, issue, by-recipient, materials); optional villa/unit on each issue |
| `matprod/index.js` | **New module** — Materials-vs-Productivity waste/theft analysis agent (workLogs productivity vs warehouse issues, standard rate per item+material, tolerance) |
| `public/matprod.html` | **New page** — المواد مقابل الإنتاجية UI (agent verdict + findings, per-recipient tables, standard-rate editing) |
| `public/index.html` | **Expenses & Warehouse embedded as in-app tabs** (iframe, no longer external pages); **dual Hijri+Gregorian certificate dates**; sub-certificate payments (edit/delete, dates, print); decimal prices; Finance role in user management; subcontractor contract + approval; Gregorian date pickers (all 9 date inputs) |
| `server.js` | Mounts the **Warehouse** and **Materials-vs-Productivity** modules; owner-only guard for sub-certificate approve/pay; new `finance` role; owner-only subcontractor approval |
| `saas/index.js`, `saas/tap.js` | Tap recurring (merchant-initiated) hardening |
| `public/saas/billing.html`, `public/saas/owner.html` | Gregorian (Miladi) dates |
| `docs/…` | Handover docs + a demo video |

The Expenses and Warehouse modules are **mounted from `server.js`** and are additive — they do not change the existing certificate/BOQ flows. Warehouse storage is a new per-project file `data/warehouse/<projectId>.json` (created on first use).

---

## What shipped (by feature)

### 1. Project Costs / Expenses module + profitability
A new page (menu: **💵 المصاريف والربحية**) where costs are tracked and compared to approved productivity, with a clear **profit/loss verdict**. It **feeds** the data; it is cost-tracking, not accounting. Any project manager can enter their project's expenses and see the verdict. Materials require a supplier tax invoice; subcontractor cost is aggregated automatically.
*Details: this file + `docs/handover-subcharge-expense.md`.*

### 2. Charge an expense to a subcontractor (auto-deduct)
When logging an expense you pick **ذاتي (own)** or **مقاول باطن (sub)**. A sub-charged expense is excluded from project cost and is **auto-deducted from that subcontractor's certificate** (with a "عليه كذا" notice), then marked settled so it is never deducted twice.
- Routes: `GET /api/projects/:id/sub-charges`, `POST …/sub-charges/settle`.
*Details: `docs/handover-subcharge-expense.md` (+ Arabic PDF).*

### 3. Expense approve-then-pay workflow (by role)
Correct sequence and separation of duties:
- **Project manager** enters the expense (no approval/payment fields on that form).
- **Owner/management** approves it **full or partial**, then records the payment and uploads the **bank transfer statement**.
- Route: `POST /api/projects/:id/expenses/:expId/review` (owner/management only; `403` for pm). Payment is rejected until approved.
*Details: `docs/handover-payment-proof.md`. Demo: `docs/videos/Bassir-Expense-Approval-Workflow.mp4`.*

### 4. Gregorian (Miladi) dates on subscription pages
`ar-SA` defaults to the Hijri calendar in browsers; pinned to Gregorian (`ar-SA-u-ca-gregory-nu-latn`) on the billing/owner pages. The rest of the app already stores/shows ISO Gregorian dates.

### 5. Decimal unit prices (10.5 no longer shown as 11)
Subcontractor/catalog unit prices were displayed rounded to a whole number. The value was always stored correctly; the display now uses 2 decimals (`fmtRate`).
*Details: `docs/handover-decimal-rate-fix.md`.*

### 6. Subcontractor-certificate payments: edit, dates, print, owner-only
On a subcontractor certificate:
- **Edit/delete** any recorded payment (e.g. change 10,000 → 8,000); totals and status (`paid` ⇄ `approved`) recompute.
- **Payment dates are shown** everywhere — the "المدفوع" column lists each payment as `📅 <date>: <amount>`, plus in the dialog and on the printed certificate ("الدفعات المصروفة للمقاول").
- **Owner-only**: approving, paying, and editing/deleting payments is limited to the company **owner (client)** and admin; **pm/pmo only submit**. Enforced in `server.js` (`subcontractor_approval_owner_only` / `subcontractor_payment_owner_only`), closing an earlier gap where editing/deleting a payment was unguarded.
*Details: `docs/handover-sub-payments-edit.md`.*

### 7. Three document slots on an expense
Adding an expense now has three separate, labeled upload slots:
- **📋 عرض السعر (Quotation)** — uploaded at entry.
- **🧾 فاتورة المصروف (Invoice)** — uploaded by the project manager **after the transfer**.
- **📦 كشف الاستلام (Delivery note)** — proof the materials were received.
All three are optional at entry and can be added later by editing the expense; the owner sees links to all three in the review dialog before approving/paying. The old "material requires an invoice at creation" rule was removed (the invoice arrives after the transfer). Legacy attachments are kept and shown under the invoice slot.
*Details: `docs/handover-expense-documents.md`.*

### 8. Finance role (upload payment voucher only)
A new **Finance (الماليّة)** role with its own username/password. A finance employee logs into the expenses page and can **only** record the payment and upload the **payment voucher / transfer receipt (سند الدفع / صورة الحوالة)** on an **approved** expense — they cannot enter expenses, approve, or edit anything else. Flow: PM enters → owner approves → finance uploads the voucher. The owner creates the finance user from **"👥 إدارة المستخدمين"** → role **الماليّة**. The review endpoint now guards per section (approval = admin/client/pmo; payment = admin/client/finance).
*Details: `docs/handover-finance-role.md`.*

### 9. Lock an approved expense for the project manager
Once an expense is **approved**, the project manager can no longer edit its data or delete it — they can only open it and upload documents (invoice / delivery note). Core-field changes from a non-approver are ignored server-side and the stored values kept; deletion of an approved expense is limited to the owner/admin. The PM's row shows a 📎 upload button (no delete), and the edit modal opens in documents-only mode (🔒 notice, core fields disabled).
*Details: `docs/handover-lock-approved-expense.md`.*

### 10. Subcontractor contract + owner approval
When the project manager adds a subcontractor, they **attach the contract** and click **"حفظ وإرسال للإدارة"**; the subcontractor becomes **pending**. The company owner reviews the contract and clicks **"✅ اعتماد المقاول"**. Only after approval can the subcontractor start work (the "build certificate" button is locked until then). Server-side, only the owner/admin can approve a subcontractor. Existing subcontractors have no status and are treated as approved (backward-safe).
*Details: `docs/handover-subcontractor-approval.md`.*

### 11. Project-manager pledge on a subcontractor claim
When the project manager submits a subcontractor claim, a pledge dialog appears — **"أتعهّد بصفتي مدير المشروع بصحّة ما ورد في مستخلص مقاول الباطن."** On **"✅ نعم، أتعهّد"** the claim goes to the subcontractor-claims page for management review, and the pledge (text, author, date) is recorded on the claim and printed on the certificate.
*Details: `docs/handover-sub-claim-pledge.md`.*

### 12. Material distribution & cost control
A new **📦 توزيع المواد ومراقبة التكلفة** view in the expenses page. Each material expense is linked to a BOQ item and a sink (subcontractor / self); the view shows **actual material cost per executed unit** vs an editable **target per unit**, flags over-budget items (🔴 with the waste amount), and shows **"المواد راحت وين؟"** — the distribution across subs and self, plus unassigned materials. Solves uncontrolled site-material consumption (e.g. painting costing 12 SAR/m² against a 6.5 target).
*Details: `docs/handover-material-distribution.md`.*

### 13. Tap recurring hardening
Tap adapter hardened for real monthly recurring charges (payment agreement + merchant-initiated charges). Keys are entered by you; sim/test/live modes supported.

### 14. Warehouse module (المستودع) — material quantity tracking
A new page (menu: **📦 المستودع**) that tracks materials by **quantity** (the expenses module tracks them by money). After purchase, a material is **received into the warehouse** (توريد); it is then **issued** (صرف) out, each issue assigned to a **subcontractor** or **self (ذاتي)** with the withdrawn quantity. The page shows:
- **Live stock** per material (`balance = received − issued`); an issue that exceeds the available balance is **blocked** server-side (`400` with a clear message), so you can never take out more than is in store.
- **حسب الجهة (من سحب كم؟)** — issued quantities grouped by recipient, so it is clear which subcontractor or self pulled how much of each material.
- Add materials once, then receive/issue; each issue can optionally be linked to a BOQ item.
- **Permissions**: managing the warehouse (add/receive/issue/delete) is the project team (admin/client/pmo/pm) with access to the project; others view only.
- Backend: `warehouse/index.js`, storage `data/warehouse/<projectId>.json`; routes under `/api/projects/:id/warehouse` (+ `/materials`, `/receipts`, `/issues`, and `DELETE /:kind/:itemId`).

### 15. Material-movement ledger + invoice reconciliation (حركة المواد)
A **🔀 حركة المواد** tab inside the warehouse page gives one row per material consolidating the whole flow:
**المشتراة (فواتير) → الوارد للمستودع → في المستودع + في الموقع**, plus a per-recipient breakdown of **who holds the material now** (each subcontractor / self with quantity).
- The **المشتراة (فواتير)** column comes from the expenses module: a material expense can now be **linked to a warehouse material** (a "صنف المستودع" dropdown on the material form). The warehouse GET aggregates purchased qty per linked material (`purchasedByMaterial`).
- The **فرق الشراء** column compares purchased vs received and flags any quantity **paid for but not received into the warehouse** (e.g. purchased 250, received 200 → **⚠ 50 لم يدخل**). Unlinked materials show **—** (no false gap). This directly answers "where did the site materials go" and surfaces leakage between the invoice and the store.
- Computed on existing data — no new storage; the only new stored field is the optional `warehouseMaterialId` on a material expense.

### 16. Gregorian (Miladi) date pickers across the app
The pages are `lang="ar"`, so Chrome rendered the native `<input type="date">` **picker** in the **Umm al-Qura (Hijri)** calendar for Saudi users — even though the stored value was always Gregorian ISO (`yyyy-mm-dd`). Every date input now carries `lang="en-GB"`, which forces the picker to the **Gregorian** calendar for all users while the pages stay Arabic/RTL. Covered: the expenses page (expense date, invoice date, transfer date — each labelled «ميلادي»), the warehouse page (receive/issue dates — labelled «ميلادي»), and all **9** date inputs in the main app (`index.html`: certificate date, work-log, blocker since/expected, approval, payment, sub-payment, project-doc, sub-certificate). Verified every input resolves to the `gregory` calendar. **Stored values are unchanged**; this is a display-only fix for the native picker. (The subscription/billing pages were already pinned to Gregorian — feature 4.)

### 17. Certificate date shown in both Hijri and Gregorian
Certificate (مستخلص) dates are stored as Gregorian ISO but are commonly read in Hijri on site. A `dualDate()` helper renders a stored date as both calendars — **`YYYY-MM-DD م · YYYY/MM/DD هـ`** (Umm al-Qura via `Intl`) — on the printed client certificate, the printed subcontractor certificate, and both certificate list tables. Display only; stored values stay Gregorian ISO and the date pickers remain Gregorian.

### 18. Cumulative (incremental) expense approval & payment
Approvals and payments now **accumulate** instead of overwriting, so an owner can approve a large expense in stages. Example: an expense of 222,432 approved 25,000 earlier; today the owner approves **30,000 more** and the dialog shows **the amount now (30,000)** and **total approved after save (55,000 of 222,432)**. Each approval adds an increment to the running `approvedAmount` (recorded in an `approvals[]` audit list) and the status flips to `approved_full` once the cumulative reaches the total. Likewise each transfer adds to the running `paidAmount` (`payments[]` list) and can never exceed the approved total. Finance sees **المعتمد / سبق تحويله / المتاح للتحويل** and transfers against the newly approved amount. Server blocks over-approval and over-payment; existing absolute values remain valid as the starting cumulative.
- Route unchanged: `POST /api/projects/:id/expenses/:expId/review` — now interprets `approvedAmount` / `paidAmount` as the **increment** to add.

### 19. Expenses & Warehouse open inside the system (embedded tabs)
The **💵 المصاريف** and **📦 المستودع** items were separate full pages reached by a redirect, which felt like leaving the app. They are now real in-app tabs: each shows a panel hosting its page in an `iframe` loaded with `?embed=1` and the current project; in embed mode the page hides its own standalone top bar, so the main system header + nav tabs stay in place like every other tab. The frame opens on the project the user is viewing and reloads automatically when the project is switched. Same-origin iframe shares the auth token (no re-login). The standalone `/expenses` and `/warehouse` URLs still work on their own.

### 20. In-app finance alert when an expense is approved
When the owner/admin approves an expense, the finance manager is alerted **while the system is open**. The expenses API returns an `awaitingPayment` summary (expenses approved with a remaining unpaid balance) plus a light `GET …/expenses/awaiting-payment` endpoint. The expenses page shows payers a banner — **"🔔 لديك N مصروف معتمد بانتظار التحويل — الإجمالي X"** — with the latest approval and a button that filters the list to those expenses, and polls every 25s so a fresh approval raises a toast (**"🔔 اعتمد <approver> مصروف «…» بمبلغ X — جاهز للتحويل"**) without a reload. Combined with feature 18, finance sees exactly the newly approved amount to transfer.

### 21. Materials-vs-Productivity waste/theft agent (المواد مقابل الإنتاجية)
A new page + analysis module that answers "is any subcontractor or self crew consuming more material than their output justifies?". For each recipient it takes the **productivity** attributed to their name from the project **daily logs** (`workLogs` quantity per BOQ item, by `subId` / self) and the **material** they withdrew from the **warehouse issues** linked to that BOQ item, computes the **actual rate = material ÷ productivity**, and compares it to an editable **standard rate** per (item, material) within a configurable **tolerance %**. A rule-based agent prints a verdict and per-finding Arabic report with severity (🔴 ≥50% / 🟠 ≥20% / 🟡 over-tolerance), e.g. a painter using 0.32 L/m² against a 0.25 standard → **+28%, 70 L excess — waste indicator**. Rows with no standard, no productivity, or material not linked to a BOQ item are shown but not flagged. Standards/tolerance are stored in `data/matprod/<id>.json`; setting them is owner/management only. Added as an embedded in-app tab.
- Routes: `GET /api/projects/:id/material-vs-productivity`, `POST …/matprod/std-rate`, `POST …/matprod/tolerance`.

### 22. Material issue tagged with the villa/unit
Just like the daily-productivity form, the warehouse **issue (صرف)** form now has an **optional unit selector** to record which villa/building the materials went to. The warehouse API returns the project's `villas` and `unitLabel`; the issue stores `villaNo`; the صرف log gains a column showing a 🏠 chip with the unit number (or — when unspecified), and the field/column label follows the project's unit type (فيلا/مبنى/وحدة). Backward-safe: older issues show — and are unaffected.

### 23. Per-villa waste analysis (Materials-vs-Productivity by unit)
The waste agent (21) can now be scoped **per villa/unit**, since both inputs carry the unit — productivity from `workLogs.villaNo` and material from `issues.villaNo`. `GET material-vs-productivity` accepts `?villa=<no>` to scope the whole analysis to one unit, and the response adds `villaStats` (number of over-limit cases per unit, computed in one pass) plus `unitLabel` and the active `villaFilter`. The page shows a **"تصفية حسب <unit>"** dropdown and a clickable chip row (🏠 <no> · N⚠ / ✅) that reveals which units concentrate the waste and filters the analysis to one; the verdict shows the active-unit scope. Example: filtering villa 455 shows a painter at 0.40 L/m² vs a 0.25 standard → 🔴 +60%, 60 L excess, while villa 403 is clean.

---

## Post-deploy smoke test

1. **Service restart** done; app loads; existing projects/certificates intact.
2. **Expenses page** opens from the menu; add an expense; verdict shows.
3. **Charge-to-sub**: log a sub-charged expense → it shows on that sub's certificate deduction, excluded from project cost.
4. **Expense review**: pm enters an expense → owner approves (partial) and uploads a transfer statement; pm cannot approve/pay.
5. **Sub-certificate payment**: owner records a payment → edit its amount → it updates; the table/print show the payment date(s); pm/pmo cannot pay.
6. **Dates** on billing/owner pages show Gregorian; a sub rate of `10.5` shows as `10.50`.
7. **Expense documents**: add an expense with only a **quotation** (no invoice) → it saves; edit it later to add the **invoice** and **delivery note** → they persist and the quotation is kept; the three links show in the table and the owner review dialog.
8. **Finance role**: the owner creates a finance user (role الماليّة) in user management; that user logs in → lands on the expenses page → can open an **approved** expense and upload the **payment voucher (سند الدفع)** only; it cannot add/approve/edit expenses, and cannot pay a still-pending one.
9. **Locked approved expense**: as the project manager, approve one of your expenses (as the owner), then as the PM open it → the core fields are disabled and there is no delete button, only document upload; sending an amount change is ignored, uploading an invoice/delivery note works.
10. **Subcontractor approval**: as the PM, add a subcontractor with a contract → "حفظ وإرسال للإدارة" → it shows ⏳ pending and the build button is locked; as the owner, open subcontractors → "✅ اعتماد المقاول" → the build button unlocks. A PM cannot self-approve (server returns 403).
11. **Material distribution**: add material expenses linked to a BOQ item (some own, some to a sub) → open **📦 توزيع المواد ومراقبة التكلفة** → set a target per unit → an over-target item shows 🔴 with the waste amount, the distribution shows the split across self/subs, and unassigned materials are flagged.
12. **Warehouse**: open **📦 المستودع** → under **🧾 الأصناف** add a material (e.g. دهان بلاستيك / لتر) → **📥 توريد** receive 200 → **📤 صرف** issue 120 to a subcontractor and 40 to ذاتي → the **📊 الرصيد الحالي** shows balance 40; try to issue 100 → it is **blocked** (not enough stock); **🏷 حسب الجهة** shows 120 under the sub and 40 under ذاتي.
13. **Movement ledger + invoice gap**: in the expenses page, add a material expense, pick the **صنف المستودع** = دهان بلاستيك with a covered quantity of 250 → open the warehouse **🔀 حركة المواد** tab → the row shows المشتراة (فواتير) 250, الوارد للمستودع 200, and **فرق الشراء = ⚠ 50 لم يدخل**; a material with no linked invoice shows **—** in those columns.
14. **Gregorian date pickers**: open any date field (expense date, certificate date, payment date, warehouse receive/issue date, …) → the calendar popup shows the **Gregorian (ميلادي)** months, not Hijri; the field value is `yyyy-mm-dd`. Check on a browser whose language/region is Saudi Arabia, where the Hijri picker used to appear.
15. **Dual certificate date**: open/print any certificate → "تاريخ المستخلص" shows both calendars, e.g. `2026-11-25 م · 1448/06/15 هـ`; the certificate list columns show both too.
16. **Cumulative approval**: as owner, open an expense and approve a partial amount (e.g. 25,000) → re-open it, choose "اعتماد مبلغ الآن" and enter 30,000 → the dialog previews "إجمالي المعتمد بعد الحفظ: 55,000"; save → the list shows "معتمد جزئي 55,000 من …". As finance, open it → "المتاح للتحويل" equals approved − paid; a transfer over that is rejected, and an approval beyond the expense total is rejected.
17. **Embedded tabs**: click **💵 المصاريف** then **📦 المستودع** → each opens **inside** the system (same header + nav tabs, no second top bar), on the project you are viewing; switch the project from the top selector while on the tab → the embedded page reloads on the new project.
18. **Finance alert**: as owner, approve an expense (partial or full); open the expenses page as a payer → a green banner shows "🔔 لديك N مصروف معتمد بانتظار التحويل"; approving another expense while the page stays open raises a toast within ~25s; the banner button filters the list to the awaiting-transfer expenses.
19. **Materials vs Productivity**: open **📊 المواد مقابل الإنتاجية** → it lists each subcontractor/self with their productivity (from daily logs) and the material they pulled (from warehouse issues linked to a BOQ item); set a standard rate for an item+material → a recipient whose actual rate exceeds it beyond the tolerance is flagged 🔴/🟠/🟡 with the excess quantity and appears in the agent report; one within tolerance shows ✅.
20. **Issue to a villa/unit**: in the warehouse **📤 صرف** form, pick a unit in the "فيلا/وحدة (اختياري)" selector and issue → the صرف log shows the 🏠 unit chip on that row; leaving it empty shows —; the label matches the project's unit type.
21. **Per-villa waste**: on **📊 المواد مقابل الإنتاجية**, issue the same material to two units with different productivity, set a standard rate → the chip row shows each unit as 🏠 <no> · N⚠ or ✅; click a flagged unit (or pick it in "تصفية حسب <unit>") → the whole analysis and verdict scope to that unit.

---

*Bassir — consolidated deploy handover. Branch: `claude/session-uqllzm`. No DB/schema migration, no new dependencies; restart the Node service after deploy.*
