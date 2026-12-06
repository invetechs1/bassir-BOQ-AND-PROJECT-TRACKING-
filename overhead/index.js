'use strict';
/*
 * وحدة «المصاريف العمومية» (Overhead / G&A allocation).
 *
 * الفكرة: المصاريف غير المباشرة (رواتب، إيجارات، عدد وأدوات، نثريات/أخرى) خلال فترة
 * تُجمَّع وتُوزَّع على البنود المنفّذة في نفس الفترة بنسبة «قيمة العمل المنفّذ» لكل بند،
 * فنحصل على صافي ربح حقيقي لكل بند بعد تحميل نصيبه من العمومية.
 *
 * مثال: عمومية 60,000 ÷ قيمة الأعمال المنفّذة 200,000 = 30% تُحمَّل على كل بند
 * بنسبة قيمته. البند الذي أنتج قيمة 10,000 يحمل 3,000.
 *
 * المصادر (كلها موجودة): مصاريف data/expenses + يوميات الإنتاجية project.workLogs +
 * صرف المستودع data/warehouse (المواد) + أسعار الباطن data/subprices.
 */
const path = require('path');

module.exports = function initOverhead(ctx) {
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, fs, auth, loadProject, canAccessProject } = ctx;

  const EXP_DIR = path.join(DATA_DIR, 'expenses');
  const WH_DIR = path.join(DATA_DIR, 'warehouse');
  const SP_DIR = path.join(DATA_DIR, 'subprices');

  const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const r3 = n => Math.round((Number(n) || 0) * 1000) / 1000;

  function loadExp(pid) { const o = readJSON(path.join(EXP_DIR, pid + '.json'), { items: [] }); return o.items || o || []; }
  function loadWh(pid) { const o = readJSON(path.join(WH_DIR, pid + '.json'), { materials: [], issues: [] }); o.materials = o.materials || []; o.issues = o.issues || []; return o; }
  function loadSubRates(pid) { const o = readJSON(path.join(SP_DIR, pid + '.json'), { rates: {} }); return o.rates || {}; }

  // عرض المصاريف العمومية (تشمل الرواتب) صلاحية الإدارة العليا: أدمن/مالك/مدير مشاريع
  function canView(user, project) { return canAccessProject(user, project) && ['admin', 'client', 'pmo'].includes(user.role); }
  function getProjectOr(req, res) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    return p;
  }

  const inPeriod = (d, from, to) => { const s = String(d || '').slice(0, 10); return (!from || s >= from) && (!to || s <= to); };

  // سعر الصنف: سعر المستودع (دفعة) أولاً ثم المُشتقّ من الفواتير
  function priceResolver(wh, expItems) {
    const pAgg = {}, qAgg = {};
    (expItems || []).forEach(e => { if (e.type === 'material' && e.warehouseMaterialId && Number(e.materialQty) > 0 && Number(e.amount) > 0) { const m = String(e.warehouseMaterialId); pAgg[m] = (pAgg[m] || 0) + Number(e.amount); qAgg[m] = (qAgg[m] || 0) + Number(e.materialQty); } });
    const whPrice = {}; (wh.materials || []).forEach(m => { if (m.unitPrice != null && m.unitPrice !== '') whPrice[String(m.id)] = Number(m.unitPrice); });
    return mid => (whPrice[String(mid)] != null ? whPrice[String(mid)] : (qAgg[mid] > 0 ? pAgg[mid] / qAgg[mid] : null));
  }

  // التصنيف المعروض للعمومية: راتب / إيجار / عدد وأدوات / نثريات-أخرى (حسب type + category)
  function overheadBucket(e) {
    if (e.type === 'salary') return 'رواتب';
    const c = (e.category || '') + ' ' + (e.description || '');
    if (/إيجار|ايجار|اجار|rent/i.test(c)) return 'إيجارات';
    if (/عدة|عدد|أدوات|ادوات|معدات|tool|equip/i.test(c)) return 'عدد وأدوات';
    return 'نثريات وأخرى';
  }

  function analyze(project, from, to) {
    const boq = project.boqItems || [];
    const boqById = new Map(boq.map(it => [it.id, it]));
    const expItems = loadExp(project.id);
    const wh = loadWh(project.id);
    const rates = loadSubRates(project.id);
    const priceOf = priceResolver(wh, expItems);

    // 1) مجمّع العمومية خلال الفترة (غير المواد، ومحمّلة علينا، وليست مربوطة ببند بعينه)
    let pool = 0; const byBucket = {};
    (expItems || []).forEach(e => {
      if (e.type === 'material') return;           // المواد تُعالَج عبر المستودع
      if (e.bearer === 'sub') return;              // محمّلة على الباطن (تُستردّ)
      if (!inPeriod(e.date, from, to)) return;
      const amt = Number(e.amount) || 0; if (!amt) return;
      pool = r2(pool + amt);
      const b = overheadBucket(e);
      byBucket[b] = r2((byBucket[b] || 0) + amt);
    });

    // 2) الكمية المنفّذة لكل بند خلال الفترة (من اليوميات)
    const prodQty = {};
    (project.workLogs || []).forEach(l => {
      if (!l.itemId || !boqById.has(l.itemId)) return;
      if (!inPeriod(l.date, from, to)) return;
      prodQty[l.itemId] = r3((prodQty[l.itemId] || 0) + (Number(l.qty) || 0));
    });

    // 3) المواد المصروفة لكل بند خلال الفترة (قيمة بالريال)
    const matByItem = {};
    (wh.issues || []).forEach(x => {
      if (!x.boqItemId || !boqById.has(x.boqItemId)) return;
      if (!inPeriod(x.date, from, to)) return;
      const price = priceOf(String(x.materialId)); if (price == null) return;
      matByItem[x.boqItemId] = r2((matByItem[x.boqItemId] || 0) + (Number(x.qty) || 0) * price);
    });

    // 4) قيمة العمل المنفّذ لكل بند = الكمية × سعرنا، وإجماليها (أساس التوزيع)
    const executedItems = Object.keys(prodQty).filter(id => prodQty[id] > 0);
    let totalValue = 0;
    executedItems.forEach(id => { totalValue = r2(totalValue + prodQty[id] * (Number(boqById.get(id).unitRate) || 0)); });
    const allocRate = totalValue > 0 ? pool / totalValue : 0; // نسبة التحميل (عمومية لكل ريال إيراد)

    let totalRevenue = 0, totalSub = 0, totalMat = 0, totalNet = 0, itemsLosing = 0;
    const rows = executedItems.map(id => {
      const it = boqById.get(id);
      const qty = prodQty[id];
      const ourRate = Number(it.unitRate) || 0;
      const value = r2(qty * ourRate);                              // إيراد البند في الفترة
      const subRate = rates[id] != null ? r3(rates[id]) : null;
      const subLabor = subRate != null ? r2(subRate * qty) : null;  // مصنعية الباطن
      const material = r2(matByItem[id] || 0);                       // مواد الفترة
      const overhead = r2(allocRate * value);                        // حصة العمومية (بنسبة القيمة)
      const overheadPerUnit = qty > 0 ? r3(overhead / qty) : null;
      const net = (subRate != null) ? r2(value - subLabor - material - overhead) : null;
      const netPerUnit = (net != null && qty > 0) ? r3(net / qty) : null;
      totalRevenue = r2(totalRevenue + value);
      if (subLabor != null) totalSub = r2(totalSub + subLabor);
      totalMat = r2(totalMat + material);
      if (net != null) { totalNet = r2(totalNet + net); if (net < -0.01) itemsLosing++; }
      return {
        itemId: id, div: it.divAr || it.div || '', desc: it.desc, unit: it.unit,
        qty, ourRate, value, subRate, subLabor, material, overhead, overheadPerUnit,
        net, netPerUnit, status: net == null ? 'no-rate' : (net > 0.01 ? 'profit' : (net < -0.01 ? 'loss' : 'even'))
      };
    }).sort((a, b) => (a.net == null ? 1 : b.net == null ? -1 : a.net - b.net)); // الأكثر خسارة أولاً

    return {
      period: { from: from || null, to: to || null },
      pool, byBucket: Object.entries(byBucket).map(([k, v]) => ({ bucket: k, amount: v })).sort((a, b) => b.amount - a.amount),
      totalValue, allocRate: r3(allocRate), allocPct: r2(allocRate * 100),
      rows,
      summary: {
        items: rows.length,
        revenue: totalRevenue, subLabor: totalSub, material: totalMat,
        overhead: pool, overheadAllocated: r2(allocRate * totalValue),
        net: totalNet, itemsLosing,
        netPct: totalRevenue > 0 ? r2(totalNet / totalRevenue * 100) : null
      }
    };
  }

  // ================= المسارات =================
  app.get('/overhead', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'overhead.html')));

  app.get('/api/projects/:id/overhead', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canView(req.user, p)) return res.status(403).json({ error: 'عرض المصاريف العمومية صلاحية الإدارة (أدمن/مالك/مدير مشاريع)' });
    const from = req.query.from ? String(req.query.from).slice(0, 10) : '';
    const to = req.query.to ? String(req.query.to).slice(0, 10) : '';
    res.json(analyze(p, from, to));
  });

  console.log('✓ وحدة المصاريف العمومية (Overhead) مُركّبة');
  return { analyze };
};
