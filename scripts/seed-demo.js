'use strict';
/**
 * M3 演示数据种子（零依赖；全部经 HTTP 接口造数，走真实 ACL / FTS / 审计路径）。
 *
 * 用法：
 *   node scripts/seed-demo.js [--data-dir <dir>] [--manifest <file>] [--port <n>] [--reset]
 *
 * - --data-dir：演示库目录，默认 <项目根>/data-demo（**不会**落到真实库 data/）
 * - --manifest：占位符清单，默认 <项目根>/tools/m3/out/demo.json
 *                （tools/m3/impl.js 的 resolveRoute 按 1-based 下标解析 {member:N}/{record:N}/{indicator:N}/{share:TOKEN}）
 * - --port：进程内 HTTP 端口，默认 0（随机）
 * - --reset：先清空 --data-dir 再重建（只允许删项目根内、目录名不是 data 的演示目录）
 *
 * 幂等：不带 --reset 重复执行时，若库内已有 demo_seeded 标记（settings.demo_seeded = '1'）则跳过造数，
 *       只重新读取并输出 manifest；分享明文 token 仅创建时返回一次，因此沿用上次 manifest 里的 token。
 *
 * 注意（P06 核对页）：AI 任务需先配置 AI 再跑识别，本脚本**不调用 AI 接口**（未配置会 400），
 *       manifest.jobs 输出空数组 []；P06 验收需先配置 AI 并跑一次识别，或后续用真实 job id 覆盖 manifest.jobs。
 *
 * 演示口令 password123 是测试夹具既有约定，仅用于演示库；本脚本不读写任何真实密钥。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');                 // 不依赖 src/config（它要等 DATA_DIR 就位后才能 require）
const OWNER_USERNAME = 'kyson';
const VIEWER_USERNAME = 'viewer1';
const DEMO_PASSWORD = 'password123';                        // 夹具既有约定（非真实密钥）
const { today, addDays } = require('../src/util/dates');    // 纯日期工具，不 require config

/* ------------------------------ 命令行参数 ------------------------------ */
const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes('--' + name);
function opt(name, def) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
}

const DATA_DIR = path.resolve(ROOT, opt('data-dir', 'data-demo'));
const MANIFEST_PATH = path.resolve(ROOT, opt('manifest', path.join('tools', 'm3', 'out', 'demo.json')));
const PORT = (() => {
  const n = Number(opt('port', '0'));
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : 0;
})();
const RESET = hasFlag('reset');

const TODAY = today();

/** 脚本内的可控失败（打印一行错误并以退出码 1 结束） */
class SeedError extends Error {}
function die(msg) { throw new SeedError(msg); }

/**
 * DATA_DIR 安全校验（删除 / 写入前必须通过）：
 * - 目录名不得为 data（真实数据库目录，受保护）
 * - 必须位于项目根之内（防止误删 / 误写项目外目录）
 * - 不得指向项目源码目录（含 package.json 或 src 的目录）
 */
function assertSafeDataDir(dir) {
  const base = path.basename(dir).toLowerCase();
  const rel = path.relative(ROOT, dir);
  if (base === 'data') {
    die(`拒绝执行：--data-dir 指向真实数据库目录（目录名 data 受保护）：${dir}\n`
      + `  请使用演示专用目录（默认 ${path.join(ROOT, 'data-demo')}）`);
  }
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    die(`拒绝执行：--data-dir 必须在项目根 ${ROOT} 之内，当前为 ${dir}`);
  }
  if (fs.existsSync(path.join(dir, 'package.json')) || fs.existsSync(path.join(dir, 'src'))) {
    die(`拒绝执行：--data-dir 指向项目源码目录，当前为 ${dir}`);
  }
}

/* --------------------- 进程内 HTTP 服务（照抄 test/_helper.js 的 startServer） --------------------- */
function startServer() {
  const config = require('../src/config');
  const dbLayer = require('../src/db');
  const { handle } = require('../src/routes');
  const { sendJSON } = require('../src/http');

  config.ensureDirs();
  dbLayer.migrate();

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    Promise.resolve()
      .then(async () => {
        if (!u.pathname.startsWith('/api/')) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('未找到');
          return;
        }
        const handled = await handle(req, res, u);
        if (!handled) sendJSON(res, 404, { error: '接口不存在' });
      })
      .catch((e) => {
        try { sendJSON(res, e && e.status ? e.status : 500, { error: (e && e.message) || '服务器内部错误' }); } catch { /* 已响应 */ }
      });
  });

  return new Promise((resolve) => {
    server.listen(PORT, '127.0.0.1', () => {
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve({
        baseUrl,
        server,
        get db() { return dbLayer.getDb(); },
        async close() {
          try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* 忽略 */ }
          await new Promise((r) => server.close(r));
          dbLayer.close();
        },
      });
    });
  });
}

/** 带 Cookie 罐的请求客户端（照抄 test/_helper.js 的 makeClient） */
function makeClient(baseUrl) {
  const jar = new Map();
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

  async function raw(method, urlPath, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    const ck = cookieHeader();
    if (ck) headers.cookie = ck;
    let body;
    if (opts.body !== undefined) {
      if (Buffer.isBuffer(opts.body) || typeof opts.body === 'string') {
        body = opts.body;
      } else {
        body = JSON.stringify(opts.body);
        if (!headers['content-type']) headers['content-type'] = 'application/json';
      }
    }
    const res = await fetch(baseUrl + urlPath, { method, headers, body });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of setCookies) {
      const [pair, ...attrs] = c.split(';');
      const i = pair.indexOf('=');
      if (i <= 0) continue;
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      const maxAgeAttr = attrs.find((a) => /^\s*max-age\s*=/i.test(a));
      const maxAge = maxAgeAttr ? Number(maxAgeAttr.split('=')[1]) : null;
      if (value === '' || (maxAge !== null && maxAge <= 0)) jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  }

  async function json(method, urlPath, opts = {}) {
    const res = await raw(method, urlPath, opts);
    const text = await res.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = text; }
    }
    return { status: res.status, data, text, headers: res.headers };
  }

  return { raw, json, jar, cookieHeader };
}

/** 调接口并断言状态码 */
async function api(client, method, url, body, expect) {
  const r = await client.json(method, url, body === undefined ? {} : { body });
  if (expect !== undefined && r.status !== expect) {
    throw new SeedError(`${method} ${url} 期望 ${expect}，实际 ${r.status}：${String(r.text).slice(0, 300)}`);
  }
  return r.data;
}

/** 流式上传原件（query: member_id / record_id / doc_kind / page_count；header: X-File-Name） */
async function upload(client, { member_id, record_id, doc_kind, page_count, description, name, content, contentType }) {
  const qs = new URLSearchParams({ member_id: String(member_id) });
  if (record_id) qs.set('record_id', String(record_id));
  if (doc_kind) qs.set('doc_kind', doc_kind);
  if (page_count !== undefined) qs.set('page_count', String(page_count));
  if (description) qs.set('description', description);
  const r = await client.json('POST', `/api/upload?${qs.toString()}`, {
    body: content,
    headers: { 'x-file-name': encodeURIComponent(name), 'content-type': contentType },
  });
  if (r.status !== 201) throw new SeedError(`上传失败 ${name}：${r.status} ${String(r.text).slice(0, 200)}`);
  return r.data;
}

