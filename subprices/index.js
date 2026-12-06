'use strict';
/*
 * وحدة «الأسعار المعتمدة لمقاولي الباطن» + ربحية البند.
 *
 * الفكرة: مدير النظام (الأدمن/المالك) هو من يعتمد سعراً ثابتاً لكل بند يُعطى لمقاول الباطن،
 * فلا يستطيع مدير المشروع إعطاء نفس البند بسعر مختلف لمقاولين مختلفين (منع التلاعب/الخطأ).
 *
 * الربحية لكل بند: سعرنا (سعر الوحدة في جدول الكميات) − سعر الباطن المعتمد − تكلفة المواد
 * المستهلكة للوحدة (من فواتير المصاريف المرتبطة بالبند) = هامش الوحدة → ربحان أو خسران.
 *
 * تخزين لكل مشروع: data/subprices/<projectId>.json  = { version, rates: { itemId: price } }
 */
const path = require('path');

module.exports = function initSubPrices(ctx) {
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, writeJSON, fs, auth, loadProject, canAccessProject } = ctx;

  const SP_DIR = path.join(DATA_DIR, 'subprices');
  const EXP_DIR = path.join(DATA_DIR, 'expenses');
  const WH_DIR = path.join(DATA_DIR, 'warehouse');
  fs.mkdirSync(SP_DIR, { recursive: true });

  const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const round3 = n => Math.round((Number(n) || 0) * 1000) / 1000;
  const now = () => new Date().toISOString();
  const spFile = id => path.join(SP_DIR, id + '.json');
  function loadSp(pid) { const o = readJSON(spFile(pid), { version: 0, rates: {} }); o.rates = o.rates || {}; return o; }
  function saveSp(pid, o) { o.version = (o.version || 0) + 1; writeJSON(spFile(pid), o); return o; }
  function loadExp(pid) { const o = readJSON(path.join(EXP_DIR, pid + '.json'), { items: [] }); return o.items || o || []; }
  function loadWh(pid) { const o = readJSON(path.join(WH_DIR, pid + '.json'), { materials: [], issues: [] }); o.materials = o.materials || []; o.issues = o.issues || []; return o; }

  // اعتماد سعر الباطن: مدير النظام (أدمن) أو المالك (client) فقط — ليس مدير المشروع
  function canSetRate(user, project) { return canAccessProject(user, project) && ['admin', 'client'].includes(user.role); }
  function getProjectOr(req, res) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    return p;
  }

  // سعر وحدة الصنف من الفواتير (متوسط مرجّح): Σ المبلغ ÷ Σ الكمية
  function materialPrices(expItems) {
    const pAgg = {}, qAgg = {};
    (expItems || []).forEach(e => {
      if (e.type === 'material' && e.warehouseMaterialId && Number(e.materialQty) > 0 && Number(e.amount) > 0) {
        const mid = String(e.warehouseMaterialId);
        pAgg[mid] = (pAgg[mid] || 0) + Number(e.amount);
        qAgg[mid] = (qAgg[mid] || 0) + Number(e.materialQty);
      }
    });
    return mid => (qAgg[mid] > 0 ? pAgg[mid] / qAgg[mid] : null);
  }

  // قائمة الفلل/المباني لفلترة النتائج
  function villaList(project, wh) {
    const s = new Set();
    (wh.issues || []).forEach(x => { if (x.villaNo) s.add(String(x.villaNo)); });
    (project.workLogs || []).forEach(l => { if (l.villaNo) s.add(String(l.villaNo)); });
    return Array.from(s).sort((a, b) => String(a).localeCompare(String(b), 'ar', { numeric: true }));
  }

  // (قديم — محفوظ للتوافق) تكلفة المواد المصروفة لكل بند من مبالغ الفواتير
  function materialByItem(pid) {
    const db = readJSON(path.join(EXP_DIR, pid + '.json'), { items: [] });
    const by = {};
    (db.items || []).forEach(e => { if (e.type === 'material' && e.boqItemId) by[e.boqItemId] = round2((by[e.boqItemId] || 0) + (Number(e.amount) || 0)); });
    return by;
  }

  /*
   * تحليل الربحية لكل بند مع التحسينات الثلاثة:
   *  (1) فلترة اختيارية بالفيلا/المبنى (villaFilter).
   *  (2) تكلفة المواد = الكمية المصروفة فعلياً من المستودع × سعر الصنف من الفواتير
   *      (بدل مبلغ الفاتورة مباشرة). عند غياب حركة مستودع للبند يُستخدم مبلغ الفاتورة
   *      كتقدير احتياطي (matSource='invoice').
   *  (3) فصل المواد المحمّلة علينا (bearer='own') عن المحمّلة على الباطن
   *      (bearer='sub' مستردّة) — هامشنا يُخصم منه نصيب الـ own فقط.
   */
  function analyze(project, sp, villaFilter) {
    const boq = project.boqItems || [];
    const rates = sp.rates || {};
    const wh = loadWh(project.id);
    const expItems = loadExp(project.id);
    const invPrice = materialPrices(expItems);
    // سعر الصنف: سعر المستودع المُدخَل أولاً (دفعة)، ثم المُشتقّ من الفواتير احتياطياً
    const whPrice = {}; (wh.materials || []).forEach(m => { if (m.unitPrice != null && m.unitPrice !== '') whPrice[String(m.id)] = Number(m.unitPrice); });
    const priceOf = mid => (whPrice[String(mid)] != null ? whPrice[String(mid)] : invPrice(mid));
    villaFilter = villaFilter ? String(villaFilter) : '';

    // (2) تكلفة المواد المصروفة من المستودع لكل بند. كل مخزون المستودع اشترته الشركة ودفعت
    //     ثمنه، فمواد البند كلها تُحمَّل علينا سواء صُرفت للعمالة الذاتية أو لمقاول الباطن
    //     (الـ bearer هنا = الجهة المستلمة، لا مَن يتحمّل الكلفة). نحتفظ بنصيب الباطن للعرض فقط.
    const whByItem = {}; // itemId -> { total, subPortion, unpriced:bool, hasIssues:bool }
    (wh.issues || []).forEach(x => {
      if (!x.boqItemId) return;
      if (villaFilter && String(x.villaNo || '') !== villaFilter) return;
      const g = (whByItem[x.boqItemId] = whByItem[x.boqItemId] || { total: 0, subPortion: 0, unpriced: false, hasIssues: true });
      g.hasIssues = true;
      const price = priceOf(String(x.materialId));
      const qty = Number(x.qty) || 0;
      if (price == null) { if (qty > 0) g.unpriced = true; return; }
      const cost = qty * price;
      g.total = round2(g.total + cost);
      if (x.bearer === 'sub') g.subPortion = round2(g.subPortion + cost);
    });

    // تقدير احتياطي من الفواتير لكل بند — يُستخدم فقط إن لا توجد حركة مستودع.
    // المواد المُحمَّلة مالياً على الباطن (فاتورة bearer='sub' مستردّة) تُستثنى هنا فقط.
    const invOwnByItem = {};
    expItems.forEach(e => {
      if (e.type === 'material' && e.boqItemId && e.bearer !== 'sub') invOwnByItem[e.boqItemId] = round2((invOwnByItem[e.boqItemId] || 0) + (Number(e.amount) || 0));
    });

    // (1) الكمية المنتَجة لكل بند في الفيلا المختارة (من اليوميات) — عند الفلترة
    const prodVilla = {};
    if (villaFilter) {
      (project.workLogs || []).forEach(l => {
        if (!l.itemId) return;
        if (String(l.villaNo || '') !== villaFilter) return;
        prodVilla[l.itemId] = round3((prodVilla[l.itemId] || 0) + (Number(l.qty) || 0));
      });
    }

    let profitItems = 0, lossItems = 0, unpriced = 0, totalMargin = 0, totalSubBorne = 0;
    const rows = boq.map(it => {
      const ourRate = Number(it.unitRate) || 0;
      const executed = villaFilter ? round3(prodVilla[it.id] || 0) : (Number(it.executedQty) || 0);
      const subRate = rates[it.id] != null ? round3(rates[it.id]) : null;

      // تحديد مصدر تكلفة المواد (كلها محمّلة علينا — مخزون الشركة)
      const g = whByItem[it.id];
      let matSpentTotal = 0, subPortion = 0, matSource = 'none', matPartial = false;
      if (g && g.hasIssues) { matSpentTotal = round2(g.total); subPortion = round2(g.subPortion); matSource = 'warehouse'; matPartial = g.unpriced; }
      else if (!villaFilter && invOwnByItem[it.id] != null) { matSpentTotal = round2(invOwnByItem[it.id]); matSource = 'invoice'; }

      const matRate = (executed > 0 && (matSource !== 'none')) ? round3(matSpentTotal / executed) : null;       // تكلفة مواد الوحدة (كلها علينا)
      const subMatRate = (executed > 0 && matSource === 'warehouse' && subPortion > 0) ? round3(subPortion / executed) : null; // منها صُرف للباطن/وحدة (للعرض فقط)
      if (subPortion) totalSubBorne = round2(totalSubBorne + subPortion);

      let marginPerUnit = null, status = 'no-sub-rate', totalMarginItem = null;
      if (subRate != null) {
        marginPerUnit = round3(ourRate - subRate - (matRate || 0));
        totalMarginItem = executed > 0 ? round2(marginPerUnit * executed) : null;
        status = marginPerUnit > 0.001 ? 'profit' : (marginPerUnit < -0.001 ? 'loss' : 'even');
        if (status === 'profit') profitItems++; else if (status === 'loss') lossItems++;
        if (totalMarginItem != null) totalMargin = round2(totalMargin + totalMarginItem);
      } else unpriced++;

      return {
        itemId: it.id, div: it.divAr || it.div || '', desc: it.desc, unit: it.unit,
        ourRate, subRate, executed,
        matSpent: matSpentTotal, matRate, matSource, matPartial,
        subMatSpent: subPortion, subMatRate,
        costPerUnit: subRate != null ? round3(subRate + (matRate || 0)) : null,
        marginPerUnit, totalMargin: totalMarginItem, status
      };
    });
    return {
      rows,
      summary: {
        items: boq.length, priced: boq.length - unpriced, unpriced,
        profit: profitItems, loss: lossItems,
        totalMargin: round2(totalMargin), subBorne: round2(totalSubBorne)
      },
      villas: villaList(project, wh), villaFilter: villaFilter || null,
      rates
    };
  }

  // ================= المسارات =================
  app.get('/subprices', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'subprices.html')));

  app.get('/api/projects/:id/subprices', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    const out = analyze(p, loadSp(p.id), req.query.villa ? String(req.query.villa) : '');
    out.canSetRate = canSetRate(req.user, p);
    res.json(out);
  });

  // اعتماد/تعديل سعر الباطن لبند — أدمن/مالك فقط
  app.post('/api/projects/:id/subprices/rate', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canSetRate(req.user, p)) return res.status(403).json({ error: 'اعتماد أسعار الباطن صلاحية مدير النظام/المالك فقط — ليس مدير المشروع' });
    const b = req.body || {};
    const itemId = String(b.itemId || '').trim();
    if (!itemId || !(p.boqItems || []).some(it => it.id === itemId)) return res.status(400).json({ error: 'بند غير صحيح' });
    const sp = loadSp(p.id);
    if (b.rate === null || b.rate === '' || Number(b.rate) < 0) delete sp.rates[itemId];
    else sp.rates[itemId] = round3(b.rate);
    sp.updatedBy = req.user.name; sp.updatedAt = now();
    saveSp(p.id, sp);
    res.json({ ok: true, analysis: analyze(p, sp, req.body && req.body.villa ? String(req.body.villa) : '') });
  });

  console.log('✓ وحدة الأسعار المعتمدة لمقاولي الباطن (SubPrices) مُركّبة');
  return { analyze };
};
