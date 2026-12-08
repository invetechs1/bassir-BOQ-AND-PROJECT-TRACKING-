'use strict';
/*
 * التحقّق الآلي للمستخلصات (WIR — Work Inspection Request):
 * يسجّل اعتمادات الاستشاري (WIRs) ويتحقّق منها مقابل الكميات المُطالَب بها فعلياً — بمعزل عن إدخال
 * مدير المشروع اليدوي (يُفترض أن مدير المشروع احتمال تواطؤ ممكن، فلا يُعتمَد على رقمه وحده).
 * يحسب أيضاً القيمة القابلة للمطالبة من الأعمال المعتمدة استشارياً ("مصنع الإنتاجية").
 *
 * التخزين: data/wir/<projectId>.json = { version, acceptances:[], consumptions:[] }
 *  - acceptance: اعتماد استشاري واحد على كمية بند محدَّدة، بمستند أصلي مرفق إلزامياً.
 *  - consumption: ربط اعتماد واحد (كامل كميته) بمطالبة واحدة (مستخلص عميل أو مقاول باطن) — يُقفل الاعتماد فوراً.
 */
const path = require('path');
const crypto = require('crypto');

module.exports = function initWir(ctx) {
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, writeJSON, fs, auth, loadProject, canAccessProject, hasPerm } = ctx;

  const WIR_DIR = path.join(DATA_DIR, 'wir');
  fs.mkdirSync(WIR_DIR, { recursive: true });

  const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const now = () => new Date().toISOString();
  const genId = p => p + '_' + crypto.randomBytes(8).toString('hex');
  const wirFile = id => path.join(WIR_DIR, id + '.json');
  function loadWir(pid) {
    const o = readJSON(wirFile(pid), { version: 0, acceptances: [], consumptions: [] });
    o.acceptances = o.acceptances || []; o.consumptions = o.consumptions || [];
    return o;
  }
  function saveWir(pid, o) { o.version = (o.version || 0) + 1; writeJSON(wirFile(pid), o); return o; }

  // تسجيل اعتماد جديد: فريق المشروع كاملاً (قد يرفع الاستلام يدوياً أي عضو). التوثيق (confirm) هو الخطوة
  // الموثوقة — تُستثنى عمداً من مدير المشروع حتى لا يُصادق أحد على نفسه.
  // أفعال CRUD العامة تُفرض الآن عبر صلاحيات فريق المشروع (صفحة wir)؛ التوثيق (confirm) يبقى كما هو — صلاحية خاصة منفصلة
  const canManage = (user, project) => hasPerm(user, project, 'wir', 'add') || hasPerm(user, project, 'wir', 'edit') || hasPerm(user, project, 'wir', 'delete');
  const canConfirm = (user, project) => canAccessProject(user, project) && ['admin', 'client', 'pmo'].includes(user.role);
  function getProjectOr(req, res, action) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    if (action && !hasPerm(req.user, p, 'wir', action)) { res.status(403).json({ error: 'لا تملك صلاحية ' + action + ' على التحقّق الآلي' }); return null; }
    return p;
  }

  // ---------- المطالبات الفعلية من ملف المشروع نفسه (مستخلصات العميل + مقاولي الباطن) ----------
  // claimedByItem: itemId -> { client: qty, subs: { subId: qty } } — من كل سطر مطالبة غير مرفوضة
  function claimedByItem(project) {
    const byItem = {};
    const bump = (itemId, key, subId, qty) => {
      if (!byItem[itemId]) byItem[itemId] = { client: 0, subs: {} };
      if (key === 'client') byItem[itemId].client = round2(byItem[itemId].client + qty);
      else byItem[itemId].subs[subId] = round2((byItem[itemId].subs[subId] || 0) + qty);
    };
    (project.mustakhlasat || []).forEach(m => {
      if (m.status === 'rejected') return;
      (m.lines || []).forEach(l => bump(l.itemId, 'client', null, Number(l.currQty) || 0));
    });
    (project.subMustakhlasat || []).forEach(m => {
      if (m.status === 'rejected') return;
      (m.lines || []).forEach(l => bump(l.itemId, 'sub', m.subId, Number(l.currQty) || 0));
    });
    return byItem;
  }

  // ---------- التحليل الكامل: الحكم العام، فحوصات كل بند، القيمة اليومية/الشهرية ----------
  function analyze(project, wir) {
    const boqById = new Map((project.boqItems || []).map(it => [it.id, it]));
    const claimed = claimedByItem(project);

    // تجميع الاعتمادات الموثَّقة لكل بند (الكمية المعتمدة استشارياً — أساس كل مقارنة)
    const approvedByItem = {}; // itemId -> qty (موثَّق فقط)
    const allByItem = {};      // itemId -> qty (موثَّق + غير موثَّق بعد) — لفحص تجاوز كمية العقد
    wir.acceptances.forEach(a => {
      allByItem[a.itemId] = round2((allByItem[a.itemId] || 0) + a.qty);
      if (a.confirmed) approvedByItem[a.itemId] = round2((approvedByItem[a.itemId] || 0) + a.qty);
    });

    // فحص تعدّد المُطالِب لنفس الاعتماد (دفاعي — القفل يمنعه عادة، لكن يُفحص صراحة لسلامة البيانات)
    const consByAcc = {};
    wir.consumptions.forEach(c => { (consByAcc[c.accId] = consByAcc[c.accId] || []).push(c); });
    const multiClaimant = Object.entries(consByAcc).filter(([, list]) => list.length > 1)
      .map(([accId, list]) => ({ accId, consumptions: list }));

    const itemChecks = [];
    const allItemIds = new Set([...Object.keys(allByItem), ...Object.keys(claimed)]);
    allItemIds.forEach(itemId => {
      const it = boqById.get(itemId);
      const approvedQty = round2(approvedByItem[itemId] || 0);
      const totalAcceptedQty = round2(allByItem[itemId] || 0);
      const clientClaimed = round2((claimed[itemId] && claimed[itemId].client) || 0);
      const subClaimedTotal = round2(Object.values((claimed[itemId] && claimed[itemId].subs) || {}).reduce((s, q) => s + q, 0));
      const clientOver = clientClaimed > approvedQty + 0.01;
      const subOver = subClaimedTotal > approvedQty + 0.01;
      const overConsumption = it && totalAcceptedQty > (Number(it.totalQty) || 0) + 0.01;
      itemChecks.push({
        itemId, itemDesc: it ? it.desc : ('#' + itemId), itemUnit: it ? it.unit : '',
        contractQty: it ? (Number(it.totalQty) || 0) : null,
        approvedQty, totalAcceptedQty, clientClaimed, subClaimedTotal,
        clientOver, subOver, overConsumption,
        clientOverBy: clientOver ? round2(clientClaimed - approvedQty) : 0,
        subOverBy: subOver ? round2(subClaimedTotal - approvedQty) : 0
      });
    });
    itemChecks.sort((a, b) => (b.clientOverBy + b.subOverBy) - (a.clientOverBy + a.subOverBy));

    // القيمة القابلة للمطالبة ("مصنع الإنتاجية") — موثَّق فقط، مجمَّعة يومياً وشهرياً
    const dailyMap = {}, monthlyMap = {};
    wir.acceptances.forEach(a => {
      if (!a.confirmed) return;
      const val = round2(a.qty * (Number(a.unitRate) || 0));
      const d = String(a.date || '').slice(0, 10), m = d.slice(0, 7);
      if (d) dailyMap[d] = round2((dailyMap[d] || 0) + val);
      if (m) monthlyMap[m] = round2((monthlyMap[m] || 0) + val);
    });
    const daily = Object.keys(dailyMap).sort().map(d => ({ date: d, value: dailyMap[d] }));
    const monthly = Object.keys(monthlyMap).sort().map(m => ({ month: m, value: monthlyMap[m] }));
    const totalApprovedValue = round2(daily.reduce((s, d) => s + d.value, 0));
    const pendingCount = wir.acceptances.filter(a => !a.confirmed).length;

    const flagged = itemChecks.filter(x => x.clientOver || x.subOver || x.overConsumption);
    const verdict = (flagged.length === 0 && multiClaimant.length === 0) ? 'clean'
      : (itemChecks.some(x => x.overConsumption) || multiClaimant.length ? 'severe' : 'warning');

    return {
      verdict, itemChecks, flaggedCount: flagged.length, totalItems: itemChecks.length,
      multiClaimant, totalApprovedValue, daily, monthly, pendingCount
    };
  }

  // ---------- صفحة الوكيل ----------
  app.get('/wir', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'wir.html')));

  app.get('/api/projects/:id/wir', auth, (req, res) => {
    const p = getProjectOr(req, res, 'view'); if (!p) return;
    const wir = loadWir(p.id);
    res.json({
      report: analyze(p, wir),
      acceptances: wir.acceptances,
      consumptions: wir.consumptions,
      canManage: canManage(req.user, p),
      canConfirm: canConfirm(req.user, p),
      boqItems: (p.boqItems || []).map(it => ({ id: it.id, desc: it.desc, unit: it.unit, unitRate: Number(it.unitRate) || 0, totalQty: Number(it.totalQty) || 0 })),
      subs: (p.subcontractors || []).map(s => ({ id: s.id, name: s.name })),
      // قوائم مطالبات صالحة للربط (غير مرفوضة) — لاختيار المطالبة عند الاستهلاك
      claimOptions: {
        client: (p.mustakhlasat || []).filter(m => m.status !== 'rejected').map(m => ({ musNo: m.no, date: m.date })),
        sub: (p.subMustakhlasat || []).filter(m => m.status !== 'rejected').map(m => ({ musNo: m.no, subId: m.subId, date: m.date }))
      }
    });
  });

  // ---------- POST: تسجيل اعتماد استشاري جديد (مستند أصلي إلزامي) ----------
  app.post('/api/projects/:id/wir/acceptances', auth, (req, res) => {
    const p = getProjectOr(req, res, 'add'); if (!p) return;
    const b = req.body || {};
    const wirNo = String(b.wirNo || '').trim();
    const itemId = String(b.itemId || '').trim();
    const qty = round2(b.qty);
    const date = String(b.date || '').slice(0, 10) || now().slice(0, 10);
    const doc = b.doc && b.doc.url ? { url: String(b.doc.url), name: String(b.doc.name || 'مستند') } : null;
    if (!wirNo) return res.status(400).json({ error: 'رقم الاعتماد (WIR) مطلوب' });
    if (!itemId || !(p.boqItems || []).some(it => it.id === itemId)) return res.status(400).json({ error: 'اختر بنداً صحيحاً من جدول الكميات' });
    if (!(qty > 0)) return res.status(400).json({ error: 'الكمية يجب أن تكون أكبر من صفر' });
    if (!doc) return res.status(400).json({ error: 'إرفاق المستند الأصلي إلزامي لتسجيل الاعتماد' });
    const wir = loadWir(p.id);
    if (wir.acceptances.some(a => a.wirNo === wirNo)) return res.status(400).json({ error: 'رقم الاعتماد (WIR) مستخدم مسبقاً' });
    const it = (p.boqItems || []).find(x => x.id === itemId);
    const acc = {
      id: genId('acc'), wirNo, itemId, qty, unitRate: Number(it.unitRate) || 0, date, doc,
      by: req.user.name, createdAt: now(),
      confirmed: false, confirmedBy: null, confirmedAt: null,
      locked: false, lockedAt: null
    };
    wir.acceptances.push(acc);
    saveWir(p.id, wir);
    res.json({ ok: true, acceptance: acc });
  });

  // ---------- POST: توثيق اعتماد (أدمن/عميل/مدير مشاريع — ليس مدير المشروع) ----------
  app.post('/api/projects/:id/wir/acceptances/:accId/confirm', auth, (req, res) => {
    const p = getProjectOr(req, res, 'view'); if (!p) return;
    if (!canConfirm(req.user, p)) return res.status(403).json({ error: 'توثيق الاعتماد صلاحية الإدارة/المالك — ليس مدير المشروع' });
    const wir = loadWir(p.id);
    const acc = wir.acceptances.find(a => a.id === req.params.accId);
    if (!acc) return res.status(404).json({ error: 'الاعتماد غير موجود' });
    if (acc.confirmed) return res.status(400).json({ error: 'هذا الاعتماد مُوثَّق بالفعل' });
    acc.confirmed = true; acc.confirmedBy = req.user.name; acc.confirmedAt = now();
    saveWir(p.id, wir);
    res.json({ ok: true, acceptance: acc, report: analyze(p, wir) });
  });

  // ---------- POST: ربط اعتماد موثَّق بمطالبة (كامل كميته) — يُقفله فوراً ----------
  app.post('/api/projects/:id/wir/consume', auth, (req, res) => {
    const p = getProjectOr(req, res, 'edit'); if (!p) return;
    const b = req.body || {};
    const accId = String(b.accId || '').trim();
    const claimant = b.claimant === 'sub' ? 'sub' : 'client';
    const subId = claimant === 'sub' ? (Number(b.subId) || null) : null;
    const musNo = String(b.musNo || '').trim();
    if (claimant === 'sub' && !subId) return res.status(400).json({ error: 'اختر مقاول الباطن' });
    if (!musNo) return res.status(400).json({ error: 'اختر رقم المستخلص المراد الربط به' });
    const wir = loadWir(p.id);
    const acc = wir.acceptances.find(a => a.id === accId);
    if (!acc) return res.status(404).json({ error: 'الاعتماد غير موجود' });
    if (!acc.confirmed) return res.status(400).json({ error: 'لا يمكن ربط اعتماد غير مُوثَّق بعد — وثِّقه أولاً' });
    if (acc.locked) return res.status(400).json({ error: 'هذا الاعتماد مربوط ومقفل بالفعل — لا يمكن استهلاكه مرة أخرى' });
    const musExists = claimant === 'client'
      ? (p.mustakhlasat || []).some(m => m.no === musNo && m.status !== 'rejected')
      : (p.subMustakhlasat || []).some(m => m.no === musNo && m.subId === subId && m.status !== 'rejected');
    if (!musExists) return res.status(400).json({ error: 'المستخلص المحدَّد غير موجود لهذه الجهة' });
    const consumption = {
      id: genId('cons'), accId, claimant, subId, musNo, itemId: acc.itemId, qty: acc.qty,
      by: req.user.name, at: now()
    };
    wir.consumptions.push(consumption);
    acc.locked = true; acc.lockedAt = now();
    saveWir(p.id, wir);
    res.json({ ok: true, consumption, report: analyze(p, wir) });
  });

  // ---------- DELETE: حذف اعتماد لم يُستهلَك بعد ----------
  app.delete('/api/projects/:id/wir/acceptances/:accId', auth, (req, res) => {
    const p = getProjectOr(req, res, 'delete'); if (!p) return;
    const wir = loadWir(p.id);
    const acc = wir.acceptances.find(a => a.id === req.params.accId);
    if (!acc) return res.status(404).json({ error: 'الاعتماد غير موجود' });
    if (acc.locked) return res.status(400).json({ error: 'هذا الاعتماد مُستهلَك (مربوط بمطالبة) — لا يمكن حذفه' });
    wir.acceptances = wir.acceptances.filter(a => a.id !== req.params.accId);
    saveWir(p.id, wir);
    res.json({ ok: true });
  });

  console.log('✓ وحدة التحقّق الآلي للمستخلصات (WIR) مُركّبة');
  return {};
};