/* ------------------------------ 程序内生成的最小附件字节 ------------------------------ */

/** 1×1 透明 PNG（70 字节固定字节，不依赖外部文件） */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** 生成最小合法 PDF（单页 + 正确 xref 偏移 + %%EOF；纯 ASCII 内容，零依赖） */
function minimalPdf(title) {
  const content = `BT /F1 16 Tf 56 780 Td (${title}) Tj ET\n`
    + 'BT /F1 11 Tf 56 750 Td (Demo data generated by scripts/seed-demo.js) Tj ET';
  const parts = [];
  let len = 0;
  const push = (s) => { const b = Buffer.from(s, 'latin1'); parts.push(b); len += b.length; };
  const offsets = [];
  const obj = (body) => { offsets.push(len); push(`${offsets.length} 0 obj\n${body}\nendobj\n`); };

  push('%PDF-1.4\n');
  obj('<< /Type /Catalog /Pages 2 0 R >>');
  obj('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  obj('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>');
  obj(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  obj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  const xrefAt = len;
  let xref = `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) xref += `${String(o).padStart(10, '0')} 00000 n \n`;
  push(xref);
  push(`trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);
  return Buffer.concat(parts);
}

/* ------------------------------ 演示数据定义（全部虚构） ------------------------------ */

/** 4 位成员（notes 取自原型 P03/P04 的既往史文案） */
const MEMBER_SPECS = [
  { name: '郑建东', gender: '男', birth_date: '1984-03-12', relationship: '本人', notes: '既往史：高血压 5 年（缬沙坦 80mg/日）｜无手术史｜无药物过敏' },
  { name: '林素华', gender: '女', birth_date: '1986-07-08', relationship: '配偶', notes: '甲状腺结节 3 类（半年随访）' },
  { name: '郑小雨', gender: '女', birth_date: '2017-05-20', relationship: '女儿', notes: '既往哮喘史；视力筛查待复查' },
  { name: '郑桂芳', gender: '女', birth_date: '1958-11-02', relationship: '母亲', notes: '糖尿病 2 型；复诊已逾期 5 天' },
];

/**
 * 病历（首个元素即 manifest.records[0]，P07 用 {record:1}：必须有附件 + 指标 + 费用）。
 * labs[].indicator 对应指标字典 name_std；缺省（无 indicator）即「待归一」（indicator_id = null）。
 * report_date 缺省取病历 visit_date；所有指标 confirmed = 1（P10 趋势只取 confirmed = 1）。
 */
const RECORD_SPECS = [
  {
    key: 'jd_2026_exam',
    member: '郑建东',
    body: {
      category: '检查报告',
      title: '2026 年度体检（生化全套 + 血常规）',
      visit_date: '2026-12-20',
      hospital: '美年大健康',
      department: '体检中心',
      exam_item: '生化全套',
      chief_complaint: '年度健康体检',
      findings: '尿酸 458 umol/L 偏高；LDL-C 3.42 mmol/L 偏高；TC 5.8 mmol/L 偏高；'
        + '血压 136/88 mmHg；右肺上叶微结节 3mm（较前无变化）；轻度脂肪肝。',
      diagnosis: '1. 高尿酸血症 —— 建议低嘌呤饮食，一个月后复查\n'
        + '2. 高脂血症（TC、LDL-C 升高）—— 心内科随诊，评估干预\n'
        + '3. 右肺上叶微结节（3mm）—— 较前无变化，年度随访\n'
        + '4. 轻度脂肪肝 —— 减重与运动干预\n'
        + '5. 血压 136/88 mmHg（服药中）—— 控制尚可',
      treatment: '低嘌呤饮食、减重与运动干预；3 个月后复查生化。',
      notes: '报告共 26 页，原件已归档（虚构演示数据）。',
      next_visit_date: addDays(TODAY, 20),      // 30 天内 → 橙色复诊提醒
      verified: 1,
    },
    files: [
      {
        name: '2026-12-20 体检 美年大健康 郑建东.pdf', doc_kind: '报告', page_count: 26,
        description: '2026 年度体检报告原件', pdfTitle: 'Health Check Report 2026-12-20', contentType: 'application/pdf',
      },
      {
        name: 'CT_2026-12-15 市一院 郑建东.png', doc_kind: '影像', page_count: 1,
        description: '胸部 CT 影像截图（演示）', kind: 'png', contentType: 'image/png',
      },
    ],
    labs: [
      { indicator: '尿酸', indicator_raw: '血清尿酸 UA', value_num: 458, unit: 'umol/L', ref_low: 208, ref_high: 428, flag: 'high', abnormal_note: '偏高，建议低嘌呤饮食' },
      { indicator: '低密度脂蛋白胆固醇', indicator_raw: 'LDL-C', value_num: 3.42, unit: 'mmol/L', ref_low: 0, ref_high: 3.12, flag: 'high', abnormal_note: '偏高，心内科随诊' },
      { indicator: '总胆固醇', indicator_raw: 'TC 总胆固醇', value_num: 5.80, unit: 'mmol/L', ref_low: 0, ref_high: 5.2, flag: 'high' },
      { indicator: '血糖', indicator_raw: 'GLU 葡萄糖', value_num: 5.4, unit: 'mmol/L', ref_low: 3.9, ref_high: 6.1, flag: 'normal' },
      { indicator: '血红蛋白', indicator_raw: 'HGB 血红蛋白', value_num: 152, unit: 'g/L', ref_low: 130, ref_high: 175, flag: 'normal' },
      { indicator: '肌酐', indicator_raw: 'CREA 肌酐', value_num: 84, unit: 'umol/L', ref_low: 57, ref_high: 97, flag: 'normal' },
      // 待归一（indicator_id = null）→ P09「待归一」分组
      { indicator_raw: '尿比重', value_text: '1.020', unit: '', ref_text: '-', flag: 'normal' },
      { indicator_raw: '间接胆红素', value_num: 7.8, unit: 'umol/L', ref_text: '', flag: 'normal' },
    ],
  },
  {
    key: 'jd_2026_07_biochem',
    member: '郑建东',
    body: {
      category: '化验',
      title: '生化全套（2026-07 复查）',
      visit_date: '2026-07-10',
      hospital: '市第一人民医院',
      department: '检验科',
      exam_item: '生化全套',
      findings: '尿酸 436 umol/L；LDL-C 3.20 mmol/L；TC 5.40 mmol/L；血糖 5.3 mmol/L；血红蛋白 150 g/L。',
      diagnosis: '高尿酸血症、高脂血症（较 3 月上升）。',
      treatment: '继续低嘌呤饮食，3 个月后复查。',
      verified: 1,
    },
    labs: [
      { indicator: '尿酸', indicator_raw: '血清尿酸 UA', value_num: 436, unit: 'umol/L', ref_low: 208, ref_high: 428, flag: 'high' },
      { indicator: '低密度脂蛋白胆固醇', indicator_raw: 'LDL-C', value_num: 3.20, unit: 'mmol/L', ref_low: 0, ref_high: 3.12, flag: 'high' },
      { indicator: '总胆固醇', indicator_raw: 'TC 总胆固醇', value_num: 5.40, unit: 'mmol/L', ref_low: 0, ref_high: 5.2, flag: 'high' },
      { indicator: '血糖', indicator_raw: 'GLU 葡萄糖', value_num: 5.3, unit: 'mmol/L', ref_low: 3.9, ref_high: 6.1, flag: 'normal' },
      { indicator: '血红蛋白', indicator_raw: 'HGB 血红蛋白', value_num: 150, unit: 'g/L', ref_low: 130, ref_high: 175, flag: 'normal' },
    ],
  },
  {
    key: 'jd_2026_03_biochem',
    member: '郑建东',
    body: {
      category: '化验',
      title: '生化全套（2026-03 初查）',
      visit_date: '2026-03-15',
      hospital: '市第一人民医院',
      department: '检验科',
      exam_item: '生化全套',
      findings: '尿酸 412 umol/L；LDL-C 2.96 mmol/L；TC 5.10 mmol/L；血糖 5.1 mmol/L；血红蛋白 148 g/L。',
      diagnosis: '血脂、尿酸尚在参考范围内，建议年度复查。',
      verified: 0,                                   // 待核对（P02 待核对卡 / P06 核对页）
    },
    labs: [
      { indicator: '尿酸', indicator_raw: '血清尿酸 UA', value_num: 412, unit: 'umol/L', ref_low: 208, ref_high: 428, flag: 'normal' },
      { indicator: '低密度脂蛋白胆固醇', indicator_raw: 'LDL-C', value_num: 2.96, unit: 'mmol/L', ref_low: 0, ref_high: 3.12, flag: 'normal' },
      { indicator: '总胆固醇', indicator_raw: 'TC 总胆固醇', value_num: 5.10, unit: 'mmol/L', ref_low: 0, ref_high: 5.2, flag: 'normal' },
      { indicator: '血糖', indicator_raw: 'GLU 葡萄糖', value_num: 5.1, unit: 'mmol/L', ref_low: 3.9, ref_high: 6.1, flag: 'normal' },
      { indicator: '血红蛋白', indicator_raw: 'HGB 血红蛋白', value_num: 148, unit: 'g/L', ref_low: 130, ref_high: 175, flag: 'normal' },
    ],
  },
  {
    key: 'jd_2026_11_followup',
    member: '郑建东',
    body: {
      category: '就诊记录',
      title: '高血压复诊',
      visit_date: '2026-11-05',
      hospital: '市第一人民医院',
      department: '心内科',
      doctor: '王海涛',
      chief_complaint: '血压控制随访，偶有晨起头胀。',
      findings: '诊室血压 138/86 mmHg，心率 76 次/分。',
      diagnosis: '原发性高血压 2 级（服药中，控制尚可）。',
      treatment: '继续缬沙坦 80mg/日，低盐饮食，规律监测血压。',
      next_visit_date: addDays(TODAY, -5),           // 早于今天 → 逾期（红）
      verified: 1,
    },
  },
  {
    key: 'ls_2026_02_exam',
    member: '林素华',
    body: {
      category: '体检报告',
      title: '2026 年度体检报告',
      visit_date: '2026-02-10',
      hospital: '美年大健康',
      department: '体检中心',
      exam_item: '年度体检',
      findings: '甲状腺右叶结节 6mm（TI-RADS 3 类）；乳腺、肝胆胰脾未见异常；血压 112/72 mmHg。',
      diagnosis: '1. 甲状腺结节 3 类，建议半年随访\n2. 其余未见明显异常',
      treatment: '半年后复查甲状腺超声。',
      verified: 1,
    },
  },
  {
    key: 'ls_2026_06_thyroid_us',
    member: '林素华',
    body: {
      category: '检查报告',
      title: '甲状腺超声复查',
      visit_date: '2026-06-18',
      hospital: '美年大健康',
      department: '超声科',
      exam_item: '甲状腺超声',
      findings: '甲状腺右叶结节 6mm，边界清，形态规则，纵横比 < 1；颈部淋巴结未见异常。',
      diagnosis: '甲状腺结节 3 类（TI-RADS 3），较前无变化。',
      treatment: '半年后复查超声。',
      next_visit_date: addDays(TODAY, 15),           // 30 天内 → 橙色复诊提醒
      verified: 1,
    },
    files: [
      {
        name: '甲状腺超声复查 2026-06-18 林素华.pdf', doc_kind: '报告', page_count: 2,
        // P14：description 含「甲状腺结节」→ 搜「结节」file 分组 ≥ 1 命中
        description: '甲状腺结节超声复查报告（TI-RADS 3 类）', pdfTitle: 'Thyroid Ultrasound 2026-06-18', contentType: 'application/pdf',
      },
    ],
    labs: [
      // P14：不传 indicator → indicator_id = null（待归一）；indicator_raw 进 FTS title → 搜「结节」indicator 分组 ≥ 1
      { indicator_raw: '甲状腺结节最大径', value_text: '3', unit: 'mm', flag: 'normal', report_date: '2026-06-18' },
    ],
  },
  {
    key: 'ls_2026_06_thyroid_lab',
    member: '林素华',
    body: {
      category: '化验',
      title: '甲功五项（2026-06）',
      visit_date: '2026-06-18',
      hospital: '美年大健康',
      department: '检验科',
      exam_item: '甲功五项',
      findings: 'TSH 4.8 mIU/L 偏高；FT4 15.2 pmol/L；FT3 4.6 pmol/L。',
      diagnosis: '亚临床甲状腺功能减退（TSH 轻度升高）。',
      verified: 0,                                   // 待核对
    },
    labs: [
      { indicator: '促甲状腺激素', indicator_raw: 'TSH', value_num: 4.8, unit: 'mIU/L', ref_low: 0.27, ref_high: 4.2, flag: 'high', abnormal_note: '轻度升高，建议复查' },
      { indicator: '游离甲状腺素', indicator_raw: 'FT4', value_num: 15.2, unit: 'pmol/L', ref_low: 12, ref_high: 22, flag: 'normal' },
      { indicator: '游离三碘甲状腺原氨酸', indicator_raw: 'FT3', value_num: 4.6, unit: 'pmol/L', ref_low: 3.1, ref_high: 6.8, flag: 'normal' },
    ],
  },
  {
    key: 'ls_2026_06_med',
    member: '林素华',
    body: {
      category: '用药记录',
      title: '左甲状腺素钠片处方',
      visit_date: '2026-06-20',
      hospital: '美年大健康',
      department: '内分泌科',
      treatment: '左甲状腺素钠片 25ug，每日一次，晨起空腹服用；6 周后复查甲功。',
      notes: '与钙剂、铁剂间隔 4 小时以上。',
      verified: 1,
    },
  },
  {
    key: 'xy_2026_04_visit',
    member: '郑小雨',
    body: {
      category: '就诊记录',
      title: '反复咳嗽 2 周就诊',
      visit_date: '2026-04-08',
      hospital: '社区卫生服务中心',
      department: '儿科',
      doctor: '陈静',
      chief_complaint: '夜间咳嗽 2 周，无发热。',
      findings: '咽部轻度充血，双肺呼吸音清，未闻及干湿啰音。',
      diagnosis: '上呼吸道感染后咳嗽。',
      treatment: '多饮水，必要时雾化；如咳嗽加重或出现喘息及时复诊。',
      verified: 0,                                   // 待核对
    },
  },
  {
    key: 'xy_2026_10_vaccine',
    member: '郑小雨',
    body: {
      category: '疫苗接种',
      title: '四价流感疫苗接种（2026 年度）',
      visit_date: '2026-10-12',
      hospital: '社区接种点',
      department: '预防接种门诊',
      treatment: '四价流感病毒裂解疫苗 0.5ml 肌内注射。',
      notes: '接种后留观 30 分钟，无不适反应。',
      verified: 1,
    },
  },
  {
    key: 'xy_2026_09_vision',
    member: '郑小雨',
    body: {
      category: '检查报告',
      title: '视力筛查',
      visit_date: '2026-09-02',
      hospital: '社区卫生服务中心',
      department: '眼科',
      exam_item: '视力筛查',
      findings: '左眼 4.9，右眼 5.0，屈光筛查未见明显异常。',
      diagnosis: '视力筛查基本正常，建议半年复查。',
      next_visit_date: addDays(TODAY, -10),           // 早于今天 → 逾期（红）：P16 红卡补到 3 行
      verified: 1,
    },
  },
  {
    key: 'gf_2026_10_dm_visit',
    member: '郑桂芳',
    body: {
      category: '就诊记录',
      title: '2 型糖尿病复诊',
      visit_date: '2026-10-20',
      hospital: '市第一人民医院',
      department: '内分泌科',
      doctor: '刘敏',
      chief_complaint: '口干多饮 1 月余，自测空腹血糖偏高。',
      findings: '空腹血糖 7.8 mmol/L，糖化血红蛋白 7.1%，血压 132/78 mmHg。',
      diagnosis: '2 型糖尿病（血糖控制欠佳）。',
      treatment: '盐酸二甲双胍片 0.5g 每日两次随餐服用；控制饮食，规律运动；4 周后复诊。',
      next_visit_date: addDays(TODAY, -5),           // 早于今天 → 逾期（红）
      verified: 1,
    },
  },
  {
    key: 'gf_2026_10_hba1c',
    member: '郑桂芳',
    body: {
      category: '化验',
      title: '糖化血红蛋白 + 空腹血糖（2026-10）',
      visit_date: '2026-10-20',
      hospital: '市第一人民医院',
      department: '检验科',
      exam_item: '糖化血红蛋白 + 空腹血糖',
      findings: '血糖 7.8 mmol/L 偏高；糖化血红蛋白 7.1% 偏高；血红蛋白 124 g/L 偏低；肌酐 92 umol/L。',
      diagnosis: '血糖控制未达标（HbA1c 7.1%）；轻度贫血。',
      verified: 1,
    },
    labs: [
      { indicator: '血糖', indicator_raw: 'GLU 葡萄糖', value_num: 7.8, unit: 'mmol/L', ref_low: 3.9, ref_high: 6.1, flag: 'high', abnormal_note: '空腹血糖偏高' },
      { indicator: '糖化血红蛋白', indicator_raw: 'HbA1c', value_num: 7.1, unit: '%', ref_low: 4.0, ref_high: 6.0, flag: 'high' },
      { indicator: '血红蛋白', indicator_raw: 'HGB 血红蛋白', value_num: 124, unit: 'g/L', ref_low: 130, ref_high: 175, flag: 'low' },
      { indicator: '肌酐', indicator_raw: 'CREA 肌酐', value_num: 92, unit: 'umol/L', ref_low: 57, ref_high: 97, flag: 'normal' },
    ],
  },
  {
    key: 'gf_2026_10_med',
    member: '郑桂芳',
    body: {
      category: '用药记录',
      title: '盐酸二甲双胍片长期处方',
      visit_date: '2026-10-20',
      hospital: '市第一人民医院',
      department: '内分泌科',
      treatment: '盐酸二甲双胍片 0.5g，每日两次，随餐服用。',
      notes: '定期监测肾功能与血糖。',
      verified: 1,
    },
  },
  /* ↓ 追加在末尾（P13 附件库补 2 张卡：郑小雨的化验报告 pdf + 口腔门诊发票 pdf）→ 病历 14 → 16 条。
   *   追加在末尾不改变既有 14 条病历的 id 顺序，manifest.records[0] 仍是郑建东年度体检。
   *   verified = 1 → 不改变 overview 的 pending_verify（仍 3）。 */
  {
    key: 'xy_2026_11_dental',
    member: '郑小雨',
    body: {
      category: '就诊记录',
      title: '口腔门诊就诊（乳磨牙充填）',
      visit_date: '2026-11-02',
      hospital: '口腔医院',
      department: '儿童口腔科',
      doctor: '周敏',
      chief_complaint: '右下后牙进食冷热敏感 1 周。',
      findings: '右下第一乳磨牙咬合面浅龋，探诊敏感，叩（-），松动（-）；口腔卫生一般。',
      diagnosis: '右下第一乳磨牙浅龋。',
      treatment: '树脂充填修复；每日刷牙两次，半年后复查。',
      verified: 1,
    },
    files: [
      {
        name: '2026-11-02 发票 口腔医院 郑小雨.pdf', doc_kind: '发票', page_count: 1,
        description: '口腔门诊电子发票（演示）', kind: 'pdf', pdfTitle: 'Invoice 2026-11-02', contentType: 'application/pdf',
      },
    ],
  },
  {
    key: 'xy_2026_12_lab',
    member: '郑小雨',
    body: {
      category: '化验',
      title: '血常规 + 生化全套（2026-12）',
      visit_date: '2026-12-11',
      hospital: '社区卫生服务中心',
      department: '检验科',
      exam_item: '血常规 + 生化全套',
      findings: '白细胞 8.2×10^9/L；血红蛋白 128 g/L；血小板 268×10^9/L；ALT 18 U/L；肌酐 46 umol/L。',
      diagnosis: '血常规、生化全套各项均在儿童参考范围内。',
      treatment: '均衡饮食，常规年度随访。',
      verified: 1,
    },
    files: [
      {
        name: '2026-12-11 化验 社区服务中心 郑小雨.pdf', doc_kind: '报告', page_count: 2,
        description: '血常规 + 生化全套化验报告（演示）', kind: 'pdf', pdfTitle: 'Blood Test Report 2026-12-11', contentType: 'application/pdf',
      },
    ],
  },
];

/** 费用：2026 年 6–12 月。7~12 月 total 按 P02 柱图基线比例设定（941/1317/706/1741/1129/800，
 *  max=1741 → createBarChart 柱高 70/98/52/129/84/59，与基线最大偏差 0.62px，在 2px 门禁容差内）；
 *  12 月恰好 3 个 category（检查 398 / 药品 240 / 门诊 162，insurance 全 0），
 *  供费用构成卡填充宽 round(v/398*180) = 180/109/73（基线 180/110/74，偏差 ≤1px）。
 *  全部为虚构演示数据，total = insurance + self。 */
const COST_SPECS = [
  // P14：item 含「甲状腺结节」→ 搜「结节」cost 分组 ≥ 1；金额不变，6 月 total 仍 340
  { member: '林素华', record: 'ls_2026_06_thyroid_us', pay_date: '2026-06-18', hospital: '美年大健康', item: '甲状腺结节超声复查', category: '检查', amount_total: 180, amount_insurance: 90, amount_self: 90, pay_method: '医保卡', invoice_no: 'MY20260618001' },
  { member: '林素华', record: 'ls_2026_06_thyroid_lab', pay_date: '2026-06-18', hospital: '美年大健康', item: '甲功五项', category: '检查', amount_total: 160, amount_insurance: 80, amount_self: 80, pay_method: '医保卡', invoice_no: 'MY20260618002' },
  { member: '郑建东', record: 'jd_2026_07_biochem', pay_date: '2026-07-10', hospital: '市第一人民医院', item: '生化全套复查', category: '检查', amount_total: 700, amount_insurance: 420, amount_self: 280, pay_method: '医保卡', invoice_no: 'SY20260710001' },
  { member: '郑建东', pay_date: '2026-07-12', hospital: '市第一人民医院', item: '缬沙坦片（7 月）', category: '药品', amount_total: 241, amount_insurance: 160, amount_self: 81, pay_method: '微信', invoice_no: 'SY20260712001' },
  { member: '郑桂芳', pay_date: '2026-08-05', hospital: '市第一人民医院', item: '内分泌科门诊', category: '门诊', amount_total: 400, amount_insurance: 280, amount_self: 120, pay_method: '医保卡', invoice_no: 'SY20260805001' },
  { member: '郑桂芳', pay_date: '2026-08-06', hospital: '市第一人民医院', item: '二甲双胍片（8 月）', category: '药品', amount_total: 917, amount_insurance: 600, amount_self: 317, pay_method: '微信', invoice_no: 'SY20260806001' },
  { member: '郑小雨', record: 'xy_2026_09_vision', pay_date: '2026-09-02', hospital: '社区卫生服务中心', item: '视力筛查', category: '检查', amount_total: 456, amount_insurance: 0, amount_self: 456, pay_method: '现金', invoice_no: 'SQ20260902001' },
  { member: '郑建东', pay_date: '2026-09-10', hospital: '市第一人民医院', item: '心内科门诊', category: '门诊', amount_total: 250, amount_insurance: 175, amount_self: 75, pay_method: '医保卡', invoice_no: 'SY20260910001' },
  { member: '郑小雨', record: 'xy_2026_10_vaccine', pay_date: '2026-10-12', hospital: '社区接种点', item: '四价流感疫苗', category: '疫苗', amount_total: 128, amount_insurance: 0, amount_self: 128, pay_method: '微信', invoice_no: 'SQ20261012001' },
  { member: '郑桂芳', record: 'gf_2026_10_dm_visit', pay_date: '2026-10-20', hospital: '市第一人民医院', item: '内分泌科门诊', category: '门诊', amount_total: 400, amount_insurance: 280, amount_self: 120, pay_method: '医保卡', invoice_no: 'SY20261020001' },
  { member: '郑桂芳', record: 'gf_2026_10_hba1c', pay_date: '2026-10-20', hospital: '市第一人民医院', item: '糖化血红蛋白 + 空腹血糖', category: '检查', amount_total: 1213, amount_insurance: 750, amount_self: 463, pay_method: '医保卡', invoice_no: 'SY20261020002' },
  { member: '郑建东', record: 'jd_2026_11_followup', pay_date: '2026-11-05', hospital: '市第一人民医院', item: '心内科门诊', category: '门诊', amount_total: 300, amount_insurance: 210, amount_self: 90, pay_method: '医保卡', invoice_no: 'SY20261105001' },
  { member: '郑建东', pay_date: '2026-11-05', hospital: '市第一人民医院', item: '缬沙坦片（11 月）', category: '药品', amount_total: 829, amount_insurance: 580, amount_self: 249, pay_method: '微信', invoice_no: 'SY20261105002' },
  { member: '郑建东', record: 'jd_2026_exam', pay_date: '2026-12-20', hospital: '美年大健康', item: '体检套餐费（含生化全套）', category: '检查', amount_total: 398, amount_insurance: 0, amount_self: 398, pay_method: '微信', invoice_no: 'MY20261220001' },
  { member: '郑建东', record: 'jd_2026_exam', pay_date: '2026-12-20', hospital: '美年大健康', item: '术后用药（演示）', category: '药品', amount_total: 240, amount_insurance: 0, amount_self: 240, pay_method: '微信', invoice_no: 'MY20261220002' },
  { member: '郑建东', pay_date: '2026-12-22', hospital: '美年大健康', item: '体检报告解读门诊', category: '门诊', amount_total: 162, amount_insurance: 0, amount_self: 162, pay_method: '微信', invoice_no: 'MY20261222001' },
];

/**
 * 保单 6 份：2 份 expiry 落在今天起 30 天内（动态计算，保证「即将到期」提醒恒成立），
 * 其余落在更晚或已过期。
 */
const POLICY_SPECS = [
  {
    member: '郑建东', policy_no: 'PA2026120001', insurer: '平安健康',
    product_name: '平安 e 生保·百万医疗险（2026 版）', type: '医疗险',
    effective_date: addDays(TODAY, 12 - 365), expiry_date: addDays(TODAY, 12), premium: 486,
    coverage_summary: '一般医疗 200 万，重大疾病医疗 400 万，年免赔额 1 万元。',
    notes: '演示保单：今天起 30 天内到期（橙）。',
    attachment: { name: '保险合同 平安e生保 郑建东.pdf', page_count: 12, description: '保单原件（演示）', pdfTitle: 'PingAn e-ShengBao Policy 2026' },
  },
  {
    member: '郑小雨', policy_no: 'PICC2026090002', insurer: '人保财险',
    product_name: '少儿意外险（2026 版）', type: '意外险',
    effective_date: addDays(TODAY, 25 - 365), expiry_date: addDays(TODAY, 25), premium: 198,
    coverage_summary: '意外身故 / 伤残 20 万，意外医疗 2 万（0 免赔）。',
    notes: '演示保单：今天起 30 天内到期（橙）。',
  },
  {
    member: '郑建东', policy_no: 'CPIC2021000003', insurer: '太平洋保险',
    product_name: '守护者重疾险', type: '重疾险',
    effective_date: addDays(TODAY, 4200 - 365), expiry_date: addDays(TODAY, 4200), premium: 3200,
    coverage_summary: '重大疾病保额 50 万，轻症赔付 3 次（每次 30%）。',
    notes: '长期保单（保障期 10 年以上）。',
  },
  {
    member: '林素华', policy_no: 'ZABX2026000004', insurer: '众安保险',
    product_name: '甲状腺结节专项医疗险', type: '医疗险',
    effective_date: addDays(TODAY, 180 - 365), expiry_date: addDays(TODAY, 180), premium: 268,
    coverage_summary: '甲状腺相关住院医疗 50 万，免赔额 5000 元。',
    notes: '核保结论：甲状腺结节 3 类标准体承保。',
  },
  {
    member: '郑桂芳', policy_no: 'HMBS2026000005', insurer: '城市定制险',
    product_name: '惠民保（2026 年度）', type: '惠民保',
    effective_date: addDays(TODAY, 300 - 365), expiry_date: addDays(TODAY, 300), premium: 129,
    coverage_summary: '医保目录内自付 100 万，目录外特药 50 万。',
    notes: '需先经基本医保结算。',
  },
  {
    member: '郑建东', policy_no: 'PAYA2025000006', insurer: '平安产险',
    product_name: '综合意外险（2025 年度）', type: '意外险',
    effective_date: addDays(TODAY, -60 - 365), expiry_date: addDays(TODAY, -60), premium: 199,
    coverage_summary: '意外身故 / 伤残 30 万，意外医疗 3 万。',
    notes: '已过期（演示：提醒中心不应把已过期保单算作即将到期）。',
  },
];

/* ------------------------------ 造数 ------------------------------ */

/** 造全部演示数据（仅空库首次执行）；返回 { shareToken } */
async function seedAll(client) {
  /* 1) owner */
  await api(client, 'POST', '/api/auth/setup',
    { username: OWNER_USERNAME, password: DEMO_PASSWORD, display_name: 'Kyson' }, 201);

  /* 2) 4 位成员 */
  const members = {};
  for (const spec of MEMBER_SPECS) {
    members[spec.name] = await api(client, 'POST', '/api/members', spec, 201);
  }

  /* 3) 只读访客账号：仅授权郑小雨 read */
  const viewer = await api(client, 'POST', '/api/users',
    { username: VIEWER_USERNAME, password: DEMO_PASSWORD, role: 'viewer', display_name: '只读访客' }, 201);
  await api(client, 'PUT', `/api/users/${viewer.id}/grants`,
    { grants: [{ member_id: members['郑小雨'].id, scope: 'read' }] }, 200);

  /* 4) 指标字典（迁移 v7 已冷启动写入，这里再幂等 UPSERT 一次） */
  const indicators = await api(client, 'GET', '/api/indicators', undefined, 200);
  const indByStd = new Map(indicators.map((i) => [i.name_std, i]));

  /* 5) 病历 + 附件 + 指标 */
  const recs = {};
  for (const spec of RECORD_SPECS) {
    const memberId = members[spec.member].id;
    const row = await api(client, 'POST', '/api/records', { member_id: memberId, ...spec.body }, 201);
    recs[spec.key] = row;

    for (const f of spec.files || []) {
      await upload(client, {
        member_id: memberId,
        record_id: row.id,
        doc_kind: f.doc_kind,
        page_count: f.page_count,
        description: f.description,
        name: f.name,
        content: f.kind === 'png' ? PNG_1X1 : minimalPdf(f.pdfTitle || f.name),
        contentType: f.contentType,
      });
    }

    for (const l of spec.labs || []) {
      const ind = l.indicator ? indByStd.get(l.indicator) : null;
      if (l.indicator && !ind) throw new SeedError(`指标字典缺少「${l.indicator}」，无法挂指标`);
      await api(client, 'POST', '/api/lab-results', {
        record_id: row.id,
        indicator_raw: l.indicator_raw,
        indicator_id: ind ? ind.id : null,               // null → 待归一（P09）
        value_num: l.value_num === undefined ? null : l.value_num,
        value_text: l.value_text || '',
        unit: l.unit === undefined ? (ind ? ind.unit_default : '') : l.unit,
        ref_low: l.ref_low === undefined ? null : l.ref_low,
        ref_high: l.ref_high === undefined ? null : l.ref_high,
        ref_text: l.ref_text === undefined ? (ind ? ind.ref_template : '') : l.ref_text,
        flag: l.flag || 'normal',
        abnormal_note: l.abnormal_note || '',
        report_date: l.report_date || spec.body.visit_date || '',
        source_page: 1,
        source_span: '',
        confidence: 0.95,
        confirmed: 1,                                    // P10 趋势只取 confirmed = 1
      }, 201);
    }
  }

  /* 6) 费用（total = insurance + self 由服务端校验） */
  for (const c of COST_SPECS) {
    const body = {
      member_id: members[c.member].id,
      pay_date: c.pay_date,
      hospital: c.hospital,
      item: c.item,
      category: c.category,
      amount_total: c.amount_total,
      amount_insurance: c.amount_insurance,
      amount_self: c.amount_self,
      pay_method: c.pay_method || '微信',
      invoice_no: c.invoice_no || '',
      note: c.note || '',
    };
    if (c.record) body.record_id = recs[c.record].id;
    await api(client, 'POST', '/api/costs', body, 201);
  }

  /* 7) 保单（含附件） */
  for (const p of POLICY_SPECS) {
    const memberId = members[p.member].id;
    let attachmentId = null;
    if (p.attachment) {
      const up = await upload(client, {
        member_id: memberId,
        doc_kind: '保单',
        page_count: p.attachment.page_count,
        description: p.attachment.description,
        name: p.attachment.name,
        content: minimalPdf(p.attachment.pdfTitle || p.attachment.name),
        contentType: 'application/pdf',
      });
      attachmentId = up.id;
    }
    await api(client, 'POST', '/api/policies', {
      member_id: memberId,
      policy_no: p.policy_no,
      insurer: p.insurer,
      product_name: p.product_name,
      type: p.type,
      effective_date: p.effective_date,
      expiry_date: p.expiry_date,
      premium: p.premium,
      coverage_summary: p.coverage_summary,
      notes: p.notes,
      attachment_id: attachmentId,
    }, 201);
  }

  /* 8) 分享（明文 token 仅此处返回一次 → 写进 manifest） */
  const share = await api(client, 'POST', '/api/shares', {
    resource_type: 'record',
    resource_id: recs[RECORD_SPECS[0].key].id,
    expires_in_days: 30,
    allow_download: 1,
    note: '演示分享：2026 年度体检报告',
  }, 201);
  if (!share.token) throw new SeedError('分享创建响应未返回明文 token');

  /* 10) 演示会话（P15）：ai_chats 无 HTTP 创建接口，consult 需 AI 端点（当前不可达）；
   *     ai_chats 不进 FTS（src/fts.js KINDS 无 chat），SQL 直插不破坏索引一致性。
   *     全部为虚构演示对话。
   *     （在 demo_seeded 标记之前执行：万一中途失败，库内无标记 → 加 --reset 重跑即可） */
  const db = require('../src/db').getDb();
  const chatSpecs = [
    {
      member: '郑建东', title: '尿酸高要吃药吗', createdHoursAgo: 24, updatedHoursAgo: 2,
      question: '这次体检尿酸 458 umol/L，比参考上限高一点，需要马上吃药吗？',
      answer: '（演示对话，内容为虚构示例，不构成医疗建议）尿酸轻度升高可先低嘌呤饮食、多饮水、限酒并控制体重，1～3 个月后复查；若出现关节红肿疼痛或持续升高，请按医生意见决定是否用药。',
    },
    {
      member: '林素华', title: '甲状腺结节 3 类随访', createdHoursAgo: 242, updatedHoursAgo: 240,
      question: '甲状腺结节 TI-RADS 3 类，半年复查一次够吗？',
      answer: '（演示对话，内容为虚构示例，不构成医疗建议）3 类结节恶性风险较低，通常建议每 6～12 个月复查甲状腺超声，观察大小与形态变化；若出现声音嘶哑、吞咽不适请提前就诊。',
    },
    {
      member: '郑小雨', title: '孩子视力筛查解读', createdHoursAgo: 626, updatedHoursAgo: 624,
      question: '孩子视力筛查左眼 4.9、右眼 5.0，需要配镜吗？',
      answer: '（演示对话，内容为虚构示例，不构成医疗建议）学龄儿童视力仍在发育，单次筛查轻度偏低不等于近视；建议 3～6 个月复查视力与屈光，并保证每天户外活动 2 小时。',
    },
    {
      member: '郑桂芳', title: '母亲血糖控制方案回顾', createdHoursAgo: 794, updatedHoursAgo: 792,
      question: '糖化血红蛋白 7.1%，二甲双胍需要加量吗？',
      answer: '（演示对话，内容为虚构示例，不构成医疗建议）HbA1c 7.1% 尚未达标，是否调整二甲双胍剂量需由内分泌科医生结合肾功能与血糖监测结果决定；建议先记录空腹与餐后血糖，复诊时带给医生参考。',
    },
  ];
  for (const c of chatSpecs) {
    // updated_at 依次递减（今天 / 约 10 天前 / 约 26 天前 / 约 33 天前）→ GET /api/ai/chats 的排序：尿酸最新 → 血糖最旧
    const info = db.prepare(`INSERT INTO ai_chats(member_id, title, record_ids, kind, created_at, updated_at)
      VALUES(?, ?, '[]', 'chat', datetime('now','localtime', ?), datetime('now','localtime', ?))`)
      .run(members[c.member].id, c.title, `-${c.createdHoursAgo} hours`, `-${c.updatedHoursAgo} hours`);
    const chatId = Number(info.lastInsertRowid);
    db.prepare(`INSERT INTO ai_messages(chat_id, role, content, created_at)
      VALUES(?, 'user', ?, datetime('now','localtime', ?))`)
      .run(chatId, c.question, `-${c.createdHoursAgo} hours`);
    db.prepare(`INSERT INTO ai_messages(chat_id, role, content, created_at)
      VALUES(?, 'assistant', ?, datetime('now','localtime', ?))`)
      .run(chatId, c.answer, `-${c.updatedHoursAgo} hours`);
  }

  /* 9) 演示库标记（幂等依据，通过设置接口写入） */
  await api(client, 'PUT', '/api/settings', { settings: { demo_seeded: '1' } }, 200);

  return { shareToken: share.token };
}

/* ------------------------------ manifest ------------------------------ */

async function buildManifest(client, baseUrl, shareToken) {
  /* members：郑建东 必须排第一（P04 用 {member:1}） */
  const nameOrder = MEMBER_SPECS.map((m) => m.name);
  const rank = (name) => { const i = nameOrder.indexOf(name); return i < 0 ? 999 : i; };
  const allMembers = await api(client, 'GET', '/api/members', undefined, 200);
  const members = allMembers.slice()
    .sort((a, b) => rank(a.name) - rank(b.name) || a.id - b.id)
    .map((m) => ({ id: m.id, name: m.name }));

  /* records：records[0] = 郑建东的年度体检（有附件 / 指标 / 费用） */
  const firstSpec = RECORD_SPECS[0];
  const allRecords = await api(client, 'GET', '/api/records?limit=1000', undefined, 200);
  const first = allRecords.find((r) => r.member_name === firstSpec.member && r.title === firstSpec.body.title)
    || allRecords.find((r) => r.member_name === firstSpec.member && r.category === firstSpec.body.category)
    || allRecords.find((r) => r.category === firstSpec.body.category)
    || allRecords[0];
  if (!first) throw new SeedError('库内没有任何病历，无法生成 manifest');
  const toRec = (r) => ({ id: r.id, title: r.title, member_id: r.member_id, category: r.category });
  const records = [toRec(first), ...allRecords.filter((r) => r.id !== first.id).map(toRec)];

  /* indicators：尿酸 必须排第一（P10 用 {indicator:1}） */
  const allIndicators = await api(client, 'GET', '/api/indicators', undefined, 200);
  const uric = allIndicators.find((i) => i.name_std === '尿酸');
  const indicators = [...(uric ? [uric] : []), ...allIndicators.filter((i) => !uric || i.id !== uric.id)]
    .map((i) => ({ id: i.id, name_std: i.name_std }));

  /* shares：upstream 只存 token 的 sha256，明文来自本次创建或上次 manifest */
  const shareRows = (await api(client, 'GET', '/api/shares', undefined, 200)).slice().sort((a, b) => a.id - b.id);
  const shares = [];
  if (shareRows.length && shareToken) {
    shares.push({
      id: shareRows[0].id,
      token: shareToken,
      resource_type: shareRows[0].resource_type,
      resource_id: shareRows[0].resource_id,
    });
  }

  return {
    generated_at: new Date().toISOString(),
    data_dir: DATA_DIR,
    base_url: baseUrl,
    login: { username: OWNER_USERNAME, password: DEMO_PASSWORD },
    members,
    records,
    indicators,
    jobs: [],   // 未调 AI 接口；P06 核对页验收需先配置 AI 并跑一次识别，或后续用真实 job id 覆盖 manifest.jobs
    shares,
  };
}

/** manifest 自检（任一不满足即抛错，避免交出不可用的占位符） */
async function selfCheck(client, manifest, { fresh }) {
  const fail = (msg) => { throw new SeedError(`manifest 自检失败：${msg}`); };

  if (manifest.members.length !== 4) fail(`成员应为 4 位，实际 ${manifest.members.length}`);
  if (manifest.members[0].name !== '郑建东') fail(`members[0] 应为郑建东，实际 ${manifest.members[0].name}`);
  if (manifest.records.length < 8) fail(`病历应 ≥ 8 条，实际 ${manifest.records.length}`);
  if (!manifest.indicators.length || manifest.indicators[0].name_std !== '尿酸') fail('indicators[0] 应为尿酸');
  if (!manifest.shares.length || !manifest.shares[0].token) fail('shares[0].token 为空');

  const detail = await api(client, 'GET', `/api/records/${manifest.records[0].id}`, undefined, 200);
  if (!detail.files.length) fail('records[0] 没有附件');
  if (!detail.lab_results.length) fail('records[0] 没有指标');
  if (!detail.costs.length) fail('records[0] 没有费用');

  const trend = await api(client, 'GET', `/api/indicators/${manifest.indicators[0].id}/trend`, undefined, 200);
  if (!(trend.count >= 3)) fail(`尿酸趋势点应 ≥ 3，实际 ${trend.count}`);

  const overview = await api(client, 'GET', '/api/overview', undefined, 200);
  if (!(overview.reminders.overdue >= 1)) fail(`复诊逾期提醒应 ≥ 1，实际 ${overview.reminders.overdue}`);
  if (!(overview.reminders.policy_expiring >= 1)) fail(`保单即将到期提醒应 ≥ 1，实际 ${overview.reminders.policy_expiring}`);

  // 公开分享接口（免登录）只在新库首次造数后验证一次，避免幂等重跑反复 bump view_count
  if (fresh) {
    const pub = await api(client, 'GET', `/api/public/shares/${encodeURIComponent(manifest.shares[0].token)}`, undefined, 200);
    if (!pub.title) fail('公开分享接口未返回 title');
    if (pub.resource_type !== 'record') fail(`公开分享 resource_type 应为 record，实际 ${pub.resource_type}`);
  }
  return { trend, overview };
}

function readManifestFile() {
  try { return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')); } catch { return null; }
}

function writeManifestFile(manifest) {
  fs.mkdirSync(path.dirname(MANIFEST_PATH), { recursive: true });
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  assertSafeDataDir(DATA_DIR);

  if (RESET && fs.existsSync(DATA_DIR)) {
    const hadDb = fs.existsSync(path.join(DATA_DIR, 'archive.db'));
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    console.log(`--reset：已清空演示数据目录 ${DATA_DIR}${hadDb ? '（含 archive.db）' : ''}`);
  }

  process.env.DATA_DIR = DATA_DIR;      // 必须在首次 require ../src/* 之前设置（src/config 在 require 时读环境变量）
  const { seedIndicators } = require('../src/indicators');

  const srv = await startServer();
  const client = makeClient(srv.baseUrl);
  let fresh = false;
  let manifest;
  let check;

  try {
    seedIndicators(srv.db);             // 幂等 UPSERT（迁移 v7 已冷启动写入字典）

    const status = await api(client, 'GET', '/api/auth/status', undefined, 200);
    let shareToken = '';

    if (status.needSetup) {
      /* 空库：首次造数 */
      const res = await seedAll(client);
      shareToken = res.shareToken;
      fresh = true;
      console.log(`已造数：owner ${OWNER_USERNAME} / ${DEMO_PASSWORD}，${MEMBER_SPECS.length} 位成员 · ${RECORD_SPECS.length} 条病历 · 指标 / 费用 / 保单 / 附件 / 分享`);
    } else {
      /* 已有库：必须带 demo_seeded 标记，否则拒绝（避免污染非演示数据） */
      await api(client, 'POST', '/api/auth/login', { username: OWNER_USERNAME, password: DEMO_PASSWORD }, 200);
      const st = await api(client, 'GET', '/api/settings', undefined, 200);
      if (!(st.settings && st.settings.demo_seeded === '1')) {
        die(`目标数据目录已有非演示数据（settings 缺少 demo_seeded 标记）：${DATA_DIR}\n`
          + '  请加 --reset 重建演示库，或用 --data-dir 换一个演示目录');
      }
      const prev = readManifestFile();
      shareToken = (prev && Array.isArray(prev.shares) && prev.shares[0] && prev.shares[0].token) || '';
      if (!shareToken) {
        // 明文 token 只在创建时返回一次：manifest 丢了就新建一条分享（新增 1 行分享记录）
        const share = await api(client, 'POST', '/api/shares', {
          resource_type: 'record',
          resource_id: (prev && prev.records && prev.records[0] && prev.records[0].id) || 1,
          expires_in_days: 30,
          allow_download: 1,
          note: '演示分享：2026 年度体检报告（manifest 丢失后重建）',
        }, 201);
        shareToken = share.token;
        console.log('提示：原 manifest 缺失，已新建 1 条演示分享以补齐明文 token。');
      }
      console.log('库内已有 demo_seeded 标记：跳过造数，仅重建 manifest（幂等）。');
    }

    manifest = await buildManifest(client, srv.baseUrl, shareToken);
    check = await selfCheck(client, manifest, { fresh });
    writeManifestFile(manifest);

    /* 摘要计数（全部从接口复读，幂等路径同样可用） */
    const labs = await api(client, 'GET', '/api/lab-results?limit=1000', undefined, 200);
    const costs = await api(client, 'GET', '/api/costs?limit=1000', undefined, 200);
    const policies = await api(client, 'GET', '/api/policies?limit=1000', undefined, 200);
    const files = await api(client, 'GET', '/api/files?limit=1000', undefined, 200);
    const unmatched = labs.filter((l) => !l.indicator_id).length;

    console.log('');
    console.log('演示数据种子完成：');
    console.log(`  DATA_DIR      : ${DATA_DIR}`);
    console.log(`  manifest      : ${MANIFEST_PATH}`);
    console.log(`  成员          : ${manifest.members.length}（郑建东 / 林素华 / 郑小雨 / 郑桂芳）`);
    console.log(`  病历          : ${manifest.records.length}`);
    console.log(`  指标结果      : ${labs.length}（待归一 ${unmatched}）`);
    console.log(`  费用          : ${costs.length}`);
    console.log(`  保单          : ${policies.length}`);
    console.log(`  附件          : ${files.length}`);
    console.log(`  分享          : ${manifest.shares.length}（token ${String(manifest.shares[0] && manifest.shares[0].token).length} 位，仅 manifest 内可见）`);
    console.log('  AI 任务       : 0（未配置 AI，P06 需先配置 AI 跑识别或用真实 job id 覆盖 manifest.jobs）');
    console.log(`  尿酸趋势点数  : ${check.trend.count}`);
    console.log(`  提醒          : 复诊逾期 ${check.overview.reminders.overdue} · 复诊将至 ${check.overview.reminders.soon} · 保单即将到期 ${check.overview.reminders.policy_expiring}`);
    console.log('');
    console.log('启动服务：');
    console.log(`  DATA_DIR=${DATA_DIR} PORT=3000 node server.js`);
    console.log(`  浏览器打开 http://127.0.0.1:3000/ ，登录 ${OWNER_USERNAME} / ${DEMO_PASSWORD}（只读访客 ${VIEWER_USERNAME} / ${DEMO_PASSWORD}）`);
  } finally {
    await srv.close();
  }
}

main().catch((e) => {
  if (e instanceof SeedError) {
    console.error(`✗ ${e.message}`);
  } else {
    console.error('✗ 种子脚本失败：', e && e.stack ? e.stack : e);
  }
  process.exitCode = 1;
});
