'use strict';
/**
 * PII 脱敏单测（纯函数，不依赖 HTTP / DATA_DIR）。
 *
 * 覆盖：
 * - 地址内允许单个空格（「1 号院 2 单元」）→ 整段被脱敏
 * - 地址正则不得越界吞掉「尿酸 458」「联系电话」「性别：男」等非地址后文
 * - 姓名 / 证件号（15、18 位）/ 手机号 / 编号（含新增「保单号」等）
 * - maskText ↔ unmaskText 同一 session 内往返一致；占位符书写变体容错
 * - enabled:false 时 mask / unmask 原样返回
 * - 模块可 require 且导出齐全（防重复 const 声明导致服务启动崩溃回归）
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const d = require('../src/ai/desensitize');

/* ------------------------- 模块可加载（发布阻断项回归） ------------------------- */

test('desensitize 模块可 require 且导出齐全', () => {
  for (const fn of ['createSession', 'maskText', 'unmaskText', 'maskMessages', 'unmaskDeep', 'createStreamUnmasker']) {
    assert.equal(typeof d[fn], 'function', `${fn} 应为函数`);
  }
  for (const re of ['NO_RE', 'ADDR_LABEL_RE', 'ID_RE', 'PHONE_RE', 'ADDR_RE']) {
    assert.ok(d[re] instanceof RegExp, `${re} 应为 RegExp`);
    assert.ok(d[re].global, `${re} 应带 g 标志`);
  }
  assert.deepEqual(d.PLACEHOLDERS, { name: 'NAME', id: 'ID', phone: 'PHONE', addr: 'ADDR', no: 'NO' });
});

/* ------------------------- 地址：含空格 ------------------------- */

test('地址含空格：「1 号院 2 单元」整段脱敏，原文不残留', () => {
  const s = d.createSession();
  const out = d.maskText(s, '住址：北京市朝阳区1 号院2 单元301');
  assert.match(out, /^\[ADDR\]$/, `整段应被替换为地址占位符，实际：${out}`);
  assert.ok(!out.includes('1 号院'), '不得残留「1 号院」');
  assert.ok(!out.includes('2 单元'), '不得残留「2 单元」');
  assert.ok(!out.includes('朝阳区'), '不得残留「朝阳区」');
  assert.equal(s.map.get('[ADDR]'), '住址：北京市朝阳区1 号院2 单元301');
});

test('地址含空格：多段门牌链（300 号 5 号楼 602 室）整段脱敏', () => {
  const s = d.createSession();
  const out = d.maskText(s, '家庭住址：上海市徐汇区漕溪北路 300 号 5 号楼 602 室');
  assert.equal(out, '[ADDR]');
  assert.ok(!/\d/.test(out), '不应残留任何门牌数字');
});

test('多个不同地址分配 [ADDR] / [ADDR2] 序号，互不串值', () => {
  const s = d.createSession();
  const t1 = '住址：北京市朝阳区1 号院2 单元301';
  const t2 = '现住址：广州市天河区天河路100号';
  const out = d.maskText(s, `${t1}；${t2}`);
  assert.equal(out, '[ADDR]；[ADDR2]');
  assert.equal(s.map.get('[ADDR]'), t1);
  assert.equal(s.map.get('[ADDR2]'), t2);
});

/* ------------------------- 地址：不误吞后文 ------------------------- */

test('不误吞：地址后的「尿酸 458 umol/L」「联系电话」「性别：男」保留', () => {
  const s = d.createSession();
  const out = d.maskText(s, '住址：北京市朝阳区1 号院2 单元301 性别：男 尿酸 458 umol/L 联系电话');
  for (const keep of ['性别：男', '尿酸 458 umol/L', '联系电话']) {
    assert.ok(out.includes(keep), `「${keep}」不应被地址正则吞掉，实际：${out}`);
  }
});

test('不误吞：无标签正文中的「尿酸 458」「性别」不被当地址', () => {
  const s = d.createSession();
  const src = '患者主诉头痛，尿酸 458 umol/L，性别男，建议复查。';
  assert.equal(d.maskText(s, src), src, '无 PII 文本应原样返回');
});

