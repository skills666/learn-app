/**
 * 冒烟测试：从 index.html 抽取关键函数，在 Node 沙箱里验证行为。
 * 用法：npm test（或 node scripts/smoke-test.js）
 *
 * 为什么是"抽取"而不是 import：本项目刻意保持"单文件离线可直接双击打开"的形态，
 * 没有模块系统可用。这里用简易词法扫描（跳过字符串/注释/正则后做括号配平）把目标函数原样取出，
 * 因此：函数一旦改名或改成非 `function name(...)` 写法，本脚本会直接报"提取失败"——这是刻意的，
 * 提示需要同步更新测试，而不是静默跳过。
 *
 * 覆盖点（历史上真出过问题的地方）：
 *   renderAnswer —— 代码块不能被包进 <p>（非法嵌套）、CRLF 归一化、转义
 *   stripMarkdown —— 代码围栏必须原样保留（否则导入的答案里代码块降级成纯文本）
 *   csvCell —— CSV 公式注入防护
 *   applySm2Grade —— 记忆模式评分入口（四档自评 = FSRS 四档，含撤销栈、热榜进料、掌握语义）
 *   昨日战报 —— 按本地自然日归档（23:59 与次日 00:01 必须落在两个桶里）
 *   静态断言 —— 关键实现点 + 历次审查修复的回归护栏
 *
 * 注：回忆训练（cloze）、界面文案双皮（主题词表 + T() 包装）、复习节奏档位设置均已整体下线，
 *     对应测试与代码一并移除（下半部分的静态断言里留着"不许回潮"的守卫）。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { TextEncoder } = require('util');
const { Blob } = require('buffer');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

// 主脚本抽取与 check-syntax / check-globals 共用同一个模块（避免三份实现各修各的）；
// 抽不到时 findMainScript 会直接抛错——宁可测试挂掉，也不要静默测了个空脚本
const src = require('./lib/html-scripts').findMainScript(html, 'function renderAnswer(').code;

/* ---------- 简易词法扫描：跳过字符串/注释/正则后做括号配平 ---------- */
function isRegexStart(s, i){
  let j = i - 1;
  while (j >= 0 && /\s/.test(s[j])) j--;
  if (j < 0) return true;
  return '([{,;:=!&|?+*-<>%~^'.indexOf(s[j]) !== -1;
}
function skipRegex(s, i){
  let j = i + 1, inClass = false;
  while (j < s.length){
    const ch = s[j];
    if (ch === '\\'){ j += 2; continue; }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) return j + 1;
    else if (ch === '\n') return j;
    j++;
  }
  return s.length;
}
function skipTemplate(s, i){          // i 指向起始反引号；返回闭合反引号之后的位置
  let j = i + 1;
  while (j < s.length){
    const ch = s[j];
    if (ch === '\\'){ j += 2; continue; }
    if (ch === '`') return j + 1;
    if (ch === '$' && s[j + 1] === '{'){        // 插值内部按代码扫（含嵌套模板），其括号不计入外层
      const end = matchBalanced(s, j + 1);
      j = end < 0 ? s.length : end + 1;
      continue;
    }
    j++;
  }
  return s.length;
}
function matchBalanced(s, startIdx){
  const open = s[startIdx];
  const close = open === '{' ? '}' : open === '[' ? ']' : ')';
  let depth = 0, i = startIdx;
  while (i < s.length){
    const ch = s[i], nx = s[i + 1];
    if (ch === '/' && nx === '/'){ const nl = s.indexOf('\n', i); i = nl < 0 ? s.length : nl; continue; }
    if (ch === '/' && nx === '*'){ const end = s.indexOf('*/', i); i = end < 0 ? s.length : end + 2; continue; }
    if (ch === '"' || ch === "'"){
      const q = ch; i++;
      while (i < s.length){ if (s[i] === '\\'){ i += 2; continue; } if (s[i] === q) break; i++; }
      i++; continue;
    }
    // 模板字面量必须整段跳过：文本里的引号/花括号不是代码，否则提取出的函数会被截断
    // （旧扫描器没有这条，凡是"模板里带引号"的函数一提取就是语法错误）
    if (ch === '`'){ i = skipTemplate(s, i); continue; }
    if (ch === '/' && isRegexStart(s, i)){ i = skipRegex(s, i); continue; }
    if (ch === open) depth++;
    else if (ch === close){ depth--; if (depth === 0) return i; }
    i++;
  }
  return -1;
}
function extractFunction(name){
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) return null;
  const openIdx = src.indexOf('{', i);
  if (openIdx < 0) return null;
  const end = matchBalanced(src, openIdx);
  return end < 0 ? null : src.slice(i, end + 1);
}
function extractConst(name){
  for (const kw of ['const ', 'let ', 'var ']){
    const i = src.indexOf(kw + name + ' =');
    if (i < 0) continue;
    const eq = src.indexOf('=', i);
    let j = eq + 1, depth = 0;
    while (j < src.length){
      const ch = src[j];
      if (ch === '"' || ch === "'"){
        const q = ch; j++;
        while (j < src.length){ if (src[j] === '\\'){ j += 2; continue; } if (src[j] === q) break; j++; }
        j++; continue;
      }
      if (ch === '{' || ch === '[' || ch === '(') depth++;
      else if (ch === '}' || ch === ']' || ch === ')') depth--;
      else if (ch === ';' && depth === 0) return src.slice(i, j + 1);
      j++;
    }
  }
  return null;
}

/* ---------- 组装沙箱：被依赖的调度/存储函数用替身，只测目标函数自身逻辑 ---------- */
const funcs = ['esc', 'ic', 'sq', 'renderTitle', 'stripMarkdown', 'mdToPlain', 'parseMarkdownToDoc', 'renderAnswer', 'csvCell', 'xlsxXmlEscape', 'xlsxColName', 'crc32', 'zipStore', 'buildXlsxBytes', 'buildXlsxBlob', 'buildQuestionBankRows', 'estimateYears', 'fsrsFromRate', 'applySm2Grade', 'dayKeyOf', 'dayIndexOf', 'normalizeDocs', 'warLogAdd', 'warLogUndo', 'warDevId', 'warDayMap', 'warLocalBucket', 'warDayAgg', 'warLogTrim', 'warLogMerge', 'revLogUndo', 'feedHotFromMemory', 'hotLiveQueue', 'buildMemoryQueue', 'undoMemoryGrade', 'skipMemoryQuestion', 'fsrsClamp', 'fsrsStateOf', 'fsrsRetrievability', 'retrievabilityOf', 'memRHtml', 'memOverdueTone', 'buildAnalyticsData', 'buildForecastHtml', 'levelOf', 'lvRank', 'buildLvBarHtml', 'invalidateMemQueue', 'bumpLvCounts', 'computeLvCounts', 'effectiveNextOf', 'overdueOf', 'pruneHot', 'pruneOrphanProgress', 'hmCivil', 'hmDayKey', 'warPrevKey', 'buildWarReport', 'warEntryKey', 'hmDayCounts', 'hmDayNo', 'warDayAge', 'warFoldBucket', 'warDayMidnight', 'mergeProgressByRecency'];
const parts = funcs.map(n => {
  const f = extractFunction(n);
  if (!f) throw new Error('提取函数失败（可能已改名）：' + n);
  return f;
});
const rateConst = extractConst('Rate');
if (!rateConst) throw new Error('提取常量失败：Rate');
// 线图标表（ic/sq 依赖）：unslop 后模板函数会调 ic()，沙箱里必须带上同一份表
const iconPathsConst = extractConst('ICON_PATHS');
if (!iconPathsConst) throw new Error('提取常量失败：ICON_PATHS');
// 评分档位表（四档）：与 Rate 同一套刻度，必须在 Rate 之后求值
const rateMetaConst = extractConst('RATE_META');
if (!rateMetaConst) throw new Error('提取常量失败：RATE_META');
const warlogConsts = ['WARLOG_KEY', 'WARLOG_QID_KEEP', 'WARLOG_CHECKIN_KEEP', 'WARLOG_DEV_KEY', 'WARLOG_LEGACY_DEV', 'REVLOG_KEY', 'REVLOG_MAX'].map(n => {
  const c = extractConst(n);
  if (!c) throw new Error('提取常量失败：' + n);
  return c;
}).join('\n');
// 调度阈值：掌握题最小间隔 / 最小稳定性（各自单独声明，便于 extractConst 逐条取出）
// SM2_INIT_EF 与 SM2_MIN_EF 是同一条声明，取出前者即连带后者（分开取会重复声明）
const schedConsts = ['MASTERED_MIN_DAYS', 'FSRS_MIN_STABILITY', 'SM2_INIT_EF', 'FSRS_MAX_INTERVAL'].map(n => {
  const c = extractConst(n);
  if (!c) throw new Error('提取常量失败：' + n);
  return c;
}).join('\n');
// 遗忘曲线公式的两个常量写在同一条声明里（`const FSRS_DECAY = -0.5, FSRS_FACTOR = 19/81`），
// extractConst 只能按「const 名字 =」开头匹配：取 FSRS_FACTOR 会抽不到，取 FSRS_DECAY 则整条连带 FACTOR 一起进来
const fsrsCurveConst = extractConst('FSRS_DECAY');
if (!fsrsCurveConst) throw new Error('提取常量失败：FSRS_DECAY（retrievabilityOf 的曲线常量）');
// R 的分档阈值（各自单独成行声明，见 index.html 的注释）
const rThConsts = ['R_GOOD_TH', 'R_WARN_TH'].map(n => {
  const c = extractConst(n);
  if (!c) throw new Error('提取常量失败：' + n);
  return c;
}).join('\n');
// 展示等级的分档阈值与排序权重 + 等级条的展示顺序/名称（levelOf / lvRank / buildLvBarHtml 依赖）
const lvConsts = ['LV_S_TH', 'LV_RANK', 'LV_ORDER', 'LV_NAME'].map(n => {
  const c = extractConst(n);
  if (!c) throw new Error('提取常量失败：' + n);
  return c;
}).join('\n');


const harness = `
let PROGRESS = {};
// 透传 keepLv：验证"评分路径不清等级分布缓存"这条链路（见 applySm2Grade / invalidateMemQueue）
function saveProgress(keepLv){ invalidateMemQueue(keepLv); }
function markDirty(){}
// 副作用留痕封装：被测函数（applySm2Grade / undoMemoryGrade）的 catch 分支会调它，
// 沙箱里必须存在 —— 否则一旦某条副作用真的抛错，测试会因为"warnSilent 未定义"而误报成产品缺陷
function warnSilent(){}
// 写入受阻的统一守卫（index.html 的 blockedByWriteFault）：沙箱里没有 Store，固定返回"未受阻"，
// 让评分相关的单测聚焦在评分逻辑本身；"被拦住"的路径由下方静态断言守着
function blockedByWriteFault(){ return false; }
function fsrsStep(){ return { interval: 1, next: Date.now() + 86400000, card: { d: 5, s: 1, last: Date.now(), reps: 1, lapses: 0 } }; }
let HOT = [];
const localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
function saveHot(){}
// 战报落盘防抖在产品里走 setTimeout，沙箱里没有定时器：替身按同步落盘，
// 保住那些拿 LS['learnAppWarLog'] 校核的既有用例不变
function warLogScheduleWrite(){ safeLocalSet(WARLOG_KEY, JSON.stringify(WARLOG)); }
function questionById(){ return {}; }
function hotHas(qid){ return HOT.some(h => h.qid === qid); }
function hotAdd(qid){ if(hotHas(qid)) return false; HOT.push({ qid }); return true; }
function hotRemove(qid){ const i = HOT.findIndex(h => h.qid === qid); if(i < 0) return false; HOT.splice(i, 1); return true; }
let WARLOG = {};
// 保留率日志：revLogUndo 要能真的删到条目（warLogAdd 只在 pr.interval>0 时写入）
let REVLOG = [];
// 复习队列的依赖替身：题库 + 队列缓存标志 + 记忆模式状态（undoMemoryGrade 会读它）
let DOCS = [];
let _memQueueCache = null, _memQueueDirty = true, _memQueueBuiltAt = 0;
let _lvCountsCache = null, _statsCache = null;
let memory = { queue: [], index: 0, flipped: false, _history: [] };
function renderAll(){}
const LS = {};
function safeLocalGet(k, f){ return Object.prototype.hasOwnProperty.call(LS, k) ? LS[k] : f; }
function safeLocalSet(k, v){ LS[k] = v; return true; }
${warlogConsts}
${rateConst}
${rateMetaConst}
${schedConsts}
${fsrsCurveConst}
${rThConsts}
${lvConsts}
${iconPathsConst}
${parts.join('\n')}
({ esc, renderTitle, stripMarkdown, mdToPlain, parseMarkdownToDoc, renderAnswer, csvCell, xlsxXmlEscape, xlsxColName, crc32, zipStore, buildXlsxBytes, buildXlsxBlob, buildQuestionBankRows, estimateYears, fsrsFromRate, applySm2Grade, dayKeyOf, dayIndexOf, normalizeDocs, warLogAdd, warLogUndo, warDevId, warDayAgg, warLogMerge, revLogUndo, Rate, RATE_META, MASTERED_MIN_DAYS, levelOf, lvRank, LV_S_TH, buildLvBarHtml, invalidateMemQueue, bumpLvCounts, computeLvCounts, feedHotFromMemory, hotLiveQueue, buildMemoryQueue, undoMemoryGrade, skipMemoryQuestion, retrievabilityOf, R_GOOD_TH, R_WARN_TH, FSRS_MAX_INTERVAL, memRHtml, memOverdueTone, buildAnalyticsData, buildForecastHtml, getProgress: () => PROGRESS, getHot: () => HOT, getWarLog: () => WARLOG, getRevLog: () => REVLOG, getMemory: () => memory, getDocs: () => DOCS, setDocs: d => { DOCS = d; }, getLvCache: () => _lvCountsCache, getLS: () => LS, hmDayKey, warPrevKey, buildWarReport, warEntryKey, hmDayCounts, hmDayNo, warLogTrim, mergeProgressByRecency });
`;
const api = vm.runInContext(harness, vm.createContext({ TextEncoder, Blob }), { filename: 'extracted.js' });

let pass = 0, fail = 0;
function ok(cond, label, extra){
  if (cond){ pass++; console.log('  PASS  ' + label); }
  else { fail++; console.log('  FAIL  ' + label + (extra === undefined ? '' : '   -> ' + extra)); }
}

console.log('\n[estimateYears · 简历年限估算]');
{
  // 年份句式（"2020年工作""2023年开发"）曾被正则当成年限返回 → years=2020 → 等级恒判「资深」，
  // 面试难度与追问深度整档失真。这类句式必须钉死在这里。
  ok(api.estimateYears('2020年工作于某厂') < 100, '「2020年工作」不再被当成年限', api.estimateYears('2020年工作于某厂'));
  ok(api.estimateYears('2023年开发了A系统') < 100, '「2023年开发」不再被当成年限', api.estimateYears('2023年开发了A系统'));
  ok(api.estimateYears('拥有5年工作经验') === 5, '「5年工作经验」正常识别', api.estimateYears('拥有5年工作经验'));
  ok(api.estimateYears('3 年 Java 开发') === 3, '「3 年 java 开发」正常识别', api.estimateYears('3 年 Java 开发'));
  ok(api.estimateYears('应届毕业生') === 0, '应届返回 0（有效值，不能被默认值吞掉）', api.estimateYears('应届毕业生'));
  ok(api.estimateYears('') === 3, '识别不出时回落默认 3', api.estimateYears(''));
}

console.log('\n[renderAnswer]');
{
  const r = api.renderAnswer('前文\n\n```java\nint a = 1;\n```\n\n后文');
  ok(!/<p><pre|<\/pre><\/p>/.test(r), '代码块不再被 <p> 包裹', r);
  ok(r.indexOf('<p>前文</p>') === 0, '首段正常段落化', r);
  ok(r.indexOf('<pre><code>int a = 1;</code></pre>') !== -1, '代码块内容保留', r);
  ok(r.indexOf('<p>后文</p>') !== -1, '代码块后的文字仍是段落', r);
  ok(api.renderAnswer('一行\n二行') === '<p>一行<br>二行</p>', '单换行 → <br>', api.renderAnswer('一行\n二行'));
  ok(api.renderAnswer('**粗**与`码`') === '<p><strong>粗</strong>与<code>码</code></p>', '行内加粗/行内代码', api.renderAnswer('**粗**与`码`'));
  ok(api.renderAnswer('a\r\n\r\nb') === '<p>a</p><p>b</p>', 'CRLF 归一化后分段', api.renderAnswer('a\r\n\r\nb'));
  ok(api.renderAnswer('<b>x</b>').indexOf('&lt;b&gt;') !== -1, 'HTML 仍被转义', api.renderAnswer('<b>x</b>'));
  ok(api.renderAnswer('') === '', '空值返回空串');
  ok(api.renderAnswer('```\ncode\n```') === '<pre><code>code</code></pre>', '整段皆为代码块', api.renderAnswer('```\ncode\n```'));
  const r6 = api.renderAnswer('文字\n```\nx\n```');
  ok(/^<p>文字\s*<\/p><pre><code>x<\/code><\/pre>$/.test(r6), '代码块紧贴文字也不拆散', r6);
  // —— 反斜杠转义还原（导入题库里 \<form\> 这类露出的多余 \）——
  ok(api.renderAnswer('创建\\<form\\>表单') === '<p>创建&lt;form&gt;表单</p>', '代码外还原 \\< \\>', api.renderAnswer('创建\\<form\\>表单'));
  ok(api.renderAnswer('multipart/form\\-data') === '<p>multipart/form-data</p>', '代码外还原 \\-', api.renderAnswer('multipart/form\\-data'));
  ok(api.renderAnswer('\\*\\*x\\*\\*') === '<p>**x**</p>', '\\*\\* 还原为字面 **（不加粗）', api.renderAnswer('\\*\\*x\\*\\*'));
  ok(api.renderAnswer('C:\\temp') === '<p>C:\\temp</p>', '\\ + 字母不还原（护住 C:\\temp）', api.renderAnswer('C:\\temp'));
  ok(api.renderAnswer('\\d+') === '<p>\\d+</p>', '\\ + 数字不还原', api.renderAnswer('\\d+'));
  // —— 代码块 / 行内码内的反斜杠原样保留 ——
  ok(api.renderAnswer('```java\nint a = 1; // a \\* b\n```').indexOf('a \\* b') !== -1, '围栏内 \\ 原样保留', api.renderAnswer('```java\nint a = 1; // a \\* b\n```'));
  ok(api.renderAnswer('x `a\\*b` y').indexOf('a\\*b') !== -1, '行内码内 \\ 原样保留', api.renderAnswer('x `a\\*b` y'));
  // —— 列表渲染 ——
  ok(api.renderAnswer('- 前端部分') === '<ul><li>前端部分</li></ul>', '无序列表 → <ul><li>', api.renderAnswer('- 前端部分'));
  ok(api.renderAnswer('1. 创建表单') === '<ol><li>创建表单</li></ol>', '有序列表 → <ol><li>', api.renderAnswer('1. 创建表单'));
  ok(api.renderAnswer('- a\n- b') === '<ul><li>a</li><li>b</li></ul>', '连续项聚成一个 <ul>', api.renderAnswer('- a\n- b'));
  ok(api.renderAnswer('- 用`码`创建').indexOf('<li>用<code>码</code>创建</li>') !== -1, '列表项内行内码正常', api.renderAnswer('- 用`码`创建'));
  ok(api.renderAnswer('- a').indexOf('<p>') === -1, '列表块不被 <p> 包裹', api.renderAnswer('- a'));
  // —— 误判抑制 ——
  ok(api.renderAnswer('--') === '<p>--</p>', '-- 不当列表', api.renderAnswer('--'));
  ok(api.renderAnswer('-词') === '<p>-词</p>', '标记后无空格不当列表', api.renderAnswer('-词'));
  ok(api.renderAnswer('3.14') === '<p>3.14</p>', '点后非空格不当列表', api.renderAnswer('3.14'));
  // —— 松列表（空行分隔）聚合为单个列表 + 有序起始号 ——
  const loose = api.renderAnswer('1. 甲\n\n2. 乙\n\n3. 丙');
  ok(loose === '<ol><li>甲</li><li>乙</li><li>丙</li></ol>', '空行分隔有序项聚成一个 <ol>', loose);
  const looseU = api.renderAnswer('- 甲\n\n- 乙\n\n- 丙');
  ok(looseU === '<ul><li>甲</li><li>乙</li><li>丙</li></ul>', '空行分隔无序项聚成一个 <ul>', looseU);
  ok(api.renderAnswer('3. 丙\n\n4. 丁') === '<ol start="3"><li>丙</li><li>丁</li></ol>', '有序列表按首项序号设 start', api.renderAnswer('3. 丙\n\n4. 丁'));
  ok(api.renderAnswer('- a\n\n普通段落') === '<ul><li>a</li></ul><p>普通段落</p>', '非空非列表行打断列表', api.renderAnswer('- a\n\n普通段落'));
}

console.log('\n[renderTitle]');
{
  ok(api.renderTitle('创建\\<form\\>表单') === '创建&lt;form&gt;表单', '标题还原 \\< \\>', api.renderTitle('创建\\<form\\>表单'));
  ok(api.renderTitle('a\\_b') === 'a_b', '标题还原 \\_', api.renderTitle('a\\_b'));
  ok(api.renderTitle('**粗**') === '<strong>粗</strong>', '标题加粗仍生效（回归）', api.renderTitle('**粗**'));
  ok(api.renderTitle('') === '', '空标题返回空串');
}

console.log('\n[mdToPlain · 搜索摘要去符号]');
{
  ok(api.mdToPlain('创建\\<form\\>表单').indexOf('\\') === -1, '摘要无残留反斜杠', api.mdToPlain('创建\\<form\\>表单'));
  ok(api.mdToPlain('创建\\<form\\>表单').indexOf('<form>') !== -1, '摘要显示 <form> 字面', api.mdToPlain('创建\\<form\\>表单'));
  ok(api.mdToPlain('**粗**和`码`') === '粗和码', '摘要去掉 ** 与 ` 标记', api.mdToPlain('**粗**和`码`'));
  ok(api.mdToPlain('a\n```\ncode\n```\nb').indexOf('```') === -1, '摘要去掉代码围栏标记', api.mdToPlain('a\n```\ncode\n```\nb'));
}

console.log('\n[parseMarkdownToDoc · 导入丢弃空标题]');
{
  const md = '# java\n\n# web\n\n## 你说一下前后端实现上传文件的步骤\n\n- 前端部分\n\n    - 创建\\<form\\>表单\n\n## 过滤器和拦截器的区别\n\n答：...';
  const titles = api.parseMarkdownToDoc(md, 'java').questions.map(q=>q.title);
  ok(titles.indexOf('java') === -1 && titles.indexOf('web') === -1, '空正文的分类标题不成题', JSON.stringify(titles));
  ok(titles.indexOf('你说一下前后端实现上传文件的步骤') !== -1, '有正文的标题照常成题', JSON.stringify(titles));
  ok(api.parseMarkdownToDoc('# a\n\n# b\n\n# c\n', 'x').questions.length === 0, '全空标题→不产生题目', '');
}

