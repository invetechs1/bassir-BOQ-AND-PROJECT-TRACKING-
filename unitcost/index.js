'use strict';
/*
 * وحدة «سعر الوحدة لكل مُنفِّذ» — مقارنة كفاءة استهلاك المواد بين المنفّذين.
 *
 * الهدف: لكل بند، يحسب النظام تكلفة/معدل استهلاك المواد لكل مُنفِّذ على حِدة
 * (كل مقاول باطن + العمالة الذاتية)، فيظهر التفاوت بينهم → مَن كفء ومَن يهدر/يسيء
 * الاستخدام/يسرق، مع تقدير قيمة الهدر = الفرق عن أكفأ مُنفِّذ.
 *
 * مصادر البيانات (كلها موجودة مسبقاً، بلا أي تغيير في طريقة العمل):
 *  - صرف المستودع data/warehouse/<id>.json: كل صرف مربوط بـ (المُنفِّذ bearer/subId،
 *    البند boqItemId، الصنف materialId، الكمية، الفيلا).
 *  - يوميات المشروع project.workLogs: الإنتاجية لكل مُنفِّذ لكل بند (qty, subId, villaNo).
 *  - فواتير المواد data/expenses/<id>.json: لاشتقاق سعر وحدة الصنف
 *    (Σ المبلغ ÷ Σ الكمية) للأصناف المربوطة بصنف مستودع.
 */
const path = require('path');

