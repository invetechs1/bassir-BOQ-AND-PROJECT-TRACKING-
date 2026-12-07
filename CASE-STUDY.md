# Azoom — BOQ & Construction Project Tracking System
### Case Study

---

## Overview

Azoom is a multi-tenant web platform that runs a construction company's entire billing and site-tracking workflow: Bills of Quantities (BOQ), progress certificates (مستخلصات), site daily logs, obstacle/delay tracking, warehouse materials, sub-contractor pricing, and profitability analysis — all enforced server-side, usable from a phone on a job site, and installable as a PWA with zero app-store dependency.

It serves multiple construction companies, each with its own projects, staff, and price books, on a single self-hosted Node.js/Express server with no external database — just per-project, per-module JSON files, chosen deliberately for a client who needed something a small VPS could run and a non-technical owner could back up with one button.

| | |
|---|---|
| **Stack** | Node.js + Express, JWT auth, bcrypt, flat-file JSON storage, vanilla JS/HTML frontend (no framework/build step) |
| **Users** | System admin, company owner (client), projects manager, project manager — each with server-enforced permissions |
| **Languages** | Full Arabic (RTL) and English (LTR), switchable live |
| **Deployment** | Docker image on a VPS, behind Nginx + Let's Encrypt |
| **Access** | Any device browser; installable to the home screen as a PWA, with read-only offline access |

---

## The Problem

Before Azoom, the company tracked quantities, progress billing, and site productivity across spreadsheets and paper. That produced three recurring failures that show up in almost every mid-size contractor:

1. **Billing drift** — site engineers would claim progress that consultants hadn't actually signed off on, so certificates (مستخلصات) sometimes billed quantities the client could reject later, with no paper trail to settle the dispute.
2. **Invisible losses** — materials issued to sub-contractors, and the rates those subs were actually charging per unit, were never compared against what the company was being paid — so a sub could be quietly running a job at a loss to the main contractor without anyone noticing until the project closed.
3. **No accountability for approvals** — once an expense or a quantity was "approved," there was no way to safely correct a mistake without editing history directly, which meant either genuine errors went uncorrected or got fixed by quietly overwriting records with no audit trail.

The system needed to make the money flow **provable**, not just recorded.

---

## Role & Approach

This was built and hardened iteratively, module by module, directly against real production data and real bug reports from the company's own day-to-day use — not built once from a spec and shipped. Each round followed the same loop:

1. Understand the real workflow (often from a written handover doc describing exactly how the business works).
2. Implement the backend rule first, enforced server-side (never trust the client for money or approvals).
3. Build the UI around that rule, in both Arabic and English.
4. Write real tests (API-level and full headless-browser tests) reproducing the spec's own worked examples by hand before trusting the output.
5. Build and smoke-test a Docker image, then deploy.

A recurring discipline throughout: when something looked like a bug, check the raw stored JSON before concluding it was a code defect rather than bad test data — this caught several false alarms and kept a couple of real ones (see *Challenges*, below).

---

## The Solution

### 1. A consultant approval gate on every quantity
A site engineer enters executed quantity, but it sits as **"Executed — pending consultant approval"** and cannot be billed. Only when the office uploads the consultant's **signed receipt (AR)** does it flip to **"Approved,"** and only approved quantity can ever enter a certificate. This is enforced on the server, not just hidden in the UI — so it can't be bypassed even by calling the API directly.

A dedicated **consultant-receipt audit report** then cross-checks three numbers side by side — what the engineer entered, what the consultant signed, what got billed — and flags any mismatch in red, with the signed receipt attached as evidence.

### 2. A full certificate (مستخلص) approval cycle
Project managers submit a certificate with all supporting files attached; a reviewer (projects manager / owner / admin) approves or sends it back with a written reason; approval triggers an auto-numbered tax invoice. A project manager cannot approve their own certificate, delete an approved one, or record a payment — enforced server-side.