console.log('\n[stripMarkdown]');
{
  const s1 = api.stripMarkdown('说明：\n\n```java\nint a = 1; // **not bold**\n```\n\n完');
  ok((s1.match(/```/g) || []).length === 2, '代码围栏未被破坏', s1);
  ok(s1.indexOf('**not bold**') !== -1, '围栏内内容原样保留', s1);
  ok(api.stripMarkdown('**粗体**') === '粗体', '围栏外粗体仍被剥离', api.stripMarkdown('**粗体**'));
  ok(api.stripMarkdown('`行内`') === '行内', '围栏外行内代码仍被剥离', api.stripMarkdown('`行内`'));
  const s3 = api.stripMarkdown('```\na\n```\n中\n```\nb\n```');
  ok((s3.match(/```/g) || []).length === 4, '多个代码块都被保护', s3);
  ok(api.stripMarkdown('# 标题\n正文').indexOf('#') === -1, '标题井号仍被剥离', api.stripMarkdown('# 标题\n正文'));
}

console.log('\n[csvCell · 导出安全]');
{
  ok(api.csvCell('=1+2') === '"\'=1+2"', 'CSV 公式注入防护', api.csvCell('=1+2'));
  ok(api.csvCell('a"b') === '"a""b"', 'CSV 引号转义', api.csvCell('a"b'));
}

console.log('\n[buildXlsxBytes · xlsx 导出]');
{
  const bytes = api.buildXlsxBytes([['文档', '题目'], ['Java', '=1+2 <a>']], '题库/测试');
  const zipText = Buffer.from(bytes).toString('utf8');
  ok(bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04,
     'xlsx 是标准 zip 容器（PK\\x03\\x04）', [bytes[0], bytes[1], bytes[2], bytes[3]].join(','));
  ok(zipText.indexOf('[Content_Types].xml') !== -1 && zipText.indexOf('xl/worksheets/sheet1.xml') !== -1,
     '包含内容类型与工作表条目');
  ok(zipText.indexOf('&lt;a&gt;') !== -1 && zipText.indexOf('=1+2') !== -1,
     'XML 特殊字符转义，公式样答案仍作为 inlineStr 文本保留');
  ok(zipText.indexOf('name="题库_测试"') !== -1, '工作表名过滤非法字符');
  const blob = api.buildXlsxBlob([['x']], 'S');
  ok(blob.type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
     'Blob MIME 是 xlsx', blob.type);
  api.setDocs([
    { title: 'Java', questions: [{ title: '扩容', answer: 'LOAD_FACTOR' }, { title: 'ConcurrentHashMap', answer: 'CAS + synchronized' }] },
    { title: 'Redis', questions: [{ title: '持久化', answer: 'RDB AOF' }] }
  ]);
  const rows = api.buildQuestionBankRows();
  api.setDocs([]);
  ok(rows.length === 4 && rows[0].join(',') === 'id,问题,答案'
     && rows[1][0] === 1 && rows[1][1] === '扩容' && rows[1][2] === 'LOAD_FACTOR'
     && rows[2][0] === 2 && rows[2][1] === 'ConcurrentHashMap'
     && rows[3][0] === 3 && rows[3][1] === '持久化',
     '题库行 = 表头 + 全局 id/问题/答案（不按文档重置）', JSON.stringify(rows));
}

console.log('\n[applySm2Grade · 记忆模式入口（入参 = 评分档位 1-4）]');
{
  const P = api.getProgress;
  // 「掌握」= 复习阶段验证过的熟练：新题第一次评分点最高档不点亮（防"看一眼就自认会了"的流畅性错觉）
  api.applySm2Grade('q3', 4, null);
  ok(P().q3 && P().q3.mastered === false, '新题点「倒背如流」(4)：不标掌握', JSON.stringify(P().q3));
  api.applySm2Grade('q3', 4, null);
  ok(P().q3 && P().q3.mastered === true, '同一题复习时再点「倒背如流」(4)：标掌握', JSON.stringify(P().q3));
  api.applySm2Grade('q3', 1, null);
  ok(P().q3 && P().q3.mastered === false, '「完全忘了」(1) 清除掌握标记', JSON.stringify(P().q3));
  api.applySm2Grade('q5', 3, null);
  ok(P().q5 && P().q5.srLevel === 1, '「差不多」(3) → srLevel 计数器 +1 并排程（展示等级已改由 levelOf 派生，见下）', JSON.stringify(P().q5));
  const hist = [];
  api.applySm2Grade('q6', 3, hist);
  ok(hist.length === 1 && hist[0].qid === 'q6', '撤销栈正常记录');
}

console.log('\n[评分档位 · 四档与 FSRS 一一对应]');
{
  const gs = [1, 2, 3, 4];
  ok(gs.every(g => api.fsrsFromRate(g) === g), '档位 1-4 原样透传给调度器（不再有换算层）', gs.map(g => api.fsrsFromRate(g)).join(','));
  ok(api.fsrsFromRate(0) === 3 && api.fsrsFromRate(NaN) === 3 && api.fsrsFromRate(99) === 4,
     '脏数据兜底：0/NaN→记得（居中档）、越界→简单（不让 NaN 污染调度链）',
     [api.fsrsFromRate(0), api.fsrsFromRate(NaN), api.fsrsFromRate(99)].join(','));
  ok(Object.keys(api.RATE_META).length === 4 && [1, 2, 3, 4].every(g => api.RATE_META[g] && api.RATE_META[g].label),
     '评分档位表就是四档（按钮文案与战报图例同源）', Object.keys(api.RATE_META).join(','));
  ok(api.RATE_META[4].label === '倒背如流', '第四档是「倒背如流」（唯一落 FSRS 简单档的按钮）', api.RATE_META[4].label);
}

console.log('\n[复习队列 · 到期口径]');
{
  const P = api.getProgress;
  Object.keys(P()).forEach(k => delete P()[k]);
  const doc = { id: 'd1', title: '文档1', questions: [] };
  const mkQ = id => { const q = { id, title: 'T-' + id, answer: 'A' }; doc.questions.push(q); return q; };
  ['q1', 'q2', 'q3', 'q4', 'q5', 'q6'].forEach(mkQ);
  api.getDocs().length = 0; api.getDocs().push(doc);
  const now = Date.now(), DAY = 86400000;
  P().q2 = { srNext: now + DAY };                                   // 明天到期
  P().q3 = { srNext: now - DAY, srLevel: 2 };                       // 逾期一天
  P().q4 = { mastered: true };                                      // 掌握但缺 lastPracticed（导入/云端旧数据）
  P().q5 = { mastered: true, lastPracticed: now - 3 * DAY };        // 掌握 3 天前：还没到 4 天下限
  P().q6 = { mastered: true, lastPracticed: now - 5 * DAY };        // 掌握 5 天前：已过下限
  const queue = api.buildMemoryQueue();
  const ids = queue.map(x => x.q.id).join(',');
  ok(queue.some(x => x.q.id === 'q1'), '从没学过的题入队', ids);
  ok(!queue.some(x => x.q.id === 'q2'), '未到期的题不入队', ids);
  ok(queue.some(x => x.q.id === 'q3'), '逾期题入队', ids);
  const r4 = queue.find(x => x.q.id === 'q4');
  ok(!!r4 && r4.overdue === 0, '掌握题缺 lastPracticed 时：入队但不报"逾期两万年"', r4 && String(r4.overdue));
  ok(!queue.some(x => x.q.id === 'q5'), '掌握题不足 4 天：按最小间隔挡住', ids);
  const r6 = queue.find(x => x.q.id === 'q6');
  ok(!!r6 && r6.overdue === 1, '掌握题超过 4 天：入队且逾期按真实天数算', r6 && String(r6.overdue));
  ok(api.MASTERED_MIN_DAYS === 4, '掌握最小间隔固定 4 天（产品规则）', String(api.MASTERED_MIN_DAYS));
}

console.log('\n[撤销评分 · 副作用一并回滚]');
{
  const P = api.getProgress, H = api.getHot, W = api.getWarLog, M = api.getMemory;
  Object.keys(P()).forEach(k => delete P()[k]);
  Object.keys(W()).forEach(k => delete W()[k]);
  H().length = 0;
  M()._history = [];
  const today = api.dayKeyOf(Date.now());
  const warC = () => (api.warDayAgg(today) || { c: [] }).c;   // 战报按设备分层存，读要过跨设备汇总
  api.applySm2Grade('u1', 1, M()._history);            // 忘了：进趁热榜 + 战报记一笔
  ok(H().some(x => x.qid === 'u1'), '评分「忘了」→ 题进趁热榜', JSON.stringify(H().map(x => x.qid)));
  ok(warC()[0] === 1, '评分「忘了」→ 战报记一次', JSON.stringify(warC()));
  api.undoMemoryGrade();
  ok(!H().some(x => x.qid === 'u1'), '撤销 → 趁热榜里的这次入榜被撤回', JSON.stringify(H().map(x => x.qid)));
  ok(warC()[0] === 0, '撤销 → 战报计数回退', JSON.stringify(warC()));
  ok(!P().u1, '撤销 → 该题恢复为"无记录"', JSON.stringify(P().u1));
  // 已在榜上的题不能被误删：hotAdded=false 时撤销不动榜
  H().push({ qid: 'u2' });
  api.applySm2Grade('u2', 3, M()._history);            // 差不多：本来就在榜上（hotAdd 返回 false）
  ok(H().filter(x => x.qid === 'u2').length === 1, '已在榜上的题不会重复入榜', JSON.stringify(H().map(x => x.qid)));
  api.undoMemoryGrade();
  ok(H().some(x => x.qid === 'u2'), '撤销不误删"本来就还在榜上"的题', JSON.stringify(H().map(x => x.qid)));
  M()._history = [];
  ok(api.undoMemoryGrade() === undefined, '撤销栈为空时安全空转（不抛异常）');
}

console.log('\n[记忆模式跳过 · 零副作用]');
{
  const M = api.getMemory, P = api.getProgress, H = api.getHot;
  Object.keys(P()).forEach(k => delete P()[k]);
  H().length = 0;
  // 造一条 2 题队列，游标停在第一题、答案已翻面、撤销栈里留一条历史（跳过都不该碰它们）
  const queueRef = [{ q: { id: 's1' }, d: { id: 'd1' } }, { q: { id: 's2' }, d: { id: 'd1' } }];
  M().queue = queueRef; M().index = 0; M().flipped = true; M()._history = [{ qid: 'x', g: 1, at: 1 }];
  const histLen = M()._history.length, hotLen = H().length;
  api.skipMemoryQuestion();
  ok(M().index === 1, '跳过 → 游标前进 1', M().index);
  ok(M().flipped === false, '跳过 → 翻面态复位', M().flipped);
  ok(!P()['s1'], '跳过 → 不写 PROGRESS（当前题仍无进度记录）');
  ok(M()._history.length === histLen, '跳过 → 不进撤销栈（_history 长度不变）', M()._history.length);
  ok(H().length === hotLen, '跳过 → 不喂趁热榜', H().length);
  ok(M().queue === queueRef, '跳过 → 不替换队列数组引用（数组本身不动）');
  ok(M().queue.length === 2 && M().queue[0].q.id === 's1' && M().queue[1].q.id === 's2',
     '跳过 → 队列内容与顺序不变', JSON.stringify(M().queue.map(it => it.q.id)));
  // 跳过最后一题：函数只负责 +1，越界由渲染层出空态
  M().index = 1;
  api.skipMemoryQuestion();
  ok(M().index === 2, '跳过最后一题 → index 达到 length（渲染层据此出空态）', M().index);
  // 空队列安全空转
  M().queue = []; M().index = 0;
  api.skipMemoryQuestion();
  ok(M().index === 0, '空队列跳过 → 不越界（安全空转）', M().index);
}

console.log('\n[打卡墙 · 两级保留 / 折叠后仍供得出数 / 只增不减]');
{
  const W = api.getWarLog(), P = api.getProgress, DAY = 86400000, now = Date.now();
  const dev = api.warDevId();
  Object.keys(W).forEach(k => delete W[k]);
  const key = n => api.dayKeyOf(now - n * DAY);
  const mkBucket = (ids, at) => ({ [dev]: { c: [0, 0, ids.length, 0], q: ids.slice(), nw: 0, mUp: 0, mDown: 0, up: 0, down: 0, at } });
  W[key(10)] = mkBucket(['x1', 'x2'], now); W[key(60)] = mkBucket(['x3', 'x4', 'x5'], now);
  W[key(200)] = mkBucket(['x6'], now);      W[key(500)] = mkBucket(['x7'], now);
  api.warLogTrim();
  ok(!!W[key(10)][dev].q, '清单保留期内逐题清单原样留着（近 45 天行为不变）');
  ok(!W[key(60)][dev].q && W[key(60)][dev].qn === 3, '超出清单保留期 → 折叠成计数，qn = 当天覆盖题数');
  ok(!W[key(200)][dev].q && W[key(200)][dev].qn === 1, '更老的日子同样只剩计数（仍在打卡保留期内）');
  ok(!W[key(500)], '超出打卡保留期 → 整键删除（保留期有界，不无限涨）');
  api.warLogTrim();
  ok(W[key(60)][dev].qn === 3, '折叠幂等：重复裁剪不会把计数抹成 0 或 NaN');
  const agg = api.warDayAgg(key(60));
  ok(agg.uniq === 3 && agg.est === true && agg.total === 3,
     '折叠日期的题数与四档仍供得出（明细可点不是空的）并标记为上界', JSON.stringify(agg));

  api.invalidateMemQueue();
  const d10 = () => api.hmDayCounts().get(api.hmDayNo(new Date(now - 10 * DAY)));
  ok(d10() === 2, '热力图按当天覆盖题数上色', String(d10()));
  W[key(10)][dev].q.push('x9'); W[key(10)][dev].c[2]++;
  api.invalidateMemQueue();
  ok(d10() === 3, '当天多练一题 → 颜色加深');
  // 把这批题的最后练习时间全搬到今天：旧实现下这天会当场归零（亮过的格子熄灭）
  ['x1', 'x2', 'x9'].forEach(id => { P()[id] = { seen: true, lastPracticed: now, fsrs: { d: 5, s: 2, last: now, reps: 1, lapses: 0 } }; });
  api.invalidateMemQueue();
  ok(d10() === 3, '同批题后来被重刷、lastPracticed 全部前移 → 老日子不变暗（打卡只增）');
  const n0 = W[key(10)][dev].q.length;
  api.warLogUndo(now - 10 * DAY, 'x9', 3, { seen: true }, 1, false);
  ok(W[key(10)][dev].q.length === n0, '撤销评分不回收当天清单 → 那天仍是打过卡的一天');
  // 2.4 折叠与合并的先后顺序不影响结果（merge 内部也会 trim，两种顺序应得到同一形状）
  const dayK = key(60);
  const mkDev = (dev2, qids, at) => ({ [dev2]: { c: [0, 0, qids.length, 0], q: qids.slice(), nw: 0, mUp: 0, mDown: 0, up: 0, down: 0, at } });
  delete W[dayK]; W[dayK] = mkDev('devB', ['r1'], now - 60 * DAY);
  api.warLogTrim();                                                      // 先折叠
  api.warLogMerge({ [dayK]: mkDev('devC', ['r2'], now - 60 * DAY + 1) });  // 再合并（内部再 trim）
  const foldFirst = api.warDayAgg(dayK).uniq;
  delete W[dayK]; W[dayK] = mkDev('devB', ['r1'], now - 60 * DAY);
  api.warLogMerge({ [dayK]: mkDev('devC', ['r2'], now - 60 * DAY + 1) });  // 先合并
  api.warLogTrim();                                                      // 再折叠
  const mergeFirst = api.warDayAgg(dayK).uniq;
  ok(foldFirst === mergeFirst && foldFirst === 2,
     '折叠与合并的先后顺序不影响结果（两种顺序覆盖题数都是 2）', foldFirst + ' vs ' + mergeFirst);

  // 5.3 防抖不丢对端写入：合并进来的记录经过落盘后仍在（沙箱里 warLogScheduleWrite 是同步替身）
  const stored = JSON.parse(api.getLS()['learnAppWarLog'] || '{}');
  ok(stored[dayK] && stored[dayK].devC,
     '合并进来的对端记录经过（防抖后的）落盘仍在磁盘上');

  // 4.3 跨年：热力图只枚举今年 1/1~12/31，去年那天的日序号不在区间内 → 结构上无格可落
  ok(/const year = new Date\(\)\.getFullYear\(\)/.test(html)
     && /new Date\(year, 0, 1\)/.test(html) && /new Date\(year, 11, 31\)/.test(html),
     '热力图只枚举今年 1/1~12/31（跨年不显示；旧键另由打卡保留期裁掉）');

  // 1.3「仅清除进度」不抹打卡墙：设置面板那条路径里不应出现 WARLOG 清理
  ok(!/resetBtn'\)\.onclick[\s\S]{0,500}WARLOG/.test(html),
     '「仅清除进度」不动 WARLOG（清进度后打卡墙与连续天数仍保留）');

  api.invalidateMemQueue(); Object.keys(W).forEach(k => delete W[k]);
}

console.log('\n[进度合并 · 校对记录与学习记录分开保留]');
{
  const DAY = 86400000, NOW = Date.now();
  const local = { q1: { seen: true, lastPracticed: NOW - 10 * DAY, srNext: NOW - 10 * DAY,
    fsrs: { d: 5, s: 2, last: NOW - 10 * DAY, reps: 1, lapses: 0 },
    practiced: true, lastPracticeAt: NOW - 2 * DAY } };
  const incoming = { q1: { seen: true, lastPracticed: NOW - DAY, srNext: NOW + DAY,
    fsrs: { d: 5, s: 4, last: NOW - DAY, reps: 2, lapses: 0 } } };
  const m1 = api.mergeProgressByRecency(local, incoming);
  ok(m1.q1.lastPracticed === NOW - DAY && m1.q1.fsrs.s === 4,
     '学习状态仍按 lastPracticed 取较新一侧（原合并语义不变）', JSON.stringify(m1.q1));
  ok(m1.q1.practiced === true && m1.q1.lastPracticeAt === NOW - 2 * DAY,
     '较新的学习记录不会盖掉另一侧的校对记录（practiced / lastPracticeAt 取并集与较新时间）', JSON.stringify(m1.q1));
  const m2 = api.mergeProgressByRecency(
    { q2: { seen: true, lastPracticed: NOW - DAY, fsrs: { d: 5, s: 4, last: NOW - DAY, reps: 2, lapses: 0 } } },
    { q2: { lastPracticed: NOW - 20 * DAY, fsrs: { d: 5, s: 1, last: NOW - 20 * DAY, reps: 1, lapses: 0 },
      practiced: true, lastPracticeAt: NOW - 3 * DAY } });
  ok(m2.q2.fsrs.s === 4 && m2.q2.practiced === true && m2.q2.lastPracticeAt === NOW - 3 * DAY,
     '旧设备只审过题也能并入校对记录（不把它更旧的学习状态拖回本机）', JSON.stringify(m2.q2));
}

console.log('\n[可提取性 R · DSR 的第三个量上了界面]');
{
  const DAY = 86400000, NOW = Date.now();
  const pct = r => Math.round(r * 100);
  const mk = s => ({ lastPracticed: NOW - 15 * DAY, fsrs: { d: 5, s, last: NOW - 15 * DAY, reps: 3, lapses: 0 } });
  // 逾期 15 天、稳定度各异的题：期望值来自手算 (1 + 19/81 · elapsed/S) ^ -0.5，不是拿代码自证
  const cases = [[1, 47], [3, 68], [7, 82], [20, 92]];
  cases.forEach(([s, want]) => {
    const r = api.retrievabilityOf(mk(s), NOW);
    ok(r !== null && Math.abs(pct(r) - want) <= 1, `S=${s} 天、逾期 15 天 → R≈${want}%（手算校核）`, r === null ? 'null' : pct(r) + '%');
  });
  ok(cases.every((c, i) => i === 0 || api.retrievabilityOf(mk(c[0]), NOW) > api.retrievabilityOf(mk(cases[i - 1][0]), NOW)),
     '同一逾期时长下 S 越大 R 越高（不会把稳题算得比凉题更差）');
  ok(api.retrievabilityOf(mk(5), NOW) > api.retrievabilityOf({ lastPracticed: NOW - 30 * DAY, fsrs: { d: 5, s: 5, last: NOW - 30 * DAY, reps: 2, lapses: 0 } }, NOW),
     '同一道题拖得越久 R 越低');
  // 只有旧 SM-2 字段的记录靠 fsrsStateOf 换算（S≈interval），不能显示成「无数据」
  const legacy = api.retrievabilityOf({ interval: 1, srNext: NOW - 15 * DAY, srLevel: 2, lastPracticed: NOW - 15 * DAY }, NOW);
  ok(legacy !== null && Math.abs(pct(legacy) - 47) <= 1, '只有旧 SM-2 字段的老记录：按 interval 换算 S=1 → R≈47%', legacy === null ? 'null' : pct(legacy) + '%');
  ok(api.retrievabilityOf({ seen: true, lastPracticed: NOW }, NOW) === null, '只看过没评过分 → null（界面显示占位）');
  // lastPracticed 被八股自评/旧版刷题翻新后不能盖过 fsrs.last，否则 R 被拉到接近 100%
  const staleFsrs = { lastPracticed: NOW, fsrs: { d: 5, s: 1, last: NOW - 15 * DAY, reps: 3, lapses: 0 } };
  const rStale = api.retrievabilityOf(staleFsrs, NOW);
  ok(rStale !== null && Math.abs(pct(rStale) - 47) <= 1,
     'lastPracticed 较新时 R 仍以 fsrs.last 为准（不被自评/刷题时间刷新到 ~100%）', rStale === null ? 'null' : pct(rStale) + '%');
  // 脏数据兜底：有排期字段却没有任何练习时间 —— fsrsStateOf 会把 st.last 兜成 now，
  // 不单独卡住就会报出 R=100%（谎报已会），这正是 specs 里「从未学过的题不谎报」要防的
  ok(api.retrievabilityOf({ interval: 8, srNext: 1, srLevel: 2 }, NOW) === null, '缺练习时间的脏数据 → null，绝不谎报 100%');
  ok(api.retrievabilityOf(null, NOW) === null && api.retrievabilityOf(undefined, NOW) === null, '无进度记录 → null（不抛异常）');
  ok(api.R_GOOD_TH === 0.9 && api.R_WARN_TH === 0.7, '分档阈值可被逐条抽取（各自单独成行声明才抽得出）', api.R_GOOD_TH + '/' + api.R_WARN_TH);
}