module.exports = function initUnitCost(ctx) {
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, fs, auth, loadProject, canAccessProject } = ctx;

  const WH_DIR = path.join(DATA_DIR, 'warehouse');
  const EXP_DIR = path.join(DATA_DIR, 'expenses');

  const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const r3 = n => Math.round((Number(n) || 0) * 1000) / 1000;
  const recipKey = (bearer, subId) => (bearer === 'sub' && subId) ? ('sub:' + subId) : 'own';
  const VAR_FLAG = 15; // نسبة التفاوت التي تُعتبر مؤشر هدر (%)

  function loadWh(pid) { const o = readJSON(path.join(WH_DIR, pid + '.json'), { materials: [], issues: [] }); o.materials = o.materials || []; o.issues = o.issues || []; return o; }
  function loadExp(pid) { const o = readJSON(path.join(EXP_DIR, pid + '.json'), { items: [] }); return o.items || o || []; }

  function getProjectOr(req, res) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    return p;
  }

  function analyze(project, wh, expItems, villaFilter) {
    const boqById = new Map((project.boqItems || []).map(it => [it.id, it]));
    const subName = id => { const s = (project.subcontractors || []).find(x => x.id === id); return s ? (s.name || ('مقاول باطن #' + id)) : ('مقاول باطن #' + id); };
    const matOf = id => (wh.materials || []).find(m => m.id === id) || { name: '؟', unit: '' };

    // 1) سعر وحدة الصنف: سعر المستودع المُدخَل أولاً (دفعة)، ثم المُشتقّ من الفواتير احتياطياً
    const pAgg = {}, qAgg = {};
    (expItems || []).forEach(e => {
      if (e.type === 'material' && e.warehouseMaterialId && Number(e.materialQty) > 0 && Number(e.amount) > 0) {
        const mid = String(e.warehouseMaterialId);
        pAgg[mid] = (pAgg[mid] || 0) + Number(e.amount);
        qAgg[mid] = (qAgg[mid] || 0) + Number(e.materialQty);
      }
    });
    const whPrice = {}; (wh.materials || []).forEach(m => { if (m.unitPrice != null && m.unitPrice !== '') whPrice[String(m.id)] = Number(m.unitPrice); });
    const avgPrice = mid => (whPrice[String(mid)] != null ? whPrice[String(mid)] : (qAgg[mid] > 0 ? pAgg[mid] / qAgg[mid] : null));

    // 2) الإنتاجية لكل (بند، مُنفِّذ)
    const prod = {};
    (project.workLogs || []).forEach(l => {
      if (!l.itemId || !boqById.has(l.itemId)) return;
      if (villaFilter && String(l.villaNo || '') !== villaFilter) return;
      const k = recipKey(l.subId ? 'sub' : 'own', l.subId || null);
      (prod[l.itemId] = prod[l.itemId] || {});
      prod[l.itemId][k] = r3((prod[l.itemId][k] || 0) + (Number(l.qty) || 0));
    });

    // 3) المواد المصروفة لكل (بند، مُنفِّذ، صنف)
    const used = {};
    (wh.issues || []).forEach(x => {
      if (!x.boqItemId || !boqById.has(x.boqItemId)) return;
      if (villaFilter && String(x.villaNo || '') !== villaFilter) return;
      const k = recipKey(x.bearer, x.subId);
      (used[x.boqItemId] = used[x.boqItemId] || {});
      (used[x.boqItemId][k] = used[x.boqItemId][k] || {});
      used[x.boqItemId][k][x.materialId] = r3((used[x.boqItemId][k][x.materialId] || 0) + (Number(x.qty) || 0));
    });

    const itemIds = new Set([...Object.keys(prod), ...Object.keys(used)]);
    let itemsComparable = 0, flaggedItems = 0, maxVariance = 0, totalPotentialSaving = 0;
    const offender = {}; // execKey -> { name, lostValue, worstCount }

    const rows = [];
    itemIds.forEach(itemId => {
      const it = boqById.get(itemId); if (!it) return;
      const unit = it.unit || '';
      const keys = new Set([...Object.keys(prod[itemId] || {}), ...Object.keys(used[itemId] || {})]);
      const executors = Array.from(keys).map(k => {
        const isOwn = k === 'own';
        const subId = isOwn ? null : Number(k.split(':')[1]);
        const Q = (prod[itemId] && prod[itemId][k]) || 0;
        const matMap = (used[itemId] && used[itemId][k]) || {};
        const materials = Object.entries(matMap).map(([mid, q]) => {
          const price = avgPrice(mid); const m = matOf(mid);
          return {
            materialId: mid, name: m.name, matUnit: m.unit, qty: r3(q),
            unitPrice: price != null ? r2(price) : null,
            cost: price != null ? r2(q * price) : null,
            ratePerUnit: Q > 0 ? r3(q / Q) : null
          };
        }).sort((a, b) => (b.cost || 0) - (a.cost || 0) || b.qty - a.qty);
        const priced = materials.filter(m => m.cost != null);
        const pricing = materials.length === 0 ? 'none' : (priced.length === materials.length ? 'full' : 'partial');
        const materialCost = materials.length ? (priced.length ? r2(priced.reduce((s, m) => s + m.cost, 0)) : null) : 0;
        const costPerUnit = (Q > 0 && materialCost != null && materials.length > 0) ? r3(materialCost / Q) : null;
        return { key: k, isOwn, subId, name: isOwn ? 'العمالة الذاتية' : subName(subId), produced: r3(Q), unit, materials, materialCost, costPerUnit, pricing };
      }).sort((a, b) => (b.costPerUnit || 0) - (a.costPerUnit || 0));

      // المقارنة بين المنفّذين (بناءً على تكلفة الوحدة)
      const comp = executors.filter(e => e.costPerUnit != null && e.produced > 0);
      let best = null, worst = null, variancePct = null, bestCost = null, potentialSaving = 0;
      if (comp.length >= 2) {
        const sorted = [...comp].sort((a, b) => a.costPerUnit - b.costPerUnit);
        best = sorted[0].key; worst = sorted[sorted.length - 1].key;
        bestCost = sorted[0].costPerUnit;
        const wc = sorted[sorted.length - 1].costPerUnit;
        variancePct = bestCost > 0 ? r2((wc - bestCost) / bestCost * 100) : null;
        // قيمة الهدر = فرق كل مُنفِّذ عن الأكفأ × ما أنتجه
        comp.forEach(e => {
          if (e.key === best) return;
          const lost = r2((e.costPerUnit - bestCost) * e.produced);
          if (lost > 0) {
            potentialSaving = r2(potentialSaving + lost);
            if (!offender[e.key]) offender[e.key] = { key: e.key, name: e.name, lostValue: 0, worstCount: 0 };
            offender[e.key].lostValue = r2(offender[e.key].lostValue + lost);
          }
        });
        if (offender[worst]) offender[worst].worstCount++;
        itemsComparable++;
        if (variancePct != null && variancePct > maxVariance) maxVariance = variancePct;
        totalPotentialSaving = r2(totalPotentialSaving + potentialSaving);
      }
      executors.forEach(e => { e.rank = e.key === best ? 'best' : (e.key === worst ? 'worst' : 'mid'); });
      const flagged = variancePct != null && variancePct >= VAR_FLAG;
      if (flagged) flaggedItems++;

      rows.push({
        itemId, div: it.divAr || it.div || '', desc: it.desc, unit,
        executors, comparable: comp.length, variancePct, flagged,
        bestCost, potentialSaving
      });
    });

    rows.sort((a, b) => (b.flagged - a.flagged) || ((b.variancePct || -1) - (a.variancePct || -1)) || String(a.itemId).localeCompare(String(b.itemId)));
    const offenders = Object.values(offender).sort((a, b) => b.lostValue - a.lostValue).slice(0, 6);

    return {
      rows,
      summary: {
        items: rows.length,
        comparable: itemsComparable,
        flagged: flaggedItems,
        maxVariance: r2(maxVariance),
        potentialSaving: r2(totalPotentialSaving)
      },
      offenders,
      villaFilter: villaFilter || null
    };
  }

  function villaList(project, wh) {
    const s = new Set();
    (wh.issues || []).forEach(x => { if (x.villaNo) s.add(String(x.villaNo)); });
    (project.workLogs || []).forEach(l => { if (l.villaNo) s.add(String(l.villaNo)); });
    return Array.from(s).sort((a, b) => String(a).localeCompare(String(b), 'ar', { numeric: true }));
  }

  // ================= المسارات =================
  app.get('/unitcost', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'unitcost.html')));

  app.get('/api/projects/:id/unit-cost', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    const wh = loadWh(p.id);
    const villaFilter = req.query.villa ? String(req.query.villa) : '';
    const out = analyze(p, wh, loadExp(p.id), villaFilter);
    out.villas = villaList(p, wh);
    res.json(out);
  });

  console.log('✓ وحدة سعر الوحدة لكل مُنفِّذ (UnitCost) مُركّبة');
  return { analyze };
};
