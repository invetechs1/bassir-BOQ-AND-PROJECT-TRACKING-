'use strict';
/*
 * وحدة «التحقق والتأكد الآلي للمستخلصات» (WIR / Work Inspection Requests).
 *
 * الفكرة: مصدر الحقيقة هو استلامات الاستشاري المعتمدة (WIR) — كل استلام يحمل:
 * رقم WIR، البند، الكمية المعتمدة، الموقع (فيلا)، المقاول المنفِّذ، وملف الاستشاري الأصلي
 * مرفقاً إلزامياً (دليل لا يُزوّر). الاستلام يصبح غير قابل للتعديل بمجرد استخدامه في مستخلص.
 *
 * ضد التواطؤ: لا نعتمد على إدخال مدير المشروع كمصدر ثقة؛ النزاهة مبنية على:
 *  (1) إلزامية إرفاق أصل الاستشاري  (2) عدم القابلية للتعديل بعد الاستخدام
 *  (3) سجل تدقيق (من أدخل/متى)  (4) تأكيد اختياري من دور الاستشاري/المالك.
 *
 * محرّك التحقق يكشف: تكرار استخدام الاستلام (نفس/مقاول آخر)، تجاوز الكمية المعتمدة،
 * ومطالبة تتجاوز ما اعتمده الاستشاري. ومصنع الإنتاجية يحسب القيمة اليومية/الشهرية المعتمدة.
 *
 * تخزين لكل مشروع: data/wir/<projectId>.json
 */
const path = require('path');