console.log('\n[FSRS 调度数学 · 独立沙箱]');
{
  // 主沙箱里 fsrsStep 是替身，调度数学本身没有任何断言覆盖 —— 这里用独立沙箱把它真正跑起来
  const fsrsConsts = ['FSRS_W','FSRS_DECAY','FSRS_MIN_STABILITY','FSRS_AGAIN_INTERVAL','FSRS_RETENTION','FSRS_MAX_INTERVAL','Rate','SM2_INIT_EF'].map(n => {
    const c = extractConst(n);
    if (!c) throw new Error('提取常量失败：' + n);
    return c;
  }).join('\n');
  const fsrsFuncs = ['fsrsClamp','fsrsInitStability','fsrsInitDifficulty','fsrsIntervalDays','fsrsRetrievability',
    'fsrsNextDifficulty','fsrsRecallStability','fsrsForgetStability','fsrsShortTermStability','fsrsStateOf','fsrsStep'].map(n => {
    const f = extractFunction(n);
    if (!f) throw new Error('提取函数失败（可能已改名）：' + n);
    return f;
  }).join('\n');
  const fsrsHarness = `${fsrsConsts}\n${fsrsFuncs}\n({ fsrsStep, fsrsIntervalDays, fsrsStateOf, FSRS_RETENTION, FSRS_MAX_INTERVAL });`;
  const fsrs = vm.runInContext(fsrsHarness, vm.createContext({}), { filename: 'fsrs-extracted.js' });
  const NOW = Date.now();
  const iv = g => fsrs.fsrsStep(null, g, NOW).interval;
  ok(iv(1) === 0.5, '首次「忘了」→ 半天后再来', iv(1));
  ok(iv(2) >= 1 && iv(3) >= 2, '首次「困难 / 记得」→ 至少 1 / 2 天', iv(2) + ' / ' + iv(3));
  ok(iv(4) > iv(3) && iv(3) > iv(2), '首次评分：间隔随评分单调递增', iv(2) + ' < ' + iv(3) + ' < ' + iv(4));
  ok(iv(4) <= 7, '间隔不超过上限（7 天）', iv(4));
  ok([0.5, 1, 5, 30, 365].every(s => { const d = fsrs.fsrsIntervalDays(s); return Number.isInteger(d) && d >= 1 && d <= 7; }),
     '间隔恒为 [1, 上限] 内的整数（不出现 0 天或 NaN）');
  // 两处刻意偏离 fsrs 库默认值的产品参数（0.9 / 36500）：它们直接决定用户看到的间隔数字，
  // 所以锁死在断言里 —— 调参必须是有意识的，而不是顺手改掉
  ok(fsrs.FSRS_RETENTION === 0.92 && fsrs.FSRS_MAX_INTERVAL === 7,
     '保留率 0.92 / 上限 7 天固定写死（库里默认 0.9 / 36500）', fsrs.FSRS_RETENTION + ' / ' + fsrs.FSRS_MAX_INTERVAL);
  ok(iv(4) === 7 && iv(3) === 2, '首次「记得」= 2 天；「简单」= 12 天被 7 天上限截断（w[2]/w[3] 按 0.92 保留率折算后取整）', iv(3) + ' / ' + iv(4));
  ok(fsrs.fsrsIntervalDays(21) === 7 && fsrs.fsrsIntervalDays(30) === 7, '长间隔被 7 天上限截断（S=21 本该 16 天）', fsrs.fsrsIntervalDays(21));
  const forget = fsrs.fsrsStep({ interval:5, ef:2.5, srLevel:3, srNext:NOW, lastPracticed:NOW - 5*86400000 }, 1, NOW);
  ok(forget.interval === 0.5 && forget.card.lapses === 1, '已排程题「忘了」→ 回到半天档且遗忘数 +1', JSON.stringify(forget.card));
  const recall = fsrs.fsrsStep({ interval:3, ef:2.5, srLevel:2, srNext:NOW, lastPracticed:NOW - 86400000 }, 3, NOW);
  ok(recall.interval > 3, '隔 1 天「记得」→ 间隔比上次更长（稳定性增长）', recall.interval);
  const sameDay = fsrs.fsrsStep({ interval:2, ef:2.5, srLevel:1, srNext:NOW, lastPracticed:NOW - 2*3600*1000 }, 3, NOW);
  ok(sameDay.interval >= 1, '同日再练走短期记忆公式，间隔仍 ≥ 1 天', sameDay.interval);
  // 老记录（只有 SM-2 字段）→ DSR 换算：老数据的排期与进度页的稳定性/难度都靠它
  const legacy = fsrs.fsrsStateOf({ interval:8, ef:2.5, srLevel:2, srNext:NOW, lastPracticed:NOW }, NOW);
  ok(legacy.s === 8 && Math.abs(legacy.d - 5) < 1e-9, '老 SM-2 记录换算：S 取 interval(8)、EF 2.5 ⇒ D 5', JSON.stringify(legacy));
  ok(fsrs.fsrsStateOf({ seen:true }, NOW) === null, '只看过未评分的题没有 DSR 状态（不计入平均稳定性）');
}

console.log('\n[趁热打铁 · 记忆模式进料（零副作用）]');
{
  const H = api.getHot;
  api.applySm2Grade('h1', 1, null);            // 忘了 → 进热榜
  ok(H().some(x => x.qid === 'h1'), '非简单评分 → 进热榜');
  api.applySm2Grade('h1', 2, null);            // 再次非简单 → 不重复
  ok(H().filter(x => x.qid === 'h1').length === 1, '重复非简单 → 不重复入队');
  api.applySm2Grade('hE', 4, null);            // 倒背如流（最高档）→ 不进热榜
  ok(!H().some(x => x.qid === 'hE'), '「倒背如流」(4) 不入热榜');
  api.applySm2Grade('hM', 3, null);            // 差不多 → 仍属"没答到最高档"，要趁热
  ok(H().some(x => x.qid === 'hM'), '「差不多」(3) 属于没答到最高档 → 进热榜');
}

console.log('\n[展示等级 · 由 FSRS 稳定性 S 派生（不再数"连续答对几次"）]');
{
  const lv = api.levelOf;
  ok(lv(null) === 0 && lv({}) === 0, '无进度 / 空进度 → Lv0', String(lv(null)) + ' / ' + String(lv({})));
  ok(lv({ fsrs: { s: 2 } }) === 1, 'S=2 天 → Lv1（不到 3 天）', lv({ fsrs: { s: 2 } }));
  ok(lv({ fsrs: { s: 3 } }) === 2 && lv({ fsrs: { s: 7 } }) === 3, 'S=3 / 7 天 → Lv2 / Lv3（含边界）');
  ok(lv({ fsrs: { s: 21 } }) === 4 && lv({ fsrs: { s: 60 } }) === 5, 'S=21 / 60 天 → Lv4 / Lv5（含边界）');
  ok(lv({ fsrs: { s: 5000 } }) === 5, '再稳也封顶在 Lv5', lv({ fsrs: { s: 5000 } }));
  ok(lv({ mastered: true }) === 'M' && lv({ mastered: true, fsrs: { s: 1 } }) === 'M',
     '掌握标记优先于 S（手动/八股标记的题没有 fsrs 状态也算 M）');
  ok(api.lvRank('M') > api.lvRank(5) && api.lvRank(0) < api.lvRank(1),
     '排序权重：M 排在 Lv5 之上（战报升降比较必须用它，直接拿 M 与数字比大小恒为 false）');
  ok(lv({ interval: 8, ef: 2.5, srLevel: 2, srNext: 1, lastPracticed: 0 }) === 3,
     '只有 SM-2 字段的老记录：靠 fsrsStateOf 换算出的 S(=interval 8 天) 分档，不会集体掉到 Lv0',
     lv({ interval: 8, ef: 2.5, srLevel: 2, srNext: 1, lastPracticed: 0 }));
  ok(lv({ seen: true }) === 0, '只看过、没评过分的题没有 S，仍是 Lv0', lv({ seen: true }));
  // 旧口径脱节的两个实证：同一道题，计数器说 Lv5，稳定性说 Lv3；很稳的题忘一次计数器归零、稳定性仍有 7 天
  ok(api.levelOf({ srLevel: 5, fsrs: { s: 12.5 } }) === 3,
     '同一天连点堆出的 srLevel=5（S 仅 12.5 天）→ 展示等级修正为 Lv3', api.levelOf({ srLevel: 5, fsrs: { s: 12.5 } }));
  ok(api.levelOf({ srLevel: 0, fsrs: { s: 7 } }) === 3,
     '刚「忘了」的稳题（计数器归零、S 仍有 7 天）→ Lv3，不再被打成 Lv0', api.levelOf({ srLevel: 0, fsrs: { s: 7 } }));
  // 排期上限 14 天把间隔压平（S≥18 天一律"14 天后"），所以分档只能看 S：这是等级条存在的意义
  const a = { interval: 14, fsrs: { s: 22 } }, b = { interval: 14, fsrs: { s: 900 } };
  ok(a.interval === b.interval && api.levelOf(a) !== api.levelOf(b),
     '排期同为 14 天的两道题，等级仍能区分 S=22 与 S=900（用 interval 分档就会挤成一坨）');
}

console.log('\n[等级条 · HTML 生成（段宽 / 悬停提示 / 读屏描述）]');
{
  const bar = api.buildLvBarHtml({ 0: 88, 1: 6, 2: 3, 3: 2, 4: 1, 5: 0, M: 0 });
  ok(/class="lv0" data-lv="0" data-n="88"/.test(bar.stacked), '段上带 data-lv / data-n（animateLvBar 补帧要读）', bar.stacked);
  ok(/flex:88 1 0/.test(bar.stacked) && !/class="lv5"/.test(bar.stacked) && !/class="lvM"/.test(bar.stacked),
     '段宽按题数分配；0 题的等级不渲染空段');
  ok(bar.stacked.indexOf('title="Lv0 · 88 题（88.0%）"') !== -1, '悬停提示 = 等级名 + 题数 + 占比', bar.stacked);
  ok(bar.legend.indexOf('掌握 0') !== -1, '图例列出全部 7 档（含 0 题的档位，便于对照）');
  const withM = api.buildLvBarHtml({ 0: 1, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, M: 1 });
  ok(withM.stacked.indexOf('title="掌握 · 1 题（50.0%）"') !== -1, 'M 档悬停提示写「掌握」，不再拼出"LvM"', withM.stacked);
  ok(bar.label === '全库 100 题等级分布：Lv0 88 题，Lv1 6 题，Lv2 3 题，Lv3 2 题，Lv4 1 题，Lv5 0 题，掌握 0 题',
     '读屏描述按 Lv0 → 掌握的顺序念出各档题数', bar.label);
  const empty = api.buildLvBarHtml({ 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, M: 0 });
  ok(empty.stacked === '' && empty.label.indexOf('%') === -1, '空题库：不渲染段、也不出现除零的百分比', empty.label);
}

console.log('\n[等级分布 · 评分走单题增量（不再为一道题把全库重数一遍）]');
{
  const D = api.getDocs, P = api.getProgress;
  D().length = 0;   // 本段自造题库，避免受前面测试的残留影响
  D().push({ id: 'lv', title: '等级分布', questions: [{ id: 'lvq1' }, { id: 'lvq2' }, { id: 'lvq3' }] });
  const sum = o => ['M',0,1,2,3,4,5].reduce((n,k)=>n+(o[k]||0), 0);
  const c0 = api.computeLvCounts();
  ok(c0[0] === 3 && sum(c0) === 3, '三道新题 → Lv0 三道', JSON.stringify(c0));
  // 造一道"很稳"的题（S=40 天 → Lv4）后重建缓存（模拟另一条路径改完等级并正确失效）
  P().lvq1 = { seen: true, srNext: Date.now() + 1000, lastPracticed: Date.now(),
               fsrs: { d: 5, s: 40, last: Date.now(), reps: 3, lapses: 0 } };
  api.invalidateMemQueue();
  api.computeLvCounts();
  api.applySm2Grade('lvq2', 3, null);   // 沙箱的 fsrsStep 替身固定返回 S=1 → 派生等级 Lv1
  const cache = api.getLvCache();
  ok(cache !== null, '评分后等级分布缓存没被整体作废（saveProgress(true) 透传生效）', String(cache));
  ok(cache && cache[1] === 1 && cache[0] === 1 && cache[4] === 1,
     '增量按单题增减：新评分的进 Lv1、Lv0 减一、那道稳稳的 Lv4 没被误动', JSON.stringify(cache));
  ok(sum(cache) === 3, '分布总数始终等于题目总数（没算漏也没算重）', sum(cache));
  // 最重要的一条守卫：再怎么评，增量结果必须与"清缓存后全量重算"逐档一致（防止误差累积）
  api.applySm2Grade('lvq3', 1, null);   // 忘了：新题 → Lv1（沙箱替身的 S 恒为 1）
  api.applySm2Grade('lvq2', 4, null);   // 简单：已有 fsrs 状态 → 点亮掌握，等级变 'M'
  const fast = Object.assign({}, api.getLvCache());
  api.invalidateMemQueue();
  const slow = api.computeLvCounts();
  const KEYS = ['M',0,1,2,3,4,5];
  const dump = o => KEYS.map(k=>k+':'+(o[k]||0)).join(' ');
  ok(KEYS.every(k=>(fast[k]||0) === (slow[k]||0)),
     '连评两道后，增量缓存与全量重算逐档一致', dump(fast) + '  vs  ' + dump(slow));
  // 非评分路径必须照旧整体作废，否则手动改掌握标记之类的改动会让缓存悄悄过期
  api.invalidateMemQueue();
  ok(api.getLvCache() === null, '其他入口（不传 keepLv）照旧整体作废缓存');
  ok(api.bumpLvCounts(0, 3) === false, '缓存未建立时增量安全跳过（下次全量算出来的就是对的）');
}

console.log('\n[进度页 · 数据行带 FSRS 的 DSR 状态（不是 SM-2 的 EF）]');
{
  const P = api.getProgress, D = api.getDocs;
  const now = Date.now();
  D().push({ id: 'an1', title: '进度页示例', questions: [{ id: 'an1q1' }, { id: 'an1q2' }, { id: 'an1q3' }] });
  P().an1q1 = { seen: true, srNext: now + 5 * 86400000, interval: 5, srLevel: 3, lastPracticed: now, fsrs: { d: 5.5, s: 12.3, last: now, reps: 3, lapses: 0 } };
  P().an1q2 = { seen: true, srNext: now + 3 * 86400000, interval: 8, ef: 2.5, srLevel: 2, lastPracticed: now - 3 * 86400000 };   // 只有 SM-2 字段的老记录
  P().an1q3 = { seen: true };                                                                                                    // 只看过、没评过分
  const { rows } = api.buildAnalyticsData();
  const f = id => rows.find(r => r.qid === id);
  const r1 = f('an1q1'), r2 = f('an1q2'), r3 = f('an1q3');
  ok(r1 && r1.s === 12.3 && r1.d === 5.5, '已评分的题：稳定性/难度直接取 fsrs 状态', r1 && (r1.s + ' / ' + r1.d));
  ok(r2 && r2.s === 8 && Math.abs(r2.d - 5) < 1e-9, '只有 SM-2 字段的老记录：换算成 S=interval(8)、D=5', r2 && (r2.s + ' / ' + r2.d));
  ok(r3 && r3.s === 0 && r3.d === 0, '只看过没评分的题：没有 DSR 状态（s=0，不计入平均稳定性）', r3 && (r3.s + ' / ' + r3.d));
  ok(rows.every(r => !('ef' in r)), '数据行不再携带 EF 字段（进度页展示的是稳定性/难度）');
  // —— R（DSR 的第三个量）同样要进报表，且无状态的行不能当 0 ——
  ok(rows.every(r => 'r' in r), '数据行携带可提取性 r（DSR 三件套在报表里齐了）');
  ok(r1 && r1.r > 0.99, '刚练过的题 R≈100%（此刻当然记得，与"无数据"是两回事）', r1 && String(r1.r));
  ok(r2 && r2.r > 0.95 && r2.r < 0.965, '只有 SM-2 字段的老记录：换算 S=8、隔 3 天 → R≈96%', r2 && String(r2.r));
  ok(r3 && r3.r === null, '只看过没评分的题 r=null（CSV 留空，不写 0）', r3 && String(r3.r));
  const csvHead = (html.match(/const header = \['qid'[^\]]*\]/) || [''])[0];
  ok(/'待复习','可提取性\(%\)'\]/.test(csvHead),
     'CSV 把可提取性追加在末列（旧列序不变，外部脚本按列位读不受影响）', csvHead);
}

console.log('\n[进度页 · 未来到期预测（窗口 = 排期上限，窗口外不丢题）]');
{
  const dayMs = 86400000;
  const t0 = new Date(); t0.setHours(0, 0, 0, 0);
  const at = d => ({ next: t0.getTime() + d * dayMs });
  const cols = s => (s.match(/<i class=/g) || []).length;
  const out = api.buildForecastHtml([at(3), at(20), at(-2)], 14);
  ok(cols(out) === 14, '画 14 列（= 排期上限，曾经写死 30 列、右半截永远是空柱）', cols(out));
  ok(/未来 14 天共 <b>2<\/b> 题待复习/.test(out), '窗口内（3 天后 + 逾期）计入总数：2 题');
  ok(/另有 1 题排在 14 天以后/.test(out), '窗口外的题不再被静默丢弃，脚注单独报出');
  const none = api.buildForecastHtml([at(20)], 14);
  ok(/14 天内无排期/.test(none) && !/未来无排期/.test(none), '窗口内无到期时只说"14 天内无排期"（窗口外可能还有）');
}

console.log('\n[到期预测 · 三类分开 / 欠账分段 / 峰值不算欠账]');
{
  const DAY = 86400000;
  const t0 = new Date(); t0.setHours(0,0,0,0);
  const todayNo = api.dayIndexOf ? api.dayIndexOf(t0.getTime()) : Math.round(t0.getTime() / DAY);
  const at = d => ({ next: t0.getTime() + d * DAY });                 // d<0 = 欠了 |d| 天
  const cols = s => (s.match(/<i class=/g) || []).length;

  // 1) 从未排期不再冒充逾期
  const u = api.buildForecastHtml([{ next: 0 }, { next: 0 }, at(-3)], 7);
  ok(/另有 2 题从未排期/.test(u), '从未排期的题单列一句，不再计入逾期', u.slice(0, 400));
  ok(/含逾期 1 题/.test(u), '真正的逾期仍按逾期报', u.slice(0, 400));
  ok(/未来 7 天共 <b>1<\/b> 题/.test(u), '未排期不进"未来 N 天共 X 题"的总数（它们没有到期日这个属性）', u.slice(0, 400));

  // 2) 欠账分三段，边界随窗口上限走（1 / 2 倍）
  const s3 = api.buildForecastHtml([at(-3), at(-9), at(-20)], 7);
  ok(/含逾期 3 题（1~7 天 1 · 8~14 天 1 · 超过 14 天 1）/.test(s3),
     '三段欠账各报数（边界 = 上限的 1 倍与 2 倍，不写死天数）', s3.slice(0, 400));
  const s14 = api.buildForecastHtml([at(-9), at(-20)], 14);
  ok(/含逾期 2 题（1~14 天 1 · 15~28 天 1 · 超过 28 天 0）/.test(s14),
     '上限改成 14 时分段边界跟着变（界由 days 推导，图上不残留旧的固定天数）', s14.slice(0, 400));
  // 3) 第 0 列内部分段：多段才画渐变，单段不假装有构成；列数不变
  ok(/linear-gradient/.test(s3) && cols(s3) === 7, '多段欠账 → 第 0 列用硬色标分段，且仍是一列一个节点');
  const one = api.buildForecastHtml([at(-20), at(-21), at(-22)], 7);
  ok(!/linear-gradient/.test(one), '欠账全落同一深段时不画假分段（只有一段就套一个渐变等于骗人）');
  const tiny = api.buildForecastHtml([at(-1), ...Array.from({ length: 40 }, () => at(-20))], 7);
  ok(!/linear-gradient/.test(tiny) || /超过 14 天 40/.test(tiny),
     '占比 <8% 的段不画，但数字仍在脚注里（宁可少画也不给假精确）', tiny.slice(0, 400));

  // 4) 峰值只算未来排期，欠账另起一句
  const pk = api.buildForecastHtml([at(-2), at(-2), at(-2), at(5), at(5)], 7);
  ok(/峰值 \d+月\d+日 · 2 题/.test(pk) && !/峰值 [^<]*今天/.test(pk),
     '未来那天才是峰值，不报成"今天 3 题"这种当日任务', pk.slice(0, 400));
  ok(/含逾期 3 题/.test(pk), '欠账在脚注里单独说一句');
  const noFuture = api.buildForecastHtml([at(-2), at(-3)], 7);
  ok(/今天之后 7 天内无新排期 · 欠账 2 题/.test(noFuture) && !/📅 峰值 今天/.test(noFuture),
     '只有欠账、未来无排期 → 走专门的第三支文案（不谎报峰值，也不说"无题可刷"）', noFuture.slice(0, 400));

  // 5) 长期欠账不用告警色
  ok(/color:var\(--muted\);font-weight:700">含逾期/.test(api.buildForecastHtml([at(-20)], 7)),
     '欠得超过上限时脚注走中性色，不再固定用 --bad');
  ok(/color:var\(--bad\);font-weight:700">含逾期/.test(api.buildForecastHtml([at(-2)], 7)),
     '刚逾期仍在告警色里（只降级长期欠账，不是把颜色全部抹平）');

  // 6) 活的兜底：掌握题无任何时间戳 → 不能报成欠几万天（表格与图共用 overdueOf）
  const dirty = api.buildForecastHtml([{ next: 345600000, mastered: true, lastPracticed: 0 }], 7);
  ok(!/欠 [3-9]\d{3,} 天|欠\d{5,}天/.test(dirty) && cols(dirty) === 7,
     '掌握但无时间戳的脏数据不会被算成欠几万天（兜底对三处同时生效）', dirty.slice(0, 400));
  ok(/未来 7 天共 <b>1<\/b> 题/.test(dirty), '那道题仍计入总数（归今天），没被静默丢');
}

console.log('\n[昨日战报 · 按自然日归档]');
{
  const W = api.getWarLog;
  const DAY = 86400000, now = Date.now();
  const tLate = new Date(now - DAY); tLate.setHours(23, 59, 0, 0);
  const tEarly = new Date(now); tEarly.setHours(0, 1, 0, 0);
  const kLate = api.dayKeyOf(tLate.getTime()), kNone = api.dayKeyOf(now - 2 * DAY);
  ok(api.dayKeyOf(new Date(2026, 0, 5, 23, 59, 0)) === '2026-01-05', '日键 = 本地自然日', api.dayKeyOf(new Date(2026, 0, 5, 23, 59, 0)));
  ok(api.dayKeyOf(new Date(2026, 0, 6, 0, 1, 0)) === '2026-01-06', '跨过午夜就翻篇', api.dayKeyOf(new Date(2026, 0, 6, 0, 1, 0)));
  ok(kLate !== api.dayKeyOf(tEarly) && kLate === api.dayKeyOf(tLate),
     '23:59 与次日 00:01 必落两个日键（拿近期日期同样成立）', kLate + ' vs ' + api.dayKeyOf(tEarly));
  // 上面的 dayKeyOf 校核用固定时间量（纯格式化，与保留期无关），
  // 而归档本身用"昨天 23:59 / 今天 00:01"：打卡保留期会把 45 天前的桶折叠掉，
  // 拿几个月前的日期写归档会误入那个路径，测的就不是"同日不串味"了
  api.warLogAdd(tLate.getTime(), 'w1', 1, {}, 0, false);                        // 忘了
  api.warLogAdd(tLate.getTime(), 'w2', 4, {}, 1, true);                         // 简单 → 新增掌握
  api.warLogAdd(tLate.getTime(), 'w2', 4, {}, 1, true);                         // 同一题再评
  api.warLogAdd(tLate.getTime(), 'w3', 3, { mastered:true, srLevel:3 }, 2, false);  // 已掌握被打回 + 掉级
  const d = api.warDayAgg(kLate);
  ok(d && d.c[0] === 1 && d.c[2] === 1 && d.c[3] === 2, '四档次数分别归档', JSON.stringify(d && d.c));
  ok(d && d.q.length === 3, '覆盖题数去重（同题重复评分只算一道）', d && d.q.length);
  ok(d && d.mUp === 2 && d.mDown === 1, '掌握「新增 / 打回」分别计数', JSON.stringify(d && { mUp: d.mUp, mDown: d.mDown }));
  ok(d && d.up === 2 && d.down === 1, '等级「升 / 降」分别计数', JSON.stringify(d && { up: d.up, down: d.down }));
  ok(d && d.total === 4, '总次数 = 四档之和', d && String(d.total));
  const day = W()[kLate];
  ok(day && !day.c && Object.keys(day).length === 1, '当天按「设备」分层存放（合并的最小单位就是这一层）', JSON.stringify(day && Object.keys(day)));
  ok(!W()[kNone], '别的一天不被串味');
}

