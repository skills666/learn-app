#!/usr/bin/env node
/**
 * 渲染冒烟：在最小 DOM stub 上**真正执行** index.html 的主脚本，然后把每个页面都渲染一遍。
 *
 * 为什么需要这一层：check（语法 + 静态引用）与 smoke-test（函数级行为）全绿，并不能保证"页面能打开"。
 * 真实事故：缓存变量 `_hmCountsCache` 的声明行在编辑中丢失 ——
 *   非严格模式下 `invalidateMemQueue` 里的**赋值**静默创建了隐式全局（不报错），
 *   而 `hmDayCounts` 里的**读取**直接抛 ReferenceError → 进度页必崩、其它页面看起来完全正常。
 *   语法检查抓不到（语法合法）、静态引用检查抓不到（函数都存在），只有"真跑一次"才能兜住。
 *
 * 覆盖：主脚本整体执行（含顶层立即执行代码、init 异步流程）+ 全部视图渲染 + 弹窗/交互函数调用。
 * 用法：npm test（或 node scripts/render-smoke.js）
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { findMainScript } = require('./lib/html-scripts');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

/* ---------- 最小 DOM stub ---------- */
let elSeq = 0;
/* 绘制调用计数：断言"某套主题切过去以后确实画了东西"用 —— 只查"不抛异常"是不够的，
   真实事故里出现过「主题声明了特效、切换也不报错，但一帧下来什么都没画」的静默失败 */
