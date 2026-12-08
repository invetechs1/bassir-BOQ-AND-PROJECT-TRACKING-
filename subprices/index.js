'use strict';
/*
 * أسعار مقاولي الباطن المعتمدة + ربح/خسارة كل بند:
 * يثبّت الأدمن/المالك سعراً واحداً معتمداً لكل بند جدول كميات (بغض النظر عن أي مقاول باطن ينفّذه)،
 * حتى لا يمنح مدير المشروع المقاولين أسعاراً مختلفة لنفس البند. يحسب هامش الربح/الخسارة لكل بند.
 *
 * التخزين: data/subprices/<projectId>.json = { version, rates:{ itemId:price }, updatedBy, updatedAt }
 * معادلة الربح: marginPerUnit = ourRate − subRate − matRate
 *
 * تصحيح مهم: حقل bearer في المستودع هو الجهة المستلمة (ذاتي/مقاول باطن) — وليس من يدفع ثمن المادة.
 * بما أن كل صنف في المستودع اشترته الشركة، فكل ما صُرف لبند (لأي جهة) يُنقص هامشه — بصرف النظر عمّن استلمه.
 * كان بناء سابق يستبعد خطأً مواد المستلم "مقاول باطن" فيُخفي خسائر حقيقية؛ الآن تُحتسب جميعها، ويُعرض
 * جزء الباطن (subMatRate) للعلم فقط. الرجوع لإجمالي الفواتير (حين لا حركة مستودع للبند) يبقى يستبعد
 * سطور bearer='sub' (استرداد فعلي من المقاول، ليست تكلفة على الشركة).
 */
const path = require('path');

