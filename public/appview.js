/* ============================================================
 *  App View — alternative application shell for ZIMAM
 *  - Launcher (module grid) + Admin shell (icon rail, contextual sidebar, top bar)
 *  - Reads the existing .nav-tab list (so permissions are
 *    respected automatically), reuses the existing .tab-panel / iframes and
 *    never changes business logic. App View is the default.
 *  - Routing: #/app (launcher), #/app/<tab> (module). With no hash the saved
 *    preference decides: App View unless the user switched to Classic.
 *  - Adding a module later: it appears automatically from its .nav-tab; add an
 *    entry to META below only to give it a custom icon / colour / description.
 * ============================================================ */
(function () {
  'use strict';

  var PREF_KEY = 'zimam_view_pref';          // 'app' | 'classic' (absent = app)
  var COLLAPSE_KEY = 'zimam_av_side_collapsed';
  var $ = function (id) { return document.getElementById(id); };
  var tr = function (s) { return (typeof T === 'function') ? T(s) : s; };
  var isEn = function () { return typeof LANG !== 'undefined' && LANG === 'en'; };

  // ---------- Module metadata (all optional; unknown tabs fall back gracefully) ----------
  var I = function (p) { return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + p + '</svg>'; };
  var DEFAULT_ICON = I('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>');
  var META = {
    projects:  { c: '#58a6ff', d: 'جميع مشاريعك وحالتها', i: I('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>') },
    dashboard: { c: '#e3b341', d: 'مؤشرات الأداء والملخص العام', i: I('<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>') },
    plan:      { c: '#39d0d8', d: 'جدولة الأعمال والمتابعة', i: I('<path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2z"/><path d="M9 4v14M15 6v14"/>') },
    items:     { c: '#3fb950', d: 'بنود الكميات والتسعير', i: I('<path d="M8 6h13M8 12h13M8 18h13"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>') },
    invoice:   { c: '#f0883e', d: 'إعداد المستخلصات ومراجعتها', i: I('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h6"/>') },
    blocked:   { c: '#f85149', d: 'العوائق والمشاكل المفتوحة', i: I('<circle cx="12" cy="12" r="9"/><path d="M5.6 5.6l12.8 12.8"/>') },
    villas:    { c: '#bc8cff', d: 'تقدّم الوحدات وإنجازها', i: I('<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/><path d="M10 20v-6h4v6"/>') },
    prod:      { c: '#3fb950', d: 'اليوميات ونسب الإنتاج', i: I('<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>') },
    pricedb:   { c: '#e3b341', d: 'أسعار البنود والعروض', i: I('<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/>') },
    subs:      { c: '#f0883e', d: 'عقود ومستخلصات الباطن', i: I('<rect x="3" y="4" width="18" height="16" rx="1"/><path d="M3 10h18M3 15h18M9 4v6M15 10v5M9 15v5"/>') },
    archive:   { c: '#8b949e', d: 'الصور والمستندات والمرفقات', i: I('<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4"/>') },
    expenses:  { c: '#3fb950', d: 'مصاريف المشروع والربحية', i: I('<circle cx="12" cy="12" r="9"/><path d="M12 7v10M15 9.5c-.6-.9-1.7-1.3-3-1.3-1.7 0-3 .8-3 2s1.3 1.7 3 2 3 .8 3 2-1.3 2-3 2c-1.3 0-2.4-.4-3-1.3"/>') },
    warehouse: { c: '#58a6ff', d: 'توريد وصرف المواد', i: I('<path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/>') },
    matprod:   { c: '#39d0d8', d: 'ربط المواد بالإنتاج', i: I('<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>') },
    standards: { c: '#bc8cff', d: 'الإنتاجية المثالية مقابل المواد', i: I('<path d="M9 3h6M10 3v6L4.5 18.5A2 2 0 0 0 6.2 21h11.6a2 2 0 0 0 1.7-2.5L14 9V3"/>') },
    wir:       { c: '#3fb950', d: 'التحقّق الآلي من المستخلصات', i: I('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3M8.5 11l2 2 3.5-4"/>') },
    subprices: { c: '#e3b341', d: 'أسعار مقاولي الباطن المعتمدة', i: I('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h5"/>') },
    unitcost:  { c: '#f0883e', d: 'تكلفة الوحدة لكل منفّذ', i: I('<path d="M12 3v18M5 21h14M5 7h14M5 7l-3 7a3 3 0 0 0 6 0zM19 7l-3 7a3 3 0 0 0 6 0z"/>') },
    overhead:  { c: '#f85149', d: 'توزيع المصاريف غير المباشرة', i: I('<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 7h8M8 12h.01M12 12h.01M16 12h.01M8 16h.01M12 16h.01M16 16h.01"/>') },
    review:    { c: '#e3b341', d: 'مطابقة كل منفّذ وربحية المشروع', i: I('<path d="M9 11l2 2 4-4"/><path d="M20 12v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h8"/><circle cx="18" cy="6" r="3"/>') },
    team:      { c: '#58a6ff', d: 'أعضاء المشروع وصلاحياتهم', i: I('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6.5 6.5 0 0 1 3.5 6"/>') }
  };
  var UI_EN = {
    'التبديل إلى عرض التطبيقات': 'Switch to App View', 'التبديل إلى العرض الكلاسيكي': 'Switch to Classic View',
    'التطبيقات': 'Apps', 'بحث في الوحدات...': 'Search modules...', 'الصفحات': 'Pages', 'نظرة عامة': 'Overview',
    'لا توجد وحدات مطابقة': 'No matching modules', 'المزيد': 'More', 'القائمة': 'Menu', 'التنقل بين الوحدات': 'Module navigation',
    'وحدات النظام': 'System modules', 'اختر وحدة للبدء': 'Choose a module to get started',
    'جميع مشاريعك وحالتها': 'All your projects and their status', 'مؤشرات الأداء والملخص العام': 'KPIs and overall summary',
    'جدولة الأعمال والمتابعة': 'Work scheduling and follow-up', 'بنود الكميات والتسعير': 'BOQ items and pricing',
    'إعداد المستخلصات ومراجعتها': 'Prepare and review claims', 'مطابقة كل منفّذ وربحية المشروع': 'Per-performer reconciliation and project profitability', 'العوائق والمشاكل المفتوحة': 'Open blockers and issues',
    'تقدّم الوحدات وإنجازها': 'Unit progress and completion', 'اليوميات ونسب الإنتاج': 'Daily logs and production rates',
    'أسعار البنود والعروض': 'Item prices and offers', 'عقود ومستخلصات الباطن': 'Subcontractor contracts and claims',
    'الصور والمستندات والمرفقات': 'Photos, documents and attachments', 'مصاريف المشروع والربحية': 'Project expenses and profitability',
    'توريد وصرف المواد': 'Material receipts and issues', 'ربط المواد بالإنتاج': 'Link materials to production',
    'الإنتاجية المثالية مقابل المواد': 'Ideal productivity vs. materials', 'التحقّق الآلي من المستخلصات': 'Automated claim verification',
    'أسعار مقاولي الباطن المعتمدة': 'Approved subcontractor prices', 'تكلفة الوحدة لكل منفّذ': 'Unit cost per executor',
    'توزيع المصاريف غير المباشرة': 'Indirect cost allocation', 'أعضاء المشروع وصلاحياتهم': 'Project members and their permissions'
  };
  try { if (typeof I18N_EN === 'object') Object.assign(I18N_EN, UI_EN); } catch (e) { /* non-fatal */ }

  // ---------- Registry: derived live from the existing navigation ----------
  function stripEmoji(s) {
    return String(s || '').replace(/^[\s‍️\p{Extended_Pictographic}]+/u, '').trim();
  }
  function modules() {
    var out = [];
    document.querySelectorAll('.nav-tabs .nav-tab[data-tab]').forEach(function (el) {
      if (el.style.display === 'none' || getComputedStyle(el).display === 'none') return; // RBAC: hidden tabs never appear
      var key = el.dataset.tab;
      if (!$('tab-' + key)) return;
      var lbl = el.querySelector('span[data-i18n]') || el.querySelector('span:not(.tab-count)');
      var name = stripEmoji(lbl ? lbl.textContent : el.textContent.replace(/\d+\s*$/, ''));
      var m = META[key] || {};
      out.push({ key: key, name: name || key, color: m.c || '#8b949e', icon: m.i || DEFAULT_ICON, desc: m.d ? tr(m.d) : '' });
    });
    return out;
  }
  function subpages(key) {
    var panel = $('tab-' + key);
    if (!panel) return [];
    var btns = panel.querySelectorAll('.filter-btn[id][onclick*="switch"]');
    return Array.prototype.map.call(btns, function (b) {
      var clone = b.cloneNode(true);
      clone.querySelectorAll('.tab-count').forEach(function (n) { n.remove(); });
      return { el: b, name: stripEmoji(clone.textContent), active: b.classList.contains('active') };
    });
  }
  function activeTabKey() {
    var a = document.querySelector('.nav-tabs .nav-tab.active');
    return a ? a.dataset.tab : null;
  }

  // ---------- State ----------
  var mode = 'classic';          // 'classic' | 'launcher' | 'shell'
  var syncing = false;
  var movedNodes = [];           // [{node, parent, ref}] to restore header controls
  var built = false;
  var baseTitle = document.title;

  // ---------- Styles (all scoped under #av-* / body.av-*) ----------
  var CSS = [
    '#av-open-btn{border-color:var(--amber)!important;color:var(--amber)!important;font-weight:700}',
    '#av-open-btn:hover{background:var(--amber-dim)}',
    '#av-launcher,#av-rail,#av-side,#av-top,#av-backdrop{display:none}',
    /* ---- launcher ---- */
    'body.av-launcher{overflow:hidden}',
    'body.av-launcher #av-launcher{display:block;position:fixed;inset:0;z-index:900;background:var(--bg);overflow-y:auto;overscroll-behavior:contain}',
    '.av-l-wrap{max-width:1040px;margin:0 auto;padding:28px 24px 56px}',
    '.av-l-head{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}',
    '.av-brand{display:flex;align-items:center;gap:12px;min-width:0}',
    '.av-logo{width:42px;height:42px;border-radius:12px;background:#071F33;border:1px solid var(--border);display:flex;align-items:center;justify-content:center;flex:none}',
    '.av-brand h1{font-size:17px;font-weight:700;line-height:1.3}',
    '.av-brand p{font-size:12px;color:var(--text2)}',
    '.av-l-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
    '.av-clock{font-family:var(--mono);font-size:12px;color:var(--teal);white-space:nowrap}',
    '.av-hello{text-align:center;margin:44px 0 6px;font-size:22px;font-weight:700}',
    '.av-hello small{display:block;font-size:13px;color:var(--text2);font-weight:400;margin-top:4px}',
    '.av-search{display:block;margin:22px auto 8px;max-width:420px;width:100%;background:var(--bg2);border:1px solid var(--border);border-radius:10px;color:var(--text);padding:9px 14px;font-family:var(--font);font-size:13px}',
    '.av-search:focus{outline:none;border-color:var(--amber)}',
    '.av-divider{border:0;border-top:1px solid var(--border);margin:22px 0}',
    '.av-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:14px}',
    '.av-card{background:var(--bg2);border:1px solid var(--border);border-radius:14px;padding:20px 12px 16px;display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center;cursor:pointer;color:var(--text);font-family:var(--font);transition:transform .15s,border-color .15s,box-shadow .15s,background .15s;min-height:140px}',
    '.av-card:hover,.av-card:focus-visible{transform:translateY(-3px);border-color:var(--amber);background:var(--bg3);box-shadow:0 8px 24px rgba(0,0,0,.35);outline:none}',
    '.av-card:focus-visible{box-shadow:0 0 0 2px var(--amber)}',
    '.av-ico{width:48px;height:48px;border-radius:13px;display:flex;align-items:center;justify-content:center;color:#fff;flex:none}',
    '.av-ico svg{width:24px;height:24px}',
    '.av-card b{font-size:13px;font-weight:700;line-height:1.3}',
    '.av-card span{font-size:11px;color:var(--text2);line-height:1.4}',
    '.av-empty{grid-column:1/-1;text-align:center;color:var(--text2);padding:30px 0}',
    /* ---- shell ---- */
    'body.av-shell .top-header,body.av-shell .nav-tabs,body.av-shell #av-open-btn{display:none!important}',
    'body.av-shell #av-rail{display:flex;position:fixed;top:0;bottom:0;inset-inline-start:0;width:80px;z-index:150;background:var(--bg2);border-inline-end:1px solid var(--border);flex-direction:column;align-items:center;padding:8px 0;gap:2px;overflow-y:auto;scrollbar-width:none}',
    '#av-rail::-webkit-scrollbar{display:none}',
    '.av-rail-logo{width:38px;height:38px;border-radius:10px;background:#071F33;display:flex;align-items:center;justify-content:center;margin:2px 0 8px;flex:none;border:1px solid var(--border);cursor:pointer;padding:0}',
    '.av-rb{position:relative;width:72px;border:0;background:transparent;color:var(--text);border-radius:12px;display:flex;flex-direction:column;align-items:center;gap:4px;padding:8px 3px 7px;cursor:pointer;font-family:var(--font);font-size:10.5px;font-weight:600;line-height:1.25;flex:none;transition:background .15s,color .15s}',
    '.av-rb svg{width:24px;height:24px;color:var(--mc,var(--text2));opacity:.95;transition:transform .15s}',
    '.av-rb span{max-width:68px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;text-align:center;word-break:break-word}',
    '.av-rb:hover{background:var(--bg3)}.av-rb:hover svg{transform:scale(1.1)}',
    '.av-rb:focus-visible{outline:2px solid var(--amber);outline-offset:-2px}',
    '.av-rb.active{background:var(--bg4);color:#fff;box-shadow:inset 0 0 0 1px var(--mc,var(--amber))}.av-rb.active::before{content:"";position:absolute;inset-inline-start:-6px;top:10px;bottom:10px;width:3px;border-radius:3px;background:var(--mc,var(--amber))}',
    '.av-rail-sp{flex:1}',
    'body.av-shell #av-side{display:flex;position:fixed;top:0;bottom:0;inset-inline-start:80px;width:232px;z-index:149;background:var(--bg2);border-inline-end:1px solid var(--border);flex-direction:column;overflow-y:auto}',
    'body.av-shell.av-collapsed #av-side{display:none}',
    '.av-s-head{padding:14px 14px 10px;border-bottom:1px solid var(--border)}',
    '.av-back{background:none;border:0;color:var(--text2);font-family:var(--font);font-size:11px;cursor:pointer;padding:0;margin-bottom:8px}',
    '.av-back:hover{color:var(--amber)}',
    '.av-s-title{font-size:14px;font-weight:700}',
    '.av-s-list{padding:10px;display:flex;flex-direction:column;gap:3px}',
    '.av-s-lbl{font-size:10px;color:var(--text3);padding:6px 8px 2px;text-transform:uppercase;letter-spacing:.04em}',
    '.av-si{display:flex;align-items:center;gap:9px;width:100%;text-align:start;border:0;background:transparent;color:var(--text2);padding:8px 10px;border-radius:8px;font-family:var(--font);font-size:12.5px;cursor:pointer;transition:background .15s,color .15s}',
    '.av-si svg{width:16px;height:16px;flex:none}',
    '.av-si:hover{background:var(--bg3);color:var(--text)}',
    '.av-si:focus-visible{outline:2px solid var(--amber);outline-offset:-2px}',
    '.av-si.active{background:var(--amber-dim);color:var(--amber);font-weight:600}',
    'body.av-shell #av-top{display:flex;position:fixed;top:0;height:56px;inset-inline-end:0;inset-inline-start:312px;z-index:140;background:var(--bg);border-bottom:1px solid var(--border);align-items:center;gap:10px;padding:0 16px}',
    'body.av-shell.av-collapsed #av-top{inset-inline-start:80px}',
    '.av-burger{background:var(--bg2);border:1px solid var(--border);color:var(--text2);border-radius:8px;width:34px;height:34px;cursor:pointer;display:flex;align-items:center;justify-content:center;flex:none}',
    '.av-burger:hover{border-color:var(--amber);color:var(--amber)}',
    '.av-burger svg{width:18px;height:18px}',
    '.av-crumb{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--text2);min-width:0;flex:1;white-space:nowrap;overflow:hidden}',
    '.av-crumb a{color:var(--text2);cursor:pointer;text-decoration:none}',
    '.av-crumb a:hover{color:var(--amber)}',
    '.av-crumb .sep{color:var(--text3)}',
    '.av-crumb .cur{color:var(--text);font-weight:700;font-size:14px;overflow:hidden;text-overflow:ellipsis}',
    '#av-top .header-meta{flex-wrap:nowrap;gap:6px;flex:none}',
    '#av-top .header-meta .tool-btn{white-space:nowrap}',
    '#av-top #proj-select{max-width:170px}',
    '#av-apps-btn{display:inline-flex;align-items:center;gap:6px}',
    '#av-apps-btn svg{width:14px;height:14px}',
    '.av-more{position:relative;flex:none}',
    '.av-more-menu{display:none;position:absolute;top:calc(100% + 6px);inset-inline-end:0;background:var(--bg2);border:1px solid var(--border);border-radius:10px;padding:8px;min-width:190px;flex-direction:column;gap:6px;box-shadow:0 10px 30px rgba(0,0,0,.5);z-index:300}',
    '.av-more.open .av-more-menu{display:flex}',
    '.av-more-menu .tool-btn,.av-more-menu .header-badge{width:100%;text-align:start;justify-content:flex-start}',
    'body.av-shell .main{max-width:none;margin:0;margin-inline-start:312px;padding-top:76px}',
    'body.av-shell.av-collapsed .main{margin-inline-start:80px}',
    'body.av-shell .tab-panel iframe{min-height:calc(100vh - 110px)!important}',
    '#av-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:148}',
    /* ---- tablet / mobile ---- */
    '@media (max-width:1100px){body.av-shell #av-top .av-hide-md{display:none!important}}',
    '@media (max-width:900px){',
    '  body.av-shell #av-rail{inset-inline-start:-90px;transition:inset-inline-start .2s;z-index:160}',
    '  body.av-shell #av-side{display:flex!important;inset-inline-start:-250px;transition:inset-inline-start .2s;z-index:159}',
    '  body.av-shell.av-drawer #av-rail{inset-inline-start:0}',
    '  body.av-shell.av-drawer #av-side{inset-inline-start:80px}',
    '  body.av-shell.av-drawer #av-backdrop{display:block}',
    '  body.av-shell #av-top,body.av-shell.av-collapsed #av-top{inset-inline-start:0;padding:0 10px}',
    '  body.av-shell .main,body.av-shell.av-collapsed .main{margin-inline-start:0;padding:68px 10px 12px}',
    '  #av-top #proj-select{max-width:120px}',
    '  .av-l-wrap{padding:18px 14px 40px}.av-hello{margin-top:28px;font-size:19px}',
    '  .av-grid{grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:10px}',
    '}',
    '@media (max-width:600px){body.av-shell #av-top .av-hide-sm{display:none!important}.av-grid{grid-template-columns:repeat(2,1fr)}.av-clock{display:none}}',
    '@media (prefers-reduced-motion:reduce){.av-card,#av-rail,#av-side{transition:none!important}.av-card:hover{transform:none}}'
  ].join('\n');

  // ---------- DOM construction ----------
  function build() {
    if (built) return;
    built = true;
    var st = document.createElement('style');
    st.id = 'av-style';
    st.textContent = CSS;
    document.head.appendChild(st);

    var logoSvg = (document.querySelector('.logo-icon') || {}).innerHTML || '';
    var launcher = document.createElement('div');
    launcher.id = 'av-launcher';
    launcher.setAttribute('role', 'dialog');
    launcher.setAttribute('aria-label', tr('عرض التطبيقات'));
    launcher.innerHTML =
      '<div class="av-l-wrap">' +
        '<div class="av-l-head">' +
          '<div class="av-brand"><div class="av-logo">' + logoSvg + '</div><div><h1 id="av-l-title"></h1><p id="av-l-sub"></p></div></div>' +
          '<div class="av-l-actions"><span class="av-clock" id="av-clock"></span>' +
          '<button class="tool-btn" id="av-l-lang" type="button"></button>' +
          '<button class="tool-btn" id="av-l-classic" type="button" style="border-color:var(--amber);color:var(--amber)"></button></div>' +
        '</div>' +
        '<div class="av-hello"><span id="av-hello-t"></span><small id="av-hello-s"></small></div>' +
        '<input class="av-search" id="av-search" type="search" autocomplete="off">' +
        '<hr class="av-divider">' +
        '<div class="av-grid" id="av-grid" role="list"></div>' +
      '</div>';
    document.body.appendChild(launcher);

    var rail = document.createElement('nav');
    rail.id = 'av-rail';
    var side = document.createElement('aside');
    side.id = 'av-side';
    var top = document.createElement('header');
    top.id = 'av-top';
    var bd = document.createElement('div');
    bd.id = 'av-backdrop';
    document.body.appendChild(rail);
    document.body.appendChild(side);
    document.body.appendChild(top);
    document.body.appendChild(bd);

    $('av-l-classic').onclick = function () { setPref('classic'); go(''); };
    $('av-l-lang').onclick = function () { if (typeof toggleLang === 'function') toggleLang(); };
    $('av-search').addEventListener('input', renderGrid);
    $('av-search').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { var f = document.querySelector('#av-grid .av-card'); if (f) f.click(); }
    });
    bd.onclick = function () { document.body.classList.remove('av-drawer'); };
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        document.body.classList.remove('av-drawer');
        var mo = document.querySelector('.av-more.open'); if (mo) mo.classList.remove('open');
      }
    });
    document.addEventListener('click', function (e) {
      var mo = document.querySelector('.av-more.open');
      if (mo && !mo.contains(e.target)) mo.classList.remove('open');
    });
    setInterval(tickClock, 15000);
  }

  function tickClock() {
    var c = $('av-clock'); if (!c) return;
    c.textContent = new Date().toLocaleString(isEn() ? 'en-GB' : 'ar-SA-u-nu-latn', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function hdr(id) { var e = $(id); return e ? e.textContent : ''; }

  // ---------- Renderers ----------
  function renderLauncher() {
    if (!built) return;
    $('av-l-title').textContent = hdr('hd-title');
    $('av-l-sub').textContent = hdr('hd-sub');
    $('av-l-classic').textContent = '← ' + tr('التبديل إلى العرض الكلاسيكي');
    $('av-l-lang').textContent = hdr('lang-switch');
    $('av-hello-t').textContent = tr('وحدات النظام');
    $('av-hello-s').textContent = tr('اختر وحدة للبدء');
    $('av-search').placeholder = tr('بحث في الوحدات...');
    $('av-search').setAttribute('aria-label', tr('بحث في الوحدات...'));
    tickClock();
    renderGrid();
  }
  function renderGrid() {
    var q = ($('av-search').value || '').trim().toLowerCase();
    var list = modules().filter(function (m) { return !q || (m.name + ' ' + m.desc).toLowerCase().indexOf(q) >= 0; });
    $('av-grid').innerHTML = list.length ? list.map(function (m) {
      return '<button type="button" class="av-card" role="listitem" data-key="' + esc(m.key) + '">' +
        '<div class="av-ico" style="background:linear-gradient(135deg,' + m.color + ',' + m.color + 'aa)">' + m.icon + '</div>' +
        '<b>' + esc(m.name) + '</b><span>' + esc(m.desc) + '</span></button>';
    }).join('') : '<div class="av-empty">' + esc(tr('لا توجد وحدات مطابقة')) + '</div>';
    $('av-grid').querySelectorAll('.av-card').forEach(function (b) {
      b.onclick = function () { go('app/' + b.dataset.key); };
    });
  }

  function renderShell() {
    if (!built) return;
    var key = activeTabKey();
    var mods = modules();
    var cur = mods.filter(function (m) { return m.key === key; })[0];
    var logoSvg = (document.querySelector('.logo-icon') || {}).innerHTML || '';

    // primary rail
    var rail = $('av-rail');
    rail.setAttribute('aria-label', tr('التنقل بين الوحدات'));
    rail.innerHTML = '<button class="av-rail-logo" type="button" title="' + esc(tr('التطبيقات')) + '" aria-label="' + esc(tr('التطبيقات')) + '" id="av-rail-home">' + logoSvg + '</button>' +
      mods.map(function (m) {
        return '<button type="button" class="av-rb' + (m.key === key ? ' active' : '') + '" style="--mc:' + m.color + '" data-key="' + esc(m.key) + '" title="' + esc(m.name) + '"' + (m.key === key ? ' aria-current="page"' : '') + '>' + m.icon + '<span>' + esc(m.name) + '</span></button>';
      }).join('') +
      '<div class="av-rail-sp"></div>' +
      '<button type="button" class="av-rb" id="av-rail-classic" title="' + esc(tr('التبديل إلى العرض الكلاسيكي')) + '">' + I('<path d="M3 12h18M3 6h18M3 18h18"/>') + '<span>' + esc(tr('التبديل إلى العرض الكلاسيكي')) + '</span></button>';
    $('av-rail-home').onclick = function () { go('app'); };
    $('av-rail-classic').onclick = function () { setPref('classic'); go(''); };
    rail.querySelectorAll('.av-rb[data-key]').forEach(function (b) { b.onclick = function () { go('app/' + b.dataset.key); document.body.classList.remove('av-drawer'); }; });

    // secondary sidebar
    var side = $('av-side');
    var subs = cur ? subpages(cur.key) : [];
    var html = '<div class="av-s-head"><button class="av-back" type="button" id="av-s-back">← ' + esc(tr('التطبيقات')) + '</button>' +
      '<div class="av-s-title">' + esc(cur ? cur.name : '') + '</div></div><div class="av-s-list" role="list">' +
      '<div class="av-s-lbl">' + esc(tr('الصفحات')) + '</div>';
    var anySubActive = subs.some(function (s) { return s.active; });
    if (!subs.length) {
      html += '<button type="button" class="av-si active" aria-current="page">' + (cur ? cur.icon : '') + esc(cur ? cur.name : '') + '</button>';
    } else {
      subs.forEach(function (s, i) {
        var on = s.active || (!anySubActive && i === 0);
        html += '<button type="button" class="av-si' + (on ? ' active' : '') + '" data-sub="' + i + '"' + (on ? ' aria-current="page"' : '') + '>' + (cur ? cur.icon : '') + esc(s.name) + '</button>';
      });
    }
    html += '</div>';
    side.setAttribute('aria-label', cur ? cur.name : '');
    side.innerHTML = html;
    $('av-s-back').onclick = function () { go('app'); };
    side.querySelectorAll('[data-sub]').forEach(function (b) {
      b.onclick = function () { subs[+b.dataset.sub].el.click(); setTimeout(renderShell, 0); document.body.classList.remove('av-drawer'); };
    });

    // top bar (header controls are moved in once, see moveControls)
    var activeSub = subs.filter(function (s) { return s.active; })[0];
    var crumb = $('av-crumb');
    if (crumb) {
      var c = '<a id="av-c-apps">' + esc(tr('التطبيقات')) + '</a><span class="sep">/</span>';
      if (activeSub) c += '<a id="av-c-mod">' + esc(cur.name) + '</a><span class="sep">/</span><span class="cur">' + esc(activeSub.name) + '</span>';
      else c += '<span class="cur">' + esc(cur ? cur.name : '') + '</span>';
      crumb.innerHTML = c;
      $('av-c-apps').onclick = function () { go('app'); };
      var cm = $('av-c-mod'); if (cm) cm.onclick = function () { if (subs[0]) { subs[0].el.click(); setTimeout(renderShell, 0); } };
    }
    if (crumb) crumb.setAttribute('aria-label', tr('مسار التنقل'));
    $('av-launcher').setAttribute('aria-label', tr('عرض التطبيقات'));
    var ab = $('av-apps-btn'); if (ab) { ab.lastChild.textContent = tr('التطبيقات'); }
    var bg = $('av-burger'); if (bg) bg.setAttribute('aria-label', tr('القائمة'));
    var mb = $('av-more-btn'); if (mb) mb.textContent = '⋯ ' + tr('المزيد');
    if (mode === 'shell') document.title = (cur ? cur.name + ' — ' : '') + (hdr('hd-title') || baseTitle);
  }

  // Move the existing global controls (project picker, language, user, logout, settings…) into the top bar
  function moveControls() {
    var meta = document.querySelector('.top-header .header-meta');
    var top = $('av-top');
    if (!meta || !top || meta.dataset.avMoved) return;
    top.innerHTML =
      '<button class="av-burger" id="av-burger" type="button"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h16"/></svg></button>' +
      '<nav class="av-crumb" id="av-crumb"></nav>' +
      '<button class="tool-btn" id="av-apps-btn" type="button" style="border-color:var(--amber);color:var(--amber)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg><span></span></button>' +
      '<div class="av-more"><button class="tool-btn" id="av-more-btn" type="button"></button><div class="av-more-menu" id="av-more-menu"></div></div>';
    $('av-burger').onclick = function () {
      if (window.matchMedia('(max-width:900px)').matches) document.body.classList.toggle('av-drawer');
      else { var c = document.body.classList.toggle('av-collapsed'); try { localStorage.setItem(COLLAPSE_KEY, c ? '1' : '0'); } catch (e) {} }
    };
    $('av-apps-btn').onclick = function () { go('app'); };
    $('av-more-btn').onclick = function (e) { e.stopPropagation(); document.querySelector('.av-more').classList.toggle('open'); };
    var menu = $('av-more-menu');
    // secondary controls -> "More" menu; primary controls stay in the bar
    var secondary = ['#save-badge', '#user-chip', 'button[onclick="openSettings()"]', 'button[onclick="openHelp()"]', 'button[onclick="exportJSON()"]', 'button[onclick*="import-file"]'];
    secondary.forEach(function (sel) {
      var n = meta.querySelector(sel);
      if (n) { var ph = document.createComment('av'); n.parentNode.insertBefore(ph, n); movedNodes.push({ node: n, ph: ph }); menu.appendChild(n); }
    });
    var metaPh = document.createComment('av-meta');
    meta.parentNode.insertBefore(metaPh, meta);
    movedNodes.push({ node: meta, ph: metaPh });
    meta.dataset.avMoved = '1';
    top.insertBefore(meta, top.querySelector('.av-more'));
    // keep the bar compact on narrow screens
    var lang = $('lang-switch'); if (lang) lang.classList.add('av-hide-sm');
  }
  function restoreControls() {
    // restore in reverse so the header-meta goes back before its children are re-placed
    for (var i = movedNodes.length - 1; i >= 0; i--) {
      var m = movedNodes[i];
      if (m.ph.parentNode) { m.ph.parentNode.insertBefore(m.node, m.ph); m.ph.remove(); }
    }
    movedNodes = [];
    var meta = document.querySelector('.top-header .header-meta');
    if (meta) delete meta.dataset.avMoved;
    var lang = $('lang-switch'); if (lang) lang.classList.remove('av-hide-sm');
    var top = $('av-top'); if (top) top.innerHTML = '';
  }

  // ---------- Mode control ----------
  function setMode(m) {
    var b = document.body;
    if (m === mode && built) { refresh(); return; }
    build();
    var wasShell = mode === 'shell';
    mode = m;
    b.classList.toggle('av-launcher', m === 'launcher');
    b.classList.toggle('av-shell', m === 'shell');
    b.classList.remove('av-drawer');
    if (m === 'shell') {
      if (!wasShell) baseTitle = document.title;
      var collapsed = null; try { collapsed = localStorage.getItem(COLLAPSE_KEY); } catch (e) {}
      b.classList.toggle('av-collapsed', collapsed === '1' || (collapsed === null && window.innerWidth < 1200));
      moveControls();
    } else if (wasShell) {
      restoreControls();
    }
    refresh();
    if (m === 'launcher') { var s = $('av-search'); if (s) { s.value = ''; renderGrid(); } }
    if (m !== 'shell') document.title = window.PAGE_TITLE ? tr(window.PAGE_TITLE) : baseTitle;
    if (m === 'classic') { var ob = $('av-open-btn'); if (ob) ob.style.display = ''; }
  }
  function refresh() {
    if (mode === 'launcher') renderLauncher();
    else if (mode === 'shell') renderShell();
  }
  function setPref(v) { try { localStorage.setItem(PREF_KEY, v); } catch (e) {} }
  function getPref() { try { return localStorage.getItem(PREF_KEY) === 'classic' ? 'classic' : 'app'; } catch (e) { return 'app'; } }

  // ---------- Routing (#/app, #/app/<tab>; empty hash = Classic) ----------
  function go(route) {
    var target = route ? '#/' + route : '';
    if (route && route.indexOf('app') === 0) setPref('app');
    if (location.hash === target || (!target && !location.hash)) { applyRoute(); return; }
    if (target) location.hash = target;
    else history.pushState(null, '', location.pathname + location.search);
    applyRoute();
  }
  function applyRoute() {
    if (!ready()) return;
    var h = location.hash.replace(/^#\/?/, '');
    if (h === 'app') { setMode('launcher'); return; }
    var mt = /^app\/([\w-]+)$/.exec(h);
    if (mt) {
      var allowed = modules().some(function (m) { return m.key === mt[1]; });
      if (!allowed) { history.replaceState(null, '', '#/app'); setMode('launcher'); return; }
      syncing = true;
      if (activeTabKey() !== mt[1] && typeof switchTab === 'function') switchTab(mt[1]);
      syncing = false;
      setMode('shell');
      return;
    }
    setMode('classic');
  }

  // keep shell in step when the app itself changes tab / permissions / language / project
  function onNavMutation() {
    if (syncing) return;
    if (mode === 'shell') {
      var k = activeTabKey();
      var wanted = '#/app/' + k;
      if (k && location.hash !== wanted) { history.replaceState(null, '', wanted); }
      refresh();
    } else if (mode === 'launcher') { refresh(); }
  }

  // ---------- Boot ----------
  function ready() {
    var lo = $('login-overlay');
    var loggedIn = lo && getComputedStyle(lo).display === 'none';
    return !!(loggedIn && typeof state !== 'undefined' && state && document.querySelector('.nav-tabs .nav-tab'));
  }
  var inited = false;
  function tryInit() {
    if (inited || !ready()) return;
    inited = true;
    build();
    if (!location.hash && getPref() === 'app') history.replaceState(null, '', '#/app');
    applyRoute();
    var mo = new MutationObserver(function () { clearTimeout(tryInit.t); tryInit.t = setTimeout(onNavMutation, 30); });
    mo.observe(document.querySelector('.nav-tabs'), { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style'] });
    ['hd-title', 'hd-sub', 'lang-switch'].forEach(function (id) { var e = $(id); if (e) mo.observe(e, { childList: true, characterData: true, subtree: true }); });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['lang', 'dir'] });
  }
  function injectButton() {
    var meta = document.querySelector('.top-header .header-meta');
    if (!meta || $('av-open-btn')) return;
    var b = document.createElement('button');
    b.className = 'tool-btn'; b.id = 'av-open-btn'; b.type = 'button';
    b.setAttribute('data-i18n', 'التبديل إلى عرض التطبيقات');
    b.textContent = tr('التبديل إلى عرض التطبيقات');
    b.onclick = function () { go('app'); };
    meta.insertBefore(b, meta.firstChild);
  }

  window.addEventListener('hashchange', applyRoute);
  window.addEventListener('resize', function () { if (mode === 'shell' && window.innerWidth > 900) document.body.classList.remove('av-drawer'); });
  window.AppView = { open: function () { go('app'); }, classic: function () { setPref('classic'); go(''); }, refresh: refresh };

  function start() {
    injectButton();
    tryInit();
    // login overlay / first state load happen asynchronously
    var lo = $('login-overlay');
    if (lo) new MutationObserver(tryInit).observe(lo, { attributes: true, attributeFilter: ['style', 'class'] });
    var iv = setInterval(function () { tryInit(); if (inited) clearInterval(iv); }, 300);
    setTimeout(function () { clearInterval(iv); }, 60000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