test('不误吞：换行后的内容不被地址吞掉', () => {
  const s = d.createSession();
  const src = '住址：杭州市西湖区文一西路969号\n尿酸 458 umol/L';
  const out = d.maskText(s, src);
  assert.equal(out, '[ADDR]\n尿酸 458 umol/L');
});

/* ------------------------- 姓名 / 证件号 / 手机号 / 编号 ------------------------- */

test('姓名脱敏：长名优先，不串值', () => {
  const s = d.createSession({ names: ['张三', '张三丰'] });
  const out = d.maskText(s, '张三丰 与 张三 与 张三丰');
  assert.equal(out, '[NAME] 与 [NAME2] 与 [NAME]');
  assert.equal(s.map.get('[NAME]'), '张三丰');
  assert.equal(s.map.get('[NAME2]'), '张三');
});

test('单字名不参与替换（避免误伤正文）', () => {
  const s = d.createSession({ names: ['王'] });
  assert.equal(d.maskText(s, '王医生看过'), '王医生看过');
});

test('证件号：18 位与 15 位均脱敏', () => {
  const s = d.createSession();
  const out = d.maskText(s, '身份证 11010119800101001X / 110101800101001');
  assert.ok(!out.includes('11010119800101001X'), '18 位未脱敏');
  assert.ok(!out.includes('110101800101001'), '15 位未脱敏');
  assert.match(out, /\[ID\]/);
  assert.match(out, /\[ID2\]/);
});

test('手机号：1[3-9] 开头 11 位脱敏，不误伤普通数字串', () => {
  const s = d.createSession();
  const out = d.maskText(s, '手机 13800138000，门诊流水 1234567890123');
  assert.ok(!out.includes('13800138000'), '手机号未脱敏');
  assert.match(out, /\[PHONE\]/);
});

test('编号：门诊号 / 样本号 / 保单号 / 医保卡号 / 社保号 均脱敏', () => {
  const s = d.createSession();
  const out = d.maskText(s, '门诊号 MZ-123456 样本号 SB000123 保单号 A123456789 医保卡号 1234567890 社保号 9876543210');
  assert.ok(!out.includes('MZ-123456'), '门诊号未脱敏');
  assert.ok(!out.includes('SB000123'), '样本号未脱敏');
  assert.ok(!out.includes('A123456789'), '保单号未脱敏');
  assert.ok(!out.includes('1234567890'), '医保卡号未脱敏');
  assert.ok(!out.includes('9876543210'), '社保号未脱敏');
  assert.equal(s.map.get('[NO]'), '门诊号 MZ-123456');
  assert.ok([...s.map.values()].includes('保单号 A123456789'), '保单号应登记进映射');
});

/* ------------------------- 回填 / 往返 ------------------------- */

test('unmaskText：同一 session 内往返完全一致', () => {
  const s = d.createSession({ names: ['张三', '李四'] });
  const src = [
    '姓名：张三 性别：男 手机 13800138000',
    '住址：北京市朝阳区1 号院2 单元301 身份证号 11010119800101001X',
    '保单号 A123456789 门诊号 MZ-654321 尿酸 458 umol/L',
    '家属李四同住址：北京市朝阳区1 号院2 单元301',
  ].join('\n');
  const masked = d.maskText(s, src);
  assert.notEqual(masked, src, '应确实发生脱敏');
  assert.ok(!masked.includes('13800138000'));
  assert.ok(!masked.includes('1 号院'));
  assert.ok(!masked.includes('张三'));
  assert.equal(d.unmaskText(s, masked), src, '回填应逐字还原');
});

test('unmaskText：容忍模型改写占位符（[NAME_2] / [ADDR-3] / [PHONE 4]）', () => {
  const s = d.createSession({ names: ['张三丰', '张三'] });
  d.maskText(s, '住址：北京市朝阳区1 号院2 单元301 手机 13800138000 张三丰 张三');
  // 已登记的 [NAME_2] → [NAME2] 还原；未登记的 [PHONE 4] 归一为 [PHONE4] 后保持占位（不臆造原值）
  assert.equal(d.unmaskText(s, '[NAME_2] 住 [ADDR] 电话 [PHONE 4]'),
    '张三 住 住址：北京市朝阳区1 号院2 单元301 电话 [PHONE4]');
  assert.equal(d.unmaskText(s, '[ADDR-3] 与 [NAME-2]'), '[ADDR3] 与 张三');
});