module.exports = function initWir(ctx) {
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, writeJSON, fs, auth, loadProject, canAccessProject } = ctx;

  const WIR_DIR = path.join(DATA_DIR, 'wir');
  fs.mkdirSync(WIR_DIR, { recursive: true });

  const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const now = () => new Date().toISOString();
  const wirFile = id => path.join(WIR_DIR, id + '.json');
  function loadWir(pid) { const o = readJSON(wirFile(pid), { version: 0, acceptances: [], consumptions: [] }); o.acceptances = o.acceptances || []; o.consumptions = o.consumptions || []; return o; }
  function saveWir(pid, o) { o.version = (o.version || 0) + 1; writeJSON(wirFile(pid), o); return o; }
  const genId = pre => pre + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  // إدارة السجل: أدمن/عميل/مدير مشاريع/مدير مشروع. تأكيد الاستلام (اعتماد الاستشاري): أدمن/عميل/مدير مشاريع.
  function canManage(user, project) { return canAccessProject(user, project) && ['admin', 'client', 'pmo', 'pm'].includes(user.role); }
  function canConfirm(user, project) { return canAccessProject(user, project) && ['admin', 'client', 'pmo'].includes(user.role); }
  function getProjectOr(req, res) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    return p;
  }

  const monthOf = d => String(d || '').slice(0, 7);

  // ============ التحليل: التحقق + القيمة ============
  function analyze(project, db) {
    const boq = project.boqItems || [];
    const itemById = new Map(boq.map(it => [it.id, it]));
    const subName = id => { const s = (project.subcontractors || []).find(x => x.id === id); return s ? s.name : ('#' + id); };
    const rateOf = iid => { const it = itemById.get(iid); return it ? (Number(it.unitRate) || 0) : 0; };
    const descOf = iid => { const it = itemById.get(iid); return it ? it.desc : iid; };
    const unitOf = iid => { const it = itemById.get(iid); return it ? it.unit : ''; };

    // استهلاك كل استلام (من يسحب كم) من سجل الاستهلاكات
    const consBy = {}; // acceptanceId -> [{claimant, qty, musNo, musKind, subId}]
    (db.consumptions || []).forEach(c => { (consBy[c.acceptanceId] = consBy[c.acceptanceId] || []).push(c); });

    const acc = (db.acceptances || []).map(a => {
      const cons = consBy[a.id] || [];
      const consumed = round2(cons.reduce((s, c) => s + (Number(c.qty) || 0), 0));
      const remaining = round2((Number(a.qty) || 0) - consumed);
      const rate = rateOf(a.itemId);
      const value = round2((Number(a.qty) || 0) * rate);
      // جهات السحب المميزة (نفس/مقاول آخر)
      const claimants = Array.from(new Set(cons.map(c => c.musKind === 'sub' ? ('sub:' + c.subId) : 'client')));
      const over = consumed > (Number(a.qty) || 0) + 0.001;
      const multi = claimants.length > 1;
      const flags = [];
      if (over) flags.push({ sev: 'high', text: 'تجاوز الكمية: استُهلك ' + fmt(consumed) + ' من استلام معتمد كميته ' + fmt(a.qty) + ' ' + (unitOf(a.itemId) || '') });
      if (multi) flags.push({ sev: 'high', text: 'استُخدم لأكثر من جهة: ' + claimants.map(k => k === 'client' ? 'العميل' : subName(Number(k.split(':')[1]))).join(' + ') });
      return {
        id: a.id, wirNo: a.wirNo, date: a.date, itemId: a.itemId, itemDesc: descOf(a.itemId), unit: unitOf(a.itemId),
        qty: Number(a.qty) || 0, villaNo: a.villaNo || '', bearer: a.bearer, subId: a.subId || null,
        contractor: a.bearer === 'sub' ? subName(a.subId) : 'ذاتي (فريق الشركة)',
        status: a.status || 'approved', doc: a.doc || null, confirmedBy: a.confirmedBy || '', confirmedAt: a.confirmedAt || '',
        by: a.by || '', createdAt: a.createdAt || '', locked: !!a.locked, ocrQty: a.ocrQty != null ? a.ocrQty : null,
        rate, value, consumed, remaining, claimants: claimants.length, over, multi, flags,
        ocrMismatch: (a.ocrQty != null && Math.abs(Number(a.ocrQty) - (Number(a.qty) || 0)) > 0.01)
      };
    }).sort((x, y) => (y.date || '').localeCompare(x.date || ''));

    // ---- التحقق على مستوى البند: المطالَب به مقابل ما اعتمده الاستشاري ----
    const approvedByItem = {}; // itemId -> approved qty (consultant) و value
    (db.acceptances || []).forEach(a => { if ((a.status || 'approved') === 'approved') approvedByItem[a.itemId] = round2((approvedByItem[a.itemId] || 0) + (Number(a.qty) || 0)); });
    // المطالَب من العميل (مستخلصاتنا) لكل بند
    const claimedByItem = {}, subClaimedByItem = {};
    (project.mustakhlasat || []).filter(m => m.status !== 'rejected').forEach(m => (m.lines || []).forEach(l => { claimedByItem[l.itemId] = round2((claimedByItem[l.itemId] || 0) + (Number(l.currQty) || 0)); }));
    (project.subMustakhlasat || []).filter(m => m.status !== 'rejected').forEach(m => (m.lines || []).forEach(l => { subClaimedByItem[l.itemId] = round2((subClaimedByItem[l.itemId] || 0) + (Number(l.currQty) || 0)); }));

    const itemChecks = [];
    const itemIds = new Set([...Object.keys(approvedByItem), ...Object.keys(claimedByItem), ...Object.keys(subClaimedByItem)]);
    itemIds.forEach(iid => {
      const appr = approvedByItem[iid] || 0, claimed = claimedByItem[iid] || 0, subc = subClaimedByItem[iid] || 0;
      const overClient = round2(claimed - appr), overSub = round2(subc - appr);
      itemChecks.push({
        itemId: iid, desc: descOf(iid), unit: unitOf(iid), rate: rateOf(iid),
        approved: appr, claimed, subClaimed: subc,
        clientOver: overClient > 0.5 ? overClient : 0,
        subOver: overSub > 0.5 ? overSub : 0,
        status: (overClient > 0.5 || overSub > 0.5) ? 'over' : (appr > 0 ? 'ok' : 'no-wir')
      });
    });
    itemChecks.sort((a, b) => (b.clientOver + b.subOver) - (a.clientOver + a.subOver));

    // النتائج (findings) للوكيل
    const findings = [];
    acc.forEach(a => a.flags.forEach(f => findings.push({ sev: f.sev, text: '🔴 استلام ' + (a.wirNo ? ('رقم ' + a.wirNo + ' ') : '') + '«' + a.itemDesc + '»: ' + f.text })));
    itemChecks.filter(c => c.clientOver > 0).forEach(c => findings.push({ sev: 'high', text: '🔴 «' + c.desc + '»: مطالبة العميل (' + fmt(c.claimed) + ') تتجاوز المعتمد من الاستشاري (' + fmt(c.approved) + ') بـ ' + fmt(c.clientOver) + ' ' + (c.unit || '') }));
    itemChecks.filter(c => c.subOver > 0).forEach(c => findings.push({ sev: 'high', text: '🟠 «' + c.desc + '»: مطالبة مقاول باطن (' + fmt(c.subClaimed) + ') تتجاوز المعتمد من الاستشاري (' + fmt(c.approved) + ') بـ ' + fmt(c.subOver) + ' ' + (c.unit || '') }));

    // ---- مصنع الإنتاجية: القيمة اليومية/الشهرية المعتمدة ----
    const daily = {}, monthly = {};
    (db.acceptances || []).forEach(a => {
      const v = round2((Number(a.qty) || 0) * rateOf(a.itemId));
      const approved = (a.status || 'approved') === 'approved';
      const d = String(a.date || '').slice(0, 10); const mo = monthOf(a.date);
      if (!daily[d]) daily[d] = { date: d, value: 0, pending: 0, count: 0 };
      daily[d].count++; if (approved) daily[d].value = round2(daily[d].value + v); else daily[d].pending = round2(daily[d].pending + v);
      if (!monthly[mo]) monthly[mo] = { month: mo, value: 0, pending: 0, count: 0 };
      monthly[mo].count++; if (approved) monthly[mo].value = round2(monthly[mo].value + v); else monthly[mo].pending = round2(monthly[mo].pending + v);
    });
    const dailyArr = Object.values(daily).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    const monthlyArr = Object.values(monthly).sort((a, b) => (b.month || '').localeCompare(a.month || ''));
    const curMonth = monthOf(now());
    const thisMonth = monthly[curMonth] || { month: curMonth, value: 0, pending: 0, count: 0 };

    const totalApprovedValue = round2(acc.filter(a => a.status === 'approved').reduce((s, a) => s + a.value, 0));
    const flaggedCount = findings.length;
    const verdict = flaggedCount > 0
      ? '⚠️ رصد الوكيل ' + flaggedCount + ' حالة تحتاج مراجعة قبل اعتماد المستخلص.'
      : (acc.length ? '✅ لا تكرار ولا تجاوز — كل المطالبات مغطّاة باستلامات الاستشاري.' : 'لا استلامات بعد — أضف استلامات WIR الاستشاري (بالملف الأصلي) ليبدأ التحقق.');

    return {
      acceptances: acc, itemChecks, findings, verdict,
      valuation: { daily: dailyArr, monthly: monthlyArr, thisMonth, totalApprovedValue },
      summary: { acceptances: acc.length, flagged: flaggedCount, approvedValue: totalApprovedValue, thisMonthValue: thisMonth.value },
      boqItems: boq.map(it => ({ id: it.id, desc: it.desc, unit: it.unit, unitRate: Number(it.unitRate) || 0 })),
      subs: (project.subcontractors || []).map(s => ({ id: s.id, name: s.name })),
      villas: (project.villas || []).map(v => ({ no: v.no, sheet: v.sheet })),
      unitLabel: (project.info && project.info.unitLabel) || 'وحدة'
    };
  }
  function fmt(n) { return Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 }); }

  // ================= المسارات =================
  app.get('/wir', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'wir.html')));

  app.get('/api/projects/:id/wir', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    const out = analyze(p, loadWir(p.id));
    out.canManage = canManage(req.user, p); out.canConfirm = canConfirm(req.user, p);
    res.json(out);
  });

  // إضافة استلام معتمد — يشترط إرفاق ملف الاستشاري الأصلي
  app.post('/api/projects/:id/wir/acceptances', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canManage(req.user, p)) return res.status(403).json({ error: 'إدارة الاستلامات صلاحية فريق المشروع' });
    const b = req.body || {};
    const itemId = String(b.itemId || '').trim();
    if (!itemId || !(p.boqItems || []).some(it => it.id === itemId)) return res.status(400).json({ error: 'اختر بنداً صحيحاً من جدول الكميات' });
    const qty = round2(b.qty); if (!(qty > 0)) return res.status(400).json({ error: 'أدخل الكمية المعتمدة' });
    const doc = b.doc && b.doc.url ? { url: String(b.doc.url), name: String(b.doc.name || 'WIR') } : null;
    if (!doc) return res.status(400).json({ error: 'إرفاق ملف الاستشاري الأصلي إلزامي (دليل الاعتماد)' });
    const bearer = b.bearer === 'sub' ? 'sub' : 'own';
    const subId = bearer === 'sub' ? (Number(b.subId) || null) : null;
    if (bearer === 'sub' && !((p.subcontractors || []).some(s => s.id === subId))) return res.status(400).json({ error: 'اختر مقاول باطن صحيحاً' });
    const db = loadWir(p.id);
    const wirNo = String(b.wirNo || '').trim();
    if (wirNo && db.acceptances.some(a => a.wirNo && a.wirNo === wirNo)) return res.status(400).json({ error: 'رقم WIR «' + wirNo + '» مُسجّل مسبقاً — لا يُكرّر' });
    const a = {
      id: genId('wir'), wirNo, date: String(b.date || '').slice(0, 10) || now().slice(0, 10),
      itemId, qty, villaNo: String(b.villaNo || '').trim(), bearer, subId,
      status: canConfirm(req.user, p) && b.confirm ? 'approved' : (b.status === 'pending' ? 'pending' : 'approved'),
      doc, ocrQty: b.ocrQty != null ? round2(b.ocrQty) : null,
      confirmedBy: '', confirmedAt: '', by: req.user.name, createdAt: now(), locked: false,
      audit: [{ action: 'created', by: req.user.name, at: now() }]
    };
    db.acceptances.push(a); saveWir(p.id, db);
    res.json({ ok: true, analysis: analyze(p, db) });
  });

  // تأكيد الاستلام (اعتماد الاستشاري/المالك) — فصل صلاحيات
  app.post('/api/projects/:id/wir/acceptances/:accId/confirm', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canConfirm(req.user, p)) return res.status(403).json({ error: 'تأكيد الاستلام صلاحية الإدارة/المالك' });
    const db = loadWir(p.id); const a = db.acceptances.find(x => x.id === req.params.accId);
    if (!a) return res.status(404).json({ error: 'الاستلام غير موجود' });
    a.status = 'approved'; a.confirmedBy = req.user.name; a.confirmedAt = now().slice(0, 10);
    (a.audit = a.audit || []).push({ action: 'confirmed', by: req.user.name, at: now() });
    saveWir(p.id, db);
    res.json({ ok: true, analysis: analyze(p, db) });
  });

  // تسجيل استهلاك استلام في مستخلص (للكشف الدقيق عن التكرار)
  app.post('/api/projects/:id/wir/consume', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canManage(req.user, p)) return res.status(403).json({ error: 'غير مصرّح' });
    const b = req.body || {}; const db = loadWir(p.id);
    const a = db.acceptances.find(x => x.id === b.acceptanceId); if (!a) return res.status(400).json({ error: 'استلام غير موجود' });
    const qty = round2(b.qty); if (!(qty > 0)) return res.status(400).json({ error: 'أدخل الكمية' });
    const already = (db.consumptions || []).filter(c => c.acceptanceId === a.id).reduce((s, c) => s + (Number(c.qty) || 0), 0);
    if (already + qty > (Number(a.qty) || 0) + 0.001) return res.status(400).json({ error: 'الكمية المطلوبة تتجاوز المتبقّي من الاستلام (المعتمد ' + a.qty + '، المستهلك ' + round2(already) + ')' });
    const musKind = b.musKind === 'sub' ? 'sub' : 'client';
    const c = { id: genId('cons'), acceptanceId: a.id, musKind, musNo: String(b.musNo || '').trim(), subId: musKind === 'sub' ? (Number(b.subId) || null) : null, qty, date: String(b.date || '').slice(0, 10) || now().slice(0, 10), by: req.user.name, createdAt: now() };
    db.consumptions.push(c); a.locked = true; (a.audit = a.audit || []).push({ action: 'consumed', by: req.user.name, at: now(), musNo: c.musNo });
    saveWir(p.id, db);
    res.json({ ok: true, analysis: analyze(p, db) });
  });

  // حذف استلام — ممنوع بعد الاستخدام (immutable)
  app.delete('/api/projects/:id/wir/acceptances/:accId', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canManage(req.user, p)) return res.status(403).json({ error: 'غير مصرّح' });
    const db = loadWir(p.id); const a = db.acceptances.find(x => x.id === req.params.accId);
    if (!a) return res.status(404).json({ error: 'غير موجود' });
    if (a.locked || (db.consumptions || []).some(c => c.acceptanceId === a.id)) return res.status(400).json({ error: 'لا يمكن حذف استلام مُستخدَم في مستخلص (غير قابل للتعديل)' });
    db.acceptances = db.acceptances.filter(x => x.id !== a.id); saveWir(p.id, db);
    res.json({ ok: true, analysis: analyze(p, db) });
  });

  console.log('✓ وحدة التحقق والتأكد الآلي للمستخلصات (WIR) مُركّبة');
  return { analyze };
};
