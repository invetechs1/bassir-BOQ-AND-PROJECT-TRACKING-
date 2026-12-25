'use strict';
/*
 * وحدة «المراجعة / التدقيق» (Review / Audit) — عين المالك على المشروع.
 *
 * ثلاثة أقسام:
 *  (1) مطابقة كل مُنفِّذ (ذاتي + كل مقاول باطن): نُفِّذ ميدانياً مقابل المعتمد من الاستشاري
 *      مقابل المطالَب به (مستخلص) مقابل المدفوع فعلاً — وأعلام تلقائية لكل اختلاف.
 *      القاعدة الحاكمة: لا تُرفع مستحقات لكمية لم يعتمدها الاستشاري (لا إيرات لها).
 *  (2) التشييك اليومي: لقطة يومية لإنتاجية كل مُنفِّذ لكل بند، وكشف التغيّرات بين الأيام
 *      (نقل/حذف إنتاجية من مقاول لآخر) — دفاع ضد عبث المهندسين.
 *  (3) ربحية المشروع شهرياً: إجمالي الصرف (مواد/رواتب/نثريات/باطن) مقابل إجمالي ما أُنتج
 *      (معتمد من الاستشاري + منفّذ لم يُعتمد) — فتعرف صرفك مقابل إنتاجك والهامش.
 *
 * المصادر (كلها موجودة): يوميات الإنتاجية project.workLogs، استلامات الاستشاري data/wir،
 *  مستخلصات العميل/الباطن project.mustakhlasat/subMustakhlasat، المصاريف data/expenses،
 *  جدول الكميات project.boqItems. تخزين خاص (لقطات يومية): data/review/<projectId>.json
 */
const path = require('path');