const drawCalls = { n: 0 };
const DRAW_METHODS = { drawImage: 1, fillRect: 1, strokeRect: 1, fill: 1, stroke: 1, fillText: 1, putImageData: 1 };
function stubCtx() {
  const grad = { addColorStop() {} };
  const noop = () => {};
  return new Proxy({
    canvas: null, fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: '', lineJoin: '', font: '',
    textAlign: '', textBaseline: '', globalAlpha: 1, globalCompositeOperation: '',
    createLinearGradient: () => grad, createRadialGradient: () => grad, createPattern: () => ({}),
    measureText: () => ({ width: 0 }), getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    // createImageData 是逐像素纹理（颗粒/纸纹/星尘）的入口，缺了它那几套主题一画就抛
    // （只有"真的切到那套主题"才会走到，所以此前一直没暴露）
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(Math.max(4, (w | 0) * (h | 0) * 4)), width: w, height: h }),
    setTransform: noop, save: noop, restore: noop,
  }, {
    get(t, k) {
      if (k in t) return t[k];
      if (DRAW_METHODS[k]) return () => { drawCalls.n++; };
      return noop;
    },
    set(t, k, v) { t[k] = v; return true; },
  });
}
function stubEl(tag) {
  const cls = new Set();
  const el = {
    __id: ++elSeq,
    tagName: String(tag || 'div').toUpperCase(),
    innerHTML: '', outerHTML: '', textContent: '', value: '', checked: false, disabled: false,
    hidden: false, href: '', download: '', src: '', type: '', accept: '', multiple: false,
    placeholder: '', name: '', id: '', title: '', rows: 1, min: 0, max: 0, selected: false,
    files: [], className: '', contentEditable: false, spellcheck: false, isComposing: false,
    scrollTop: 0, scrollLeft: 0, scrollHeight: 0, clientWidth: 0, clientHeight: 0,
    offsetWidth: 0, offsetHeight: 0, offsetParent: null, offsetTop: 0, offsetLeft: 0,
    width: 0, height: 0, naturalWidth: 0, naturalHeight: 0, complete: true,
    _cls: cls,
    dataset: {},
    style: new Proxy({ cssText: '', setProperty() {}, removeProperty() {}, getPropertyValue: () => '' }, {
      get(t, k) { return k in t ? t[k] : ''; },
      set(t, k, v) { t[k] = v; return true; },
    }),
    classList: {
      add: (...c) => c.forEach(x => cls.add(x)),
      remove: (...c) => c.forEach(x => cls.delete(x)),
      toggle: (c, f) => { const on = f === undefined ? !cls.has(c) : !!f; if (on) cls.add(c); else cls.delete(c); return on; },
      contains: c => cls.has(c),
      get length() { return cls.size; },
    },
    getContext: () => stubCtx(),
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }),
    animate: () => ({ onfinish: null, oncancel: null, finished: Promise.resolve(), cancel() {}, play() {}, pause() {} }),
    querySelector: () => stubEl('div'),
    querySelectorAll: () => [],
    closest: () => null,
    matches: () => false,
    contains: () => false,
    getAttribute: () => null,
    setAttribute() {}, removeAttribute() {}, hasAttribute: () => false,
    addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
    appendChild(c) { return c; }, insertBefore(c) { return c; }, append() {}, prepend() {},
    removeChild() {}, replaceChild() {}, remove() {}, insertAdjacentHTML() {}, insertAdjacentElement() { return null; },
    replaceChildren() {}, cloneNode() { return stubEl(tag); }, focus() {}, blur() {}, click() {},
    scrollIntoView() {}, scrollTo() {}, scrollBy() {},
    toBlob(cb) { if (cb) cb({ size: 1024, type: 'image/jpeg' }); },
    toDataURL: () => 'data:image/png;base64,', play: () => Promise.resolve(), pause() {}, load() {},
    setSelectionRange() {}, select() {}, setCustomValidity() {}, reportValidity: () => true,
    get firstChild() { return null; }, get lastChild() { return null; },
    get nextSibling() { return null; }, get previousSibling() { return null; },
    get parentElement() { return null; }, get parentNode() { return null; },
    get children() { return []; }, get childNodes() { return []; },
    isConnected: true, ownerDocument: null,
  };
  return el;
}
function stubStorage() {
  const m = new Map();
  return {
    getItem: k => (m.has(String(k)) ? m.get(String(k)) : null),
    setItem: (k, v) => { m.set(String(k), String(v)); },
    removeItem: k => { m.delete(String(k)); },
    clear: () => m.clear(),
    key: i => Array.from(m.keys())[i] || null,
    get length() { return m.size; },
  };
}
const queryCache = new Map();
function q(sel) {
  const key = String(sel);
  if (!queryCache.has(key)) queryCache.set(key, stubEl(key.replace(/^[#.]/, '')));
  return queryCache.get(key);
}
const documentStub = {
  querySelector: q,
  querySelectorAll: () => [],
  getElementById: id => q('#' + id),
  createElement: tag => stubEl(tag),
  createElementNS: (ns, tag) => stubEl(tag),
  createTextNode: () => stubEl('#text'),
  createDocumentFragment: () => stubEl('#fragment'),
  addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
  body: stubEl('body'), head: stubEl('head'), documentElement: stubEl('html'),
  hidden: false, visibilityState: 'visible', title: '', readyState: 'complete',
  activeElement: null, cookie: '', referrer: '',
  contains: () => false, execCommand: () => true, hasFocus: () => true,
  getElementsByTagName: () => [], getElementsByClassName: () => [],
};
documentStub.body.ownerDocument = documentStub;

const win = {
  document: documentStub,
  innerWidth: 800, innerHeight: 600, outerWidth: 800, outerHeight: 600,
  devicePixelRatio: 1, scrollX: 0, scrollY: 0, pageXOffset: 0, pageYOffset: 0,
  location: { href: 'http://localhost/', protocol: 'http:', host: 'localhost', origin: 'http://localhost', search: '', hash: '', pathname: '/' },
  navigator: { onLine: true, userAgent: 'node-render-smoke', clipboard: null, serviceWorker: null, storage: null },
  localStorage: stubStorage(), sessionStorage: stubStorage(),
  addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
  matchMedia: () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  // rAF 不执行：动画链（粒子引擎、撒花）依赖真实帧循环，同步触发会把 stub 拉进绘图细节，与本次目标无关
  requestAnimationFrame: () => 0,
  cancelAnimationFrame() {},
  // setTimeout 同步执行：让 toast 收尾、入场动画收尾、whenScreenClear 轮询等链路都被真实走一遍
  setTimeout: (fn) => { try { if (typeof fn === 'function') fn(); } catch (e) { throw e; } return 0; },
  clearTimeout() {}, setInterval: () => 0, clearInterval() {},
  performance: { now: () => Date.now(), timeOrigin: 0 },
  console: { log() {}, warn() {}, error() {}, info() {}, debug() {}, table() {}, trace() {} },
  CSS: { escape: s => String(s).replace(/[^\w-]/g, '\\$&') },
  fetch: () => Promise.reject(new Error('render-smoke: 无网络')),
  confirm: () => true, alert() {}, prompt: () => null,
  Image: function () { return stubEl('img'); },
  FileReader: function () {
    return { readAsText() {}, readAsArrayBuffer() {}, abort() {}, addEventListener() {}, onload: null, onerror: null, result: null, error: null };
  },
  MutationObserver: function () { return { observe() {}, disconnect() {}, takeRecords: () => [] }; },
  AbortController: globalThis.AbortController,
  TextEncoder: globalThis.TextEncoder, TextDecoder: globalThis.TextDecoder,
  Blob: globalThis.Blob, URL: globalThis.URL, Promise: globalThis.Promise,
  indexedDB: undefined, caches: undefined,   // 逼出 localStorage 降级路径（顺带覆盖降级分支）
  __errors: [],
};
win.window = win;
win.self = win;
win.globalThis = win;
win.top = win;
win.console.error = (...a) => { win.__errors.push(a.map(String).join(' ')); };

const ctx = vm.createContext(win);

/* ---------- 执行主脚本 + 注入测试桥 ---------- */
const main = findMainScript(html, 'function renderAnswer(').code;
const bridge = `
globalThis.__T = {
  views: Views,
  setView: v => { view = v; },
  setDoc: id => { currentDocId = id; },
  setSearch: t => { searchTerm = t; },
  setBrowseFrom: v => { browseFrom = v; },
  // 注意 1：灌数据必须走这里，而不是 importJsonDocs ——
  //   导入路径内部会调 saveDocs() → invalidateMemQueue()，那条链路会把"未声明变量"隐式建成全局，
  //   从而掩盖掉真实启动路径（从存储读入后直接渲染）才会暴露的 ReferenceError。
  // 注意 2：这里只清"该清的那几个缓存"（统计/等级/搜索索引/队列），
  //   绝不能顺手调 invalidateMemQueue() —— 它会碰到热力图计数缓存，等于替产品把 bug 藏起来。
  _bump: () => { _statsCache = null; _lvCountsCache = null; _searchIndex = null; _memQueueDirty = true; },
  setDocs: d => { DOCS = d; buildIndex(); globalThis.__T._bump(); },
  setProgress: p => { PROGRESS = p; globalThis.__T._bump(); },
  setHot: a => { HOT = a; },
  // 记忆模式三个入口都是“整体重建 memory（置空队列 + 保留历史）”的语义：
  // 用例换一个夹具时需要同样干净的起点，否则会拿着上一个夹具留下的队列
  resetMemory: () => { memory = { queue: [], index: 0, flipped: false, _history: memory._history || [] }; },
  memQueueLen: () => memory.queue.length,
  // 队列为每项存了什么：验证"R 与欠账构成真的进了队列项"，而不是只在纯函数层自证
  memQueueOf: () => memory.queue.map(it => [it.q.id, it.r === null ? 'null' : Math.round(it.r * 100) + '%', it.overdue, it.isNew ? 1 : 0]),
  freshQueueLen: () => buildMemoryQueue().length,
  setGrill: o => { Object.assign(grill, o); },
  /* 主题：逐套真切一遍并画一帧。删/改主题最容易留下"引用了已删常量"的绘制函数，
     而这类错误静态检查看不见，只有真的切过去、真的画一帧才会抛出来。
     注意 _uFadeIn：切主题时它从 0 起步（淡入），那一帧整幅画几乎全透明 ——
     有些主题（子荣）在描边前会先判 a <= 0.004 而整帧跳过绘制，直接测首帧会把它们误判成"空图"。
     推到 1 再画，测的才是"这套主题到底画了什么" */
  appliesTheme: id => { applyTheme(id, {persist:false}); _uFadeIn = 1; paintUnifiedFrame(0.016); return currentTheme; },
  /* 评分爆发：形态随主题 —— 每套都真的跑几帧。stub 里 rAF 本来是空操作，这里临时换成"只跑 3 帧"的同步版：
     否则第二次调用会因为"已有一场在播"直接返回，等于什么都没测到 */
  burstFor: id => {
    const oldTheme = currentTheme, oldRaf = window.requestAnimationFrame;
    let frames = 0;
    try {
      window.requestAnimationFrame = fn => { if(frames++ < 3) fn(1000 + frames*16); return frames; };
      currentTheme = id; _burstCanvas = null;
      burstParticles(40, 40, { colors: ['#ffffff'] });
      return frames;
    } finally {
      window.requestAnimationFrame = oldRaf;
      _burstCanvas = null;
      currentTheme = oldTheme;
    }
  },
  aliasOf: raw => THEME_ALIAS[raw] || '',
  hasTheme: id => !!getTheme(id),
  // 屏幕常亮的"什么时候按住"由 needWakeLock 决定，是纯状态判断，交给用例直接问；
  // syncWake 暴露出来是为了让用例能驱动一次"申请/释放"（真机上由浏览器执行）
  wakeWant: () => needWakeLock(),
  syncWake: () => syncWakeLock(),
  // 软键盘避让的高度算法（--kb）：纯算术，直接问；DOM/CSS 侧已在真实浏览器里实测过
  kbInset: () => kbInset(),
  setWarLog: o => { WARLOG = o; },
  // 热力图计数换了数据源（改成读 WARLOG）后，用例需要在换完数据后手动走一次产品自己的失效入口。
  // 刻意不塞进 _bump：上面注释写明了理由（替产品藏 bug），用例要刷新就自己叫 invalidateMemQueue。
  hmRefresh: () => { invalidateMemQueue(); },
  setRevLog: a => { REVLOG = a; },
  startPractice: scope => startPractice(scope),
  practiceOrder: () => practice.order.slice(),
  markPracticed: qid => markPracticed(qid),
  progressOf: qid => PROGRESS[qid],
  startMock: () => startMock(),
  setMockCfg: c => { Object.assign(mock.cfg, c); },
  // 战报按「日期键」构建（入口是热力图上任意一天），所以由用例把当天的键传进来
  renderWar: dayKey => { const r = buildWarReport(dayKey); if (r) renderWarReport(r); return !!r; },
  warOfTotal: dayKey => { const r = buildWarReport(dayKey); return r ? r.total : null; },
  warTotal: () => document.querySelector('#warTotal').textContent,   // 战报大数字（次），用来核对跨设备合并的口径
  // 热力图明细气泡（含藏在它底部的战报入口）真实走一遍
  showHm: dayNo => showHmDetail(dayNo, document.createElement('i')),
  hideHm: () => hideHmDetail(),
  finishMock: () => { mock.done = true; },
  renderAll: () => renderAll(),
  html: () => document.querySelector('#content').innerHTML,
  stats: () => computeAllStats(),
  lvCounts: () => computeLvCounts(),
  hmCounts: () => hmDayCounts(),
  docs: () => DOCS.map(d => d.id),
};
`;

let pass = 0, fail = 0;
const ok = (cond, label, extra) => {
  if (cond) { pass++; console.log('  PASS  ' + label); }
  else { fail++; console.log('  FAIL  ' + label + (extra === undefined ? '' : '   -> ' + extra)); }
};

console.log('\n[主脚本整体执行 · 最小 DOM stub]');
try {
  vm.runInContext(main + '\n' + bridge, ctx, { filename: 'index-main.js' });
  ok(true, '主脚本（含顶层立即执行代码）执行完毕，无异常抛出');
} catch (e) {
  ok(false, '主脚本执行抛异常', (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)));
  console.log('\n结果：' + pass + ' 通过 / ' + (fail + 1) + ' 失败（主脚本没能跑起来，后续检查全部跳过）');
  process.exit(1);
}

const T = ctx.__T;
/** 直接调用桥函数时也要兜住异常：否则首个未捕获异常会直接终止整个脚本，后面的检查全都跑不到 */
const call = (label, fn) => {
  try { return { v: fn() }; }
  catch (e) { ok(false, label + ' 调用抛异常', (e && e.message) ? e.message : String(e)); return { v: undefined }; }
};
const render = (view, label) => {
  try {
    T.setView(view);
    T.renderAll();
    ok(true, label + ' 渲染无异常');
    return T.html();
  } catch (e) {
    ok(false, label + ' 渲染抛异常', (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)));
    return '';
  }
};

console.log('\n[空库 · 各页面渲染]');
{
  const hOv = render(T.views.OVERVIEW, '总览');
  ok(hOv.indexOf('salary-num') !== -1, '总览含薪资卡', hOv.slice(0, 80));
  ok(hOv.indexOf('就绪度') === -1, '总览页不再有就绪度卡片');
  render(T.views.DOCS, '文档');
  render(T.views.ANALYTICS, '进度');
  ok(render(T.views.MEMORY, '记忆').indexOf('题库还是空的') !== -1, '空库的记忆页给导入引导（而不是"全部掌握"）');
  render(T.views.GRILL, '拷打');
  render(T.views.HOT, '趁热');
}

console.log('\n[有数据 · 各页面渲染]');
{
  T.setDocs([
    { id: 'd1', title: 'Java 基础', questions: [
      { id: 'q1', title: 'HashMap 扩容机制', answer: '负载因子 0.75，扩容翻倍' },
      { id: 'q2', title: 'volatile 语义', answer: '可见性 + 禁止重排序' }] },
    { id: 'd2', title: 'JVM', questions: [
      { id: 'q3', title: 'G1 回收流程', answer: '初始标记 → 并发标记 → 最终标记 → 筛选回收' }] },
  ]);
  ok(T.docs().length === 2, '就位两篇文档（等价于启动时从存储读入）', T.docs().join(','));

  const DAY = 86400000, now = Date.now();
  const d0 = new Date(now); d0.setHours(0, 0, 0, 0);
  T.setProgress({
    q1: { seen: true, mastered: true, lastPracticed: now - 2 * DAY, srNext: now - DAY, interval: 6, fsrs: { d: 5, s: 6, last: now - 2 * DAY, reps: 3, lapses: 0 } },
    q2: { seen: true, lastPracticed: now - 9 * DAY, srNext: now + DAY, interval: 3, fsrs: { d: 6, s: 3, last: now - 9 * DAY, reps: 2, lapses: 0 } },
    q3: { practiced: true, lastPracticeAt: now - 3 * DAY },
  });
  const yk = (() => { const t = new Date(now); const d = new Date(t.getFullYear(), t.getMonth(), t.getDate() - 1); const p = n => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); })();
  // 昨天的战报：本机 14 次 + 另一台设备 3 次（按「设备」分层）——
  // 页面上的大数字必须是两台设备相加的 17，否则手机/电脑又会各报一半（用户实测过的那个问题）
  T.setWarLog({ [yk]: {
    devB: { c: [0, 0, 2, 1], q: ['q3'], nw: 0, mUp: 1, mDown: 0, up: 1, down: 0, at: now },
    devA: { c: [1, 2, 8, 3], q: ['q1', 'q2', 'q3'], nw: 2, mUp: 2, mDown: 0, up: 3, down: 1, at: now + 1 },
  } });
  T.setRevLog([{ d: 3, r: 1, at: now - 5 * DAY, qid: 'q1' }, { d: 12, r: 0, at: now - 2 * DAY, qid: 'q2' }]);
  T.setHot([{ qid: 'q2', addedAt: now }]);

  const stats = call('computeAllStats', () => T.stats()).v || {};
  ok(stats.tq === 3 && stats.ts === 2 && stats.fresh === 1,
     '统计口径：只审过的题不计入已看，仍算未学（3 题 = 2 题已看 + 1 题未学）',
     JSON.stringify({ tq: stats.tq, ts: stats.ts, fresh: stats.fresh }));
  // 文档页刷题 = 审题/校对：只写校对记录，不改学习字段与统计
  const q2Before = Object.assign({}, T.progressOf('q2'));
  call('markPracticed', () => T.markPracticed('q2'));
  const q2After = T.progressOf('q2');
  const statsAfterPrac = call('computeAllStats', () => T.stats()).v || {};
  ok(q2After.practiced === true && q2After.lastPracticeAt > 0
     && q2After.lastPracticed === q2Before.lastPracticed && q2After.seen === q2Before.seen && q2After.mastered === q2Before.mastered
     && statsAfterPrac.ts === stats.ts && statsAfterPrac.todayDone === stats.todayDone && statsAfterPrac.fresh === stats.fresh,
     '文档页刷题只写 practiced/lastPracticeAt：不改 lastPracticed/seen/mastered，也不改学习统计',
     JSON.stringify({ q2After, statsAfterPrac }));

  render(T.views.OVERVIEW, '总览');
  render(T.views.DOCS, '文档');

  const hAn = render(T.views.ANALYTICS, '进度');
  const hm = call('hmDayCounts', () => T.hmCounts()).v;
  ok(!!hm && hm.size > 0, '热力图当天计数可用（hmDayCounts）', hm ? String(hm.size) : '调用失败');
  ok(hAn.indexOf('an-wrap') !== -1, '进度页骨架已渲染');
  ok(hAn.indexOf('hm-cell') !== -1, '进度页含热力图格子（buildHeatmapHtml 真实跑通）');
  ok(hAn.indexOf('hmSwitch') === -1 && hAn.indexOf('data-hm-nav') === -1, '进度页只有今年热力图，不再有年/月切换与月导航');
  ok(hAn.indexOf('fc-strip') !== -1, '进度页含到期预测条');
  ok(hAn.indexOf('rt-bar') !== -1 || hAn.indexOf('暂无复习记录') !== -1, '进度页含保留率区块');
  ok(hAn.indexOf('tag-item') !== -1 || hAn.indexOf('暂无标签数据') !== -1, '进度页含标签掌握度区块');

  const hMem = render(T.views.MEMORY, '记忆');
  ok(hMem.indexOf('lvbar') !== -1 || hMem.indexOf('全部掌握') !== -1, '记忆页含全库等级条（或如实显示已复习完）');
  ok(hMem.indexOf('id="memGradeRow"') !== -1 && /<button type="button" class="grade-btn mem-grade/.test(html), '记忆四档评分是真按钮（骨架建好后由 paintMemoryCard 填入）');
  ok(/mc\.innerHTML[^\n]*id="memSkip"/.test(html) && !/class="mem-skip-row"/.test(html), '记忆卡「跳过」由 paintMemoryCard 填入 #memControls 控件行（非独立 .mem-skip-row；随展开态显隐）');

  const hHot = render(T.views.HOT, '趁热');
  ok(hHot.indexOf('hotCard') !== -1 || hHot.indexOf('热榜是空的') !== -1, '趁热页渲染正常');

  render(T.views.GRILL, '拷打');

  T.setSearch('扩容');
  const hSearch = render(T.views.SEARCH, '搜索结果');
  ok(hSearch.indexOf('sr-item') !== -1 || hSearch.indexOf('没有匹配') !== -1, '搜索页渲染正常');

  T.setDoc('d1');
  T.setBrowseFrom(T.views.DOCS);
  const hBrowse = render(T.views.BROWSE, '题目浏览');
  ok(hBrowse.indexOf('doc-head') !== -1, '浏览页含文档头');
  ok(hBrowse.indexOf('data-qid') !== -1, '浏览页渲染出题目卡片');

  call('startPractice', () => T.startPractice('d1'));
  ok(T.practiceOrder().join(',') === 'q1,q2',
     '文档页审题按原顺序包含已掌握题（q1 已掌握但不跳过、不按新题重排）', T.practiceOrder().join(','));
  const hPrac = render(T.views.PRACTICE, '刷题');
  ok(hPrac.indexOf('pcard') !== -1 || hPrac.indexOf('done-card') !== -1, '刷题页渲染正常');

  call('setMockCfg', () => T.setMockCfg({ count: 2, scope: 'all' }));
  call('startMock', () => T.startMock());
  const hMock = render(T.views.MOCK, '八股练习');
  ok(hMock.indexOf('mock-card') !== -1 || hMock.indexOf('mock-result') !== -1, '八股练习页渲染正常');

  T.finishMock();
  const hMockResult = render(T.views.MOCK, '八股结果页');
  ok(hMockResult.indexOf('score-summary') !== -1, '八股结果页含评分汇总');

  const war = call('renderWarReport', () => T.renderWar(yk)).v;
  ok(!!war, '战报（昨日有数据）能构建并渲染');
  const warN = call('warTotal', () => T.warTotal()).v;
  ok(warN === '17', '战报大数字 = 昨天的跨设备合计量（本机 14 + 另一台 3）', String(warN));
  // 战报不再只认「昨天」：入口是热力图上的任意一天，所以按日期键构建
  ok(call('warOfTotal', () => T.warOfTotal(yk)).v === 17, '按日期键取战报（有记录的那天）',
     String(call('warOfTotal', () => T.warOfTotal(yk)).v));
  ok(call('warOfTotal', () => T.warOfTotal('2000-01-01')).v === null,
     '没有记录的日子不产出战报（热力图上的入口据此不出现，不摆空数据）');
  // 旧版扁平桶（升级前写下的当天记录）仍按原口径可读；本机那份在写入/加载时会被迁到设备名下
  T.setWarLog({ [yk]: { c: [1, 2, 8, 3], q: ['q1', 'q2', 'q3'], nw: 2, mUp: 2, mDown: 0, up: 3, down: 1 } });
  const legacyWar = call('renderWarReport', () => T.renderWar(yk)).v;
  ok(!!legacyWar && call('warTotal', () => T.warTotal()).v === '14', '旧格式（无设备分层）的当天记录照旧统计',
     String(call('warTotal', () => T.warTotal()).v));
  // 明细气泡（含底部的战报入口）真的执行一遍：stub 的 DOM 不会真渲染出按钮，但这条路径上的
  // 未定义引用 / 空指针只有"跑过"才暴露 —— 与文件开头记的那类事故同一个道理
  const yD = (() => { const t = new Date(now); return new Date(t.getFullYear(), t.getMonth(), t.getDate() - 1); })();
  const yNo = Math.round(Date.UTC(yD.getFullYear(), yD.getMonth(), yD.getDate()) / 86400000);
  ok(call('showHmDetail', () => { T.showHm(yNo); return true; }).v === true,
     '热力图明细气泡（有战报入口的那天）能打开且不抛异常');
  ok(call('hideHmDetail', () => { T.hideHm(); T.hideHm(); return true; }).v === true,
     '气泡收起不抛异常，且重复收起安全（气泡自己会因滚动/点别处被关掉）');
}

console.log('\n[主题集：逐套真切一遍并画出首帧]');
{
  const kept = ['sunset', 'particle', 'paper', 'night',
    'aurora', 'ziliang', 'zirong', 'nord', 'gruvbox', 'weather'];
  kept.forEach(id => {
    const before = drawCalls.n;
    const r = call('applyTheme(' + id + ')', () => T.appliesTheme(id)).v;
    const drew = drawCalls.n - before;
    ok(r === id, '主题 ' + id + ' 能切过去并同步画出首帧（绘制函数不抛异常）', String(r));
    // 光"不报错"不够：静默不画（曾真实发生过）在这里是 0
    ok(drew > 0, '主题 ' + id + ' 的首帧确实画了东西（不是一张空图）', 'draw=' + drew);
  });
  // 已下线的历史 id：老存档里存的就是它们，别名必须把偏好落到保留的主题上
  const legacy = ['midnight', 'gold', 'shuangren', 'dracula', 'everforest', 'void', 'frappe',
    'macchiato', 'rosepine', 'rosepineMoon', 'rosepineDawn', 'onedark', 'github', 'songxing', 'ripple'];
  const bad = legacy.filter(id => {
    const t = call('aliasOf(' + id + ')', () => T.aliasOf(id)).v;
    return !t || kept.includes(t) === false || !call('hasTheme(' + t + ')', () => T.hasTheme(t)).v;
  });
  ok(bad.length === 0,
     legacy.length + ' 个历史 id 全部被别名解析到保留的主题（不登记就会退回「跟随系统深浅」，用户感觉主题每次都在变）',
     bad.join(','));
  // 自定义背景图主题仍在（canvas:'none'，不参与画布引擎）
  ok(call('hasTheme(img-bg)', () => T.hasTheme('img-bg')).v === true, '自定义背景图主题仍在');
  // 评分爆发：形态随主题 —— 每套真跑 3 帧（只在 kind 分支里打错一个字段就会在这里抛）
  const burstBad = [];
  kept.forEach(id => {
    const f = call('burstFor(' + id + ')', () => T.burstFor(id)).v;
    if(!f) burstBad.push(id);
  });
  ok(burstBad.length === 0,
     kept.length + ' 套主题的评分爆发都能跑起来并画完几帧（墨点 / 环 / 水花 / 冰晶 / 螺旋…）', burstBad.join(','));
}

console.log('\n[屏幕常亮：只在"进行中"的页面按住 Screen Wake Lock]');
{
  // 假 wakeLock：request 返回"then 同步执行"的 thenable —— 让"申请"与"释放"两个分支
  // 都能落在同一段同步断言里（真异步的话，微任务跑完前断言就已经执行了）
  const calls = { req: 0, rel: 0 };
  ctx.navigator.wakeLock = {
    request: () => {
      calls.req++;
      return { then(fn) { fn({ addEventListener() {}, release() { calls.rel++; } }); return { catch() {} }; } };
    },
  };
  const want = () => call('needWakeLock', () => T.wakeWant()).v;

  T.setView(T.views.OVERVIEW); T.renderAll();
  ok(want() === false, '总览页不按住屏幕（不进复习就不申请，省电）');
  T.setView(T.views.MEMORY); T.renderAll();
  ok(want() === true, '记忆模式还有待复习的卡 → 按住');
  T.syncWake();
  ok(calls.req === 1, '进入复习后申请了屏幕常亮', 'req=' + calls.req);
  T.setView(T.views.OVERVIEW); T.renderAll();
  T.syncWake();
  ok(calls.rel === 1, '离开复习页立即释放', 'rel=' + calls.rel);

  T.setGrill({ started: false, ended: false });
  T.setView(T.views.GRILL); T.renderAll();
  ok(want() === false, '拷打配置页（未开始）不按住');
  T.setGrill({ started: true, ended: false });
  T.renderAll();
  ok(want() === true, '拷打进行中按住（一段回答要写几分钟）');
  T.setGrill({ ended: true });
  T.renderAll();
  ok(want() === false, '拷打结束后放掉');

  call('startMock', () => T.startMock());
  T.setView(T.views.MOCK); T.renderAll();
  ok(want() === true, '模考答题中按住');
  T.finishMock(); T.renderAll();
  ok(want() === false, '模考结果页放掉');

  T.setView(T.views.MEMORY); T.renderAll();
  ctx.document.hidden = true;
  ok(want() === false, '切后台时不申请（浏览器也只在页面可见时才给）');
  ctx.document.hidden = false;
  delete ctx.navigator.wakeLock;   // 收尾：别把假插件留给后面的用例
}

console.log('\n[软键盘避让：--kb 的算法]');
{
  const kb = () => call('kbInset', () => T.kbInset()).v;
  const vv = (h, top) => { ctx.visualViewport = { height: h, offsetTop: top || 0 }; };
  const oldH = ctx.innerHeight;
  ctx.innerHeight = 800;
  delete ctx.visualViewport;
  ok(kb() === 0, '没有 visualViewport 的旧内核 → 0（CSS 里 var(--kb) 退回 0，等于没写）');
  vv(800);
  ok(kb() === 0, '键盘没弹起（可见高度 = 布局高度）→ 0');
  vv(400);
  ok(kb() === 400, '键盘吃掉 400px → --kb = 400px', 'kb=' + kb());
  vv(760);
  ok(kb() === 0, '高度差 40px 视为地址栏收展，不当键盘（阈值 80px）');
  vv(400, 40);
  ok(kb() === 360, '浏览器把可视区上移 40px 时按"实际被遮住的高度"算', 'kb=' + kb());
  ctx.innerHeight = oldH;
  delete ctx.visualViewport;   // 收尾
}

console.log('\n[总览待复习卡 · 到期与未学平级、可跟队列核对]');
{
  const D2 = Date.now(), DAY = 86400000;
  T.setDocs([{ id: 'ov2', title: '两数', questions: [
    { id: 'b1', title: 'B1', answer: 'x' }, { id: 'b2', title: 'B2', answer: 'x' },
    { id: 'b3', title: 'B3', answer: 'x' }, { id: 'b4', title: 'B4', answer: 'x' }] }]);
  // 1 题到期已学、3 题从未动过 —— 就是"卡面只报一半欠账"的那个现场
  T.setProgress({ b1: { seen: true, srNext: D2 - DAY, lastPracticed: D2 - 2 * DAY, fsrs: { d: 5, s: 2, last: D2 - 2 * DAY, reps: 1, lapses: 0 } } });
  T.resetMemory();
  const hOv = render(T.views.OVERVIEW, '总览（含未学）');
  ok(hOv.indexOf('ov-pair') !== -1 && hOv.indexOf('id="ovFresh"') !== -1,
     '未学与到期同字号同字重并排，不再是小字尾巴', hOv.slice(0, 200));
  ok(hOv.indexOf('ov-eq') === -1 && hOv.indexOf('记忆队列 4 题') === -1,
     '等式文字已移除（它冗余，且单张卡多一行会顶高同一 grid 行的保留率卡）', hOv.slice(0, 300));
  ok(T.freshQueueLen() === 4, '卡面两个数之和（1 + 3）等于记忆模式实际队列条数（跳页核对）');
  // 没有未学时不得虚增占位
  T.setProgress({ b1: { seen: true, srNext: D2 - DAY }, b2: { seen: true, srNext: D2 - DAY },
    b3: { seen: true, srNext: D2 - DAY }, b4: { seen: true, srNext: D2 - DAY } });
  const hOv2 = render(T.views.OVERVIEW, '总览（无未学）');
  ok(hOv2.indexOf('id="ovFresh"') === -1 && hOv2.indexOf('未学 0') === -1,
     'fresh=0 时不显示「未学 0」这种虚增项', hOv2.slice(0, 300));
  ok(hOv2.indexOf('ov-act') === -1 || hOv2.indexOf('ov-pair') === -1, '单数字形态与并排形态不同时出现');
}

console.log('\n[长期停练 · 不裁剪、不拦人、分段进度条]');
{
  const DAY = 86400000, NOW = Date.now();
  const mk = (s, od) => ({ seen: true, lastPracticed: NOW - (od + 1) * DAY, srNext: NOW - od * DAY, interval: 1,
    fsrs: { d: 5, s, last: NOW - (od + 1) * DAY, reps: 2, lapses: 0 } });
  T.setDocs([
    { id: 'rb', title: '回归夹具', questions: [
      { id: 'a1', title: 'A1', answer: 'x' }, { id: 'a2', title: 'A2', answer: 'x' },
      { id: 'a3', title: 'A3', answer: 'x' }, { id: 'a4', title: 'A4', answer: 'x' },
      { id: 'a5', title: 'A5', answer: 'x' }] },
  ]);
  // 4 题全部欠 15 天（稳定度故意拉开），第 5 题是从没评过分的新题
  T.setProgress({ a1: mk(1, 15), a2: mk(2, 15), a3: mk(8, 15), a4: mk(20, 15) });
  T.resetMemory();
  ok(call('freshQueueLen', () => T.freshQueueLen()).v === 5, '全库停练 → 5 题全部进队列（不裁剪）');

  const h2 = render(T.views.MEMORY, '记忆（长期停练后进入）');
  ok(h2.indexOf('没复习了') === -1 && h2.indexOf('memBriefGo') === -1,
     '长期停练后直接进答题卡，不出现打断式说明屏（specs：不插入打断式说明屏）', h2.slice(0, 120));
  ok(call('memQueueLen', () => T.memQueueLen()).v === 5, '队列全量 5 题，未因任何解释性界面被裁剪');
  // 分段条与 R 读数的具体内容写进的是每次换题重建的子节点，stub 里只能看到骨架层；
  // 这里只验两件集成事实：① 分段进度条已整体移除（它跟等级分布条形状相同、语义不同，被当成残留）
  // ② 队列项真的带上了 R，且顺序按 R 升序
  ok(h2.indexOf('mem-prog') === -1 && h2.indexOf('memProg') === -1,
     '分段进度条已移除：记忆页顶部只剩等级分布那一条横带', h2.slice(0, 160));
  const ids = call('memQueueOf', () => T.memQueueOf()).v.map(x => x[0]).join(',');
  ok(ids === 'a5,a1,a2,a3,a4',
     '真实队列：新题最前，其余按 R 从低到高（a1 S=1 先于 a4 S=20）', ids);
  const rv = call('memQueueOf', () => T.memQueueOf()).v;
  // 夹具里 lastPracticed = 16 天前（逾期 15 + 间隔 1），所以 S=1 对应 ≈46%、S=20 ≈92%；
  // 用区间而不是字面值：从造夹具到建队列会过掉几毫秒，不该让用例因为漂移而红
  const pctOf = i => parseInt(rv[i][1], 10);
  ok(pctOf(1) >= 45 && pctOf(1) <= 47 && pctOf(4) >= 91 && pctOf(4) <= 93,
     '队列项里的 R 读数与手算一致（S=1 ≈46%、S=20 ≈92%）', rv.map(x => x.join(':')).join(' | '));
  // 队列不再携带 seg 派生量：已由 smoke-test 的源码级守卫（!/queue\.seg/）把住，这里不重复

  // 收尾：不把停练夹具留给后面的用例
  T.setProgress({});
  T.resetMemory();
}

console.log('\n[打卡墙换源后 · 连续天数不再被 7 天上限钳住]');
{
  const DAY = 86400000, now = Date.now(), z = n => String(n).padStart(2, '0');
  const keyOf = ms => { const d = new Date(ms); return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate()); };
  const wl = {};
  for(let i = 0; i < 10; i++){
    const ids = ['a' + i, 'b' + i, 'c' + i];
    wl[keyOf(now - i * DAY)] = { testdev: { c: [0, 0, 2, 1], q: ids, nw: 0, mUp: 0, mDown: 0, up: 0, down: 0, at: now - i * DAY } };
  }
  T.setWarLog(wl);
  // PROGRESS 里只有"今天"的练习时间：旧实现（从 lastPracticed 归日）下 streak 只会是 1，
  // 热力图也只有今天亮 —— 这正是「亮过的格子会熄灭」的同一个病因
  T.setProgress({ b1: { seen: true, lastPracticed: now, srNext: now, interval: 2, fsrs: { d: 5, s: 2, last: now, reps: 1, lapses: 0 } } });
  T.hmRefresh();
  const st = call('stats(streak)', () => T.stats()).v || {};
  ok(st.streak === 10, '连续打卡能数到 10 天（旧实现在这里被排期上限钳住）', 'streak=' + st.streak);
  const hm = call('hmCounts(打卡源)', () => T.hmCounts()).v;
  ok(hm && hm.size >= 10, '热力图有 10 天以上亮着（打卡只增，不重刷一次就灭）', hm ? String(hm.size) : '取用失败');
  // R2「打卡由评分产生」：今天只在刷题模式翻过页（有 lastPracticed、没评分），不能算打卡日
  const p2b = n => ('0' + n).slice(-2), dn = new Date(now);
  delete wl[dn.getFullYear() + '-' + p2b(dn.getMonth() + 1) + '-' + p2b(dn.getDate())];
  T.setWarLog(wl);
  T.setProgress({ a1: { seen: true, lastPracticed: now, srNext: now + DAY, interval: 2, fsrs: { d: 5, s: 2, last: now, reps: 1, lapses: 0 } } });
  T.hmRefresh();
  const st2 = call('stats(只翻页今天)', () => T.stats()).v || {};
  // 今天没打卡、昨天始终：streak 从昨天起算 = 9（而不是往今天身上接的 10）
  ok(st2.streak === 9, '今天只翻页未评分 → 今天不算打卡日（否则会是 10）', 'streak=' + st2.streak);
  ok(st2.todayDone === 1, '但「今日已刷」仍按推进口径计数（两个问题不混用）', 'todayDone=' + st2.todayDone);
  T.setWarLog({}); T.setProgress({});
}

console.log('\n[运行时错误日志]');
ok(ctx.__errors.length === 0, '执行期间 console.error 无输出', ctx.__errors.slice(0, 3).join(' || '));

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail === 0 ? 0 : 1);