### 3. Reversible approvals, safely
Because approvals touch real money, a "Redo/undo" feature lets an **admin only** reverse specific past approval transactions (not just the latest one), with a mandatory written reason and a live preview of the resulting status — while a hard server-side rule blocks ever dropping an expense's approved amount below what's already been paid out. Building this also surfaced and closed a real pre-existing gap: a client-role account could previously edit an already-paid expense's amount downward and silently shrink its paid total.

### 4. Warehouse batch costing
Materials are tracked by batch: the same material name issued at a different unit price becomes its own batch row, so every issue is costed at what was actually paid for *that* batch — not a blended average that hides price increases.

### 5. Sub-contractor margin visibility (SubPrices + Unit Cost)
Every BOQ item has an admin-approved rate for what a sub-contractor is paid, compared against what the client pays for that item, minus the materials the warehouse issued for it (materials are 100% company-borne, so they always count against margin, whether the crew that used them was in-house or sub-contracted). This is extended into a full per-executor leaderboard, worst-margin-first, so a loss-making item or sub surfaces immediately instead of at project close.

### 6. Overhead allocation
Indirect costs for a period (salaries, rent, tools, misc — excluding materials and sub-charged costs) are allocated across executed BOQ items by value share, turning each item's raw margin into a true net profit/loss figure, restricted to roles that should see salary data (owner/admin/PMO — explicitly not PM or finance).

### 7. WIR-gated material consumption
Materials can't be marked consumed against an item until the relevant Work Inspection Request is confirmed — closing a gap where materials could be logged as "used" before the work they belonged to was even verified, with a multi-claimant check to catch the same WIR being consumed against two items at once.

### 8. Full bilingual experience
Every module — including ones that had no localization at all before this work — supports live Arabic/English switching, including correct **bidi handling** for mixed numeric/Arabic strings (Arabic text embedding a left-to-right fraction like "3/5" needs Unicode directional isolates, or the two numbers visually swap places).

### 9. Field-usable PWA
Installs to the home screen on Android/iPhone with no app store; works offline in read-only mode when site connectivity drops, syncing automatically on reconnect. Daily site photos are compressed client-side before upload so they work on weak site networks.

---

## Impact

- **Money can no longer leave the system silently.** Every approval, reversal, and payment is attributed to a named user with a timestamp, and the server — not the UI — is what blocks the dangerous edits.
- **Losses surface during the project, not after.** The per-executor and per-item margin views turn what used to be an end-of-project surprise into something a PM can see in real time.
- **One system, every device.** From office desktop to a site engineer's phone, with the same server-enforced rules either way.
- **Runs on infrastructure the client can actually own and back up** — a single Docker container, no managed database, a one-button JSON export.

---

## Challenges & How They Were Solved

- **"The redo button still lets a client reduce a paid expense."** Traced to an unrelated edit route that let a `client`-role account silently shrink `paidAmount` through a normal amount edit, not through the Redo feature itself. Fixed by requiring admin privilege for any edit that would drop the approved amount, with a hard floor at the amount already paid — a real security/data-integrity bug caught from a user bug report, not from a spec.
- **Legacy data with no individual approval history.** The earliest production expenses, approved before per-transaction tracking existed, have no individual approval records to reverse. Solved with a "legacy balance" reversal that creates a real, current-dated record of the reversal action itself — rather than fabricating a false historical entry.
- **Encoding pitfalls while testing Arabic data.** More than one apparent "bug" during testing (e.g. an overhead-category misclassification) turned out to be test-harness text corruption, not application logic — caught every time by inspecting the raw stored JSON before concluding anything, which avoided shipping fixes for problems that didn't exist in the app.
- **Existing production data predates the new pricing model.** After deployment, warehouse materials on real, already-running projects were found to have no per-batch unit price (since that field didn't exist before this change). Rather than touching production data directly, this was flagged and left for an explicit decision — production data integrity took priority over completeness of the new feature's dashboards.

---

*Internal engineering case study — Bassir / Azoom BOQ & Project Tracking System.*