module.exports = function initSubPrices(ctx) {
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, writeJSON, fs, auth, loadProject, canAccessProject } = ctx;

  const SP_DIR = path.join(DATA_DIR, 'subprices');
  const EXP_DIR = path.join(DATA_DIR, 'expenses');
  const WH_DIR = path.join(DATA_DIR, 'warehouse');
  fs.mkdirSync(SP_DIR, { recursive: true });

  const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const now = () => new Date().toISOString();
  const spFile = id => path.join(SP_DIR, id + '.json');
  function loadSp(pid) {
    const o = readJSON(spFile(pid), { version: 0, rates: {}, approvers: [] });
    o.rates = o.rates || {};
    o.approvers = o.approvers || [];
    return o;
  }
  function saveSp(pid, o) { o.version = (o.version || 0) + 1; writeJSON(spFile(pid), o); return o; }
  function loadExpenses(pid) { const o = readJSON(path.join(EXP_DIR, pid + '.json'), { items: [] }); o.items = o.items || []; return o; }
  function loadWarehouse(pid) { const o = readJSON(path.join(WH_DIR, pid + '.json'), { materials: [], issues: [] }); o.materials = o.materials || []; o.issues = o.issues || []; return o; }

  function loadUsers() { return readJSON(path.join(DATA_DIR, 'users.json'), []); }
  const isOwner = (user) => ['admin', 'client'].includes(user.role);
  // من يثبّت السعر المعتمد؟ المالك (أدمن/عميل) دائماً لكل المشاريع، أو مدير مشروع فُوِّض صراحةً لهذا المشروع.
  function canSetRate(user, project) {
    if (!canAccessProject(user, project)) return false;
    if (isOwner(user)) return true;
    if (user.role === 'pm') return (loadSp(project.id).approvers || []).includes(user.id);
    return false;
  }
  function projectManager(project) {
    if (!project.managerUserId) return null;
    const u = loadUsers().find(x => x.id === project.managerUserId);
    return { id: project.managerUserId, name: (u && u.name) || ('مدير المشروع #' + project.managerUserId) };
  }
  function getProjectOr(req, res) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    return p;
  }

  // سعر الوحدة لكل دفعة مستودع — مباشرة من خاصية المادة نفسها (نموذج تسعير الدفعة)، لا اشتقاقاً من الفواتير
  function materialUnitPrices(wh) {
    const prices = {};
    (wh.materials || []).forEach(m => { if (Number(m.unitPrice) > 0) prices[m.id] = Number(m.unitPrice); });
    return prices;
  }

  function analyze(project, rates, expenses, wh, villaFilter) {
    const boqItems = project.boqItems || [];
    const matPrices = materialUnitPrices(wh);

    // تكلفة المواد المحمَّلة لكل بند من كل حركات الصرف المرتبطة به (بسعر الدفعة) — بصرف النظر عن الجهة
    // المستلمة (المستودع كله على الشركة)؛ جزء الباطن يُحسب أيضاً منفصلاً للعرض فقط (subMatRate).
    const matCostByItem = {}; // itemId -> { total: amt, subPortion: amt, hasWarehouseMovement: true }
    wh.issues.forEach(x => {
      if (!x.boqItemId) return;
      if (villaFilter && (x.villaNo || '') !== villaFilter) return;
      const g = matCostByItem[x.boqItemId] || (matCostByItem[x.boqItemId] = { total: 0, subPortion: 0, hasWarehouseMovement: true });
      const price = matPrices[x.materialId] || 0;
      const amt = round2((Number(x.qty) || 0) * price);
      g.total = round2(g.total + amt);
      if (x.bearer === 'sub') g.subPortion = round2(g.subPortion + amt);
    });
    // رجوعاً لإجمالي الفواتير مباشرة لبند لا حركة مستودع له على الإطلاق — تُستبعد منها سطور bearer='sub'
    // (استرداد فعلي محمَّل على المقاول، وليست تكلفة تتحمّلها الشركة، خلافاً لمواد المستودع).
    const invoiceFallback = {}; // itemId -> amt
    expenses.items.forEach(e => {
      if (e.type !== 'material' || !e.boqItemId || e.status === 'rejected' || e.bearer === 'sub' || matCostByItem[e.boqItemId]) return;
      const amt = Number(e.status === 'partially_approved' ? e.approvedAmount : e.amount) || 0;
      invoiceFallback[e.boqItemId] = round2((invoiceFallback[e.boqItemId] || 0) + amt);
    });

    // الكمية المنفَّذة من يوميات العمل لكل بند — من مقاولي الباطن فقط (تنفيذ ذاتي خارج هذا التحليل)
    const subExecByItem = {}; // itemId -> qty
    (project.workLogs || []).forEach(l => {
      if (!l.applied || !l.itemId || !l.subId) return;
      if (villaFilter && (l.villaNo || '') !== villaFilter) return;
      subExecByItem[l.itemId] = round2((subExecByItem[l.itemId] || 0) + (Number(l.appliedQty) || 0));
    });

    const rows = boqItems.map(it => {
      const executed = round2(subExecByItem[it.id] || 0);
      const ourRate = Number(it.unitRate) || 0;
      const hasSubRate = rates[it.id] != null;
      const subRate = hasSubRate ? round2(rates[it.id]) : null;
      const matSource = matCostByItem[it.id] ? 'warehouse' : (invoiceFallback[it.id] != null ? 'invoice' : 'none');
      const matTotal = matCostByItem[it.id] ? matCostByItem[it.id].total : (invoiceFallback[it.id] || 0);
      const subPortionTotal = matCostByItem[it.id] ? matCostByItem[it.id].subPortion : 0;
      const matRate = executed > 0.001 ? round2(matTotal / executed) : 0;
      const subMatRate = executed > 0.001 ? round2(subPortionTotal / executed) : 0;
      let marginPerUnit = null, marginTotal = null, status = 'no_rate';
      if (hasSubRate) {
        marginPerUnit = round2(ourRate - subRate - matRate);
        marginTotal = round2(marginPerUnit * executed);
        status = marginPerUnit < 0 ? 'loss' : 'profit';
      }
      return {
        itemId: it.id, itemDesc: it.desc, itemUnit: it.unit, contractQty: Number(it.totalQty) || 0,
        ourRate, subRate, executed, matRate, subMatRate, matSource,
        marginPerUnit, marginTotal, status
      };
    }).sort((a, b) => (a.marginPerUnit == null ? 1 : 0) - (b.marginPerUnit == null ? 1 : 0) || (a.marginPerUnit || 0) - (b.marginPerUnit || 0));

    const lossCount = rows.filter(r => r.status === 'loss').length;
    const noRateCount = rows.filter(r => r.status === 'no_rate').length;
    const totalMargin = round2(rows.reduce((s, r) => s + (r.marginTotal || 0), 0));
    // قائمة الوحدات (فيلل/مباني) الظاهرة في يوميات العمل — لشريط التصفية
    const villas = Array.from(new Set((project.workLogs || []).map(l => l.villaNo).filter(Boolean)));

    return { rows, lossCount, noRateCount, totalMargin, totalRows: rows.length, villas, villaFilter: villaFilter || null };
  }

  // ---------- صفحة الوكيل ----------
  app.get('/subprices', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'subprices.html')));

  app.get('/api/projects/:id/subprices', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    const sp = loadSp(p.id);
    const villaFilter = req.query.villa ? String(req.query.villa) : null;
    res.json({
      report: analyze(p, sp.rates, loadExpenses(p.id), loadWarehouse(p.id), villaFilter),
      rates: sp.rates,
      canSetRate: canSetRate(req.user, p),
      isOwner: isOwner(req.user),
      approvers: sp.approvers || [],
      projectManager: projectManager(p),
      unitLabel: (p.info && p.info.unitLabel) || 'وحدة',
      boqItems: (p.boqItems || []).map(it => ({ id: it.id, desc: it.desc, unit: it.unit }))
    });
  });

  app.post('/api/projects/:id/subprices/rate', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canSetRate(req.user, p)) return res.status(403).json({ error: 'تثبيت السعر المعتمد صلاحية الإدارة/المالك فقط' });
    const b = req.body || {};
    const itemId = String(b.itemId || '').trim();
    if (!itemId || !(p.boqItems || []).some(it => it.id === itemId)) return res.status(400).json({ error: 'بند غير صحيح' });
    const sp = loadSp(p.id);
    if (b.rate === null || b.rate === '' || Number(b.rate) <= 0) delete sp.rates[itemId];
    else sp.rates[itemId] = round2(b.rate);
    sp.updatedBy = req.user.name; sp.updatedAt = now();
    saveSp(p.id, sp);
    const villaFilter = req.query.villa ? String(req.query.villa) : null;
    res.json({ ok: true, rates: sp.rates, report: analyze(p, sp.rates, loadExpenses(p.id), loadWarehouse(p.id), villaFilter) });
  });

  // تفويض/سحب صلاحية اعتماد الأسعار لمدير المشروع — لهذا المشروع فقط — المالك/الإدارة فقط
  app.post('/api/projects/:id/subprices/approvers', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!isOwner(req.user)) return res.status(403).json({ error: 'تفويض اعتماد الأسعار صلاحية المالك/الإدارة فقط' });
    const b = req.body || {};
    const userId = Number(b.userId) || null;
    const allow = !!b.allow;
    if (!userId) return res.status(400).json({ error: 'مستخدم غير صحيح' });
    const sp = loadSp(p.id); sp.approvers = sp.approvers || [];
    if (allow) { if (!sp.approvers.includes(userId)) sp.approvers.push(userId); }
    else { sp.approvers = sp.approvers.filter(x => x !== userId); }
    sp.updatedBy = req.user.name; sp.updatedAt = now();
    saveSp(p.id, sp);
    res.json({ ok: true, approvers: sp.approvers });
  });

  console.log('✓ وحدة أسعار مقاولي الباطن المعتمدة (SubPrices) مُركّبة');
  return {};
};
