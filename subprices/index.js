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
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, writeJSON, fs, auth, loadProject, canAccessProject, hasPerm } = ctx;

  const SP_DIR = path.join(DATA_DIR, 'subprices');
  const EXP_DIR = path.join(DATA_DIR, 'expenses');
  const WH_DIR = path.join(DATA_DIR, 'warehouse');
  fs.mkdirSync(SP_DIR, { recursive: true });

  const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const now = () => new Date().toISOString();

  // نموذج السعر الجديد لكل بند: { install, supply } — التركيب (مصنعية) + التوريد (المواد).
  // التوريد = 0 أو فارغ ⇒ المقاول مصنعية فقط. الإجمالي = install + supply.
  // توافق رجعي: القيمة المخزَّنة كرقم مفرد تُعامل كتركيب فقط (supply = 0).
  function normRate(v) {
    if (v == null) return null;
    let i, s;
    if (typeof v === 'object') { i = round2(v.install || 0); s = round2(v.supply || 0); }
    else { i = round2(v); s = 0; }
    if (i <= 0 && s <= 0) return null;
    return { install: i < 0 ? 0 : i, supply: s < 0 ? 0 : s, total: round2((i < 0 ? 0 : i) + (s < 0 ? 0 : s)) };
  }
  const spFile = id => path.join(SP_DIR, id + '.json');
  function loadSp(pid) {
    const o = readJSON(spFile(pid), { version: 0, rates: {} });
    o.rates = o.rates || {};
    return o;
  }
  function saveSp(pid, o) { o.version = (o.version || 0) + 1; writeJSON(spFile(pid), o); return o; }
  function loadExpenses(pid) { const o = readJSON(path.join(EXP_DIR, pid + '.json'), { items: [] }); o.items = o.items || []; return o; }
  function loadWarehouse(pid) { const o = readJSON(path.join(WH_DIR, pid + '.json'), { materials: [], issues: [] }); o.materials = o.materials || []; o.issues = o.issues || []; return o; }

  function getProjectOr(req, res, action) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    if (action && !hasPerm(req.user, p, 'subprices', action)) { res.status(403).json({ error: 'لا تملك صلاحية ' + action + ' على أسعار الباطن' }); return null; }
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
      // المعتمد جزئياً شامل الضريبة ← حصته من المبلغ بدون ضريبة (متسق مع وحدة المصاريف)
      const tot = Number(e.total) > 0 ? Number(e.total) : (Number(e.amount) || 0) + (Number(e.vat) || 0);
      const apprd = (e.status === 'partially_approved' || e.status === 'approved') && e.approvedAmount !== undefined && e.approvedAmount !== null;
      const amt = apprd ? (tot > 0 ? (Number(e.amount) || 0) * Math.min(Number(e.approvedAmount) || 0, tot) / tot : 0) : (Number(e.amount) || 0);
      invoiceFallback[e.boqItemId] = round2((invoiceFallback[e.boqItemId] || 0) + amt);
    });

    // الكمية المنفَّذة من يوميات العمل لكل بند — من مقاولي الباطن فقط (تنفيذ ذاتي خارج هذا التحليل)
    const subExecByItem = {}; // itemId -> qty
    (project.workLogs || []).forEach(l => {
      if (!l.applied || !l.itemId || !l.subId) return;
      if (villaFilter && (l.villaNo || '') !== villaFilter) return;
      subExecByItem[l.itemId] = round2((subExecByItem[l.itemId] || 0) + (Number(l.appliedQty) || 0));
    });

    // تُعرض كل بنود جدول الكميات (حتى بلا سعر باطن أو تنفيذ) حتى يراها المالك ويثبّت أسعارها — لا تُخفى البنود
    const rows = boqItems.map(it => {
      const executed = round2(subExecByItem[it.id] || 0);
      const ourRate = Number(it.unitRate) || 0;
      const rv = normRate(rates[it.id]);
      const hasSubRate = rv != null;
      // التركيب (مصنعية) + التوريد (مواد). سعر المقاول المحسوب في الهامش = الإجمالي (install + supply).
      const subInstall = rv ? rv.install : null;
      const subSupply = rv ? rv.supply : null;
      const subRate = rv ? rv.total : null;                 // الإجمالي — هو سعر المقاول الفعلي
      const isSupplyInstall = rv ? rv.supply > 0 : false;   // توريد وتركيب (المقاول يورّد المواد)
      const matSource = matCostByItem[it.id] ? 'warehouse' : (invoiceFallback[it.id] != null ? 'invoice' : 'none');
      const matTotal = matCostByItem[it.id] ? matCostByItem[it.id].total : (invoiceFallback[it.id] || 0);
      const subPortionTotal = matCostByItem[it.id] ? matCostByItem[it.id].subPortion : 0;
      const matRate = executed > 0.001 ? round2(matTotal / executed) : 0;
      const subMatRate = executed > 0.001 ? round2(subPortionTotal / executed) : 0;
      // تنبيه: بند «توريد وتركيب» (المقاول يورّد المواد) لكن انصرفت له مواد من مستودع الشركة —
      // ازدواج تكلفة، يُخصم من الهامش تلقائياً ويُعلَّم للمراجعة.
      const supplyMatLeak = isSupplyInstall && matRate > 0.001;
      let marginPerUnit = null, marginTotal = null, status = 'no_rate';
      if (hasSubRate) {
        marginPerUnit = round2(ourRate - subRate - matRate);
        marginTotal = round2(marginPerUnit * executed);
        status = marginPerUnit < 0 ? 'loss' : 'profit';
      }
      return {
        itemId: it.id, itemDesc: it.desc, itemUnit: it.unit, contractQty: Number(it.totalQty) || 0,
        ourRate, subRate, subInstall, subSupply, isSupplyInstall, supplyMatLeak,
        executed, matRate, subMatRate, matSource,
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
    const p = getProjectOr(req, res, 'view'); if (!p) return;
    const sp = loadSp(p.id);
    const villaFilter = req.query.villa ? String(req.query.villa) : null;
    res.json({
      report: analyze(p, sp.rates, loadExpenses(p.id), loadWarehouse(p.id), villaFilter),
      rates: sp.rates,
      canAddRate: hasPerm(req.user, p, 'subprices', 'add'),
      canEditRate: hasPerm(req.user, p, 'subprices', 'edit'),
      canDeleteRate: hasPerm(req.user, p, 'subprices', 'delete'),
      unitLabel: (p.info && p.info.unitLabel) || 'وحدة',
      boqItems: (p.boqItems || []).map(it => ({ id: it.id, desc: it.desc, unit: it.unit }))
    });
  });

  // تثبيت سعر لبند لم يكن له سعر معتمد قبل = "إضافة"، وتغيير سعر قائم = "تعديل"، وإخلاء الحقل = "حذف" —
  // كل إجراء منها يُفرض بصلاحيته الخاصة (مثلاً: مدير المشروع يضيف سعراً جديداً لأول مرة لكن لا يُعدّل أو يحذف سعراً مثبَّتاً سلفاً)
  app.post('/api/projects/:id/subprices/rate', auth, (req, res) => {
    const p = getProjectOr(req, res, 'view'); if (!p) return;
    const b = req.body || {};
    const itemId = String(b.itemId || '').trim();
    if (!itemId || !(p.boqItems || []).some(it => it.id === itemId)) return res.status(400).json({ error: 'بند غير صحيح' });
    const sp = loadSp(p.id);
    const hadRate = normRate(sp.rates[itemId]) != null;
    // التركيب (مصنعية) + التوريد (مواد). توافق رجعي: الحقل القديم rate = التركيب.
    const install = round2(b.install != null ? b.install : (b.rate != null ? b.rate : 0));
    const supply = round2(b.supply != null ? b.supply : 0);
    const ins = install > 0 ? install : 0;
    const sup = supply > 0 ? supply : 0;
    const clearing = (ins <= 0 && sup <= 0);   // إفراغ التركيب والتوريد معاً = حذف السعر المعتمد
    const action = clearing ? 'delete' : (hadRate ? 'edit' : 'add');
    if (!hasPerm(req.user, p, 'subprices', action)) {
      return res.status(403).json({ error: 'لا تملك صلاحية ' + action + ' على أسعار الباطن' });
    }
    if (clearing) delete sp.rates[itemId];
    else sp.rates[itemId] = { install: ins, supply: sup };
    sp.updatedBy = req.user.name; sp.updatedAt = now();
    saveSp(p.id, sp);
    const villaFilter = req.query.villa ? String(req.query.villa) : null;
    res.json({ ok: true, rates: sp.rates, report: analyze(p, sp.rates, loadExpenses(p.id), loadWarehouse(p.id), villaFilter) });
  });

  console.log('✓ وحدة أسعار مقاولي الباطن المعتمدة (SubPrices) مُركّبة');
  return {};
};
