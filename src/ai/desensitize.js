'use strict';
/**
 * 发送前脱敏 + 回填（v2 §6.4）。
 *
 * - 占位符词表：[NAME] / [ID] / [PHONE] / [ADDR] / [NO]
 *   同一类型出现多个不同原值时，后续占位符追加序号（[NAME2]、[NAME3]…），保证回填精确、不会串值
 * - 替换范围：成员姓名（任务关联成员 + 库内其它成员名）、证件号（15 / 18 位）、手机号（1[3-9]\d{9}）、
 *   地址（省 / 市 / 区 / 县 / 路 / 街 / 号 / 室 等模式，地址内可含单个空格，如「1 号院」）、各类编号（门诊号 / 住院号 / 检查号 / 发票号 / 样本号 / 保单号 等）
 * - 映射只存在调用方传入的 session 对象里（内存），不落盘、不入库、不写日志；session 生命周期由调用方按 job 管理
 * - 开关由调用方决定（settings.ai_desensitize，默认开启）；关闭时 mask / unmask 均为原样返回
 */

const PLACEHOLDERS = { name: 'NAME', id: 'ID', phone: 'PHONE', addr: 'ADDR', no: 'NO' };

/* ------------------------------ 规则 ------------------------------ */

const NO_LABELS = [
  '门诊号', '住院号', '检查号', '化验单号', '发票号码', '发票号', '样本号', '标本号',
  '病案号', '影像号', '申请单号', '流水号', '就诊卡号', '就诊号', '编号',
  '保单号', '医保卡号', '医保号', '社保号',
].sort((a, b) => b.length - a.length);

/** 带标签的编号：标签 + 可选冒号空白 + 4~24 位字母数字连字符 */
const NO_RE = new RegExp(`(?:${NO_LABELS.join('|')})[:：\\s]*[A-Za-z0-9][A-Za-z0-9-]{3,23}`, 'g');

/** 证件号：18 位（末位可为 X）或 15 位，前后不接字母数字 */
const ID_RE = /(?<![0-9A-Za-z])(?:[1-9]\d{16}[0-9Xx]|[1-9]\d{14})(?![0-9A-Za-z])/g;

/** 手机号 */
const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;

const CJK = '\\u4e00-\\u9fa5';
/** 地址内允许的空白：仅单个半角/全角空格或制表符（不含换行，避免跨行吞内容） */
const SP = '[ \\t\\u3000]';
/** 门牌 / 房间单位词 */
const UNITW = '(?:号楼|号院|单元|栋|幢|层|弄|院|号|室|楼)';
/**
 * 空格后必须仍「像地址」，地址才会越过该空格继续匹配。
 * 否则地址在此截断，避免把「尿酸 458」「联系电话」「性别」这类后文吞掉。
 */
const CONT = `(?:[0-9A-Za-z]|[${CJK}]{0,2}${UNITW})`;
/** 地址字符：非空白非分隔符，或「后接地址线索的单个空格」 */
const ACHAR = `(?:[^\\s，。；、,.;:：()（）\\[\\]【】]|${SP}(?=${CONT}))`;
const ROAD = '(?:路|街|巷|弄|大道|胡同|村|镇|乡)';
/** 门牌（允许数字与单位词之间夹一个空格，如「1 号院」「2 单元」） */
const DOOR = `\\d{1,5}${SP}?${UNITW}`;
/** 门牌链：1 号院 → 2 单元 → 301（门牌可连续出现，尾随纯房号） */
const DOOR_CHAIN = `${DOOR}(?:${ACHAR}{0,3}?${DOOR}){0,3}(?:${SP}\\d{1,5})?`;

/** 带标签的地址（地址体允许单个空格，遇到非地址词/换行/句末标点即停止） */
const ADDR_LABEL_RE = new RegExp(
  `(?:家庭住址|现住址|通讯地址|户籍地|住址|地址)\\s*[:：]?\\s*${ACHAR}{3,40}`, 'g');

/** 地址：行政区划 + 道路（+ 门牌）/ 道路（+ 门牌）/ 纯门牌 */
const ADDR_RE = new RegExp([
  `(?:[${CJK}]{2,6}(?:省|市|区|县)){1,3}${ACHAR}{0,14}?${ROAD}(?:${ACHAR}{0,12}?${DOOR_CHAIN})?`,
  `[${CJK}A-Za-z0-9]{2,14}${ROAD}(?:${ACHAR}{0,12}?${DOOR_CHAIN})?`,
  DOOR_CHAIN,
].join('|'), 'g');

/* ------------------------------ session ------------------------------ */

/**
 * @param {{names?: string[], enabled?: boolean}} [o]
 * @returns {{enabled:boolean, names:string[], map:Map<string,string>, byOriginal:Map<string,string>, counters:Map<string,number>}}
 */
function createSession(o = {}) {
  const names = [];
  const seen = new Set();
  for (const raw of (Array.isArray(o.names) ? o.names : [])) {
    const n = String(raw || '').trim();
    if (n.length < 2 || seen.has(n)) continue;      // 单字名会误伤正文，不做替换
    seen.add(n);
    names.push(n);
  }
  names.sort((a, b) => b.length - a.length);         // 长名优先，避免「张三」先于「张三丰」被替换
  return {
    enabled: o.enabled !== false,
    names,
    map: new Map(),          // 占位符 → 原值
    byOriginal: new Map(),   // `${type}\u0000${原值}` → 占位符
    counters: new Map(),     // type → 已分配序号
  };
}

