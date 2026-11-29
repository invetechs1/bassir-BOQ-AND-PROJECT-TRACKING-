'use strict';
/*
 * وحدة «المواد مقابل الإنتاجية» (Materials vs Productivity) — وكيل تحليل الهدر/السرقة.
 * الفكرة: كم مادة سحبها كل مقاول باطن / العمالة الذاتية (من صرف المستودع) مقابل الإنتاجية
 * المنسوبة لاسمه (من اليوميات workLogs)، ومقارنة المعدل الفعلي (مادة/وحدة عمل) بالمعدل
 * القياسي المسموح. الزيادة فوق التفاوت المسموح = مؤشّر هدر أو سوء استخدام.
 *
 * مصادر البيانات (موجودة): صرف المستودع data/warehouse/<id>.json + يوميات المشروع workLogs + بنود الكميات.
 * التخزين الخاص: معدلات قياسية وتفاوت لكل مشروع في data/matprod/<id>.json
 */
const path = require('path');

module.exports = function initMatProd(ctx) {
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, writeJSON, fs, auth, loadProject, canAccessProject } = ctx;

  const MP_DIR = path.join(DATA_DIR, 'matprod');
  const WH_DIR = path.join(DATA_DIR, 'warehouse');
  fs.mkdirSync(MP_DIR, { recursive: true });

  const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const round3 = n => Math.round((Number(n) || 0) * 1000) / 1000;
  const now = () => new Date().toISOString();
  const mpFile = id => path.join(MP_DIR, id + '.json');
  const whFile = id => path.join(WH_DIR, id + '.json');
  function loadMp(pid) { const o = readJSON(mpFile(pid), { version: 0, stdRates: {}, tolerance: 10 }); o.stdRates = o.stdRates || {}; if (o.tolerance == null) o.tolerance = 10; return o; }
  function saveMp(pid, o) { o.version = (o.version || 0) + 1; writeJSON(mpFile(pid), o); return o; }
  function loadWh(pid) { const o = readJSON(whFile(pid), { materials: [], receipts: [], issues: [] }); o.materials = o.materials || []; o.issues = o.issues || []; return o; }

  function canManage(user, project) { return canAccessProject(user, project) && ['admin', 'client', 'pmo', 'pm'].includes(user.role); }
  function canSetStd(user, project) { return canAccessProject(user, project) && ['admin', 'client', 'pmo'].includes(user.role); }
  function getProjectOr(req, res) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    return p;
  }

  const recipKey = (bearer, subId) => (bearer === 'sub' && subId) ? ('sub:' + subId) : 'own';
  const stdKey = (itemId, materialId) => itemId + '::' + materialId;

  // عدد حالات الهدر لكل فيلا/وحدة (نظرة سريعة تُظهر أين يتركّز الهدر)
  function perVillaFlags(project, wh, mp) {
    const boqById = new Map((project.boqItems || []).map(it => [it.id, it]));
    const tol = Number(mp.tolerance) || 0;
    const vprod = {}; // villa|recip|item -> qty
    (project.workLogs || []).forEach(l => {
      if (!l.villaNo || !l.itemId) return;
      const rk = recipKey(l.subId ? 'sub' : 'own', l.subId || null);
      const k = l.villaNo + '|' + rk + '|' + l.itemId;
      vprod[k] = round2((vprod[k] || 0) + (Number(l.qty) || 0));
    });
    const vmat = {}; // villa|recip|item|material -> qty
    (wh.issues || []).forEach(x => {
      if (!x.villaNo || !x.boqItemId || !boqById.has(x.boqItemId)) return;
      const rk = recipKey(x.bearer, x.subId);
      const k = x.villaNo + '|' + rk + '|' + x.boqItemId + '|' + x.materialId;
      vmat[k] = round2((vmat[k] || 0) + (Number(x.qty) || 0));
    });
    const flags = {};
    Object.keys(vmat).forEach(k => {
      const parts = k.split('|'); const villa = parts[0], rk = parts[1], item = parts[2], material = parts[3];
      const std = mp.stdRates[stdKey(item, material)]; if (std == null || Number(std) <= 0) return;
      const Q = vprod[villa + '|' + rk + '|' + item] || 0; if (Q <= 0) return;
      if (vmat[k] > Q * Number(std) * (1 + tol / 100) + 0.0001) flags[villa] = (flags[villa] || 0) + 1;
    });
    const villaSheet = new Map((project.villas || []).map(v => [String(v.no), v.sheet]));
    const withIssues = new Set(); (wh.issues || []).forEach(x => { if (x.villaNo) withIssues.add(String(x.villaNo)); });
    return Array.from(withIssues).map(v => ({ villaNo: v, sheet: villaSheet.get(v) || '', flagged: flags[v] || 0 }))
      .sort((a, b) => b.flagged - a.flagged || String(a.villaNo).localeCompare(String(b.villaNo)));
  }

  // ============ التحليل الأساسي ============
  function analyze(project, wh, mp, villaFilter) {
    villaFilter = villaFilter ? String(villaFilter) : '';
    const subName = id => { const s = (project.subcontractors || []).find(x => x.id === id); return s ? s.name : ('#' + id); };
    const boq = project.boqItems || [];
    const boqById = new Map(boq.map(it => [it.id, it]));
    const matById = new Map((wh.materials || []).map(m => [m.id, m]));
    const tol = Number(mp.tolerance) || 0;

    // 1) الإنتاجية لكل جهة لكل بند (من اليوميات): qty منسوبة لـ subId أو ذاتي
    const prod = {}; // recipKey -> itemId -> qty
    (project.workLogs || []).forEach(l => {
      if (villaFilter && String(l.villaNo || '') !== villaFilter) return;
      const k = recipKey(l.subId ? 'sub' : 'own', l.subId || null);
      const iid = l.itemId; if (!iid) return;
      (prod[k] = prod[k] || {});
      prod[k][iid] = round2((prod[k][iid] || 0) + (Number(l.qty) || 0));
    });

    // 2) المواد المصروفة لكل جهة لكل بند لكل مادة (من صرف المستودع)
    const mat = {};       // recipKey -> itemId -> materialId -> qty
    const matNoItem = {}; // recipKey -> materialId -> qty (صرف غير مربوط ببند)
    (wh.issues || []).forEach(x => {
      if (villaFilter && String(x.villaNo || '') !== villaFilter) return;
      const k = recipKey(x.bearer, x.subId);
      if (x.boqItemId && boqById.has(x.boqItemId)) {
        (mat[k] = mat[k] || {}); (mat[k][x.boqItemId] = mat[k][x.boqItemId] || {});
        mat[k][x.boqItemId][x.materialId] = round2((mat[k][x.boqItemId][x.materialId] || 0) + (Number(x.qty) || 0));
      } else {
        (matNoItem[k] = matNoItem[k] || {});
        matNoItem[k][x.materialId] = round2((matNoItem[k][x.materialId] || 0) + (Number(x.qty) || 0));
      }
    });

    // 3) بناء الصفوف والتحليل
    const recipKeys = new Set([...Object.keys(prod), ...Object.keys(mat), ...Object.keys(matNoItem)]);
    const recipients = [];
    const findings = [];
    let flaggedTotal = 0, rowsTotal = 0;

    recipKeys.forEach(k => {
      const isSub = k.startsWith('sub:');
      const name = isSub ? subName(Number(k.split(':')[1])) : 'ذاتي (عمالة الشركة)';
      const rows = [];
      // صفوف مرتبطة ببنود
      Object.keys(mat[k] || {}).forEach(iid => {
        const it = boqById.get(iid) || { desc: iid, unit: '' };
        const Q = (prod[k] && prod[k][iid]) || 0;
        Object.keys(mat[k][iid]).forEach(mid => {
          const m = matById.get(mid) || { name: '?', unit: '' };
          const M = mat[k][iid][mid];
          const std = mp.stdRates[stdKey(iid, mid)];
          const hasStd = std != null && Number(std) > 0;
          const actualRate = Q > 0 ? round3(M / Q) : null;
          let status = 'ok', expected = null, excess = null, overPct = null;
          if (Q <= 0) status = 'no-prod';
          else if (!hasStd) status = 'no-std';
          else {
            expected = round2(Q * Number(std));
            excess = round2(M - expected);
            overPct = expected > 0 ? round2((M - expected) / expected * 100) : null;
            status = (M > expected * (1 + tol / 100) + 0.0001) ? 'over' : 'ok';
          }
          const row = {
            itemId: iid, itemDesc: it.desc, itemUnit: it.unit,
            materialId: mid, materialName: m.name, matUnit: m.unit,
            productivity: Q, material: M, actualRate,
            stdRate: hasStd ? round3(Number(std)) : null, expected, excess, overPct, status
          };
          rows.push(row); rowsTotal++;
          if (status === 'over') {
            flaggedTotal++;
            const sev = overPct >= 50 ? 'high' : overPct >= 20 ? 'medium' : 'low';
            findings.push({
              severity: sev, recipKey: k, recipName: name, itemId: iid, materialId: mid, overPct, excess,
              text: (sev === 'high' ? '🔴' : sev === 'medium' ? '🟠' : '🟡') + ' ' + name + ': استهلك ' + fmt(M) + ' ' + (m.unit || '') +
                ' من «' + m.name + '» مقابل إنتاجية ' + fmt(Q) + ' ' + (it.unit || '') + ' في «' + (it.desc || iid) + '» — المعدل الفعلي ' +
                fmt(actualRate) + ' مقابل المسموح ' + fmt(Number(std)) + ' (' + (m.unit || '') + '/' + (it.unit || '') + ')، بزيادة ' +
                fmt(overPct) + '% أي ' + fmt(excess) + ' ' + (m.unit || '') + ' فائضة — مؤشّر هدر/سوء استخدام.'
            });
          }
        });
      });
      // مواد غير مربوطة ببند (لا يمكن قياس المعدل)
      Object.keys(matNoItem[k] || {}).forEach(mid => {
        const m = matById.get(mid) || { name: '?', unit: '' };
        rows.push({ itemId: null, itemDesc: '— غير مربوط ببند —', itemUnit: '', materialId: mid, materialName: m.name, matUnit: m.unit, productivity: null, material: matNoItem[k][mid], actualRate: null, stdRate: null, expected: null, excess: null, overPct: null, status: 'no-link' });
        rowsTotal++;
      });
      rows.sort((a, b) => (b.overPct || -1) - (a.overPct || -1));
      recipients.push({ key: k, name: name, isSub, flagged: rows.filter(r => r.status === 'over').length, rows });
    });

    recipients.sort((a, b) => b.flagged - a.flagged || (a.key === 'own' ? 1 : -1));
    findings.sort((a, b) => (b.overPct || 0) - (a.overPct || 0));

    const verdict = flaggedTotal > 0
      ? '⚠️ رصد الوكيل ' + flaggedTotal + ' حالة استهلاك تتجاوز المعدل المسموح — راجع البنود المعلّمة أدناه.'
      : (rowsTotal > 0 ? '✅ لا مؤشرات هدر — كل الاستهلاك ضمن الحدود المسموحة.' : 'لا بيانات كافية بعد — اربط صرف المواد ببنود، وسجّل اليوميات، وحدّد المعدلات القياسية.');

    return {
      recipients, findings, verdict, tolerance: tol,
      villaFilter: villaFilter || '',
      unitLabel: (project.info && project.info.unitLabel) || 'وحدة',
      villaStats: perVillaFlags(project, wh, mp),
      summary: { recipients: recipients.length, rows: rowsTotal, flagged: flaggedTotal },
      stdRates: mp.stdRates,
      boqItems: boq.map(it => ({ id: it.id, desc: it.desc, unit: it.unit })),
      materials: (wh.materials || []).map(m => ({ id: m.id, name: m.name, unit: m.unit }))
    };
  }
  function fmt(n) { return Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 }); }

  // ============ المسارات ============
  app.get('/matprod', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'matprod.html')));

  app.get('/api/projects/:id/material-vs-productivity', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    const out = analyze(p, loadWh(p.id), loadMp(p.id), req.query.villa || '');
    out.canSetStd = canSetStd(req.user, p);
    res.json(out);
  });

  app.post('/api/projects/:id/matprod/std-rate', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canSetStd(req.user, p)) return res.status(403).json({ error: 'تحديد المعدل القياسي صلاحية الإدارة/المالك' });
    const b = req.body || {};
    const itemId = String(b.itemId || '').trim(), materialId = String(b.materialId || '').trim();
    if (!itemId || !materialId) return res.status(400).json({ error: 'البند والمادة مطلوبان' });
    const mp = loadMp(p.id);
    if (b.rate === null || b.rate === '' || Number(b.rate) <= 0) delete mp.stdRates[stdKey(itemId, materialId)];
    else mp.stdRates[stdKey(itemId, materialId)] = round3(b.rate);
    saveMp(p.id, mp);
    res.json({ ok: true, analysis: analyze(p, loadWh(p.id), mp) });
  });

  app.post('/api/projects/:id/matprod/tolerance', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canSetStd(req.user, p)) return res.status(403).json({ error: 'تغيير التفاوت صلاحية الإدارة/المالك' });
    const t = Number((req.body || {}).tolerance);
    if (!(t >= 0 && t <= 100)) return res.status(400).json({ error: 'التفاوت يجب أن يكون بين 0 و100' });
    const mp = loadMp(p.id); mp.tolerance = round2(t); saveMp(p.id, mp);
    res.json({ ok: true, analysis: analyze(p, loadWh(p.id), mp) });
  });

  console.log('✓ وحدة المواد مقابل الإنتاجية (MatProd) مُركّبة');
  return { analyze };
};
