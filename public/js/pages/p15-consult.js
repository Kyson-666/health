/**
 * P15 AI 问诊（#/consult）。
 * 几何：内容区左上角 (264,85)；根元素 1152×791（本地 = 屏幕 −(264,85)）。
 *
 * 口径（m3-3-4 设计决议 §7）：
 *   - 左会话卡 [264,85,280,791] r10 白底 + 1px border（BIG）：「+ 新建问诊」252×36 r8 brand @278,99；
 *     4 个会话项 252×53 r8 @x278，y=143/204/265/326（步进 61）：选中 bg-chip + brand-soft 描边，
 *     未选白底 + #EEF4F3 描边；标题 12px/500 primary @+12,+12、meta 10px faint @+12,+30。
 *   - 右对话卡 [560,85,856,791] r10（BIG）：上下文条 [580,101,816,40] r8 bg-head（BIG）+ 3 chip 24 高 r12
 *     bg-chip @x655/716/881,y109（宽 53/157/104）；输入条 [580,393,766,44] r22 bg-subtle（BIG）
 *     + 发送圆钮 40×40 brand @1356,395。
 *   - 消息气泡：user 右对齐 brand 底白字；assistant 左对齐白底 + 头像 28×28 r8 bg-chip。
 *   - 数据：GET /api/ai/chats + GET /api/ai/chats/:id；发送用 ai.js 的 consultStream（SSE）。
 *   - **AI 不可达时给可见错误提示（气泡内错误文案 + toast），不 console.error，ready=1**。
 *   - 无 action 热区（侧栏 10 个 nav 由外壳提供）。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import { ai as aiApi, records as recordsApi, members as membersApi } from '../api.js';
import { consultStream } from '../ai.js';
import { toastError, toastWarn } from '../components/toast.js';
import { date } from '../format.js';

const DASH = '—';
const MAX_SESSIONS = 8;

/** 会话 meta：成员 · 今天 / MM-DD */
function metaOf(chat) {
  const member = chat.member_name || DASH;
  const up = String(chat.updated_at || '');
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  if (up.slice(0, 10) === todayStr) return `${member} · 今天`;
  const d = date(up);
  if (d && d.slice(0, 4) === String(today.getFullYear())) return `${member} · ${d.slice(5, 10)}`;
  return `${member} · ${d || DASH}`;
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, setTitle?:Function, user?:object}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p15-consult'));

  const root = el('div', { class: 'p15' });
  const state = {
    chats: [],
    chatId: null,
    chat: null,
    messages: [],
    records: [],
    recordCountByMember: new Map(),
    members: [],
    sending: false,
    error: '',
  };

  /* ---------------- 数据 ---------------- */

  async function loadAll() {
    const [chats, records, members] = await Promise.all([
      aiApi.chats().catch((e) => { console.warn('[p15] chats 加载失败：', e && e.message); return []; }),
      recordsApi.list({ limit: 1000 }).catch(() => []),
      membersApi.list().catch(() => []),
    ]);
    state.chats = Array.isArray(chats) ? chats : [];
    state.members = Array.isArray(members) ? members : [];
    const cnt = new Map();
    for (const r of Array.isArray(records) ? records : []) {
      cnt.set(Number(r.member_id), (cnt.get(Number(r.member_id)) || 0) + 1);
    }
    state.recordCountByMember = cnt;
    if (!state.chatId && state.chats.length) state.chatId = state.chats[0].id;
  }

  async function loadChat(id) {
    if (!id) { state.chat = null; state.messages = []; state.records = []; return; }
    try {
      const r = await aiApi.chat(id);
      state.chat = (r && r.chat) || null;
      state.messages = (r && Array.isArray(r.messages)) ? r.messages : [];
      state.records = (r && Array.isArray(r.records)) ? r.records : [];
    } catch (e) {
      console.warn('[p15] 会话详情加载失败：', e && e.message);
      state.chat = null;
      state.messages = [];
      state.records = [];
    }
  }

  /* ---------------- 发送 ---------------- */

  let inputEl = null;
  let msgBox = null;

  function scrollBottom() {
    if (msgBox) msgBox.scrollTop = msgBox.scrollHeight;
  }

  function bubbleUser(text) {
    return el('div', { class: 'p15-msg p15-msg--user' }, [
      el('div', { class: 'p15-bubble p15-bubble--user', text: String(text || '') }),
    ]);
  }

  function bubbleAi(text, isError) {
    const bubble = el('div', {
      class: `p15-bubble p15-bubble--ai${isError ? ' is-error' : ''}`,
      text: String(text || ''),
    });
    return el('div', { class: 'p15-msg p15-msg--ai' }, [
      el('span', { class: 'p15-avatar', 'aria-hidden': 'true' }),
      bubble,
    ]);
  }

  async function send() {
    if (state.sending) return;
    const text = String((inputEl && inputEl.value) || '').trim();
    if (!text) { toastWarn('请输入要咨询的问题'); return; }

    const chat = state.chat;
    let memberId = chat && chat.member_id;
    if (!memberId) {
      // 新建会话：取当前可用成员（优先第一个成员的 id）
      memberId = state.members.length ? state.members[0].id : null;
    }
    if (!memberId) { toastWarn('没有可用成员，无法发起问诊'); return; }

    state.sending = true;
    state.error = '';
    inputEl.value = '';

    const aiNode = bubbleAi('正在思考…', false);
    const aiBubble = aiNode.querySelector('.p15-bubble');
    let acc = '';
    let started = false;
    if (msgBox) {
      msgBox.appendChild(bubbleUser(text));
      msgBox.appendChild(aiNode);
      scrollBottom();
    }

    try {
      const res = await consultStream(
        { message: text, member_id: Number(memberId), ...(chat ? { chat_id: chat.id } : {}) },
        {
          onMeta: (m) => { if (m && m.chat_id) state.chatId = Number(m.chat_id); },
          onDelta: (t) => {
            started = true;
            acc += t;
            aiBubble.textContent = acc;
            scrollBottom();
          },
          onError: () => {},
        },
      );
      if (!started && res && res.text) { acc = res.text; aiBubble.textContent = acc; }
      if (!acc) { aiBubble.textContent = '（本轮未返回内容）'; aiBubble.classList.add('is-error'); }
      state.sending = false;
      await loadAll();
      if (state.chatId) await loadChat(state.chatId);
      paint(true);
    } catch (e) {
      state.sending = false;
      const msg = (e && e.message) || 'AI 服务暂时不可用';
      state.error = msg;
      aiBubble.textContent = `发送失败：${msg}`;
      aiBubble.classList.add('is-error');
      scrollBottom();
      toastError(`AI 问诊失败：${msg}`);
      // 保留用户刚输入的内容，便于重试
      if (inputEl && !inputEl.value) inputEl.value = text;
    }
  }

  /* ---------------- 绘制 ---------------- */

  function sessionItem(chat, idx) {
    const on = state.chatId === chat.id;
    const item = el('button', {
      class: `p15-sess${on ? ' is-active' : ''}`,
      type: 'button',
      style: { top: `${57 + idx * 61}px` },
      'aria-current': on ? 'true' : 'false',
    }, [
      el('span', { class: 'p15-sess__t', text: chat.title || '未命名会话' }),
      el('span', { class: 'p15-sess__d', text: metaOf(chat) }),
    ]);
    item.addEventListener('click', async () => {
      if (state.chatId === chat.id) return;
      state.chatId = chat.id;
      state.error = '';
      await loadChat(chat.id);
      paint(true);
    });
    return item;
  }

  function contextBar() {
    const chat = state.chat;
    const memberName = (chat && chat.member_name) || DASH;
    const recs = state.records || [];
    const recTitle = recs.length ? `${recs[0].title || '病历'}（全文）` : '全部病历（全文）';
    const memberId = chat ? Number(chat.member_id) : null;
    const n = memberId ? (state.recordCountByMember.get(memberId) || 0) : 0;
    const sum = `近 ${n} 条病历摘要`;

    return el('div', { class: 'p15-ctx' }, [
      el('span', { class: 'p15-ctx__l', text: '档案范围：' }),
      el('span', { class: 'p15-ctx__chip p15-ctx__chip--1', text: memberName, title: memberName }),
      el('span', { class: 'p15-ctx__chip p15-ctx__chip--2', text: recTitle, title: recTitle }),
      el('span', { class: 'p15-ctx__chip p15-ctx__chip--3', text: sum, title: sum }),
      el('span', { class: 'p15-ctx__more', text: '更换 ∨' }),
    ]);
  }

  function paint(keepInputFocus) {
    const focusVal = inputEl ? inputEl.value : '';
    root.textContent = '';

    /* 左会话卡 */
    const left = el('div', { class: 'p15-left' });
    const newBtn = el('button', { class: 'p15-new', type: 'button', text: '+ 新建问诊' });
    newBtn.addEventListener('click', () => {
      state.chatId = null;
      state.chat = null;
      state.messages = [];
      state.records = [];
      state.error = '';
      paint();
      if (inputEl) { try { inputEl.focus(); } catch { /* 忽略 */ } }
    });
    left.appendChild(newBtn);
    const sessions = state.chats.slice(0, MAX_SESSIONS);
    sessions.forEach((c, i) => left.appendChild(sessionItem(c, i)));
    if (!sessions.length) left.appendChild(el('div', { class: 'p15-nosess', text: '暂无历史会话' }));
    root.appendChild(left);

    /* 右对话卡 */
    const right = el('div', { class: 'p15-right' });
    right.appendChild(contextBar());

    msgBox = el('div', { class: 'p15-msgs' });
    if (!state.messages.length) {
      msgBox.appendChild(el('div', {
        class: 'p15-empty',
        text: state.chatId ? '该会话暂无消息记录' : '选择左侧会话，或在下方输入框直接发起新的问诊',
      }));
    }
    for (const m of state.messages) {
      if (m.role === 'user') msgBox.appendChild(bubbleUser(m.content));
      else msgBox.appendChild(bubbleAi(m.content, false));
    }
    right.appendChild(msgBox);

    /* 输入条 766×44 r22 + 发送圆钮 40×40 */
    const bar = el('div', { class: 'p15-inputbar' });
    inputEl = el('input', {
      class: 'p15-input', type: 'text', name: 'message',
      placeholder: '继续追问，例如「低嘌呤饮食具体怎么吃？」',
      autocomplete: 'off',
    });
    inputEl.value = focusVal;
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); send(); }
    });
    bar.appendChild(inputEl);
    right.appendChild(bar);

    const sendBtn = el('button', { class: 'p15-send', type: 'button', 'aria-label': '发送' });
    sendBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">'
      + '<path d="M2.6 15.4L16.2 9 2.6 2.6l2 5.6 7.6.8-7.6.8-2 5.6Z" fill="#fff"/></svg>';
    sendBtn.addEventListener('click', send);
    right.appendChild(sendBtn);
    root.appendChild(right);

    scrollBottom();
    if (keepInputFocus && inputEl) { try { inputEl.focus(); } catch { /* 忽略 */ } }
    if (typeof ctx.setTitle === 'function') ctx.setTitle('AI 问诊');
  }

  /* ---------------- 启动 ---------------- */

  await loadAll();
  await loadChat(state.chatId);
  paint();
  return root;
}

export default { render };