function tokenFor(session, type, original) {
  const key = `${type}\u0000${original}`;
  const hit = session.byOriginal.get(key);
  if (hit) return hit;
  const n = (session.counters.get(type) || 0) + 1;
  session.counters.set(type, n);
  const token = `[${PLACEHOLDERS[type]}${n === 1 ? '' : n}]`;
  session.byOriginal.set(key, token);
  session.map.set(token, original);
  return token;
}

/* ------------------------------ mask / unmask ------------------------------ */

/**
 * 脱敏：把文本中的敏感片段替换成占位符，并登记映射。
 * @param {ReturnType<typeof createSession>|null} session
 * @param {string} text
 */
function maskText(session, text) {
  let out = String(text ?? '');
  if (!session || !session.enabled || !out) return out;
  out = out.replace(NO_RE, (m) => tokenFor(session, 'no', m));
  out = out.replace(ADDR_LABEL_RE, (m) => tokenFor(session, 'addr', m));
  out = out.replace(ID_RE, (m) => tokenFor(session, 'id', m));
  out = out.replace(PHONE_RE, (m) => tokenFor(session, 'phone', m));
  out = out.replace(ADDR_RE, (m) => tokenFor(session, 'addr', m));
  for (const name of session.names) {
    if (!out.includes(name)) continue;
    out = out.split(name).join(tokenFor(session, 'name', name));
  }
  return out;
}

/**
 * 回填：把占位符还原成原值（容忍模型把 [NAME2] 写成 [NAME_2] / [NAME-2] / [NAME 2]）。
 * @param {ReturnType<typeof createSession>|null} session
 * @param {string} text
 */
function unmaskText(session, text) {
  let out = String(text ?? '');
  if (!session || !session.enabled || !out) return out;
  out = out.replace(/\[(NAME|ID|PHONE|ADDR|NO)[_\-\s]?(\d+)\]/gi, (m, t, n) => `[${t.toUpperCase()}${n}]`);
  const tokens = [...session.map.keys()].sort((a, b) => b.length - a.length);
  for (const tok of tokens) {
    if (!out.includes(tok)) continue;
    out = out.split(tok).join(session.map.get(tok));
  }
  return out;
}

/**
 * 对 OpenAI 消息数组的文本部分脱敏（图片 data URL 等非文本部分原样透传，不改动）。
 * @param {ReturnType<typeof createSession>|null} session
 * @param {Array} messages
 */
function maskMessages(session, messages) {
  if (!session || !session.enabled || !Array.isArray(messages)) return messages;
  return messages.map((m) => {
    if (!m || typeof m !== 'object') return m;
    if (typeof m.content === 'string') return { ...m, content: maskText(session, m.content) };
    if (Array.isArray(m.content)) {
      return {
        ...m,
        content: m.content.map((part) => (part && part.type === 'text' && typeof part.text === 'string'
          ? { ...part, text: maskText(session, part.text) }
          : part)),
      };
    }
    return m;
  });
}

/**
 * 深度回填：对对象 / 数组里的所有字符串做占位符还原（用于模型返回的 JSON 结构）。
 * 不修改入参，返回新值。
 * @param {ReturnType<typeof createSession>|null} session
 * @param {*} value
 */
function unmaskDeep(session, value) {
  if (!session || !session.enabled) return value;
  if (typeof value === 'string') return unmaskText(session, value);
  if (Array.isArray(value)) return value.map((v) => unmaskDeep(session, v));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = unmaskDeep(session, v);
    return out;
  }
  return value;
}

/**
 * 流式增量回填：占位符可能被切在两个 chunk 之间，因此保留「最后一个未闭合的 [」及其后内容，
 * 其余部分立即回填输出；flush() 时把尾巴一次性回填。
 * @param {ReturnType<typeof createSession>|null} session
 * @returns {{push:(chunk:string)=>string, flush:()=>string}}
 */
function createStreamUnmasker(session) {
  let buf = '';
  return {
    push(chunk) {
      buf += String(chunk ?? '');
      const lastOpen = buf.lastIndexOf('[');
      if (lastOpen >= 0 && buf.indexOf(']', lastOpen) < 0) {
        const head = buf.slice(0, lastOpen);
        buf = buf.slice(lastOpen);
        return head ? unmaskText(session, head) : '';
      }
      const out = buf ? unmaskText(session, buf) : '';
      buf = '';
      return out;
    },
    flush() {
      const out = buf ? unmaskText(session, buf) : '';
      buf = '';
      return out;
    },
  };
}

module.exports = {
  PLACEHOLDERS,
  NO_RE,
  ADDR_LABEL_RE,
  ID_RE,
  PHONE_RE,
  ADDR_RE,
  createSession,
  maskText,
  unmaskText,
  maskMessages,
  unmaskDeep,
  createStreamUnmasker,
};