module.exports = function initReview(ctx) {
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, writeJSON, fs, auth, loadProject, canAccessProject, listProjects } = ctx;

  const RV_DIR = path.join(DATA_DIR, 'review');
  const WIR_DIR = path.join(DATA_DIR, 'wir');
  const EXP_DIR = path.join(DATA_DIR, 'expenses');
  fs.mkdirSync(RV_DIR, { recursive: true });

  const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const r3 = n => Math.round((Number(n) || 0) * 1000) / 1000;
  const now = () => new Date().toISOString();
  const today = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10); // يوم الرياض (UTC+3)
  const monthOf = d => String(d || '').slice(0, 7);
  const fmt = n => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });

  const rvFile = id => path.join(RV_DIR, id + '.json');
  const wirFile = id => path.join(WIR_DIR, id + '.json');
  const expFile = id => path.join(EXP_DIR, id + '.json');
  function loadRv(pid) { const o = readJSON(rvFile(pid), { version: 0, snapshots: [] }); o.snapshots = o.snapshots || []; return o; }
  function saveRv(pid, o) { o.version = (o.version || 0) + 1; writeJSON(rvFile(pid), o); return o; }
  function loadWir(pid) { const o = readJSON(wirFile(pid), { acceptances: [], consumptions: [] }); o.acceptances = o.acceptances || []; return o; }
  function loadExp(pid) { const o = readJSON(expFile(pid), { items: [] }); return o.items || o || []; }

  // صفحة مراجعة = أداة إدارة/مالك (كصفحة العمومية): أدمن/مالك/مدير مشاريع
  function canView(user, project) { return canAccessProject(user, project) && ['admin', 'client', 'pmo'].includes(user.role); }
  function getProjectOr(req, res) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    if (!canView(req.user, p)) { res.status(403).json({ error: 'صفحة المراجعة صلاحية الإدارة (أدمن/مالك/مدير مشاريع)' }); return null; }
    return p;
  }

  const recipKey = (bearer, subId) => (bearer === 'sub' && subId) ? ('sub:' + subId) : 'own';
  const OWN_LABEL = 'ذاتي (عمالة الشركة)';
  const paidOf = m => (m.payments || []).reduce((s, p) => s + (Number(p.amount) || 0), 0);

  // ================= الإنتاجية المنفّذة لكل مُنفِّذ لكل بند (من اليوميات المطبّقة) =================
  // نطابق منطق الخادم: اليوميات المطبّقة (applied) بالكمية المطبّقة (appliedQty) منسوبة لـ subId أو ذاتي.
  function executedByRecip(project) {
    const out = {}; // recipKey -> itemId -> qty
    (project.workLogs || []).forEach(l => {
      if (!l.applied || !l.itemId) return;
      const k = recipKey(l.subId ? 'sub' : 'own', l.subId || null);
      const q = Number(l.appliedQty != null ? l.appliedQty : l.qty) || 0;
      (out[k] = out[k] || {});
      out[k][l.itemId] = r3((out[k][l.itemId] || 0) + q);
    });
    return out;
  }

  // ================= القسم 1: مطابقة كل مُنفِّذ =================
  function reconcile(project, wir) {
    const boq = project.boqItems || [];
    const itemById = new Map(boq.map(it => [it.id, it]));
    const rateOf = iid => { const it = itemById.get(iid); return it ? (Number(it.unitRate) || 0) : 0; };
    const descOf = iid => { const it = itemById.get(iid); return it ? it.desc : iid; };
    const unitOf = iid => { const it = itemById.get(iid); return it ? it.unit : ''; };
    const subName = id => { const s = (project.subcontractors || []).find(x => x.id === id); return s ? s.name : ('#' + id); };

    const exec = executedByRecip(project);

    // المعتمد من الاستشاري لكل مُنفِّذ لكل بند — المصدر الحقيقي هو اعتماد الاستشاري (الإيرات/الاستلامات)
    // المسجّل على بنود جدول الكميات: boqItems[].approvals (موسومة بمقاول + تاريخ + ملف AR) و approvedQty،
    // وليس وحدة WIR المنفصلة (التي قد لا تُستخدم). نطابق منطق subEligibleQty في الخادم تماماً،
    // ونأخذ الأكبر بين هذا المصدر واستلامات WIR (إن استُخدمت) لتفادي الازدواج.
    const appliedLogs = (project.workLogs || []).filter(l => l.applied);
    const subExecQ = (subId, iid) => r2(appliedLogs.filter(l => l.subId === subId && l.itemId === iid).reduce((s, l) => s + (Number(l.appliedQty) || 0), 0));
    const approvedOfItem = it => it ? Math.min(Number(it.executedQty) || 0, it.approvedQty !== undefined ? (Number(it.approvedQty) || 0) : (Number(it.executedQty) || 0)) : 0;
    const totalSubExecQ = iid => r2((project.subcontractors || []).reduce((s, sub) => s + subExecQ(sub.id, iid), 0));
    const activeApprovalsOf = it => {
      let remaining = approvedOfItem(it); const aps = it.approvals || []; const active = [];
      for (let i = aps.length - 1; i >= 0 && remaining > 0.001; i--) {
        const use = Math.min(Number(aps[i].qty) || 0, remaining);
        if (use > 0.001) active.push({ subId: aps[i].subId, qty: use });
        remaining -= use;
      }
      return active;
    };
    const subEligibleQ = (subId, iid) => {
      const it = itemById.get(iid); if (!it) return 0;
      const ex = subExecQ(subId, iid);
      const aps = it.approvals || [];
      if (aps.some(a => a.subId != null)) return r2(Math.min(r2(activeApprovalsOf(it).filter(a => a.subId === subId).reduce((s, a) => s + a.qty, 0)), ex));
      const tot = totalSubExecQ(iid);
      if (tot <= 0 || ex <= 0) return 0;
      return r2(ex * Math.min(1, approvedOfItem(it) / tot));
    };
    const apprBoq = {}; // recipKey -> itemId -> qty (من جدول الكميات)
    boq.forEach(it => {
      const iid = it.id; let subSum = 0;
      (project.subcontractors || []).forEach(sub => {
        const e = subEligibleQ(sub.id, iid);
        if (e > 0.0001) { const k = 'sub:' + sub.id; (apprBoq[k] = apprBoq[k] || {}); apprBoq[k][iid] = r3(e); subSum = r2(subSum + e); }
      });
      const ownAppr = r2(Math.max(0, approvedOfItem(it) - subSum)); // باقي المعتمد يُنسب للعمالة الذاتية
      if (ownAppr > 0.0001) { (apprBoq['own'] = apprBoq['own'] || {}); apprBoq['own'][iid] = r3(ownAppr); }
    });
    const apprWir = {}; // recipKey -> itemId -> qty (وحدة WIR المنفصلة، مصدر احتياطي)
    (wir.acceptances || []).forEach(a => {
      if ((a.status || 'approved') !== 'approved') return;
      const k = recipKey(a.bearer, a.subId || null);
      (apprWir[k] = apprWir[k] || {}); apprWir[k][a.itemId] = r3((apprWir[k][a.itemId] || 0) + (Number(a.qty) || 0));
    });
    const appr = {}; // الأكبر بين المصدرين (لا ازدواج، ويغطّي كلا سير العمل)
    [apprBoq, apprWir].forEach(src => Object.keys(src).forEach(k => { (appr[k] = appr[k] || {}); Object.keys(src[k]).forEach(iid => { appr[k][iid] = r3(Math.max(appr[k][iid] || 0, src[k][iid])); }); }));

    // المطالَب به (مستخلصات الباطن) لكل مقاول لكل بند + قيمة وإجمالي المدفوع
    const claimQty = {};  // 'sub:id' -> itemId -> qty
    const claimVal = {};  // 'sub:id' -> value (gross غير المرفوض)
    const paidVal = {};   // 'sub:id' -> paid
    (project.subMustakhlasat || []).forEach(m => {
      if (m.status === 'rejected') return;
      const k = 'sub:' + m.subId;
      (m.lines || []).forEach(l => { (claimQty[k] = claimQty[k] || {}); claimQty[k][l.itemId] = r3((claimQty[k][l.itemId] || 0) + (Number(l.currQty) || 0)); });
      claimVal[k] = r2((claimVal[k] || 0) + (Number(m.gross) || 0));
      paidVal[k] = r2((paidVal[k] || 0) + paidOf(m));
    });
    // السُلف المعتمدة للباطن تُضاف للمدفوع فعلاً
    (project.subAdvances || []).forEach(a => {
      if (a.status !== 'approved' || !a.subId) return;
      const k = 'sub:' + a.subId;
      paidVal[k] = r2((paidVal[k] || 0) + (Number(a.amount) || 0));
    });

    // كل مُنفِّذ له تنفيذ أو اعتماد أو مطالبة أو دفعة يظهر — نضمّ مفاتيح claimVal/paidVal كي لا يسقط
    // مقاول دُفعت له فعلاً أو طالب بمستخلص بلا بنود مطابقة (كان يُسقَط مع إجمالي «المدفوع فعلاً»).
    const keys = new Set([...Object.keys(exec), ...Object.keys(appr), ...Object.keys(claimQty), ...Object.keys(claimVal), ...Object.keys(paidVal)]);
    const recipients = [];
    const findings = [];

    keys.forEach(k => {
      const isSub = k.startsWith('sub:');
      const name = isSub ? subName(Number(k.split(':')[1])) : OWN_LABEL;
      const itemIds = new Set([...Object.keys(exec[k] || {}), ...Object.keys(appr[k] || {}), ...Object.keys((isSub ? claimQty[k] : {}) || {})]);
      const rows = [];
      let tExecV = 0, tApprV = 0, tClaimV = 0;
      itemIds.forEach(iid => {
        const rate = rateOf(iid);
        const eQ = r3((exec[k] && exec[k][iid]) || 0);
        const aQ = r3((appr[k] && appr[k][iid]) || 0);
        const cQ = isSub ? r3((claimQty[k] && claimQty[k][iid]) || 0) : 0;
        const eV = r2(eQ * rate), aV = r2(aQ * rate), cV = r2(cQ * rate);
        tExecV = r2(tExecV + eV); tApprV = r2(tApprV + aV); tClaimV = r2(tClaimV + cV);
        // الحالة: القاعدة الحاكمة أولاً
        let status = 'ok';
        if (isSub && cQ > aQ + 0.01) status = 'claim-over-appr';     // 🔴 مطالبة بأكثر من المعتمد
        else if (aQ > eQ + 0.01) status = 'appr-over-exec';          // 🟡 معتمد أكثر من المسجّل منفّذاً
        else if (eQ > aQ + 0.01) status = 'exec-over-appr';          // 🟠 منفّذ ينتظر اعتماد الاستشاري
        rows.push({
          itemId: iid, desc: descOf(iid), unit: unitOf(iid), rate,
          execQty: eQ, apprQty: aQ, claimQty: cQ,
          execVal: eV, apprVal: aV, claimVal: cV,
          eligibleQty: r3(Math.max(0, aQ - cQ)),            // متبقٍّ قابل للمطالبة = المعتمد − المطالَب
          overClaimQty: isSub ? r3(Math.max(0, cQ - aQ)) : 0,
          status
        });
      });
      rows.sort((a, b) => {
        const rank = s => s === 'claim-over-appr' ? 0 : s === 'appr-over-exec' ? 1 : s === 'exec-over-appr' ? 2 : 3;
        return rank(a.status) - rank(b.status) || (b.apprVal - a.apprVal);
      });
      const claimedV = isSub ? r2(claimVal[k] || 0) : null;
      const paidV = isSub ? r2(paidVal[k] || 0) : null;
      const overClaimTotal = r2(rows.reduce((s, r) => s + (r.overClaimQty > 0 ? r.overClaimQty * r.rate : 0), 0));
      const eligibleTotal = r2(rows.reduce((s, r) => s + r.eligibleQty * r.rate, 0));
      const rec = {
        key: k, name, isSub,
        execVal: tExecV, apprVal: tApprV, claimVal: claimedV, paidVal: paidV,
        overClaimTotal, eligibleTotal,
        apprMinusExec: r2(tApprV - tExecV),       // + يعني معتمد أكثر من المنفّذ
        paidMinusAppr: isSub ? r2((paidV || 0) - tApprV) : null,
        flags: rows.filter(r => r.status !== 'ok').length,
        rows
      };
      recipients.push(rec);

      // نتائج على مستوى المالك
      if (isSub && overClaimTotal > 0.5)
        findings.push({ sev: 'high', kind: 'over_claim', recip: name, p: [fmt(overClaimTotal), fmt(rows.reduce((s, r) => s + r.overClaimQty * r.rate, 0))], text: '🔴 ' + name + ': مطالبة تتجاوز المعتمد من الاستشاري بـ ' + fmt(overClaimTotal) + ' (قيمة ' + fmt(rows.reduce((s, r) => s + r.overClaimQty * r.rate, 0)) + ' ر.س) — لا تُرفع لها مستحقات.' });
      if (isSub && (paidV || 0) > tApprV + 0.5)
        findings.push({ sev: 'high', kind: 'paid_over', recip: name, p: [fmt(paidV), fmt(tApprV), fmt((paidV || 0) - tApprV)], text: '🔴 ' + name + ': مدفوع فعلاً ' + fmt(paidV) + ' ر.س مقابل معتمد ' + fmt(tApprV) + ' ر.س — زيادة ' + fmt((paidV || 0) - tApprV) + ' ر.س.' });
      if (rec.apprMinusExec > 0.5)
        findings.push({ sev: 'medium', kind: 'appr_over_exec', recip: name, p: [fmt(tApprV), fmt(tExecV)], text: '🟡 ' + name + ': المعتمد من الاستشاري (' + fmt(tApprV) + ' ر.س) أكبر من المسجّل منفّذاً في اليوميات (' + fmt(tExecV) + ' ر.س) — تأكّد أن المهندسين لم ينسبوا له أكثر من حقه.' });
    });

    recipients.sort((a, b) => b.flags - a.flags || (a.key === 'own' ? 1 : -1) || (b.apprVal - a.apprVal));
    findings.sort((a, b) => (a.sev === 'high' ? 0 : 1) - (b.sev === 'high' ? 0 : 1));

    const totals = recipients.reduce((t, r) => {
      t.execVal = r2(t.execVal + r.execVal); t.apprVal = r2(t.apprVal + r.apprVal);
      t.claimVal = r2(t.claimVal + (r.claimVal || 0)); t.paidVal = r2(t.paidVal + (r.paidVal || 0));
      t.overClaim = r2(t.overClaim + r.overClaimTotal);
      return t;
    }, { execVal: 0, apprVal: 0, claimVal: 0, paidVal: 0, overClaim: 0 });

    return { recipients, findings, totals };
  }

  // ================= القسم 2: اللقطة اليومية + كشف التغيّر =================
  // لقطة اليوم = إنتاجية كل مُنفِّذ لكل بند الآن. نخزّن واحدة لكل يوم (آخر قيمة تطغى).
  function buildSnapshot(project) {
    const exec = executedByRecip(project);
    const subName = id => { const s = (project.subcontractors || []).find(x => x.id === id); return s ? s.name : ('#' + id); };
    const byRecip = {};
    Object.keys(exec).forEach(k => {
      const name = k.startsWith('sub:') ? subName(Number(k.split(':')[1])) : OWN_LABEL;
      const items = exec[k];
      const total = r3(Object.values(items).reduce((s, q) => s + q, 0));
      byRecip[k] = { name, items, total };
    });
    return { date: today(), at: now(), byRecip };
  }

  // يخزّن لقطة اليوم إن لم تكن موجودة، أو يحدّثها (نحتفظ بأول لقطة في اليوم للمقارنة الصباحية،
  // لكن نحدّث «آخر حالة» أيضاً). التصميم: لقطة واحدة لكل يوم = آخر حالة مرصودة في ذلك اليوم.
  function recordSnapshot(project) {
    const rv = loadRv(project.id);
    const snap = buildSnapshot(project);
    const d = snap.date;
    const existing = rv.snapshots.find(s => s.date === d);
    if (existing) { existing.byRecip = snap.byRecip; existing.at = snap.at; }
    else rv.snapshots.push(snap);
    rv.snapshots.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    if (rv.snapshots.length > 180) rv.snapshots = rv.snapshots.slice(-180); // ~6 أشهر
    saveRv(project.id, rv);
    return rv;
  }

  // كشف التغيّرات بين اللقطات المتتالية: نقص/زيادة كمية مُنفِّذ لبند بين يومين.
  function changelog(rv, project, limitDays) {
    const itemById = new Map((project.boqItems || []).map(it => [it.id, it]));
    const descOf = iid => { const it = itemById.get(iid); return it ? it.desc : iid; };
    const unitOf = iid => { const it = itemById.get(iid); return it ? it.unit : ''; };
    const snaps = (rv.snapshots || []).slice();
    const changes = [];
    for (let i = 1; i < snaps.length; i++) {
      const prev = snaps[i - 1], cur = snaps[i];
      const keys = new Set([...Object.keys(prev.byRecip || {}), ...Object.keys(cur.byRecip || {})]);
      keys.forEach(k => {
        const pRec = prev.byRecip[k] || { name: k, items: {} };
        const cRec = cur.byRecip[k] || { name: pRec.name, items: {} };
        const items = new Set([...Object.keys(pRec.items || {}), ...Object.keys(cRec.items || {})]);
        items.forEach(iid => {
          const was = Number((pRec.items || {})[iid]) || 0;
          const is = Number((cRec.items || {})[iid]) || 0;
          const delta = r3(is - was);
          if (Math.abs(delta) < 0.001) return;
          changes.push({
            date: cur.date, recipKey: k, recipName: cRec.name || pRec.name,
            itemId: iid, desc: descOf(iid), unit: unitOf(iid),
            was, is, delta, dir: delta < 0 ? 'down' : 'up'
          });
        });
      });
    }
    // اربط النقص بالزيادة في نفس اليوم ونفس البند (إشارة نقل بين مُنفِّذَين)
    const suspicious = [];
    const byDayItem = {};
    changes.forEach(c => { const k = c.date + '|' + c.itemId; (byDayItem[k] = byDayItem[k] || []).push(c); });
    Object.values(byDayItem).forEach(arr => {
      const downs = arr.filter(c => c.dir === 'down'), ups = arr.filter(c => c.dir === 'up');
      if (downs.length && ups.length) {
        downs.forEach(d => ups.forEach(u => {
          if (d.recipKey !== u.recipKey)
            suspicious.push({ date: d.date, itemId: d.itemId, desc: d.desc, unit: d.unit, from: d.recipName, to: u.recipName, qty: Math.min(Math.abs(d.delta), Math.abs(u.delta)) });
        }));
      }
    });
    changes.sort((a, b) => (b.date || '').localeCompare(a.date || '') || Math.abs(b.delta) - Math.abs(a.delta));
    const lim = limitDays ? changes.filter(c => c.date >= limitDays) : changes;
    return { changes: lim.slice(0, 300), suspicious: suspicious.slice(0, 100), snapshotDays: snaps.length, lastSnapshot: snaps.length ? snaps[snaps.length - 1].date : null };
  }

  // ================= القسم 3: ربحية المشروع (شهرياً) =================
  // تكلفة المصروف المعتمدة: المرفوض/غير المعتمد = 0؛ المعلّق = كامل الصافي؛ والمعتمد جزئياً = الصافي × (المعتمد ÷ الإجمالي شاملاً الضريبة).
  // الاعتماد مخزَّن شاملاً الضريبة، والضريبة ليست تكلفة — لذا تُحتسب نسبة الاعتماد على الصافي (نفس قاعدة وحدة المصاريف).
  function approvedCostOf(e) {
    if (e.status === 'rejected' || e.status === 'not_approved') return 0;
    const amt = Number(e.amount) || 0, tot = Number(e.total);
    if (e.status !== 'approved' && e.status !== 'partially_approved') return r2(amt); // بانتظار الاعتماد: تكلفة ملتزَم بها (كوحدة المصاريف)
    const gross = r2(tot > 0 ? tot : amt + (Number(e.vat) || 0));
    if (!(gross > 0)) return 0;
    const apprG = (e.approvedAmount === undefined || e.approvedAmount === null)
      ? (e.status === 'approved' ? gross : 0) : Math.min(Number(e.approvedAmount) || 0, gross);
    return apprG >= gross - 0.01 ? amt : r2(amt * apprG / gross);
  }

  function profitability(project, expItems, wir, month) {
    const boq = project.boqItems || [];
    const itemById = new Map(boq.map(it => [it.id, it]));
    const rateOf = iid => { const it = itemById.get(iid); return it ? (Number(it.unitRate) || 0) : 0; };
    const inMonth = d => monthOf(d) === month;

    // --- الصرف خلال الشهر (المحمّل على الشركة فقط؛ ما يُحمّل على الباطن يُسترد) ---
    const spend = { material: 0, salary: 0, other: 0, sub: 0 };
    (expItems || []).forEach(e => {
      if (e.bearer === 'sub') return;                       // يُسترد من الباطن
      const amt = approvedCostOf(e); if (!(amt > 0)) return; // نفس قاعدة وحدة المصاريف (صافي بلا ضريبة)
      const d = e.type === 'salary' ? (e.month || e.date) : e.date;
      if (monthOf(d) !== month) return;
      if (e.type === 'material') spend.material = r2(spend.material + amt);
      else if (e.type === 'salary') spend.salary = r2(spend.salary + amt);
      else spend.other = r2(spend.other + amt);
    });
    // تكلفة مقاولي الباطن المستحقة خلال الشهر (مستخلصاتهم غير المرفوضة بتاريخ الشهر)
    (project.subMustakhlasat || []).forEach(m => { if (m.status !== 'rejected' && inMonth(m.date)) spend.sub = r2(spend.sub + (Number(m.gross) || 0)); });
    const spendTotal = r2(spend.material + spend.salary + spend.other + spend.sub);

    // --- الإنتاج خلال الشهر ---
    // معتمد من الاستشاري = اعتمادات (إيرات) بنود جدول الكميات بتاريخ الشهر × السعر + استلامات WIR بتاريخ الشهر.
    let approvedProd = 0;
    boq.forEach(it => (it.approvals || []).forEach(a => { if (inMonth(a.date)) approvedProd = r2(approvedProd + (Number(a.qty) || 0) * rateOf(it.id)); }));
    (wir.acceptances || []).forEach(a => { if ((a.status || 'approved') === 'approved' && inMonth(a.date)) approvedProd = r2(approvedProd + (Number(a.qty) || 0) * rateOf(a.itemId)); });
    // منفّذ ميدانياً (اليوميات المطبّقة بتاريخ الشهر) × السعر
    let executedProd = 0;
    (project.workLogs || []).forEach(l => { if (l.applied && l.itemId && inMonth(l.date)) executedProd = r2(executedProd + (Number(l.appliedQty != null ? l.appliedQty : l.qty) || 0) * rateOf(l.itemId)); });
    const notApprovedProd = r2(Math.max(0, executedProd - approvedProd));

    const marginApproved = r2(approvedProd - spendTotal);   // الهامش على الإنتاج المعتمد فقط
    const marginExecuted = r2(executedProd - spendTotal);

    return {
      month,
      spend, spendTotal,
      production: { approved: approvedProd, executed: executedProd, notApproved: notApprovedProd },
      marginApproved, marginApprovedPct: approvedProd > 0 ? r2(marginApproved / approvedProd * 100) : null,
      marginExecuted, marginExecutedPct: executedProd > 0 ? r2(marginExecuted / executedProd * 100) : null
    };
  }

  // قائمة الأشهر المتاحة (من المصاريف/اليوميات/الاستلامات) + تراكمي المشروع
  function monthsAndCumulative(project, expItems, wir) {
    const boq = project.boqItems || [];
    const months = new Set();
    (expItems || []).forEach(e => { const d = e.type === 'salary' ? (e.month || e.date) : e.date; if (monthOf(d)) months.add(monthOf(d)); });
    (project.subMustakhlasat || []).forEach(m => { if (monthOf(m.date)) months.add(monthOf(m.date)); });
    (project.workLogs || []).forEach(l => { if (l.applied && monthOf(l.date)) months.add(monthOf(l.date)); });
    boq.forEach(it => (it.approvals || []).forEach(a => { if (monthOf(a.date)) months.add(monthOf(a.date)); }));
    (wir.acceptances || []).forEach(a => { if (monthOf(a.date)) months.add(monthOf(a.date)); });
    // تراكمي المشروع (كل المدة)
    const approvedWork = r2(boq.reduce((s, it) => { const aq = it.approvedQty != null ? Number(it.approvedQty) || 0 : Number(it.executedQty) || 0; return s + aq * (Number(it.unitRate) || 0); }, 0));
    const executedWork = r2(boq.reduce((s, it) => s + (Number(it.executedQty) || 0) * (Number(it.unitRate) || 0), 0));
    let spendAll = 0;
    (expItems || []).forEach(e => { if (e.bearer !== 'sub') spendAll = r2(spendAll + (Number(e.amount) || 0)); });
    (project.subMustakhlasat || []).forEach(m => { if (m.status !== 'rejected') spendAll = r2(spendAll + (Number(m.gross) || 0)); });
    return {
      months: Array.from(months).sort().reverse(),
      cumulative: { approvedWork, executedWork, spend: spendAll, marginApproved: r2(approvedWork - spendAll), marginApprovedPct: approvedWork > 0 ? r2((approvedWork - spendAll) / approvedWork * 100) : null }
    };
  }

  // ================= التجميع =================
  function analyze(project, month, opts) {
    opts = opts || {};
    const wir = loadWir(project.id);
    const expItems = loadExp(project.id);
    if (opts.snapshot !== false) recordSnapshot(project);
    const rv = loadRv(project.id);
    const mAC = monthsAndCumulative(project, expItems, wir);
    const mo = month && /^\d{4}-\d{2}$/.test(month) ? month : (mAC.months[0] || monthOf(today()));
    const recon = reconcile(project, wir);
    const cl = changelog(rv, project, null);
    const prof = profitability(project, expItems, wir, mo);

    const verdict = recon.findings.length
      ? '⚠️ المراجعة رصدت ' + recon.findings.length + ' ملاحظة تحتاج انتباهك قبل اعتماد أي دفعة.'
      : (recon.recipients.length ? '✅ لا ملاحظات — المطالبات مغطّاة باعتماد الاستشاري.' : 'لا بيانات كافية بعد — سجّل الإنتاجية وأضف استلامات الاستشاري لتبدأ المراجعة.');

    const verdictKind = recon.findings.length ? 'findings' : (recon.recipients.length ? 'ok' : 'nodata');
    return {
      verdict, verdictKind, verdictN: recon.findings.length,
      reconciliation: recon,
      daily: cl,
      profitability: prof,
      months: mAC.months, selectedMonth: mo, cumulative: mAC.cumulative,
      unitLabel: (project.info && project.info.unitLabel) || 'وحدة',
      projectName: (project.info && project.info.name) || ('#' + project.id),
      generatedAt: now()
    };
  }

  // لقطة يومية لكل المشاريع (يستدعيها المجدوِل مرة يومياً) — تحفظ الحالة حتى لو لم يفتح أحد الصفحة
  function snapshotAllProjects() {
    let n = 0;
    try { (listProjects ? listProjects() : []).forEach(p => { try { recordSnapshot(p); n++; } catch (e) { /* */ } }); } catch (e) { /* */ }
    return n;
  }

  // ================= المسارات =================
  app.get('/review', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'review.html')));

  app.get('/api/projects/:id/review', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    res.json(analyze(p, req.query.month || '', {}));
  });

  // لقطة الآن (زر يدوي)
  app.post('/api/projects/:id/review/snapshot', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    recordSnapshot(p);
    res.json({ ok: true, analysis: analyze(p, req.query.month || '', { snapshot: false }) });
  });

  console.log('✓ وحدة المراجعة / التدقيق (Review) مُركّبة');
  return { analyze, snapshotAllProjects, recordSnapshot };
};