console.log('\n[昨日战报 · 跨设备合并（同日相加 · 同设备取新 · 幂等）]');
{
  const W = api.getWarLog, A = api.warDayAgg;
  const dev = api.warDevId();
  ok(typeof dev === 'string' && dev.length >= 8, '本机设备号在第一次用到时生成', String(dev));
  ok(api.warDevId() === dev, '同一台设备反复取号是同一个（否则每次合并都会多出一层）', api.warDevId());
  const t = new Date(2026, 1, 1, 10, 0, 0).getTime();
  api.warLogAdd(t, 'm1', 3, {}, 1, false);                       // 本机：记得 1 次
  const remote = { '2026-02-01': { devB: { c:[0,0,1,0], q:['r1'], nw:1, mUp:0, mDown:0, up:0, down:0, at: t + 1000 } } };
  const n1 = api.warLogMerge(remote);
  let agg = A('2026-02-01');
  ok(n1 === 1, '云端另一台设备的记录被并进来', String(n1));
  ok(agg.total === 2 && agg.uniq === 2, '跨设备：次数相加、覆盖题号取并集', JSON.stringify({ t: agg.total, u: agg.uniq }));
  ok(api.warLogMerge(remote) === 0, '重复合并同一份云端数据是幂等的（次数不会越并越多）', String(api.warLogMerge(remote)));
  ok(A('2026-02-01').total === 2, '幂等合并后总数保持不变', String(A('2026-02-01').total));
  // 同一台设备对同一天只有一份记录：较新的那份覆盖旧的（撤销后计数变少也要能传过去）
  api.warLogMerge({ '2026-02-01': { devB: { c:[0,0,0,0], q:['r1'], nw:1, mUp:0, mDown:0, up:0, down:0, at: t + 2000 } } });
  agg = A('2026-02-01');
  ok(agg.total === 1 && agg.uniq === 2, '同一设备取较新的那份，设备之间仍是相加', JSON.stringify({ t: agg.total, u: agg.uniq }));
  ok(W()['2026-02-01'].devB && W()['2026-02-01'].devB.at === t + 2000, '同设备取较新：旧的那份是被替换，不是叠加',
     String(W()['2026-02-01'].devB && W()['2026-02-01'].devB.at));
  // 没有设备分层的旧桶（旧版本推送过的样子）：挂到固定名下，聚合口径不变
  api.warLogMerge({ '2026-02-01': { c:[1,0,0,0], q:['leg'], nw:1, mUp:0, mDown:0, up:0, down:0 } });
  ok(A('2026-02-01').total === 2, '云端遗留的旧扁平桶也能被算进来', String(A('2026-02-01').total));
  ok(api.warLogMerge({ '2026-02-01': { c:[1,0,0,0], q:['leg'], nw:1, mUp:0, mDown:0, up:0, down:0 } }) === 0,
     '旧扁平桶同样幂等（再并一次不会翻倍）', String(A('2026-02-01').total));
  // 本机自己那层不能被云端更旧的数据盖掉（否则本机刚答的题会被一份旧快照抹掉）
  api.warLogMerge({ '2026-02-01': { [dev]: { c:[9,9,9,9], q:[], nw:0, mUp:0, mDown:0, up:0, down:0, at: 1 } } });
  ok(A('2026-02-01').total === 2, '云端更旧的"本机那份"不会覆盖本机的读数', String(A('2026-02-01').total));
  ok(W()['2026-02-01'][dev].at === t, '本机那层的时间戳没被旧数据改掉', String(W()['2026-02-01'][dev].at));
}

console.log('\n[战报 · 按日期键构建 + 热力图入口的取舍]');
{
  const W = api.getWarLog;
  Object.keys(W()).forEach(k => delete W()[k]);
  const now = new Date();
  // 昨天用日历减法（夏令时那两天减 86400000 会落到前天）
  const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yk = api.dayKeyOf(y.getTime());
  const yNo = api.dayIndexOf(y.getTime());
  api.warLogAdd(y.getTime() + 3600000, 'v1', 3, {}, 1, false);
  api.warLogAdd(y.getTime() + 7200000, 'v2', 4, {}, 1, true);
  const r = api.buildWarReport(yk);
  ok(r && r.total === 2 && r.uniq === 2, '按日期键汇总某一天（不再写死「昨天」）',
     JSON.stringify(r && { total: r.total, uniq: r.uniq }));
  ok(api.warPrevKey(yk) === api.dayKeyOf(new Date(y.getFullYear(), y.getMonth(), y.getDate() - 1)),
     '做对比的「前一天」同样是日历减法（跨月/跨年/夏令时都不掉链子）', api.warPrevKey(yk));
  ok(api.buildWarReport('2000-01-01') === null, '没有记录的日子不产出战报（入口据此不出现）');
  ok(api.warEntryKey(yNo) === yk, '热力图上「昨天」那格给战报入口', String(api.warEntryKey(yNo)));
  ok(api.warEntryKey(yNo - 3) === null, '3 天前没记录 → 不给入口（不摆一个点开是空的日子）');
  api.warLogAdd(Date.now(), 'v3', 3, {}, 1, false);   // 今天也刷了一题
  ok(api.buildWarReport(api.dayKeyOf(Date.now())) !== null, '今天其实已经有记录了');
  ok(api.warEntryKey(api.dayIndexOf(Date.now())) === null, '但今天那格不给入口（"全天"与四档占比都不成立）');
}

console.log('\n[normalizeDocs · 题目 id 兜底与去重]');
{
  const nd = api.normalizeDocs;
  const docs = nd([{ id:'d1', title:'文档', questions:[{ title:'A' }, { title:'B' }, { id:'x', title:'C' }, { id:'x', title:'D' }] }]);
  const ids = docs[0].questions.map(q => q.id);
  ok(ids[0] === 'd1#1' && ids[1] === 'd1#2', '缺 id 的题按「文档id#序号」补齐', ids.join(','));
  ok(new Set(ids).size === ids.length, '同一次归一化内 id 全局唯一（重的自动加后缀）', ids.join(','));
  ok(docs[0].questions[3].title === 'D', '补 id 不改动其它字段');
  const two = nd([{ id:'d1', title:'A', questions:[{ title:'x' }] }, { id:'d2', title:'B', questions:[{ title:'y' }] }]);
  ok(two[1].questions[0].id === 'd2#1', '兜底 id 带文档前缀，跨文档不会撞在一起', two[1].questions[0].id);
  ok(nd(null).length === 0 && nd([null, 1, 'x']).length === 0, '非对象文档被丢弃（不产生幽灵文档）');
  ok(nd([{ id:'d3', title:'C' }])[0].questions.length === 0, '缺 questions 的文档补成空数组');
  const dupDocs = nd([{ id:'dup', title:'A', questions:[{ title:'x' }] }, { id:'dup', title:'B', questions:[{ title:'y' }] }]);
  ok(dupDocs.length === 2 && dupDocs[0].id !== dupDocs[1].id,
     '同 id 文档被改名而不是互相覆盖（DINDEX / ORDER 不再静默丢文档）', dupDocs.map(d => d.id).join(','));
  const noIdDoc = nd([{ title:'无 id', questions:[{ title:'x' }] }])[0];
  ok(noIdDoc.id === 'doc' && noIdDoc.questions[0].id === 'doc#1',
     '缺 id 的文档补 doc 前缀，题 id 生成与之一致', noIdDoc.id + ' / ' + noIdDoc.questions[0].id);
}

console.log('\n[逾期口径 · 记忆队列与进度页必须一致]');
{
  const P = api.getProgress, D = api.getDocs;
  Object.keys(P()).forEach(k => delete P()[k]);
  D().length = 0;
  const DAY = 86400000, now = Date.now();
  const d0 = new Date(now); d0.setHours(0,0,0,0);
  // 昨天 23:00 到期：老实现里进度页用 Math.round((now-next)/day) 会算成 0 天（记忆页却是 1 天）
  const lateYesterday = d0.getTime() - 3600*1000;
  D().push({ id:'oa', title:'口径', questions:[{ id:'oa1', title:'t', answer:'a' }] });
  P().oa1 = { srNext: lateYesterday, srLevel: 2, lastPracticed: now - 2*DAY, seen: true };
  const q = api.buildMemoryQueue().find(x => x.q.id === 'oa1');
  const row = api.buildAnalyticsData().rows.find(r => r.qid === 'oa1');
  ok(!!q && q.overdue === 1, '记忆队列：昨天 23:00 到期 → 欠 1 天', q && String(q.overdue));
  ok(!!row && row.overdue === 1, '进度页：同一道题也是 1 天（两页口径已统一）', row && String(row.overdue));
}

console.log('\n[到期预测 · 今天稍晚到期的题归第 0 列]');
{
  const t0 = new Date(); t0.setHours(0,0,0,0);
  // 今天 18:00 到期（若当前已过 18:00 则退化为"已到期"，同样应落在第 0 列）
  const tonight = t0.getTime() + 18*3600*1000;
  const out = api.buildForecastHtml([{ next: tonight }], 14);
  const cells = out.match(/<i class="([^"]*)"/g) || [];
  ok(/未来 14 天共 <b>1<\/b> 题待复习/.test(out), '今天晚些到期的题计入总数', out.slice(0, 160));
  ok(cells.length === 14 && cells[0].indexOf('today') !== -1,
     '落在第 0 列（"今天"），不再被 Math.round 四舍五入进"明天"', cells[0]);
  ok(!/另有/.test(out), '不产生"排在 14 天以后"的误报');
}

console.log('\n[存储与归一化的健壮性 · 独立沙箱]');
{
  // 独立沙箱：这里要"真的暴露" safeLocalGet / safeLocalSet 与真实会抛异常的 localStorage。
  // 主沙箱把这两者替身成了内存对象 —— 存储被禁用（隐私模式 / 受限 WebView）时的分支在那里永远测不到，
  // 而解析期执行的代码一旦抛出未捕获异常，整页就不可用，正是必须守住的那条线。
  const boxes = ['safeLocalGet', 'safeLocalSet', 'sanitizeProgressMap', 'searchIndex'].map(n => {
    const f = extractFunction(n);
    if (!f) throw new Error('提取函数失败（可能已改名）：' + n);
    return f;
  });
  const h2 = `
    let _searchIndex = null;
    let DOCS = [];
    let __lsThrows = false;
    const console = { warn(){}, error(){}, log(){} };
    const localStorage = {
      getItem(){ if(__lsThrows) throw new Error('SecurityError'); return null; },
      setItem(){ if(__lsThrows) throw new Error('QuotaExceededError'); },
      removeItem(){ if(__lsThrows) throw new Error('SecurityError'); }
    };
    ${boxes.join('\n')}
    ({ safeLocalGet, safeLocalSet, sanitizeProgressMap, searchIndex,
       setThrows: v => { __lsThrows = v; }, setDocs: d => { DOCS = d; }, resetIdx: () => { _searchIndex = null; } });
  `;
  const api2 = vm.runInContext(h2, vm.createContext({}), { filename: 'extracted-storage.js' });

  api2.setThrows(true);
  let threw = false, got = 'sentinel', wok = null;
  try { got = api2.safeLocalGet('k', 'fallback'); wok = api2.safeLocalSet('k', 'v'); } catch (_) { threw = true; }
  ok(!threw, 'localStorage 抛异常时不向外抛（受限环境页面仍可用）');
  ok(got === 'fallback' && wok === false, '读返回兜底值、写返回 false（调用方可据此提示）', got + ' / ' + wok);

  const sp = api2.sanitizeProgressMap;
  const cleaned = sp({ good: { seen: true }, nul: null, num: 42, arr: [1, 2], str: 'x', ok: {} });
  ok(Object.keys(cleaned).join(',') === 'good,ok', '非对象条目被丢掉（不再产生"有记录但不参与统计"的幽灵条目）', Object.keys(cleaned).join(','));
  ok(Object.keys(sp(null)).length === 0 && Object.keys(sp('x')).length === 0, '整体畸形时返回空表而不是抛错');

  api2.setDocs([{ id: 'd1', title: 'HashMap', questions: [{ id: 'q1', title: 'HashMap 扩容', answer: 'LOAD_FACTOR 0.75', tags: ['Java'] }] }]);
  const idx1 = api2.searchIndex();
  const idx2 = api2.searchIndex();
  ok(idx1 === idx2, '同一份题库只构建一次（搜索输入路径不再每次全量 toLowerCase）');
  ok(idx1.length === 1 && idx1[0].t === 'hashmap 扩容' && idx1[0].a === 'load_factor 0.75' && idx1[0].tags[0] === 'java',
     'title / answer / tags 均按小写入索引', JSON.stringify(idx1[0] && { t: idx1[0].t, a: idx1[0].a }));
  api2.resetIdx();
  api2.setDocs([{ id: 'd2', title: 'Redis', questions: [{ id: 'q2', title: '持久化', answer: 'RDB AOF' }] }]);
  ok(api2.searchIndex()[0].t === '持久化', '题库替换后重建索引（buildIndex 会作废缓存）');
}

console.log('\n[战报 · "首刷"只认从未评分过的题]');
{
  const W = api.getWarLog;
  Object.keys(W()).forEach(k => delete W()[k]);
  const t = new Date(2026, 2, 3, 10, 0, 0).getTime();
  // 只在刷题模式里翻看过（有 lastPracticed 与 srNext，但没有 fsrs 状态）→ 仍算今天首次作答
  const browsed = { practiced:true, lastPracticed:t-1000, srNext:t };
  api.warLogAdd(t, 'nw1', 3, browsed, 1, false);
  // 之前评过分的题 → 不算首刷
  api.warLogAdd(t, 'nw2', 3, { fsrs:{ d:5, s:1, last:0, reps:1, lapses:0 }, lastPracticed:t-1000, srNext:t }, 1, false);
  const nw = () => (api.warDayAgg('2026-03-03') || { nw: -1 }).nw;
  ok(nw() === 1, '首刷只算"从未评过分"的题（翻看不打折）', String(nw()));
  api.warLogUndo(t, 'nw1', 3, browsed, 1, false);
  ok(nw() === 0, '撤销首刷题 → nw 对称回退', String(nw()));
}

console.log('\n[撤销评分 · 保留率日志同步回滚]');
{
  const R = api.getRevLog;
  R().length = 0;
  const t = new Date(2026, 3, 8, 9, 0, 0).getTime();
  const pr = { interval: 6, lastPracticed: t - 6 * 86400000, srNext: t, fsrs: { d: 5, s: 6, last: t - 6 * 86400000, reps: 2, lapses: 0 } };
  api.warLogAdd(t, 'rv1', 3, pr, 1, false);   // 有间隔的复习 → 记入保留率日志
  api.warLogAdd(t, 'rv2', 3, {}, 1, false);   // 首刷（无上次间隔）→ 不记
  ok(R().length === 1 && R()[0].qid === 'rv1' && R()[0].d === 6,
     '有间隔的复习才记入日志，且带上 qid', JSON.stringify(R()));
  ok(api.revLogUndo(t + 1, 'rv1') === false && R().length === 1, '时刻不匹配 → 不误删');
  ok(api.revLogUndo(t, 'rv2') === false && R().length === 1, '题目不匹配 → 不误删');
  ok(api.revLogUndo(t, 'rv1') === true && R().length === 0, '撤销评分 → 该条保留率记录被精确删除');
}

console.log('\n[复习队列 · 欠账构成与 R 升序]');
{
  const P = api.getProgress, D = api.getDocs;
  Object.keys(P()).forEach(k => delete P()[k]);
  const doc = { id: 'sq', title: '排序文档', questions: [] };
  ['n1', 'n2', 'r1', 'r2', 'r3', 'd1', 'dirty', 'm1'].forEach(id => doc.questions.push({ id, title: 'T-' + id, answer: 'A' }));
  D().length = 0; D().push(doc);
  const now = Date.now(), DAY = 86400000;
  // 构造四档欠账：0（今天）/ 3（1~7）/ 8（8~14）/ 15（>14），稳定度故意与欠账天数不一致，
  // 这样"按 R 排"与"按欠账排"会得出不同顺序，能真正区分两条规则
  const mk = (s, od) => ({ lastPracticed: now - (od + 1) * DAY, srNext: now - od * DAY,
    fsrs: { d: 5, s, last: now - (od + 1) * DAY, reps: 2, lapses: 0 } });
  P().r1 = mk(20, 15);   // 欠得最久但很稳 → R 高，应该往后排
  P().r2 = mk(1, 3);     // 欠得不久但极不稳 → R 低，应该往前排
  P().r3 = mk(3, 8);
  P().d1 = mk(5, 0);     // 今天到期
  P().dirty = { srNext: now - 3 * DAY, interval: 2, srLevel: 1 };   // 脏数据：有排期却没练习时间 → R 拿不到
  P().m1 = { mastered: true, seen: true, lastPracticed: now - 20 * DAY };   // 掌握题且无 fsrs 状态
  const q = api.buildMemoryQueue();
  const ids = q.map(it => it.q.id);
  ok(ids[0] === 'n1' && ids[1] === 'n2', '未评过分的题仍然排最前（isNew 是第一优先级）', ids.slice(0, 3).join(','));
  const rated = ['r1', 'r2', 'r3', 'd1'];
  const order = ids.filter(x => rated.includes(x));
  ok(order.join(',') === 'r2,r3,r1,d1',
     '已评题按 R 从低到高而不是按欠账天数（r2 欠 3 天但 S=1 排在欠 15 天但 S=20 的 r1 前面；刚到期最稳的 d1 排最后）', order.join(','));
  const nullPos = [ids.indexOf('dirty'), ids.indexOf('m1')];
  ok(Math.min(...nullPos) > Math.max(...order.map(x => ids.indexOf(x))),
     'R 拿不到值的题不插队到最前，排在所有已知 R 之后', nullPos.join(','));
  ok(JSON.stringify(api.buildMemoryQueue().map(it => it.q.id)) === JSON.stringify(ids),
     '数据不变而重复构建 → 顺序一致（可复现，不随机抖动）');

  // 不变式：队列长度只由排期决定，与逾期规模无关（specs「不设每日题量上限」的守门断言）
  const lenBefore = api.buildMemoryQueue().length;
  Object.keys(P()).forEach(k => { const p = P()[k]; if (p && p.srNext) p.srNext -= 60 * DAY; });   // 欠账再推 60 天
  P().m1.lastPracticed -= 60 * DAY;
  const lenAfter = api.buildMemoryQueue().length;
  ok(lenAfter === lenBefore && lenAfter === 8,
     '逾期从几天推到几十天，队列条数不变（不得按天分批 / 不得每日限额）', lenBefore + ' -> ' + lenAfter);

  // 旧口径回归护栏：只改排序不改 overdue 字段本身，进度页与卡片头部共用的那套天数必须还在
  ok(api.buildMemoryQueue().find(it => it.q.id === 'r1').overdue > 15,
     'overdue 字段语义未被排序改动破坏（r1 仍报真实欠账天数）');

  // 撤销定位：排序改动不影响"撤销后回到那道题"
  D().length = 0; D().push(doc);
  const hist = [];
  api.applySm2Grade('r1', 3, hist);
  const afterGrade = api.buildMemoryQueue();
  ok(!afterGrade.some(it => it.q.id === 'r1'), '评分后该题排到未来 → 本轮队列里不再出现', afterGrade.length);
  api.getMemory()._history = hist;
  api.undoMemoryGrade();
  const afterUndo = api.getMemory();
  ok(afterUndo.queue.some(it => it.q.id === 'r1') && afterUndo.queue[afterUndo.index] && afterUndo.queue[afterUndo.index].q.id === 'r1',
     '撤销后能定位到被撤销那道题（findIndex 不依赖旧排序假设）', 'index=' + afterUndo.index);
  Object.keys(P()).forEach(k => delete P()[k]);
  D().length = 0;
}

console.log('\n[记忆模式头部 · R 读数]');
{
  ok(/R —/.test(api.memRHtml(null)) && !/style=/.test(api.memRHtml(null)), '无记忆状态 → 占位「R —」，不给 0% 也不给 100%');
  ok(/R 95%/.test(api.memRHtml(0.95, false)) && !/color:/.test(api.memRHtml(0.95, false)), '答案未展开时只给数字不上色');
  ok(/var\(--good\)/.test(api.memRHtml(0.95, true)) && /var\(--warn\)/.test(api.memRHtml(0.75, true)) && /var\(--bad\)/.test(api.memRHtml(0.5, true)),
     '展开后按阈值分档上色：≥ 0.9 稳 / 0.7~0.9 有点虚 / < 0.7 凉了');
  ok(api.memOverdueTone(api.FSRS_MAX_INTERVAL) === 'var(--bad)' && api.memOverdueTone(api.FSRS_MAX_INTERVAL + 1) === 'var(--muted)',
     '欠账语气以排期上限为界：超限后改中性色，不再用红色劝退');
  // 20 格分段进度条已整体移除（用户实测：与上方的等级分布条形状相同、语义不同，被当成残留）
  ok(!/mem-prog|MEM_PROG_SEGS|buildMemProgHtml|memProgIdx|paintMemProg/.test(html),
     '分段进度条已从源码彻底移除（不留死代码，也不许回潮）');

  // 回潮守卫（用户实测后判定这两项无价值，见 design.md D9）：
  // 说明屏、欠账分段计数与那个标记键都不许悄悄回来
  ok(!/memReturnBriefNeeded|buildMemBriefHtml|memSegText|learnAppBrief_v1|memBriefRef/.test(html),
     '回归说明屏与欠账分段计数已从源码彻底移除（不留死代码，也不许回潮）');
  ok(!/queue\.seg/.test(html), '队列上不再挂 seg 派生量（两个消费者都没了）');
}