test('unmaskText：[ADDR] 与 [ADDR2] 不串值（长 token 优先）', () => {
  const s = d.createSession();
  const t1 = '住址：北京市朝阳区1 号院2 单元301';
  const t2 = '现住址：广州市天河区天河路100号';
  const masked = d.maskText(s, `${t1}；${t2}`);
  assert.equal(masked, '[ADDR]；[ADDR2]');
  assert.equal(d.unmaskText(s, masked), `${t1}；${t2}`, '往返应逐字还原');
  assert.equal(d.unmaskText(s, '[ADDR] 之外又提到 [ADDR2]'), `${t1} 之外又提到 ${t2}`, '多地址映射互不串值');
});

test('unmaskDeep：递归还原对象 / 数组里的占位符', () => {
  const s = d.createSession({ names: ['张三'] });
  const masked = d.maskText(s, '张三 手机 13800138000');
  const obj = { name: masked, list: [masked, 42, null], nested: { v: masked } };
  const out = d.unmaskDeep(s, obj);
  assert.equal(out.name, '张三 手机 13800138000');
  assert.equal(out.list[0], '张三 手机 13800138000');
  assert.equal(out.list[1], 42);
  assert.equal(out.nested.v, '张三 手机 13800138000');
  assert.notEqual(obj, out, '不应修改入参');
});

test('maskMessages：只脱敏文本部分，图片 data URL 原样透传', () => {
  const s = d.createSession({ names: ['张三'] });
  const img = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } };
  const msgs = d.maskMessages(s, [
    { role: 'system', content: '姓名：张三 手机 13800138000' },
    { role: 'user', content: [{ type: 'text', text: '住址：北京市朝阳区1 号院2 单元301' }, img] },
  ]);
  assert.equal(msgs[0].content, '姓名：[NAME] 手机 [PHONE]');
  assert.equal(msgs[1].content[0].text, '[ADDR]');
  assert.deepEqual(msgs[1].content[1], img, '图片部分不应被改动');
});

test('createStreamUnmasker：跨 chunk 拆开的占位符仍能完整还原', () => {
  const s = d.createSession({ names: ['张三'] });
  d.maskText(s, '姓名：张三');
  const u = d.createStreamUnmasker(s);
  const out = u.push('姓名：[NA') + u.push('ME]，尾') + u.flush();
  assert.equal(out, '姓名：张三，尾');
});

/* ------------------------- 开关关闭 ------------------------- */

test('enabled:false：mask / unmask 均原样返回，不登记映射', () => {
  const src = '姓名：张三 手机 13800138000 住址：北京市朝阳区1 号院2 单元301 保单号 A123456789';
  const s = d.createSession({ names: ['张三'], enabled: false });
  const masked = d.maskText(s, src);
  assert.equal(masked, src, '关闭脱敏时应原样返回');
  assert.equal(d.unmaskText(s, '[ADDR] [NAME]'), '[ADDR] [NAME]');
  assert.equal(s.map.size, 0, '关闭时不应登记任何映射');
  const msgs = [{ role: 'user', content: src }];
  assert.equal(d.maskMessages(s, msgs), msgs, '关闭时 maskMessages 应直接返回入参');
  const obj = { a: '[ADDR]' };
  assert.equal(d.unmaskDeep(s, obj), obj, '关闭时 unmaskDeep 应直接返回入参');
});

test('session 为 null 时 mask / unmask 原样返回', () => {
  const src = '住址：北京市朝阳区1 号院2 单元301';
  assert.equal(d.maskText(null, src), src);
  assert.equal(d.unmaskText(null, '[ADDR]'), '[ADDR]');
});

test('空值 / 非字符串输入不抛异常', () => {
  const s = d.createSession();
  assert.equal(d.maskText(s, ''), '');
  assert.equal(d.maskText(s, null), '');
  assert.equal(d.maskText(s, undefined), '');
  assert.equal(d.unmaskText(s, null), '');
});