const smokeHtmlCsp = (html.match(/Content-Security-Policy[^>]*/) || [''])[0];
console.log('\n[关键实现点静态断言]');
{
  ok(!/CLOZEP|clozeGrade|renderCloze|clozeHeuristic|clozeQueueBuild/.test(html), '回忆训练（cloze）已整体下线：渲染/调度/存储/同步均无残留');
  ok(!/noAutoMaster/.test(html), 'noAutoMaster 分支已随旧挖空模式下线');
  // —— 同款门禁：本轮下线的两块功能，删干净且不许回潮 ——
  ok(!/computeReadiness|READY_MASTERY|READY_VERIFY_DAYS|就绪度/.test(html),
     '「就绪度」卡片已下线（函数 / 阈值 / 文案均无残留）');
  ok(!/_hmMode|_hmAnchor|data-hm-nav|data-hm-mode|hm-month(?!s)/.test(html) && /function buildHeatmapHtml\(\)/.test(html),
     '热力图只保留今年单视图（年/月模式状态、月导航、切块类名均无残留）');
  ok(!/clozeByAI|_clozeCache|function clozeEq\(/.test(html), 'AI 挖空 / 词表缓存 / 填空比对已彻底移除');
  ok(/'hot-data\.json':\{content:hotStr\}/.test(html), '趁热有独立 gist 文件（不与主数据混）');
  ok(/function feedHotFromMemory\(qid, rate\)\{ if\(rate >= Rate\.EASY\) return false; return hotAdd\(qid\) === true; \}/.test(html),
     '趁热进料：倒背如流不动、其余三档去重入队（并回报"这次是否真入榜"，供撤销回滚）');
  // —— 评分档位：UI 四档与 FSRS 四档一一对应。曾经存在过"UI 五档 + 换算表"两层刻度，
  //    那层换算正是"点简单却不涨掌握"事故的温床；现在两者是同一套刻度，这类错位不可能再发生 ——
  ok(/\[Rate\.AGAIN, Rate\.HARD, Rate\.GOOD, Rate\.EASY\]\.map\(/.test(html), '评分按钮由四档枚举生成（档位数不许再手写死）');
  ok(!/MEM_RATES|MEM_EASY_RATE/.test(html), '旧的五档表 / 换算常量已删除（档位只剩一套刻度）');
  ok(!/4:-55/.test(html), '飞出动画的位移表也退回四档');
  // —— 掌握语义：新题第一次评分即使点最高档也不算掌握（防"看一眼就自认会了"）——
  ok(/const newMastered = g===Rate\.EASY \? \(!!pr\.fsrs \|\| !!pr\.mastered\)/.test(html), '掌握要复习阶段验证过才点亮（新题点最高档不标）');
  // —— 记忆模式的三个易错点（都曾真实踩到）——
  ok((html.match(/resetMemoryState\(\);/g) || []).length >= 7,
     '数据整体替换与题目删除的入口都调 resetMemoryState()（导入 / 云拉取×2 / 清进度 / 清空 / 删题 / 删文档，共 7 处）',
     String((html.match(/resetMemoryState\(\);/g) || []).length));
  ok(/const ago = todayNo - dayIndexOf\(lp\)/.test(html),
     '趋势图归日与全站同一口径（不再用 /86400000 取整，夏令时切换不再错一天）');
  ok(/function hmDayDetail\(dayNo, counts, plain\)/.test(html) && /hmDayDetail\(no, counts, true\)/.test(html),
     '热力图明细支持纯文本输出（title / aria-label 不再显示 <b> 字面量）');
  ok(/at: now, qid: qid \}/.test(html) && /function revLogUndo\(at, qid\)/.test(html),
     '保留率日志带 qid，且撤销评分时同步回滚（统计不再包含已撤销的复习）');
  // roving tabindex：365 个格子不能全是 tabindex=0（键盘要按 365 次 Tab 才能走过这块），
  // 只有"今天"可 Tab 到，其余为 -1，进入后用方向键在格子间移动（见 index.html 的键盘处理）
  ok(/role="button" tabindex="\$\{i===todayIdx\?'0':'-1'\}" aria-label="\$\{esc\(cellLabel\)\}"/.test(html)
     && /hm-cell\[data-no\]/.test(html) && /ArrowLeft/.test(html),
     '热力图格子对键盘 / 读屏可达（role + roving tabindex + aria-label + 方向键导航）');
  ok(!/if\(!hadQueue\) memory\._history = \[\]/.test(html), '队列重建不再顺手清掉撤销栈（切走再回来仍能撤销）');
  ok(/^let _memGradeBusy = false;/m.test(html) && !/let _memBusy/.test(html),
     '评分锁是模块级（渲染闭包里的锁会被"动画期切走再切回"绕过，导致同题双评分）');
  ok(/function skipMemoryQuestion\(\)/.test(html) && /mc\.innerHTML[^\n]*id="memSkip"/.test(html) && !/mem-skip-row/.test(html),
     '记忆模式跳过：skipMemoryQuestion 独立函数 + #memSkip 由 paintMemoryCard 填入 #memControls 控件行（不再有独立 .mem-skip-row）');
  ok(/function warLogUndo\(at, qid, g, pr, newLvl, newMastered\)/.test(html), '战报支持反向回滚（撤销评分时同步回退计数）');
  // —— 复习节奏：档位设置已移除，参数固定（老存档的键由 init 迁移清掉）——
  ok(!/PACES|renderPaceUI|function setPace|paceGrid|paceStatus/.test(html), '「复习节奏」设置卡 / 档位表 / 切换函数均已移除');
  ok(/localStorage\.removeItem\('learnAppPace'\)/.test(html), '老存档的节奏键会被迁移清除（否则每次启动都重排一遍）');
  ok(/const FSRS_RETENTION = 0\.92;/.test(html) && /const FSRS_MAX_INTERVAL = 7;/.test(html) && /const MASTERED_MIN_DAYS = 4;/.test(html),
     '固定参数集中声明一处（保留率 / 上限 / 掌握最小间隔）');
  // —— 进度页：展示 FSRS 的 DSR 状态（稳定性/难度），不再展示 SM-2 的 EF ——
  //    EF 是 SM-2 的概念，之前只是从 D 反推出来当展示字段；改回 EF 会让"平均 EF"这种看不懂的数字重新出现
  ok(!/平均 EF|avgEf|fsrsEfOf/.test(html), '「平均 EF」卡片 / avgEf / D→EF 反推函数均已移除');
  ok(!/\bef\s*:/.test(html), '新记录不再写 EF 字段（EF 只作为老记录换算的输入被读一次）');
  ok(/const header = \['qid','题目','文档','等级','掌握','下次复习','间隔\(天\)','稳定性\(天\)','难度','逾期\(天\)','待复习','可提取性\(%\)'\];/.test(html),
     'CSV 明细：EF 列已换成 FSRS 口径的稳定性 / 难度，可提取性追加在末列（前面旧列序一字未动）');
  ok(/平均记忆稳定性 S：/.test(html), '复制给 AI 的报告用稳定性 S / 难度 D 描述掌握程度');
  ok(/const rated = rows\.filter\(r=>r\.s>0\);/.test(html), '进度页的平均值只统计已排期的题（分母不再含未评分的题）');
  // —— 到期预测：窗口 = 排期上限（14 天），窗口外不丢题 ——
  ok(!/buildForecastHtml\(rows, 30\)/.test(html) && /buildForecastHtml\(rows, FSRS_MAX_INTERVAL\)/.test(html),
     '到期预测的窗口跟着排期上限走（曾写死 30 天：题最多排到 14 天后，右半截永远是空柱）');
  ok(/if\(idx < days\) buckets\[idx\]\+\+; else later\+\+;/.test(html), '窗口外的题计入"更晚"而不是被静默丢掉（总数才诚实）');
  ok(!/旧版 SM-2 数据已自动迁移|艾宾浩斯/.test(html), '界面不再提已下线的 SM-2 迁移与艾宾浩斯（现在就是 FSRS）');
  // —— 答案展示：折叠容器（.rv-in / .answer .inner）是 overflow:hidden，长串必须能断行，否则被整段裁掉 ——
  ok(/\.rv > \.rv-in,\.answer \.inner\{min-width:0;overflow-wrap:anywhere;word-break:break-word\}/.test(html),
     '折叠答案容器放开长单词断行（长串不再"只显示一点就消失"）');
  ok(!/if\(_uMaskEls\.length\) refreshParticleMaskRects/.test(html), '每帧刷新遮罩已移除');
  ok(/_uMaskStale/.test(html), '遮罩脏标记已就位');
  ok(/function safeLocalGet\(/.test(src), 'safeLocalGet 已定义');
  ok(!/localStorage\.getItem\('learnAppTheme'\)/.test(src), '主题读取已走安全封装');
  ok(/askReload\('有新版本可用/.test(html), 'SW 更新提示已改为全站弹窗');
  // —— 音乐功能已整体下线（本地播放器 + 在线外链 + 外接 App 全删）：只留守卫，防止哪天回潮 ——
  ok(!/musicBtn|musicPanel|mpOnline|outchain|orpheus|qqmusic|parseEmbed/.test(html), '音乐相关代码 / 元素已彻底移除');
  ok(!/frame-src|media-src/.test(smokeHtmlCsp), 'CSP 已收回当初为音乐开的口子');
  ok(/deleteObjectStore\('music'\)/.test(html) && /DB_VERSION = 5/.test(html), '老版本的歌曲数据表在数据库升级时被回收（不留孤儿数据）');
  // —— 全盘审查修复的回归护栏（每条都对应一个真实踩过的坑）——
  ok(/\.modal\.settings-modal\{display:flex/.test(html), '设置弹窗吸顶头/独立滚动体的选择器已修正（.settings-modal .modal 永不匹配）');
  ok(/function maskFactor\(/.test(html) && /const a = alpha \* _uAlphaBase \* maskFactor\(x, y\);/.test(html),
     '粒子避让区在 blit 入口统一生效（不再只有星河/松星两个主题遵守）');
  ok(/function applyOrder\(/.test(html) && /applyOrder\(\);/.test(html), 'ORDER 已真正应用到文档渲染顺序');
  ok(/saveOrderCustom: v => set\('orderCustom'/.test(html), 'orderCustom 有写入入口（不再是永假的死开关）');
  ok(/function readFileText\(file\)/.test(html) && /new TextDecoder\('gbk'\)/.test(html), '导入按内容探测编码（UTF-8/GBK）');
  ok(/function flushAiCfgSave\(/.test(html), 'AI 配置防抖落盘可被 flush（关页不丢 Key）');
  ok(/canvas\.width !== Math\.round\(cssW\*dpr\)/.test(html), '趋势图按容器宽 × DPR 绘制（不再拉伸发虚）');
  ok(!/memory\.index = 0; memory\.flipped = false; renderAll\(\); \};/.test(html), '总览/趁热入口不再复用过期的记忆队列快照');
  ok(/fresh\+\+; return; \}/.test(html), '统计里单列"未学"题数（与记忆队列口径一致）');
  // —— 昨日战报：独立存储 + 按自然日归日，绝不碰记忆进度 ——
  ok(/function warLogAdd\(now, qid, g, pr, newLvl, newMastered\)/.test(html), '战报归档函数签名稳定（applySm2Grade 的埋点依赖它）');
  ok(/safeLocalSet\(WARLOG_KEY, JSON\.stringify\(WARLOG\)\)/.test(html), '战报日志落独立 localStorage 键（不混进 learn-data.json 主载荷）');
  ok(/'warlog-data\.json':\{content:warlogStr\}/.test(html), '战报在 gist 里有独立文件（否则手机与电脑各报一半）');
  ok(/function warLogMerge\(remote\)/.test(html) && /function warDayAgg\(day\)/.test(html),
     '战报按「天 → 设备」分层：跨设备相加、同设备取较新（合并天然幂等）');
  ok(/function warLogMigrate\(o\)/.test(html) && /warLogMigrate\(o\)/.test(html),
     '开机加载时把旧版扁平桶归到本机设备名下（无归属的桶上云会在另一端被再记一份 → 次数翻倍）');
  ok((html.match(/applyWarFromGist\(gist\);/g) || []).length === 2,
     '两条云拉取路径共用战报合并逻辑（手动拉取 / 启动自动拉取）',
     String((html.match(/applyWarFromGist\(gist\);/g) || []).length));
  ok(!/const d = WARLOG\[k\.yest\]/.test(html) && !/const wl = WARLOG\[/.test(html),
     '战报 / 热力图明细 / 堆叠柱都走 warDayAgg 汇总，不再直接读单设备的那一层');
  ok(/function warPrevKey\(key, back\)/.test(html) && /new Date\(p\[0\], p\[1\]-1, p\[2\] - \(back \|\| 1\)\)/.test(html),
     '战报按日期键反推「前一天」做对比（仍是日历减法：夏令时那两天减 86400000 会错一天）');
  ok(!/maybeShowWarReport|WARREPORT_SEEN/.test(html) && /function openWarReport\(dayKey\)/.test(html),
     '战报不再每天自动弹（原逻辑会在云端数据拉回来之前就用本机数据弹出来，合并后反而再也看不了）');
  ok(/dataset\.warDay = ek/.test(html) && /function warEntryKey\(dayNo\)/.test(html),
     '战报入口藏在热力图「当天明细」气泡里，只给"已过完且有记录"的日子（今天的全天占比不成立）');
  // —— 界面文案双皮：整体下线，界面固定一套用词（不留 T() 死抽象、不留切换入口）——
  ok(!/COPY_THEMES|COPY_BACK|applyCopyStatic|renderCopyUI|applyCopyTheme|setCopyTheme|copyTheme|copyGrid|data-copy/.test(html),
     '文案双皮（词表 / 回译 / 设置卡 / data-copy 标记）已彻底移除');
  ok(/(^|[^\w$.])T\(/.test(html) === false, 'UI 文案不再包 T() 包装（不留空操作装饰）');
  ok(/localStorage\.removeItem\('learnAppCopyTheme'\)/.test(html), '老存档的文案主题键会被清掉（不留孤儿偏好）');
  ok(/const VIEW_NAMES = \{ overview:'总览'/.test(html), '屏幕阅读器播报的页名仍是"总览"这类默认用词');
  // —— 本轮全盘审查修复的回归护栏（每条都对应一个真实的逻辑错位）——
  ok(/const uMsg = hist\.find\(m => m\.role === 'user'\);/.test(html) && !/hist\[0\]\.content = '<resume>/.test(html),
     '面试简历注入到第一条 user 消息（落到 assistant 问候语上就与提示词的 RESUME_NOTE 声明相反）');
  ok(/function normalizeDocs\(docs\)[\s\S]{0,2000}usedIds\.has\(id\)/.test(html),
     '归一化层给缺 id / 重 id 的题目兜底与去重（否则多道题共用一份进度与文档归属）');
  ok(/if\(rate==='good'\)\{ p\.seen = true; p\.mastered = !!\(p\.fsrs \|\| p\.mastered\); \}/.test(html),
     '八股自评的掌握与记忆模式同一套语义（不再一次"熟练"就永久点亮）');
  ok(!/p\.selfRate = rate/.test(html), 'PROGRESS 不再写入没有任何读取方的 selfRate 字段');
  ok(/function dayIndexOf\(ts\)/.test(html) && /todayNo - dayIndexOf\(effectiveNext\)/.test(html),
     '逾期天数统一走自然日序号（记忆队列与进度页同口径）');
  ok(/const lvCounts = Object\.assign\(\{\}, computeLvCounts\(\)\);/.test(html),
     '进度页的等级分布与记忆页同分母（含从未学过的 Lv0）');
  ok(/const idx = dayIndexOf\(n\) - todayNo;/.test(html), '到期预测按自然日归柱（今天晚些到期不再算进明天）');
  ok(/if\(!\(pr && pr\.fsrs\)\) d\.nw\+\+;/.test(html), '战报"首刷"按是否评过分判定（翻看不打折）');
  ok(/function openImportPicker\(\)/.test(html) && /id="docsImport"/.test(html) && /id="memImport"/.test(html),
     '空题库有导入引导（文档页 / 记忆页），且导入入口只有一份实现');
  ok(!/_uRipples/.test(html) && !/^let cloze = /m.test(html) && !/id="tabs"/.test(html),
     '回忆训练遗留状态对象 / 未使用的 _uRipples / 死 id 已清除');
  ok(/function _topLayer\(\)/.test(html) && /\.modal-bg\.show, \.theme-popup\.show, \.confirm-ov/.test(html)
     && !/const dlg = confirmOv \|\|/.test(html),
     '焦点陷阱只留一套：主题弹窗与确认框都由 _topLayer 统一纳入（不再有两份漂移的筛选条件）');
  ok(/role="button" tabindex="0" aria-expanded="/.test(html) && /card\.setAttribute\('aria-expanded', memory\.flipped\?'true':'false'\)/.test(html),
     '记忆卡对读屏/键盘暴露"可展开"语义');
  ok(/function saveCloudPayload\(/.test(html) && !/\(await Store\.saveDocs\(newDocs\)\) && \(await Store\.saveProgress/.test(html),
     '云端数据落库不再用 && 短路（避免"文档已覆盖、进度没写"还提示本地数据未变）');
  ok(/function applyHotFromGist\(/.test(html), '两条云拉取路径共用同一段热榜落库逻辑');
  ok(/const here = location\.href\.split\('#'\)\[0\]\.split\('\?'\)\[0\];/.test(html),
     'SW 修复只注销"管着当前页面"的注册（不再误伤同域其它应用）');
  const _mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  ok(!/艾宾浩斯/.test(_mf.description || ''), 'PWA 清单描述与当前算法（FSRS）口径一致');
  // —— 等级条：展示等级改由 FSRS 稳定性 S 派生（旧口径是"连续答对几次"的 srLevel 计数器）——
  ok(/function levelOf\(p[,)]/.test(html) && !/pp\.mastered \? 'M' : pp\.srLevel \|\| 0/.test(html)
     && /levelOf\(PROGRESS\[dq\.id\]\)/.test(html),
     '等级分布统计走 levelOf 派生等级，不再读 srLevel 计数器');
  ok(/const level=levelOf\(p\);/.test(html) && /const lv = levelOf\(p\);/.test(html),
     '记忆队列排序与进度页数据行同步改用派生等级（与进度条同一把尺子）');
  ok(/const oldRank = lvRank\(levelOf\(pr\)\), newRank = lvRank\(newLvl\);/.test(html),
     '战报的等级升降按排序权重比较（拿 M 与数字直接比大小会漏计"掌握被打回"）');
  ok(/function invalidateMemQueue\(keepLv\)\{[\s\S]{0,140}?if\(!keepLv\) _lvCountsCache = null;/.test(html),
     '等级分布缓存只在"非评分路径"整体作废（评分路径自行增量，见 bumpLvCounts）');
  ok(/bumpLvCounts\(lvBefore, lvShown\);/.test(html) && /saveProgress\(true\);/.test(html),
     'applySm2Grade 对等级分布做单题增减，并把 keepLv 透传给 saveProgress');
  ok(/\.pbar\.lvbar\{gap:2px\}/.test(html) && /\.pbar\.lvbar > i\{min-width:4px;border-radius:0/.test(html),
     '等级条段间留缝、圆角交给容器裁（逐段圆角会把 2px 的极小段压成怪胶囊）');
  ok(/\.pbar\.lvbar:hover > i\{opacity:\.32\}/.test(html), '等级条支持悬停高亮单段、其余变淡');
  ok(/@media \(hover:hover\)\{\s*\.pbar\.lvbar:hover > i\{opacity:\.32\}/.test(html),
     '悬停高亮包在 hover:hover 里（触屏点过的那段不会一直粘在高亮态）');
  ok(/\.pbar > i\{display:block;height:100%;min-width:2px;border-radius:0 5px 5px 0/.test(html)
     && /\.bigbar > i\{[^}]*border-radius:0 5px 5px 0/.test(html),
     '单段条（刷题 / 文档页）填充统一为"左端交给容器裁 + 右端 5px 前沿圆角"（原先只有 .pbar 自带 3px，左右不对称）');
  ok(!/\.pbar > i\{[^}]*border-radius:3px/.test(html), '不再有"填充自带 3px 圆角"的孤例');
  // —— 顶部全局进度条（总进度）也归入同一套：段不自带圆角 ——
  ok(/\.stats-bar \.bar>i\{display:block;height:100%;background:/.test(html)
     && !/\.stats-bar \.bar>i\{[^}]*border-radius/.test(html),
     '全局进度条（总进度）的段不再自带圆角，改由容器裁（原先两段接缝处会有两个背靠背圆角的豁口）');
  ok(/\.stats-bar \.bar\{[^}]*min-width:72px/.test(html),
     '总进度条带 min-width（flex:1 展开是 flex-basis:0%，缺它时窄屏会被右侧统计项挤成一条线）');
  ok(/\.stats-bar \.bar>i:last-child\{border-radius:0 3px 3px 0\}/.test(html),
     '全局进度条的末段保留同半径前沿圆角（6px 高 ⇒ 3px）');
  ok(/\(masteredPct>0 \? `/.test(html) && /\(seenOnlyPct>0 \? `/.test(html),
     '宽度为 0 的段不渲染，避免 0 宽段占住 :last-child、让真正可见的末段丢掉前沿圆角');
  ok(!/transition:width \.\ds/.test(html),
     '全站不再有"声明了却永远不触发"的 width 过渡（每次渲染都重建节点）');
  ok(/function animateSegBar\(scope, sel, key\)/.test(html)
     && /animateSegBar\(c, '\.bigbar > i', 'browse:'\+d\.id\)/.test(html)
     && /animateSegBar\(c, '\.salary-bar > i', 'salary'\)/.test(html),
     '单段条（浏览页文档进度 / 总览月薪条）的宽度变化改走 WAAPI 补间（换文档时不动画）');
  ok(/_segBarPrev\.clear\(\);/.test(html) && /const _segBarPrev = new Map\(\);/.test(html),
     '数据整体替换后清空各单段条的补间基线');
  ok(!/levels:\{0:0,1:0,2:0,3:0,4:0,5:0,'M':0\}/.test(html) && !/st\.levels\[lv\]\+\+/.test(html),
     'docStats 的 levels 死字段已删除（只写不读，没有任何消费方）');
  ok(/const lvLine = LV_ORDER\.map\(lv=>`\$\{LV_NAME\[lv\]\}: \$\{o\.lvCounts\[lv\]\|\|0\}`\)/.test(html),
     '复制给 AI 的报告里掌握档写作「掌握」，不再拼出 "LvM"');
  ok(!/transition:width \.3s/.test(html), '清掉从未生效的 transition:width（段宽由 flex 分配）');
  ok(!/function animateLvBar/.test(html) && /data-n="\$\{sp\.n\}"/.test(html) && !/flex-grow var\(/.test(html)
     && /\.pbar\.lvbar > i\{min-width:4px;border-radius:0;transition:opacity var\(--dur-quick\)\}/.test(html),
     '等级条不做布局属性动画（unslop：段宽出生即终值，只留 opacity 过渡；WAAPI 补帧与 flex-grow 过渡均已删）');
  ok(!/animation:lvM-/.test(html) && /\.pbar > i\.lvM\{position:relative;z-index:2;border:1\.5px solid var\(--accent3-ink, var\(--accent3\)\);background:var\(--accent\)\}/.test(html),
     'lvM 满级＝主色实底 + 琥珀发丝描边，无 infinite 动画（unslop：虹彩流光与呼吸光晕移除）');
  /* 流光与呼吸已整体移除：不再存在任何 lvM 关键帧，reduced-motion 下也无"闪一下再停" */
  ok(!/@keyframes lvM-flow/.test(html) && !/@keyframes lvM-arc/.test(html),
     'lvM 流光/呼吸关键帧已删除（纯装饰循环动画退出进度页）');
  /* 搜索最多 200 条但一屏只放得下五六条，屏幕外的条目原本也要走完布局与绘制。
     content-visibility 只能给搜索页：浏览页 .q 要参与 flipAway，估算尺寸会把位移算错。 */
  ok((html.match(/content-visibility:auto/g)||[]).length === 1 && /\.sr-item\{[^}]*content-visibility:auto/.test(html),
     'content-visibility 只给搜索结果条目（浏览页 .q 依赖真实位置，不能跳过布局）');
  /* 旧实现是 browseLimit += 200 后整页重建：第 N 次点要重新解析 N×200 张卡，
     而且已展开的答案会被模板重新盖回折叠态（见 syncBrowseAfterDelete 里对局部更新的说明）。 */
  ok(/moreBtn\.onclick[\s\S]{0,1200}?insertAdjacentHTML\('beforebegin'/.test(html)
     && !/browseLimit \+= 200; renderContent\(\)/.test(html),
     '「显示更多」增量追加（不重建已渲染的卡片，展开状态与滚动位置都保留）');
  /* 圆形扩散要把静态快照做 clip-path 扩张：时长一长就"冻住"、压短像闪一下，两头都不对；
     自绘遮罩层还会在"洞从全屏跳到 0"那一帧多出屏闪。交叉淡入淡出只动两层 opacity。 */
  ok(/document\.startViewTransition\(commit\)/.test(html)
     && !/clipPath: \[`circle\(0px at/.test(html)
     && /animation-duration:420ms/.test(html)
     && /mix-blend-mode:normal/.test(html),
     '换肤改为交叉淡入淡出（无圆形扩散、无全站颜色过渡）');
  ok(!/theme-wipe/.test(html) && !/--vt-r/.test(html),
     '自绘遮罩层已清干净（避免残留层再次造成整屏遮盖或屏闪）');
  ok(/_vtHold = !!on;[\s\S]{0,400}?if\(!_vtHold\) restartCanvasLoop\(\);/.test(html)
     && !/_uHidden \|\| _vtHold/.test(html),
     '换肤期间不停画布循环（快照撤走那一刻接上的是连续画面）');
  /* —— 进场不得演底色渐变（真实回归：主题“进首页后才闪出来”）——
     实测（CPU 6x）：主脚本里的 initTheme 在 1063ms 才落地，而首绘在 420ms。此时若 html/body 上
     常驻 `transition:background var(--dur-theme)`，applyTheme 写 --bg 与 GL 主题置 html 透明
     会各自演完一遍 .5s 渐变（逐帧采到 54 个中间色）。 */
  ok(!/html,body\{[^}]*transition:background/.test(html),
     'html/body 不再常驻底色过渡（只有换肤那一下才开）');
  /* 早注入必须在 <head> 里，而不是 <body> 开头：合成器录帧实测，刷新时浏览器会先把
     “只有兜底 <style> 的空文档”吐一帧（整屏 rgb(14,16,24)）才轮到主题色 ——
     放在 body 里赶不上这一帧，用户看到的就是“刷新屏闪” */
  ok((() => { const bt = html.indexOf('id="bootTheme"'), he = html.indexOf('</head>');
       return bt > 0 && he > 0 && bt < he; })(),
     '首屏主题早注入在 <head> 里（能盖住刷新的空文档帧）');
  ok(/<script id="bootTheme">[\s\S]{0,1400}learnAppThemeCss_v1[\s\S]{0,900}document\.head\.appendChild/.test(html)
     && /function saveThemeSnapshot\(/.test(src)
     && /if\(!opts \|\| opts\.persist !== false\)\{[\s\S]{0,260}saveThemeSnapshot\(name,/.test(src),
     '快照回放与写入都在位（快照由 applyTheme 写、“临时应用”不写）');
  /* 浅底靠 html.light（不是 body.light）：head 里脚本执行时 body 还不存在，挂不上就丢帧 */
  ok(/html\.light \.salary-card/.test(html) && !/body\.light /.test(html)
     && /cl = document\.documentElement\.classList;[\s\S]{0,160}indexOf\('tp-'\)/.test(src),
     '浅底与主题标记挂在 <html>（前缀 tp-，不会误删 theme-vt / theme-anim）');
  ok(/html\.theme-anim,html\.theme-anim body\{transition:background/.test(html)
     && /function themeFadeOnce\(fn\)/.test(src) && /themeFadeOnce\(commit\)/.test(src),
     '底色淡入只在主动换肤（无 View Transition）与跟随系统深浅时短暂开启');
  /* 启动遮罩不能只是“一块盖住骨架屏的纯色板”：旧 unslop 撑掉星空后它就是这个状态，
     画面完全是死的，看完死板还要再等 minShow + .3s 淡出 —— 那就是用户说的“进入卡顿”。
     星空入场复原时必须带着星野与交棒，不能再回到纯色板。 */
  /* 星空入场已复原（用户明确要它），但不得回到旧版的两个坑：
     · 旧版底色由 introStart() 现算（主脚本执行期），于是遮罩第一帧是兜底深空、下一帧才转主题色；
       现在三个底色进 :root 变量表（随之进快照），首帧就是主题色；
     · 旧版 t0 = performance.now()，等于在真实加载时间之后又白加一个 minShow。 */
  ok(/<div class="app-loader" id="appLoader">[\s\S]{0,80}<canvas id="introCanvas"/.test(html),
     '星空入场遮罩与 canvas 在位');
  ok(/cssVars \+= ';--intro-bg1:rgb\('/.test(src) && /window\._introPal = introPal/.test(src)
     && /var\(--intro-bg1, /.test(html) && !/el\.style\.setProperty\('--intro-bg1/.test(src),
     '星空底色由 applyTheme 算并写进 :root 变量表（所以能进快照；不再往遮罩元素上写）');
  ok(!/introPalette\(\)/.test(src) && /function introPaletteOf\(t\)/.test(src),
     '入场配色只一份实现（introPaletteOf(t)），不存第二套“自己读 localStorage 重算”的路子');
  ok(/t0: 0,/.test(src) && !/t0: performance\.now\(\)/.test(src)
     && /minShow: 700,/.test(src) && /INTRO\.minShow = 400;/.test(src),
     '最短镜头从导航开始计时，且时长收到 700/400（不把“有内容可看”挡在门外）');
  ok(/renderAll\(\);\s*\n\s*hideAppLoader\(\);/.test(src) && /\}\)\.finally\(\(\) => \{\s*\n\s*hideAppLoader\(\);/.test(src),
     'init 的成功与异常两条路径都会交棒（否则开场不会收）');
  /* 快照与权威变量表都用 html:root（特异度 0,1,1）而不是单写 :root（0,1,0）：
     本文档 566KB、内联样式表 93KB，真实网络就是一块块到达的 ——
     靠源码顺序赢，就等于把正确性押在“谁先到”上。 */
  ok(/let cssVars = 'html:root \{/.test(src) && /_bgColorStyle\.textContent = 'html:root\{/.test(src),
     '主题变量用 html:root（压得住兜底 :root，不依赖到达顺序）');
  ok(html.indexOf('id="bootTheme"') < html.indexOf('\n<style>'),
     'bootTheme 排在那个巨型内联 <style> 之前（第一块到达就能应用主题）');
  /* —— 刷新时“导航先亮总览、再跳回原页”的护栏（真实回归，记忆页实测）——
     顶栏静态标记里的 active 只能代表默认页（总览）；真正该亮哪页要问 sessionStorage.lastView。
     这一步必须在主脚本之前做：实测 renderAll 要到 572ms（带数据时 1036ms）才把高亮改回来。 */
  ok(html.indexOf('id="bootNav"') > html.indexOf('id="bootTheme"') && html.indexOf('id="bootNav"') < html.indexOf('window.SEED'),
     '导航高亮的提前恢复在 <body> 里、主脚本之前（赶得上首帧）');
  /* 两处读取必须是同一个键：bootNav 在早期独立脚本里只能裸 localStorage（那时安全封装函数
     还没定义），主脚本则走 safeLocalGet/safeLocalSet。计数写成 1 + 1，将来谁多开一份就会报红。 */
  ok((html.match(/localStorage\.getItem\('lastView'\)/g) || []).length === 1
     && /safeLocalGet\('lastView', ''\)/.test(src)
     && /safeLocalSet\('lastView', view\)/.test(src)
     && /tabs\[i\]\.tabIndex = on \? 0 : -1/.test(html),
     'bootNav 与主脚本读同一个 lastView（各一处），并补齐 class + aria-selected + roving tabindex');
  /* 本应用不再用 sessionStorage：原生壳里 WebView 进程被系统回收会把它清空，于是“被系统吹掉”与
     “用户主动关掉”这两种不同的事会被当成同一件 —— 上次停的页、趁热本轮游标都会莫名归零。
     需要“跨重载、不跨太久”的状态一律 localStorage（配合自行划界，如趁热的当天日期戳）。 */
  ok(!/sessionStorage\.(getItem|setItem|removeItem)\(/.test(html),
     '没有残留的 sessionStorage 调用（视图/趁热存档已改 localStorage）');
  ok(/day: dayKeyOf\(Date\.now\(\)\)/.test(src) && /o\.day !== dayKeyOf\(Date\.now\(\)\)/.test(src),
     '趁热本轮存档带当天戳并隔天作废（改用 localStorage 后不能无限期接着演）');
  ok(/role="img"/.test(html) && /setAttribute\('aria-label', lvBar\.label\)/.test(html),
     '等级条对读屏暴露一句话描述（纯色块否则等于没有信息）');
  ok(/title="\$\{LV_NAME\[sp\.lv\]\} · \$\{sp\.n\} 题（\$\{sp\.p\}%）"/.test(html),
     '悬停提示用等级名 + 题数 + 占比（原先 M 档会被拼成莫名其妙的"LvM"）');
  /* ── 持久化注册表 ───────────────────────────────────────────────
     这四条守的是「新增持久化项不会再漏」这个机制本身：此前导出与导入各手写一份字段清单，
     REVLOG 就是因为要改两处而被漏掉的（长期只在本地，换机后「真实保留率」永久为空）。
     谁绕过注册表手写清单，这里立刻变红。 */
  ok(/const PERSIST_REGISTRY = \{/.test(html),
     '持久化项收在 PERSIST_REGISTRY 一张表里');
  ok((html.match(/Object\.keys\(PERSIST_REGISTRY\)\.forEach/g) || []).length === 2,
     '导出与导入都遍历注册表（恰好两处）');
  ok(/if\(!spec\.backup \|\| typeof spec\.get !== 'function'\) return;/.test(html),
     '导出只写 backup:true 的项（设备身份 / 密钥 / 时间戳不带出去）');
  ok(/if\(!spec\.backup \|\| typeof spec\.merge !== 'function'\) return;/.test(html),
     '导入只读 backup:true 的项，且逐项独立（单项失败不影响其余）');
  // 写入失败通道：Store 自持状态并通知，不依赖 30+ 个调用点去检查返回值
  ok(/function raiseFault\(kind, msg\)/.test(html) && /onWriteFault: fn =>/.test(html),
     'Store 主动报出写入受阻（不再只靠返回值，调用方无需检查）');
  ok(/id="saveFault"/.test(html) && /role="alert"/.test(html) && /\.save-fault\[hidden\]\{display:none\}/.test(html),
     '写入受阻时显示一条不会自动消失的横幅（toast 3 秒就没了，等于没提示）');
  ok(/const ok = saveLS\(Object\.assign\(loadLS\(\), \{\[k\]:v\}\)\);/.test(html)
      && /if\(!ok\) raiseFault\('local',/.test(html),
     '降级到 localStorage 时也上报真实写入结果（此前恒报成功）');

  /* ── 数据安全与来源唯一性 ─────────────────────────────────────── */
  // 冻结时阻断评分：那时产生的新进度只存在内存，刷新即丢
  ok(/function applySm2Grade\(qid, rate, historyArr\)\{\s*\n\s*if\(blockedByWriteFault\('评分'\)\) return;/.test(html)
      && /function blockedByWriteFault\(what\)\{/.test(html)
      && /Store\.writeFault\(\)/.test(html),
     '写入受阻时拒绝评分（查看/翻页不受影响，横幅给出导出与刷新两条出路）');
  // 保留率日志必须同时进本地备份与云端：它是只增日志，丢了无法重建
  ok(/revlog:REVLOG,updatedAt/.test(html) && /function applyRevFromGist\(gist\)/.test(html)
      && (html.match(/applyRevFromGist\(gist\);/g) || []).length === 2,
     '保留率日志随 learn-data.json 上云（两条拉取路径都应用，与导入备份共用同一 merge）');
  // 主题 id 清单必须从 THEME_SPEC 派生，不能再手写第二份
  ok(/const STARDUST_THEMES = \[\], ALL_CANVAS_THEMES = \[\];/.test(html)
      && !/const STARDUST_THEMES = \['/.test(html)
      && /const canvasThemes = ALL_CANVAS_THEMES;/.test(html)
      && !/const canvasThemes = \['/.test(html),
     '主题特效的 id 清单由 THEME_SPEC 的 canvas 声明派生（此前手写两份，与声明是三份信息）');
  ok(!/gradient: t\.gradient/.test(html) && !/canvas: t\.canvas/.test(html)
      && !/getThemeConfig\(name\)\|\|\{\};/.test(html),
     'THEME_CONFIG 只留被读取的字段（canvas / gradient 与 cfg 死变量已清）');
  // 二进制文档不再当纯文本读（乱码会原样进 AI 提示词）
  ok(/请直接粘贴文本，或先另存为 PDF \/ TXT/.test(html) && /const PDF_MAX_PAGES = 80;/.test(html),
     '简历上传只接受能可靠转文本的格式，PDF 提取有页数上限');
  // 统计数字原地滚动
  ok(/window\._sbLastNums/.test(html) && /data-num="seenPct"/.test(html),
     '顶栏统计数字原地滚动（与总览页共用 countUpNum，含 reduced-motion 降级）');
  // 弹簧缓动：只用于低频交互（弹窗/悬停/toast），高频的评分与翻页保持 ease-out
  ok(/--ease-pop:cubic-bezier\(\.34,1\.56,\.64,1\)/.test(html) && /--dur-pop:\.3s/.test(html),
     '弹簧缓动存在，且只作用于低频交互（评分/翻页这类高频操作不弹）');
   // 宽屏桌面端：排版规则必须按视图收口，且全部关在 ≥1024px 断点内（移动端零影响）
   // 浏览页与搜索结果改走同一条阅读版心（搜索页的双列栅格已撤 —— .empty 会落在第一列、显示在左上角）
   ok(/c\.dataset\.view = view;/.test(html)
      && /@media\(min-width:1024px\)\{/.test(html)
      && /\.content\[data-view="browse"\]>:is\(\.doc-head,\.q,\.empty\)/.test(html)
      && /\.content\[data-view="search"\]>:is\(\.doc-head,\.sr-item,\.empty\)\{max-width:var\(--rail-read\)/.test(html),
      '宽屏排版按视图收口（浏览页与搜索结果同走 --rail-read 阅读版心），作用域是 .content 的 data-view 标记');
   // 桌面弹窗宽度：设置与 qmodal 同档；移动端靠 width:96vw!important 压过，所以只加 min-width 断点
   ok(/\.modal\.qmodal\{width:min\(760px,92vw\)/.test(html) && /\.modal\.settings-modal\{width:min\(760px,92vw\)\}/.test(html),
      '设置弹窗与题目表单弹窗在桌面同档加宽到 760px（移动端 width:96vw!important 兜底）');
   // 主题浮层的宽屏定位：必须有函数、有调用，且函数内部对窄屏直接返回（不碰移动端）
   ok(/function placeThemePopup\(\)/.test(html) && /placeThemePopup\(\);/.test(html)
      && /if\(window\.innerWidth <= 768\) return;/.test(html),
      '主题浮层在宽屏按按钮实测位置对齐（且对 ≤768 直接返回，移动端交给原有 CSS）');
   // 主题集：每套一个独立机制（"同一片星尘换 11 次配色"那类同族换色已清）
   const canvasIds = [...html.matchAll(/\r?\n  '?([a-zA-Z][\w-]*)'?: \{\r?\n    group:'canvas'/g)].map(m => m[1]);
   const THEME_ROSTER = ['sunset','particle','paper','night',
     'aurora','ziliang','zirong','nord','gruvbox','weather'];
   ok(canvasIds.length === THEME_ROSTER.length && THEME_ROSTER.every(id => canvasIds.includes(id)),
      '内置视觉主题共 ' + THEME_ROSTER.length + ' 套，每套一个独立机制', canvasIds.join(','));
   // 主题选择器：分组标签随主题集收撤掉（只剩一套分组时是纯负担），一次渲染全部主题
   ok(/buildThemeGrid\(null\);/.test(html) && !/themeTabs/.test(html) && !/theme-tab/.test(html),
      '主题选择器不再有分组标签，一次渲染全部主题（旧存档里的自建配色主题也一并显示出来）');
   // 拉长能力放在 blitRot 入口，避免调用方自绘而漏掉避让
   ok(/function blitRot\(ctx, spr, x, y, size, alpha, rot, elong\)\{/.test(html)
      && /if\(e > 1\) ctx\.drawImage\(spr, -size\*0\.5\*e, -size\*0\.5, size\*e, size\);/.test(html),
      'blitRot 支持沿旋转轴拉长（默认 1 不影响既有星芒调用），避让与 alpha 仍在这一个入口处理');
   // 物理型主题的 2D 实现必须删净：留着"GPU 与 2D 两套实现"时，分派路径一改就有一套静默变成死代码，
   // 而且没人会发现（门禁的死函数检查只抓"同名标识符只出现一次"的形态）
   const deadDraws = ['drawRain', 'drawPaper', 'drawZiliang', 'drawZirong', 'drawNordScan', 'drawGruvboxFilm', 'drawAurora']
     .filter(n => new RegExp('function ' + n + '\\(').test(html));
   ok(deadDraws.length === 0,
      '物理型主题（雨窗/云海/垂帘/霜原/默片/绢/年轮）的 Canvas 2D 实现已删净，只剩粒子型走 2D 引擎'
      + (deadDraws.length ? ' —— 残留：' + deadDraws.join(',') : ''));
   // 版心只允许两档：四套版本号（1200/1040/880/820）会让切换标签时版心跳变
   ok(/--rail:1200px; --rail-read:820px;/.test(html)
      && /\.practice-wrap\{max-width:var\(--rail-read\)/.test(html)
      && /\.feature-wrap\{max-width:var\(--rail-read\)/.test(html)
      && /\.an-wrap\{max-width:var\(--rail\)/.test(html)
      && !/\.(practice-wrap|feature-wrap|an-wrap)\{max-width:\d/.test(html),
      '版心收敛为两档令牌（--rail 栅格 / --rail-read 单列阅读），不再有第三个数字');
   // 空搜索结果必须居中：搜索页曾是双列栅格、.empty 落在第一列 → 提示跑到左上角
   ok(!/data-view="search"\]\{display:grid/.test(html)
      && /\.content\[data-view="search"\]>:is\(\.doc-head,\.sr-item,\.empty\)/.test(html),
      '搜索结果页不再用双列栅格，结果条与空态同走一条阅读版心（空态因此居中）');
   // 主题分派必须按 canvas key（_uTheme 存的是 id）—— 只数 case 个数是抓不住这个错的：
   // 早期各套 id 与 key 同名，用 id 分派也能全绿，直到有人加了 id 与 key 拆开的主题才静默落兜底星尘。
   // 现在有两套渲染路径（2D 分派表 / WebGL2 的 GL_SHADER_OF），所以断言改成"两者并集必须恰好覆盖声明的
   // canvas 集合，且每个 key 只走一条路"—— 两边都登记会让 GPU 主题被 2D 那侧抢先，而且不报错。
   const specKeys = new Set([...html.matchAll(/canvas:\s*'([a-z]+)'/g)].map(m=>m[1]).filter(k=>k!=='stardust'&&k!=='none'));
   const caseKeys = new Set([...html.matchAll(/case '([a-z]+)': draw/g)].map(m=>m[1]));
   const glMapRaw = (html.match(/const GL_SHADER_OF = \{([^}]*)\};/) || [])[1] || '';
   // 键可能带引号也可能不带（写成 { ripple:'rain' }），两种都要认
   const glPairs = [...glMapRaw.matchAll(/(?:'([a-z]+)'|([a-z]+))\s*:\s*'([a-z]+)'/g)]
     .map(m => ({ key: m[1] || m[2], shader: m[3] }));
   const glKeys = new Set(glPairs.map(p => p.key));
   const routedKeys = new Set([...caseKeys, ...glKeys]);
   const noRoute = [...specKeys].filter(k=>!routedKeys.has(k));
   const twoRoutes = [...glKeys].filter(k=>caseKeys.has(k));
   ok(/function canvasKeyOf\(id\)\{/.test(html)
      && /switch\(canvasKeyOf\(_uTheme\)\)\{/.test(html)
      && !/switch\(_uTheme\)\{/.test(html)
      && specKeys.size === THEME_ROSTER.length && noRoute.length === 0 && twoRoutes.length === 0,
      '主题分派按 canvas key 分派（canvasKeyOf 桥接 id→key），' + THEME_ROSTER.length + ' 个 canvas 声明各有且只有一条渲染路径'
      + (noRoute.length ? ' —— 缺路径：' + noRoute.join(',') : '')
      + (twoRoutes.length ? ' —— 两条路径都登记：' + twoRoutes.join(',') : ''));
   /* WebGL2 图层（物理型主题）：这里只守"静态能查证"的结构 —— 着色器写错在浏览器里的表现是
      "悄悄退回静态兜底"（页面上只是没动效），没有这些断言就只能靠肉眼发现。 */
   {
     const shaderNames = [...glMapRaw.matchAll(/:\s*'([a-z]+)'/g)].map(m=>m[1]);
     const fsBlock = (html.match(/const GL_FS = \{([^}]*)\};/) || [])[1] || '';
     const fsKeys = [...fsBlock.matchAll(/([A-Za-z_$][\w$]*)\s*:/g)].map(m=>m[1]);
     const fsVals = [...fsBlock.matchAll(/:\s*([A-Za-z_$][\w$]*)/g)].map(m=>m[1]);
     ok(shaderNames.length > 0 && shaderNames.length === fsKeys.length && shaderNames.every(n=>fsKeys.includes(n))
        && fsVals.every(v=>new RegExp('const ' + v + ' = `').test(html)),
        'GL_SHADER_OF 的每条登记都对应一段实体着色器（key ↔ GL_FS 一一对应，源码常量确实存在）', shaderNames.join(','));
     // 走 GPU 的主题必须有 scene：缺了它着色器拿到的底色/光晕全是 0（画面漆黑，却不报错）
     const entryOf = id => { const m = html.match(new RegExp('\\n  ' + id + ': \\{[\\s\\S]*?\\n  \\},')); return m ? m[0] : ''; };
     const glEntries = THEME_ROSTER.map(id => ({ id, src: entryOf(id) }))
       .filter(e => glKeys.has((e.src.match(/canvas:'([a-z]+)'/) || [])[1]));
     const noScene = glEntries.filter(e => !/scene:\{/.test(e.src)).map(e => e.id);
     ok(glEntries.length === shaderNames.length && noScene.length === 0,
        '走 GPU 的主题都声明了 scene（CSS 兜底底色 / 2D 静态兜底 / 着色器共用这一份描述）'
        + (noScene.length ? ' —— 缺 scene：' + noScene.join(',') : ''), glEntries.map(e=>e.id).join(','));
     ok(/if \(t\.scene\) BODY_BG_MAP\[id\] = sceneToCss\(t\.scene\);/.test(html)
        && /function sceneToCss\(scene\)\{/.test(html),
        'bodyBg 由 scene 派生（底色不再与着色器各写一份）');
     // GLSL 用到的 uniform 必须都已声明、且 JS 侧每个都会上传：名字打错在浏览器里只表现为黑屏
     const glslRaw = [...html.matchAll(/const \w*_?FS = `[\s\S]*?`;/g)].map(m=>m[0]).join('\n')
       + ((html.match(/const GL_PRELUDE = `[\s\S]*?`;/) || [''])[0]);
     const glsl = glslRaw.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
     const declared = new Set([...glsl.matchAll(/uniform\s+\w+\s+(u\w+)/g)].map(m=>m[1]));
     const jsSide = new Set([...(html.match(/const GL_UNIFORM_NAMES = \[([^\]]*)\]/) || ['',''])[1].matchAll(/'(\w+)'/g)].map(m=>m[1]));
     const undeclaredU = [...new Set([...glsl.matchAll(/\bu[A-Z]\w*/g)].map(m=>m[0]))].filter(n=>!declared.has(n));
     const unsetU = [...declared].filter(n=>!jsSide.has(n));
     ok(!undeclaredU.length && !unsetU.length,
        'GLSL 的 uniform 名字两侧对得上（用到的都声明了，声明的 JS 都会上传）'
        + (undeclaredU.length ? ' —— 未声明：' + undeclaredU.join(',') : '')
        + (unsetU.length ? ' —— JS 未上传：' + unsetU.join(',') : ''));
     ok(/'#version 300 es\\n' \+ GL_PRELUDE/.test(html)
        && /'#version 300 es\\n' \+ GL_VS/.test(html)
        && !/texture2D\(|gl_FragColor|varying\s/.test(glsl)
        && /out vec4 outColor;/.test(html)
        && /function paintGLFrame\(key\)\{/.test(html)
        && (html.match(/paintGLFallback\(\)/g) || []).length >= 3,
        'GLSL 按 ES 3.00 写（#version 拼在前导之前、无 WebGL1 残留 API），编译失败/无 GL 时落到 2D 静态兜底');
     ok(/if\(!probe\)\{ _uGLFail = true; return null; \}/.test(html)
        && /gl\.getShaderParameter\(fs, gl\.COMPILE_STATUS\) !== true/.test(html)
        && /webglcontextlost/.test(html)
        && /function canvasLayerActive\(\)\{/.test(html),
        'GL 可用性以真实返回值判断（测试桩里 getContext 恒返回 truthy 代理），并处理上下文丢失与两层存活判据');
     // 层叠位置：GPU 图层必须是**背景层**（在内容之下）。
     // 它是"场景与材质"（雨窗/云海/木头…），本质不透明；压在内容之上就会把整个页面盖住
     // —— 这轮真出过：切过去要么整屏黑、要么只剩特效、内容全没了。三个标记缺一不可：
     //   z-index:-1（负层级）、插到 body 最前、以及 html 背景透明（否则 body 的不透明底会盖住它）。
     ok(/z-index:-1/.test(html)
        && /function glMount\(\)\{/.test(html)
        && /document\.body\.insertBefore\(_uGLCanvas, document\.body\.firstChild\)/.test(html)
        && /document\.documentElement\.style\.background = 'transparent';/.test(html)
        && !/glMount\(\);\s*\n\s*\}\s*\n\s*_uGLProg/.test(html),
        'GPU 图层挂在内容之下（背景层）：z-index:-1 + html 背景透明 + 插到 body 最前');
     ok(/const GL_PIXEL_BUDGET = \d+;/.test(html) && /Math\.sqrt\(GL_PIXEL_BUDGET \/ Math\.max\(1, W \* H\)\)/.test(html)
        && /function glTrackFrame\(dt\)\{/.test(html) && /glTrackFrame\(dt\); paintGLFrame\(gkey\)/.test(html),
        'GPU 图层按像素预算封顶并按实际帧间隔自适应降档（片元着色器是填充率敏感）');
     /* 两条"名字对不上就静默失效"的断言。这类 bug 不会报错、只会让画面变黑或变平，
        而它们的共同点都是"两张表/两层名字之间少了一层翻译"—— 所以这里逐条守住：
        ① GL_FS 按**着色器名**索引，而调用方传的是 **canvas key**，中间必须过 GL_SHADER_OF；
           漏了这层翻译的后果是：凡 key 与着色器名不同的主题全部退到"默认空着色器"= 整屏纯黑（真出过）。
        ② GLSL 里的数组 uniform（uAcc/uGlowC/uGlowP/uGlowA）在 JS 侧是按**元素**上传的，
           所以每个元素都要单独取 location；只为基名取 location 会让 gl.uniform*(undefined) 变成
           **静默 no-op**，整套光晕与强调色从未上传（真出过）。 */
     ok(/function glShaderNameOf\(key\)\{ return GL_SHADER_OF\[key\] \|\| key; \}/.test(html)
        && /GL_FS\[glShaderNameOf\(key\)\]/.test(html),
        '① 查着色器源码前先过 GL_SHADER_OF（canvas key ≠ 着色器名时不至于退到空着色器）');
     const arrayDecls = [...glsl.matchAll(/uniform\s+\w+\s+(u\w+)\[(\d+)\]/g)].map(m => m[1] + ':' + m[2]);
     const arrayTableRaw = (html.match(/const GL_ARRAY_UNIFORMS = \{([^}]*)\};/) || [])[1] || '';
     const arrayTable = [...arrayTableRaw.matchAll(/(u\w+)\s*:\s*(\d+)/g)].map(m => m[1] + ':' + m[2]);
     const missingArr = arrayDecls.filter(d => !arrayTable.includes(d));
     ok(!missingArr.length && /o\[n \+ '\[' \+ i \+ '\]'\] = gl\.getUniformLocation\(prog, n \+ '\[' \+ i \+ '\]'\)/.test(html),
        '② GLSL 里的每个数组 uniform 都在 GL_ARRAY_UNIFORMS 里逐个取元素 location'
        + (missingArr.length ? ' —— 缺：' + missingArr.join(',') : ''), arrayDecls.join(','));
     /* GLSL 预检：单文件项目没有着色器编译器，而语法坏掉的着色器在浏览器里只会表现为
        "这段悄悄失效、退回静态兜底"，肉眼分不清"没写对"和"没生效"。这里查能静态查证的两类：
        ① 括号配平（少一个 } 是最常见的手误）；② 着色器字符串里混进了 `${` —— 那是 JS 的模板插值，
        会在拼接前就被求值，着色器里出现一个未定义标识符（而且报错信息指不到这里）。 */
     const shaderSrcs = [((html.match(/const GL_PRELUDE = `[\s\S]*?`;/) || [''])[0])]
       .concat([...html.matchAll(/const \w*_?FS = `[\s\S]*?`;/g)].map(m => m[0]));
     const unbalanced = shaderSrcs.filter(s => {
       const body = s.slice(s.indexOf('`') + 1, s.lastIndexOf('`'))
         .replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
       let cur = 0, par = 0, brk = 0;
       for(const ch of body){
         if(ch === '{') cur++; else if(ch === '}') cur--;
         else if(ch === '(') par++; else if(ch === ')') par--;
         else if(ch === '[') brk++; else if(ch === ']') brk--;
       }
       return cur !== 0 || par !== 0 || brk !== 0;
     });
     ok(shaderSrcs.length >= 2 && !unbalanced.length
        && shaderSrcs.every(s => s.indexOf('${') < 0),
        'GLSL 源括号配平、且没有混进 JS 模板插值（${…} 会在拼接前求值，错误指向不到着色器）',
        shaderSrcs.length + ' 段');
   }
   // 写入受阻的守卫必须统一：原先只有记忆评分设防，星级/八股自评静默接受（进度只在内存里，刷新即丢）
   ok(/function blockedByWriteFault\(what\)\{/.test(html)
      && (html.match(/blockedByWriteFault\(/g) || []).length >= 4
      && !/if\(typeof Store !== 'undefined' && Store\.writeFault && Store\.writeFault\(\)\)\{/.test(html),
      '写入受阻守卫统一走 blockedByWriteFault（记忆评分 / 星级标记 / 八股自评口径一致），不再各处自己写一份');
   // 文档页刷题 = 审题/校对：只记校对进度，不碰学习统计与 FSRS
   const markPracFn = (html.match(/function markPracticed\(qid\)\{[\s\S]*?\n\}/) || [''])[0];
   const startPracFn = (html.match(/function startPractice\(scope\)\{[\s\S]*?\n\}/) || [''])[0];
   ok(/p\.practiced = true; p\.lastPracticeAt = Date\.now\(\); saveProgress\(\);/.test(markPracFn)
      && !/lastPracticed/.test(markPracFn) && !/\.seen\s*=/.test(markPracFn) && !/\.mastered\s*=/.test(markPracFn)
      && !/id="masterBtn"/.test(html) && !/function toggleMasterP\(/.test(html),
      '文档页刷题只记校对进度（practiced/lastPracticeAt），不写 lastPracticed/seen/mastered，也不再提供「标记掌握」');
   ok(/const order = all\.slice\(\);/.test(startPracFn) && !/\.mastered/.test(startPracFn) && !/isNew/.test(startPracFn)
      && /const passed=docPassed\(d\)/.test(html) && /function docPassed\(d\)/.test(html),
      '文档页审题按原顺序包含全部题目（不跳过已掌握、不按新题重排），文档卡进度只认校对记录');
   ok(/if\(!p \|\| !\(p\.seen \|\| p\.mastered \|\| p\.srLevel \|\| p\.srNext \|\| p\.lastPracticed\)\)\{ fresh\+\+; return; \}/.test(html)
      && /if\(p\.seen\) ts\+\+;/.test(html)
      && /if\(!\(p\.seen\|\|p\.mastered\|\|p\.srLevel\|\|p\.srNext\|\|p\.lastPracticed\)\) return;/.test(html),
      '学习统计与进度页不算只审过的题（未学/已看/进度行过滤都不看 practiced）');
   ok(/const ref = \(p\.fsrs && p\.fsrs\.last\) \|\| p\.lastPracticed \|\| 0;/.test(html)
      && /const lastReview = \(p\.fsrs && p\.fsrs\.last\) \|\| p\.lastPracticed \|\| 0;/.test(html),
      'R 与记忆卡「距上次」优先用 fsrs.last（刷题/八股自评时间不能盖过复习时刻）');
   ok(/const mergePractice = \(obj, a, b\) => \{/.test(html)
      && /if\(\(a && a\.practiced\) \|\| \(b && b\.practiced\)\) obj\.practiced = true;/.test(html)
      && /obj\.lastPracticeAt = Math\.max\(pa, pb\);/.test(html)
      && /out\[qid\] = mergePractice\(merged, cur, inc\);/.test(html),
      '备份/云合并保留校对记录（practiced / lastPracticeAt 两侧取并集与较新时间，不被学习状态覆盖）');
   ok(/learnAppPracticeRecord_v1/.test(html) && /p\.lastPracticeAt = p\.lastPracticed; delete p\.lastPracticed;/.test(html),
      '旧存档只审过题的 lastPracticed 一次性迁到 lastPracticeAt（不再按学习动作统计）');
   // 焦点归位只在「焦点原本在内容区、且被重渲染卸载」时补：否则每次刷新都会让 .content 拿到焦点，
   // 被全局含 [tabindex] 的焦点环规则描出整屏发光边框（真实踩过 —— 用户实测反馈）
   ok(/const _focusEl = document\.activeElement;/.test(html)
      && /_focusEl\.closest\('#content'\)/.test(html)
      && /if\(_hadFocusInContent && document\.activeElement === document\.body\) c\.focus\(\{preventScroll:true\}\);/.test(html)
      && !/if\(document\.activeElement === document\.body\) c\.focus\(\{preventScroll:true\}\);/.test(html),
      '焦点归位只在「焦点原本在内容区且被卸载」时补；刷新/首次渲染不补（避免 .content 被焦点环描出整屏边框）');
   // 平滑滚动都要过减动效偏好（另三处滚动在 prefersReduce 时已提前 return，不属于本断言范围）
   // 两处"外层已提前 return"的滚动在 prefersReduce 时根本不会执行（见各自的 reduce 判断），
   // 其余三处必须自己改行为值 —— 断言同时守住这两类写法，避免任何一处退化成无条件平滑
   ok((html.match(/prefersReduce\(\) \? 'auto' : 'smooth'/g) || []).length === 3
      && !/scrollIntoView\(\{behavior:'smooth'/.test(html)
      && (html.match(/if\(reduce \|\| !card/g) || []).length === 2,
      '平滑滚动都过减动效偏好（三处改行为值；刷题/趁热两处在 prefersReduce 时提前 return 不执行）');
   // 卡片不得有自己的 :active：:active 会沿祖先链生效，卡片级的 :active 会让"点卡片里的按钮"也动整张卡片
   // （题卡的刷题/编辑/删除、记忆卡与趁热卡的评分键都踩过）。谁被点、谁响应 —— 卡片只保留 hover 反馈。
   ok(!/\.q:active/.test(html) && !/\.memory-card:active/.test(html)
      && /\.q:hover\{border-color:var\(--line2\)\}/.test(html)
      && /\.memory-card:hover\{border-color:var\(--line2\)\}/.test(html),
      '卡片没有 :active 按下态（点内部按钮时不再整卡跟着响应）；悬停只做描边台阶（unslop：不上浮不发光）');
   // 趁热本轮游标不得归零：重进本页要沿用、走完要停在结果页、云端覆盖要按当前题重定位
   // （inPass=false 曾经同时表示"还没开始"与"已走完"，于是重渲染会把结果页顶掉、从第一题重开）
   ok(/let hot = \{ queue:\[\], index:0, flipped:false, cleared:0, inPass:false, done:false \};/.test(html)
      && /else if\(v===Views\.HOT\)\{ hot\.flipped=false; view=Views\.HOT; renderAll\(\); \}/.test(html)
      && !/v===Views\.HOT\)\{ hot\.inPass=false; hot\.index=0/.test(html)
      && /if\(hot\.done\) return renderHotDone\(c\)/.test(html)
      && /hot\.inPass = false; hot\.done = true;/.test(html)
      && /function saveHotPass\(\)\{/.test(html)
      && /const at = cur \? hot\.queue\.indexOf\(cur\) : -1;/.test(html),
      '趁热本轮游标不归零：重进沿用 / 走完停在结果页 / 云端覆盖按当前题重定位，并落会话存档');
   // 趁热「留在榜上」= 排到队尾（与记忆模式「答错的题由重排落到队尾」同一条规则），不是原地不动；
   // 走到队尾绕回开头继续，热榜全清完才出结果页（不再有"本轮 / 再来一轮"）
   ok(/hot\.queue\.splice\(hot\.index, 1\);/.test(html)
      && /hot\.queue\.push\(curQid\);/.test(html)
      && /hot\.queue = kept\.concat\(list\.filter/.test(html)
      && !/id="hotAgain"/.test(html),
      '趁热为连续队列：留在榜上排到队尾、走到队尾绕回开头，本轮顺序不被热榜原序覆盖');
   // 主题集收敛后：删掉的 id 必须**全部**登记进 THEME_ALIAS —— savedThemeId() 解析不到就返回空串，
   // 应用会退回「跟随系统深浅」并开始实时跟随，用户会觉得"每次打开主题都在变"（删主题最容易漏的一步）
   const legacyIds = ['void','rosepineDawn','frappe','macchiato','rosepine','onedark','shuangren',
     'rosepineMoon','midnight','dracula','github','everforest','gold','songxing','ripple'];
   const aliasBlock = (html.match(/const THEME_ALIAS = \{[\s\S]*?\n\};/) || [''])[0];
   const missingAlias = legacyIds.filter(id => !new RegExp('\\b' + id + ":\\s*'").test(aliasBlock));
   const badTargets = [...aliasBlock.matchAll(/:\s*'(\w+)'/g)].map(m => m[1]).filter(t => !THEME_ROSTER.includes(t));
   ok(aliasBlock && missingAlias.length === 0 && badTargets.length === 0,
      '删掉的 ' + legacyIds.length + ' 个主题 id 全部登记进 THEME_ALIAS，且映射目标都是保留的主题'
      + (missingAlias.length ? ' —— 缺登记：' + missingAlias.join(',') : '')
      + (badTargets.length ? ' —— 指向已删除的主题：' + badTargets.join(',') : ''));
   // 反向：已经保留的主题**不许**出现在别名表里 —— 那样会把用户真实存着的偏好静默改写成"最近的邻居"
   const wronglyAliased = THEME_ROSTER.filter(id => new RegExp('\\b' + id + ":\\s*'").test(aliasBlock));
   ok(wronglyAliased.length === 0,
      '保留中的主题不得出现在别名表里（否则用户的偏好会被静默改写）', wronglyAliased.join(','));
   // 评分爆发的形态随主题：10 套要全部登记，且不能是"同一个圆点换颜色"（至少 4 种运动学）
   const burstBlock = (html.match(/const BURST_STYLE = \{[\s\S]*?\n\};/) || [''])[0];
   const burstKeys = [...burstBlock.matchAll(/\n  '?([\w-]+)'?:/g)].map(m => m[1]);
   const burstKinds = new Set([...burstBlock.matchAll(/kind:'(\w+)'/g)].map(m => m[1]));
   const missingBurst = THEME_ROSTER.filter(id => !burstKeys.includes(id));
   ok(burstBlock && missingBurst.length === 0 && burstKinds.size >= 4 && /BURST_STYLE\[currentTheme\]/.test(html),
      '评分爆发的形态随主题（' + burstKeys.length + ' 套已登记 / ' + burstKinds.size + ' 种运动学：'
      + [...burstKinds].join('、') + '）' + (missingBurst.length ? ' —— 缺：' + missingBurst.join(',') : ''));
   // 缩略图签名：10 套都要有，且 JS 里用到的类必须在 <style> 里真的定义过
   // （漏定义 = 签名静默不显示，选择器里又退回"一堆颜色带"，属于最容易漏的一步）
   const sigBlock = (html.match(/const SWATCH_SIG = \{[\s\S]*?\n\};/) || [''])[0];
   const sigKeys = [...sigBlock.matchAll(/\n  '?([\w-]+)'?:/g)].map(m => m[1]);
   const sigClasses = [...sigBlock.matchAll(/'(sig-[\w-]+)'/g)].map(m => m[1]);
   const undefSig = sigClasses.filter(c => !new RegExp('\\.' + c + '\\{').test(html));
   const missingSig = THEME_ROSTER.filter(id => !sigKeys.includes(id));
   ok(sigBlock && missingSig.length === 0 && undefSig.length === 0,
      '缩略图签名：' + sigKeys.length + ' 套主题各有签名元素，且样式都已定义'
      + (missingSig.length ? ' —— 缺登记：' + missingSig.join(',') : '')
      + (undefSig.length ? ' —— 未定义样式：' + undefSig.join(',') : ''));
   // 星尘只剩"兜底"这一个身份：内置主题里不许再有人声明它（旧存档里的自建配色主题仍走 default）
   const specRegion = (html.match(/const THEME_SPEC = \{[\s\S]*?\n\};/) || [''])[0];
   ok(specRegion && !/canvas:'stardust'/.test(specRegion)
      && /default: drawStardust\(ctx,W,H,dt\); break;/.test(html),
      '内置主题一律不再声明 canvas:\'stardust\'（它现在只服务旧存档里的自建配色主题，由 default 接住）');
   // 首启一次性迁移：同一字段不得调用 stripMarkdown 两遍（那是唯一一处同步阻塞的规模性开销）
   ok(/const stripTxt = s => \{ const t = stripMarkdown\(s\); return t === s \? s : \(cleaned\+\+, t\); \};/.test(html)
      && !/stripMarkdown\(d\.title\) !== d\.title/.test(html)
      && !/stripMarkdown\(q\.answer\) !== q\.answer/.test(html),
      '迁移里每个字段只跑一次 stripMarkdown（原来比较一次、赋值再来一次）');
   // 降级提示走常驻横幅（且不与「写入失败」混用 —— 混了会让降级期间无法评分）
   ok(/function raiseNotice\(msg\)\{/.test(html)
      && /notice: \(\) => _notice,/.test(html)
      && /raiseNotice\('本地数据库无响应/.test(html)
      && !/toast\('本地数据库无响应/.test(html)
      && /if\(typeof Store\.onNotice === 'function'\) Store\.onNotice/.test(html),
      '数据库降级改为常驻横幅（与写入失败独立成通道），不再是一条 3 秒就消失的 toast');
   // 总览空题库引导 + 宽屏网格改为自动排布（否则引导块与薪资卡撞格）
   ok(/const emptyLead = \(tq === 0\)/.test(html)
      && /id=\"ovImport\"/.test(html)
      && /ovImportBtn\.onclick = \(\) => openImportPicker\(\)/.test(html)
      && !/overview\]>\.salary-card\{grid-column:1;grid-row:1/.test(html)
      && /\.content\[data-view=\"overview\"\]> :not\(\.salary-card\):not\(\.ov-grid\):not\(\.ov-trend\)\{grid-column:1\/-1\}/.test(html),
      '总览页空题库引导：文案块与导入按钮块都跨满整行（此前只覆盖 .empty，按钮块独自落进第 1 列）');
   // 收尾批：--faint 不再当正文色、题号徽标可容纳三位数、退出前 flush、回前台补算 --kb
   ok(!/color:var\(--faint\)/.test(html)
      && /const mutedColor = style\.getPropertyValue\('--muted'\)/.test(html)
      && !/faintColor/.test(html)
      && /\.q \.qnum\{flex:none;min-width:26px;height:26px;padding:0 4px;/.test(html)
      && /flushProgressWrite\(\); flushWarLogWrite\(\); saveGrillDraft\(true\);/.test(html)
      && /window\.addEventListener\('pagehide', \(\) => \{ flushProgressWrite\(\); flushWarLogWrite\(\);/.test(html),
      '--faint 不再作正文色（图表日期轴随既定政策改 --muted）；题号徽标 min-width；退出/隐藏前同时 flush 进度与战报（防抖不得丢最后一笔打卡）');
   // 原同一条里的"回前台补算 --kb"拆出来单独守（不该因为另一条改文案就被顺手删掉）
   ok(/try\{ syncKeyboardInset\(\); \}catch\(_\)\{\}/.test(html), '回前台补算 --kb（键盘在后台被系统收起时不会派发 resize）');
   // 战报与 SW：危险键、206 缓存（sw.js 本文件里没读过，就地读一次）
   const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
   ok(/if\(day==='__proto__'\|\|day==='constructor'\|\|day==='prototype'\) return;/.test(html)
      && /dev!=='__proto__' && dev!=='constructor' && dev!=='prototype'/.test(html)
      && !/if \(resp\.ok\)/.test(swSrc)
      && (swSrc.match(/resp\.status === 200/g) || []).length === 3,
      'warLogMerge 显式挡危险键（day/dev 都来自远端）；SW 三处缓存判定精确到 200');
   // 多标签页：localStorage 无事务，两份内存副本整份覆盖 → 必须监听 storage 事件合并只增日志
   ok(/window\.addEventListener\('storage', e => \{/.test(html)
      && /if\(e\.key === REVLOG_KEY\) mergeRevLogFromBackup\(JSON\.parse\(e\.newValue\)\);/.test(html)
      && /else if\(e\.key === WARLOG_KEY\) warLogMerge\(JSON\.parse\(e\.newValue\)\);/.test(html),
      '跨标签页合并：REVLOG/WARLOG 走 storage 事件并回对端条目（热榜刻意不并，见注释）');
   // 对比度：装饰色派生出「作文字」的一版，九处文字用它；主题调色板一个值都没动
   ok(/function inkOn\(color, bg\)\{/.test(html)
      && /const a3i = inkOn\(t\.accent3, t\.card \|\| t\.bg\);/.test(html)
      && (html.match(/color:var\(--accent3-ink, var\(--accent3\)\)/g) || []).length === 7
      && /color:'\+_accInk\+';/.test(html),
      'accent3 派生 --accent3-ink 供小字使用（七处，unslop 后标签类改 --muted），确认框确定按钮按 accent 明度取前景');
   // 触屏：颜色类 hover 关进 @media (hover:hover)，不再靠 hover:none 里逐条抄复位值
   ok(/@media \(hover:hover\)\{ \.tab:hover\{/.test(html)
      && /@media \(hover:hover\)\{ \.grade-btn\.g-easy:hover\{/.test(html)
      && !/\n  \.btn:hover\{border-color:var\(--accent2\)\}/.test(html),
      '颜色类 hover 统一关进 @media (hover:hover)（触屏上不再粘住高亮）');
   // 文案 / 语义 / 注入语义三处收尾
   ok(/mock:'八股练习'/.test(html) && /grill:'面试拷打'/.test(html)
      && /' title="保留率：/.test(html)
      && /\r?\n            \.\.\.q,/.test(html) && !/return Object\.assign\(\{\}, q, \{/.test(html)
      && /c\.setAttribute\('aria-pressed', on \? 'true' : 'false'\)/.test(html)
      && !/aria-selected', 'true'/.test(html),
      '功能名统一（八股练习/面试拷打/保留率）；normalizeDocs 改展开语法；选中态一律 aria-pressed');
   // 导入不得逐键覆盖：进度按时间取较新、通关数取较大（旧备份不该抹掉本机新排的 FSRS 状态）
   ok(/function mergeProgressByRecency\(localMap, incoming\)\{/.test(html)
      && /PROGRESS = mergeProgressByRecency\(PROGRESS, sanitizeProgressMap\(v\)\)/.test(html)
      && /if\(nv > cur\) CLEARS\[id\] = nv;/.test(html)
      && !/PROGRESS = Object\.assign\(\{\}, PROGRESS, sanitizeProgressMap\(v\)\)/.test(html),
      '导入按时间/大小合并，不再逐键覆盖（旧备份会静默抹掉本机更新的进度与通关数）');
   // 导入落盘必须等完并处理失败；importJsonDocs 改了签名，两个调用点都得 await
   ok(/async function importJsonDocs\(text, opts\)\{/.test(html)
      && /else await importJsonDocs\(text\);/.test(html)
      && /await importJsonDocs\(JSON\.stringify\(\{ documents: ls\.docs/.test(html)
      && /await Promise\.all\(\[saveDocs\(\), Store\.saveProgress\(PROGRESS\), Store\.saveOrder\(ORDER\), Store\.saveClears\(CLEARS\)\]\);/.test(html)
      && /if\(Store\.writeFault && Store\.writeFault\(\)\) Store\.freeze\(\);/.test(html),
      '导入落盘等完并检查失败（半更新保护），两个调用点都 await');
   // 返回键不得直接丢掉正在编辑的内容（这两个弹窗刻意不支持点遮罩关闭）
   ok(/if\(top\.id === 'addModal' \|\| top\.id === 'editModal' \|\| top\.id === 'addDocModal'\)\{/.test(html)
      && /confirmDialog\('关闭后会丢失正在编辑的内容，确定关闭吗？'\)/.test(html),
      'Android 返回键对「添加/编辑题目 / 添加文档」先确认，不再直接关掉丢草稿');
   // 原生壳专属：分享取消不能落回无效的浏览器下载后谎报已导出；后台立即落盘；刷题完成页返回键、文件选择器挂 DOM
   ok(/if\(\/cancel\/i\.test\(String\(\(e && e\.message\) \|\| e\)\)\) throw e;/.test(html)
      && /if\(canceled\)\{ toast\('已取消导出', \{ type: 'info' \}\); return false; \}/.test(html)
      && /isNativeApp\(\) \? '导出失败：文件没有保存成功，请再试一次。'/.test(html)
      && /if\(view === Views\.PRACTICE && practice\.done\)\{ const bd = \$\('#backDocs'\); if\(bd\)\{ bd\.click\(\); return true; \} \}/.test(html)
      && /app\.addListener\('appStateChange'/.test(html)
      && /document\.body\.appendChild\(input\);\s*\n\s*input\.click\(\);/.test(html),
      '原生导出：分享取消提示「已取消导出」不再落回无效浏览器下载谎报成功；切后台立即 flush；刷题完成页返回键回文档；背景图 input 先挂 DOM 再点');
   // 导出提示必须等真实结果：五个导出点都走 exportWithToast，downloadBlob 不再被直接调用
   ok(/async function exportWithToast\(blob, filename, okMsg, binary\)\{/.test(html)
      && (html.match(/downloadBlob\(/g) || []).length === 2
      && (html.match(/exportWithToast\(blob, `/g) || []).length === 5,   // 只数调用点：定义签名传的是 filename
      '导出改为「成功才提示」：五个导出点统一走 exportWithToast（此前不等结果就 toast 已导出）');
   ok(/id="exportXlsxBtn"/.test(html)
      && /function exportQuestionBankXlsx\(\)/.test(html)
      && /buildXlsxBlob\(buildQuestionBankRows\(\), '题库'\)/.test(html)
      && /exportWithToast\(blob, `题库导出-\$\{dateStr\(\)\}\.xlsx`, '已导出 Excel 题库（xlsx）', true\)/.test(html),
      '题库导出新增 xlsx：独立按钮 + 原生二进制落盘（base64）');
   // 无障碍 / CSP / dvh：三条与用户规模无关的廉价修复
   ok(/id="ovDueCard"\$\{todo>0\?` role="button" tabindex="0"/.test(html)
      && /connect-src 'self' https: http:\/\/localhost:\* http:\/\/127\.0\.0\.1:\*;/.test(html)
      && /@supports \(height:100dvh\)\{/.test(html)
      && !/connect-src 'self' https: http:;/.test(html),
      '总览待复习卡可键盘激活；CSP 去掉裸 http:（保留 localhost 调试）；dvh 兜底改绑 @supports');
   // 总览保留率：avgR 是数字（旧版是 {pct} 对象），滚动动画必须传数字并带 %。
   // 曾写成 ret.pct（恒 undefined）→ countUpNum 取 +undefined||0，每次把正确读数盖成 0。
   ok(/if\(ret != null\) roll\('ovRetention', ret, 'ret', v => Math\.round\(v\) \+ '%'\)/.test(html)
      && !/roll\('ovRetention', ret\.pct/.test(html),
      '总览保留率的滚动传数字 avgR 并以 % 收尾（不再被 undefined 盖成 0）');
   // 评分音效：手机外放对 500Hz 以下衰减很快 —— 四档必须整体抬进可听区，
   // 否则会出现“只听得见倒背如流”（第四档还叠了一层高八度奖励音，更容易盖过前三档）
   ok(/const GRADE_SEMI = \{1:0, 2:4, 3:7, 4:12\}/.test(html)
      && /function gradeRootOf\(prof\)/.test(html)
      && /Math\.min\(820, Math\.max\(620, base\)\)/.test(html)
      && /vol: vol \* 0\.5/.test(html)
      && /playTone\(gradeRootOf\(prof\), prof, 0\)/.test(html),
      '四档音高抬进 620~820Hz 可听区，倒背如流的奖励音只占半音量（旧版只听得见第四档）');
   // 写入失败状态必须可恢复：只置位不清零会让一次瞬时失败永久锁死评分（见 clearFault）
   ok(/function clearFault\(\)\{/.test(html)
      && /if\(!_fault \|\| _frozen\) return;/.test(html)
      && /tx\.oncomplete = \(\) => \{ clearFault\(\); res\(true\); \};/.test(html)
      && /else clearFault\(\);/.test(html)
      && /if\(!msg\)\{ el\.hidden = true; return; \}/.test(html),
      '写入失败状态可恢复：瞬时失败随下一次成功写入清除，freeze 仍为持久态（横幅随之收起）');
   // 桌面键盘：两条"根元素不可滚动"的补偿通道
   ok(/const overlayOn = !!document\.querySelector\(/.test(html)
      && /\(e\.key==='k'\|\|e\.key==='K'\) && \(e\.ctrlKey\|\|e\.metaKey\)/.test(html)
      && /searchEl && !overlayOn && e\.key==='\/'/.test(html)
      && /e\.key==='PageDown'\|\|e\.key==='PageUp'/.test(html)
      && /if\(sc && !inner\)\{/.test(html),
      '桌面键盘：Ctrl/⌘+K 与 / 聚焦搜索（两条都先过浮层守卫，焦点不会落到遮罩背后）；PageUp/PageDown/Home/End 显式滚动 .content（焦点在可滚子容器内时让位）');
   // 顶栏：让 .tabs 真的能横向滚动（min-width:0），折行即消失；总览页宽屏改两列
   ok(/\.topbar \.tabs\{min-width:0\}/.test(html)
      && /\.topbar \.search input\{width:140px\}/.test(html)
      && /\.content\[data-view="overview"\]\{display:grid/.test(html)
      && /class="ov-trend"/.test(html)
      && !/\.content\[data-view="overview"\]>div:last-child/.test(html),
      '顶栏靠 min-width:0 恒定单行（那段 overflow-x:auto 这才真的生效）；总览页宽屏两列且趋势卡有具名类');
   // 备份导入的版本判断：旧格式 / 更新版本都要给结论，降级残留恢复则走 quiet 不给误导提示
   ok(/function importJsonDocs\(text, opts\)/.test(html)
      && /const srcVer = Number\.isInteger\(data\.version\)/.test(html)
      && /missing\.push\(PERSIST_LABEL\[key\] \|\| key\)/.test(html)
      && /order: ls\.order \|\| \[\] \}\), \{ quiet: true \}\)/.test(html),
      '备份导入说明版本差异（旧格式缺项 / 备份比本机新），降级残留恢复不当成备份文件');
   // 复制：不能再依赖系统长按菜单（部分 Android WebView 会画出一块空白浮层，点不到「复制」）——
   // 复制入口只保留一颗：直接取「题目 + 答案」，不用先展开答案、也不用选区
   ok(/data-qa-copy/.test(html) && (html.match(/data-qa-copy/g) || []).length >= 2
      && /function plainTextOf\(/.test(html)
      && /card\.querySelector\('#memAnswerBody, #hotAnswerBody'\)/.test(html)
      && /题目：\$\{qText/.test(html) && /答案：\$\{aText/.test(html),
      '题目 + 答案一键复制（记忆 / 趁热各一颗；不依赖长按选区，答案收起时也能复制）');
   ok(!/id="selCopy"|\.sel-copy|data-answer-copy/.test(html),
      '不再保留选区复制浮条 / 答案单独复制键（复制入口收敛为一颗）');
   // 复制按钮只保留图标：文案交给 title / aria-label，避免题目行被两颗带字按钮挤满
   ok(/aria-label="复制题目和答案">\$\{ic\('clipboard'\)\}<\/button>/.test(html)
      && !/aria-label="复制题目和答案">[^<]*复制/.test(html),
      '复制按钮只显示线图标，不再显示“复制”二字（unslop：emoji 换单套线图标）');
   // 编辑保存后必须作废局部更新的 qid 判据：记忆 / 刷题卡只在换题时重写题面与答案，
   // 编辑当前题时 qid 不变，不重置就会一直显示旧内容（用户实测：要刷新页面才更新）
   ok(/_memCardQid = null;[\s\S]{0,60}_pracQid = null;[\s\S]{0,30}renderAll\(\);/.test(html),
      '保存修改会作废 _memCardQid / _pracQid 后重渲染（当前卡立即显示新内容）');
   ok(!/\.q,\.ov-card,\.memory-card,\.theme-card,\.grill-mode-card,\.pbar/.test(html),
      '正文卡片不再设 touch-action:manipulation（长按选区不能被当成普通手势）');
   // —— 本轮体验改造的门禁 ——
   ok(/class="toast-stack" id="toast"/.test(html)
      && /const TOAST_MAX = 3, TOAST_MS = \{/.test(html)
      && /el\.className = 'toast t-' \+ type/.test(html)
      && /o\.action && typeof o\.action\.label/.test(html),
      '提示改为分级队列（成功/警告/失败分色、多条并存、可带撤销按钮），不再单槽覆盖');
   ok(/<nav class="crumb" id="crumb"/.test(html)
      && /function syncBreadcrumb\(\)/.test(html)
      && /function initViewHistory\(\)/.test(html)
      && /if\(isNativeApp\(\)\) return;[\s\S]{0,400}window\.addEventListener\('popstate'/.test(html),
      '下钻页有面包屑；浏览器历史只在网页端接入（App 端不干扰原生返回键）');
   ok(!/void c\.offsetWidth/.test(html)
      && /el\.animate\(\[/.test(html)
      && /class="sr-only" id="chartA11y"/.test(html)
      && /function buildDsrRadar\(/.test(html),
      '切页入场改 WAAPI 不再强制同步布局；趋势图有读屏替代文本；DSR 三维画像落地');
   // 雷达图：轴名比画布宽会被 SVG 裁掉（实测 120 宽时两侧各溢出 3~6px）；
   // S 是稳定性天数，不能用排期上限 FSRS_MAX_INTERVAL 当分母，否则永远顶满
   ok(/viewBox="0 0 150 108"/.test(html)
      && /\['稳定性 S',75,11\],\['易度 1−D',24,98\],\['可提取性 R',126,98\]/.test(html)
      && /s\/\(s\+21\)/.test(html)
      && !/s\/\(FSRS_MAX_INTERVAL\|\|7\)/.test(html),
      '记忆画像的三根轴名都落在 viewBox 内；S 轴用饱和曲线归一化，不再被排期上限顶满');
   ok(/html\.reduce-motion \*/.test(html)
      && /classList\.contains\('reduce-motion'\)/.test(html)
      && /_rmq\.addEventListener\('change'/.test(html),
      '减动效统一由 html.reduce-motion 一个开关驱动，CSS 与 JS 不再各判一次');
   ok(/navigator\.vibrate\(rate===Rate\.AGAIN/.test(html)
      && /if\(!await confirmDialog\(_pullMsg\)/.test(html),
      'App 评分有分档触觉回执；云拉取确认给出篇数/题数差异预览');
   // —— 主题重做的门禁：四套模板感最强的主题不再回到均匀撒点/规则几何 ——
   // 2026-12：松星与波纹两套已整体下线（无别名以外的残留），下面三条守住留下的机制
   ok(!/function drawSongxing\(/.test(html) && !/function drawRipple\(/.test(html)
      && !/RIPPLE_SRC/.test(html) && !/_sxMeteors/.test(html) && !/sig-stars|sig-ripple/.test(html),
      '下线的松星与波纹已删净（绘制函数 / 粒子 / 签名 / 分派都不留死代码）');
   ok(/const CL = \[\[0\.28,0\.34,0\.115\]/.test(html)
      && /b\.group!==a\.group/.test(html),
      '粒子改为三处不等密度簇 + 深度视差，连线只在簇内');
   ok(/float grad = fbm4\(p \* 2\.4 \+ uLight/.test(html)
      && /center \+ bend \+ drift/.test(html),
      '极光改为有曲率会汇聚的帘幕，uLight 不再只是声明不读取');
   // —— 体验回归修复的门禁 ——
   ok(/function chartIndexAt\(/.test(html)
      && !/const g = canvas\.__chart, hover = g\.hover;/.test(html)
      && /const idx = chartIndexAt\(canvas, e\.clientX\)/.test(html)
      && /const tickN = max <= 3 \? max : 3;/.test(html)
      && /if\(x \+ tw\/2 \+ 4 > _keepRight\) continue;/.test(html),
      '趋势图：触屏 tap 按坐标取日（不再依赖只在鼠标移动时更新的 hover）；纵轴刻度不重复、日期标签不挤叠');
   ok(/if\(!syncBrowseAfterDelete\(qid\)\) renderAll\(\); else renderStatsBar\(\);/.test(html),
      '浏览页删题走局部更新时也刷新顶部统计条（否则题目/未学计数停在旧值）');
   ok(/from===Views\.GRILL \? \[\[Views\.GRILL,'拷打'\],\['', VIEW_NAMES\.practice\]\]/.test(html)
      && /browseFrom===Views\.SEARCH && searchTerm\.trim\(\)/.test(html),
      '面包屑父级跟实际入口走（拷打→八股/刷题、搜索→题目浏览），不再一律写「文档」');
   ok(/<div class="sr-item" role="button" tabindex="0" data-jump=/.test(html)
      && !/<div class="qt" role="button" tabindex="0" data-jump=/.test(html)
      && /inSel = r\.intersectsNode \? r\.intersectsNode\(e\.target\)/.test(html),
      '搜索结果整张卡片可点（此前只有标题文字响应，点摘要/空白无反应）；拖选摘要文字松手不误跳转');
   ok(/id="addDocBtn"/.test(html) && /id="addDocModal"/.test(html)
      && /function openAddDocModal\(\)/.test(html) && /function submitAddDoc\(\)/.test(html)
      && /DOCS\.some\(d=>d\.title === title\)/.test(html)
      && /DOCS\.push\(doc\);[\s\S]{0,120}Store\.saveOrder\(ORDER\);/.test(html)
      && /c\.querySelector\('#addDocBtn'\)\.onclick = openAddDocModal;/.test(html)
      && (html.match(/\[\$\('#addModal'\), \$\('#editModal'\), \$\('#addDocModal'\), \$\('#dataModal'\), \$\('#warReportModal'\)\]/g) || []).length === 2
      && !/从零新建一篇文档|（或新建文档）/.test(html),
      '文档主页有「添加文档」：可新建空白文档（同名拦截、落库并入序），弹窗接入 Esc/返回键关闭');
   ok(/document\.documentElement\.classList\.toggle\('reduce-motion', on\)/.test(html),
      'invalidateReduceMotion 按系统实际偏好同步 class（旧实现无条件 remove）');
   ok(/if\(!\(imported === 1 && !failed && jsonOk === 1\)\)\{/.test(html),
      '单文件 JSON 导入不再同时弹两条内容重叠的成功提示');
   ok(/const TOAST_ACTION_MS = 6000;/.test(html)
      && /const TOAST_DONE_MS = 1800;/.test(html)
      && /if\(window\.matchMedia && window\.matchMedia\('\(hover:hover\)'\)\.matches\)\{\s*\n\s*el\.addEventListener\('pointerenter'/.test(html)
      && !/触屏没有 pointerenter/.test(html)
      && /addEventListener\('focusin'/.test(html) && /addEventListener\('focusout'/.test(html)
      && /className = 't-bar'/.test(html)
      && /bar\.animate\(\[\{transform:'scaleX\(1\)'\},\{transform:'scaleX\(0\)'\}\]/.test(html)
      && /return '已撤销删除'/.test(html) && !/toast\('已撤销删除'\)/.test(html),
      '提示条「边缘回执」：悬停/键盘焦点都暂停剩余倒计时且触屏不受影响，撤销类提示 6s 带倒计时细线，撤销后原地变成功回执（不另弹一条）');
   ok(/#soundToggle \.sw\{/.test(html)
      && /#soundToggle\[aria-pressed="true"\] \.sw > i\{transform:translateX\(12px\)/.test(html)
      && /class="sw" aria-hidden="true"><i><\/i><\/span><span class="sw-txt">答题音效：开<\/span>/.test(html)
      && /if\(t\) t\.textContent = label; else b\.appendChild\(document\.createTextNode\(label\)\)/.test(html),
      '答题音效开关升级为带弹簧球钮的拨动开关（保留 aria-pressed 语义与开/关文案；只改文案不重建节点，过渡才有起始帧）');
   ok(/const e = 1 - Math\.pow\(1-k, 3\);\s*\/\/ easeOutCubic/.test(html)
      && /el\._numSettle = el\.animate\(\[/.test(html)
      && /getComputedStyle\(el\)\.display === 'inline'/.test(html),
      '数字滚动保持 easeOutCubic + 落位阻尼回弹（过冲只作用在 transform，不改数值；行内数字跳过回弹）');
   // —— 借鉴 xiaxia-motion-library 的交互设计（期 18/28/35/38 等）——
   ok(/id="chartCanvas" role="img" tabindex="0"/.test(html)
      && /function revealChartLine\(/.test(html)
      && /if\(view !== Views\.OVERVIEW \|\| cur !== canvas \|\| !canvas\.isConnected\) return;/.test(html)
      && /e\.key === 'ArrowLeft' \|\| e\.key === 'ArrowRight'/.test(html)
      && /function chartDayAt\(g, idx\)/.test(html)
      && /ctx\.rect\(padL - 4, padT - 8, \(W - padL - padR\) \* rev \+ 4, chartH \+ 16\)/.test(html),
      '趋势图：折线描线显现 + 画布可聚焦用 ←/→/Home/End 查数、Enter 详情、Esc 取消（复用 chartDayAt 口径）');
   ok(/class="sk-hint" aria-hidden="true">\/<\/span>/.test(html)
      && /function paintSearchSel\(/.test(html)
      && /\.sr-item\.sel\{border-color:var\(--accent\)\}/.test(html)
      && /_searchSel = _searchSel < 0 \? \(e\.key==='ArrowDown' \? 0 : _sItems\.length - 1\)/.test(html),
      '搜索：桌面显示 / 快捷键提示；搜索结果支持 ↑/↓ 键盘选中 + Enter 打开，选中行只亮描边');
   ok(/id="soundEq" aria-hidden="true"><i><\/i><i><\/i><i><\/i><i><\/i><\/span>/.test(html)
      && /\.eq\{display:inline-flex/.test(html)
      && /delay:i\*260/.test(html),
      '试听四档：四根音量谱柱按 AGAIN→HARD→GOOD→EASY 排程同拍跳动');
   ok(/btn\.animate\(\[\{transform:'scale\(1\)'\},\{transform:'scale\(1\.22\)',offset:\.35\}/.test(html)
      && /ico\.animate\(\[\{transform:'scale\(\.6\)'\},\{transform:'scale\(1\.18\)',offset:\.45\}/.test(html),
      '标记掌握点亮星标 / 撤销原地回执的图标都做轻量落位回弹（只动 transform）');
   // 天气主题：失败提示按 warn/error 分色（旧写法走默认 success 绿勾）；IP 定位三家并发；离线不空等
   ok(/没能获取天气，先用默认效果（多云）',\s*\{ type: wxHasData\(\) \? 'error' : 'warn' \}/.test(html)
      && /const tasks = WX_IP_PROVIDERS\.map\(url => wxFetchJson\(url, 5000\)/.test(html)
      && /navigator\.onLine === false/.test(html)
      && /if\(currentTheme !== 'weather'\) return;[\s\S]{0,200}天气已更新/.test(html),
      '天气主题：失败提示按「无缓存=警告 / 沿用缓存=错误」分色，等待定位/刷新期间切走不弹过期提示；IP 定位并发先到先得');
   // 本地新建的空文档走普通卡（不能标成「待导入」）；仅种子里的空壳占位走紧凑卡
   ok(/const docForm = d => \(\(d\.questions && d\.questions\.length\) \|\| d\.source === '本地'\) \? 'normal' : 'empty'/.test(html)
      && /tot \? `\$\{dp\}% 已过（\$\{passed\}\/\$\{tot\}）/.test(html)
      && /暂无题目 · 点开添加/.test(html),
      '「添加文档」新建的空白文档用普通卡（显示「暂无题目 · 点开添加」），不再被标成「待导入」');
   const manifestSrc = fs.readFileSync(path.join(ROOT, 'android/app/src/main/AndroidManifest.xml'), 'utf8');
   ok(/android\.permission\.VIBRATE/.test(manifestSrc),
      'AndroidManifest 声明 VIBRATE：WebView 的 navigator.vibrate 需要它，缺了触觉回执静默失效');
   // 原生主题背景必须写 windowBackground，而不是 android:background（后者会成为所有原生 View 的默认背景，
   // 长按选字时把系统的选区工具条刷成一大片近黑矩形 —— 用户实测的「选中文字一大片黑框框」）
   const stylesSrc = fs.readFileSync(path.join(ROOT, 'android/app/src/main/res/values/styles.xml'), 'utf8');
   ok(/<item name="android:windowBackground">@color\/startupWindowBg<\/item>/.test(stylesSrc)
      && /<item name="android:background">@null<\/item>/.test(stylesSrc)
      && !/<item name="android:background">@color/.test(stylesSrc),
      'AppTheme.NoActionBar 用 android:windowBackground 设窗口底色，android:background 保持 @null（防系统选区工具条被刷成黑块）');
}

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail === 0 ? 0 : 1);
