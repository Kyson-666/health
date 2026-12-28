/**
 * P18e-1 移动端 AI 问诊（#/consult，无 tabbar；页头由本页自绘）。
 *
 * 几何（CSS 内 top = 基线 y − 44，.m-scroll 起点在 44px 状态栏之下）：
 *   - 上下文条 [0,88,390,32] r10 bg-chip；输入条 [14,766,312,44] r22 白底；
 *     发送圆钮 [336,768,40,40] brand；AI 输入中气泡 [48.5,716.5,69,33] r12 白底（基线门禁块，
 *     **仅发送进行中显示**：初始加载不渲染，done / error 后移除）。
 *   - 消息气泡：user 右对齐 brand 底白字；assistant 左对齐白底 + 26×26 头像（气泡外框不入门禁）。
 * 数据：GET /api/ai/chats（4 条）+ GET /api/ai/chats/:id（messages）+ GET /api/members；
 *       发送用 ai.js 的 consultStream（SSE）。
 * AI 不可达：气泡内错误文案 + toast，不 console.error，页面照常 ready=1。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { ai as aiApi, members as membersApi } from '../../api.js';
import { consultStream } from '../../ai.js';
import { toastError, toastWarn } from '../../components/toast.js';
import { openModal } from '../../components/modal.js';
import { date } from '../../format.js';

const DASH = '—';

function typingBubble() {
  return el('div', { class: 'mc-typing', 'aria-label': 'AI 正在输入', title: 'AI 正在输入' }, [
    el('span', { class: 'mc-typing__d mc-typing__d--1', 'aria-hidden': 'true' }),
    el('span', { class: 'mc-typing__d mc-typing__d--2', 'aria-hidden': 'true' }),
    el('span', { class: 'mc-typing__d mc-typing__d--3', 'aria-hidden': 'true' }),
  ]);
}

function sendIcon() {
  const s = el('span', { class: 'mc-send__ico', 'aria-hidden': 'true' });
  s.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none">'
    + '<path d="M2.2 13.6L14 8 2.2 2.4l1.8 5 6.8.6-6.8.6-1.8 5Z" fill="#fff"/></svg>';
  return s;
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-consult.css');

  const root = el('div', { class: 'm-consult' });
  const state = {
    chats: [],
    members: [],
    chatId: null,
    chat: null,
    messages: [],
    records: [],
    sending: false,
    error: '',
    input: '',
  };

  function goto(hash) {
    if (ctx && typeof ctx.navigate === 'function') ctx.navigate(hash);
    else location.hash = hash;
  }

  /* ---------------- 数据 ---------------- */

  async function loadAll() {
    const [chats, members] = await Promise.all([
      aiApi.chats().catch((e) => { console.warn('[m-consult] 会话列表加载失败：', e && e.message); return []; }),
      membersApi.list().catch(() => []),
    ]);
    state.chats = Array.isArray(chats) ? chats : [];
    state.members = Array.isArray(members) ? members : [];
    if (state.chatId == null && state.chats.length) state.chatId = state.chats[0].id;
  }

  async function loadChat(id) {
    if (id == null) { state.chat = null; state.messages = []; state.records = []; return; }
    try {
      const r = await aiApi.chat(id);
      state.chat = (r && r.chat) || null;
      state.messages = (r && Array.isArray(r.messages)) ? r.messages : [];
      state.records = (r && Array.isArray(r.records)) ? r.records : [];
    } catch (e) {
      console.warn('[m-consult] 会话详情加载失败：', e && e.message);
      state.chat = null;
      state.messages = [];
      state.records = [];
    }
  }

  /* ---------------- 发送（SSE） ---------------- */

  let inputEl = null;
  let msgBox = null;

  function activeMemberId() {
    if (state.chat && state.chat.member_id) return Number(state.chat.member_id);
    if (state.chats.length && state.chats[0].member_id) return Number(state.chats[0].member_id);
    if (state.members.length) return Number(state.members[0].id);
    return null;
  }

  async function send() {
    if (state.sending || !inputEl) return;
    const text = String(inputEl.value || '').trim();
    if (!text) { toastWarn('请输入要咨询的问题'); return; }
    const memberId = activeMemberId();
    if (!memberId) { toastWarn('没有可用成员，无法发起问诊'); return; }

    const chat = state.chat;
    state.sending = true;
    state.error = '';
    state.input = '';
    inputEl.value = '';
    state.messages = [...state.messages, { role: 'user', content: text }];
    paint();

    let acc = '';
    let started = false;
    const aiBubble = msgBox ? el('div', { class: 'mc-bubble mc-bubble--ai', text: '正在思考…' }) : null;
    if (aiBubble && msgBox) {
      msgBox.appendChild(el('div', { class: 'mc-msg mc-msg--ai' }, [
        el('span', { class: 'mc-av', 'aria-hidden': 'true', text: 'AI' }),
        aiBubble,
      ]));
    }

    try {
      const res = await consultStream(
        { message: text, member_id: memberId, ...(chat ? { chat_id: chat.id } : {}) },
        {
          onMeta: (m) => { if (m && m.chat_id) state.chatId = Number(m.chat_id); },
          onDelta: (t) => {
            started = true;
            acc += t;
            if (aiBubble) aiBubble.textContent = acc;
          },
          onError: () => {},
        },
      );
      if (!started && res && res.text) { acc = res.text; if (aiBubble) aiBubble.textContent = acc; }
      state.sending = false;
      if (!acc) {
        state.messages = [...state.messages, { role: 'assistant', content: '（本轮未返回内容）', error: true }];
        paint();
        return;
      }
      await loadAll();
      if (state.chatId != null) await loadChat(state.chatId);
      paint();
    } catch (e) {
      state.sending = false;
      const msg = (e && e.message) || 'AI 服务暂时不可用';
      state.error = msg;
      state.messages = [...state.messages, { role: 'assistant', content: `发送失败：${msg}`, error: true }];
      state.input = text;
      toastError(`AI 问诊失败：${msg}`);
      paint();
    }
  }

  /* ---------------- 会话切换 ---------------- */

  function openChatPicker() {
    if (!state.chats.length) { toastWarn('暂无历史会话'); return; }
    const list = el('div', { class: 'mc-picker' });
    const modal = openModal({ title: '选择问诊会话', body: list, width: 320 });
    state.chats.forEach((c) => {
      const row = el('button', {
        class: `mc-picker__row${state.chatId === c.id ? ' is-active' : ''}`,
        type: 'button',
      }, [
        el('span', { class: 'mc-picker__t', text: c.title || '未命名会话' }),
        el('span', { class: 'mc-picker__m', text: `${c.member_name || DASH} · ${date(c.updated_at) || DASH}` }),
      ]);
      row.addEventListener('click', async () => {
        modal.close('pick');
        state.chatId = c.id;
        state.error = '';
        await loadChat(c.id);
        paint();
      });
      list.appendChild(row);
    });
  }

  function newChat() {
    state.chatId = null;
    state.chat = null;
    state.messages = [];
    state.records = [];
    state.error = '';
    state.input = '';
    paint();
  }

  /* ---------------- 绘制 ---------------- */

  function contextText() {
    const chat = state.chat;
    const memberName = (chat && chat.member_name) || (state.chats[0] && state.chats[0].member_name) || DASH;
    const rec = state.records && state.records.length ? state.records[0] : null;
    const scope = rec ? `${rec.title || '病历'}（全文）` : '全部病历（全文）';
    return `范围：${memberName} · ${scope}`;
  }

  function messageNode(m) {
    if (m.role === 'user') {
      return el('div', { class: 'mc-msg mc-msg--user' }, [
        el('div', { class: 'mc-bubble mc-bubble--user', text: String(m.content || '') }),
      ]);
    }
    return el('div', { class: 'mc-msg mc-msg--ai' }, [
      el('span', { class: 'mc-av', 'aria-hidden': 'true', text: 'AI' }),
      el('div', { class: `mc-bubble mc-bubble--ai${m.error ? ' is-error' : ''}`, text: String(m.content || '') }),
    ]);
  }

  function paint() {
    root.textContent = '';

    /* 页头 */
    const newBtn = el('button', { class: 'mc-new', type: 'button', text: '+ 新建' });
    newBtn.addEventListener('click', newChat);
    root.appendChild(el('div', { class: 'mc-head' }, [
      el('span', { class: 'mc-head__t', text: 'AI 问诊' }),
      newBtn,
    ]));

    /* 上下文条 [0,88,390,32] */
    const chg = el('button', { class: 'mc-ctx__chg', type: 'button', text: '更换' });
    chg.addEventListener('click', openChatPicker);
    root.appendChild(el('div', { class: 'mc-ctx' }, [
      el('span', { class: 'mc-ctx__t', text: contextText(), title: contextText() }),
      chg,
    ]));

    /* 消息区（底部对齐，自下而上堆叠） */
    msgBox = el('div', { class: 'mc-msgs' });
    if (!state.messages.length) {
      msgBox.appendChild(el('div', {
        class: 'mc-empty',
        text: state.chatId == null ? '在下方输入问题，开始一次新的问诊' : '该会话暂无消息记录',
      }));
    }
    for (const m of state.messages) msgBox.appendChild(messageNode(m));
    root.appendChild(msgBox);

    /* AI 输入中气泡 [48.5,716.5,69,33]（基线门禁块，仅发送进行中显示：
       state.sending 由 send() 置 true / 置 false 后都会 paint()，故初始加载不渲染，
       done 或 error 后随 root.textContent='' 一并移除） */
    if (state.sending) root.appendChild(typingBubble());

    /* 输入条 [14,766,312,44] + 发送圆钮 [336,768,40,40] */
    inputEl = el('input', {
      class: 'mc-input', type: 'text', name: 'message', autocomplete: 'off',
      placeholder: '继续追问…', 'aria-label': '输入要咨询的问题',
    });
    inputEl.value = state.input || '';
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); send(); }
    });
    root.appendChild(el('div', { class: 'mc-composer' }, [inputEl]));

    const sendBtn = el('button', { class: 'mc-send', type: 'button', 'aria-label': '发送' }, [sendIcon()]);
    sendBtn.addEventListener('click', send);
    root.appendChild(sendBtn);

    /* 免责声明 [14,816,362,14] */
    root.appendChild(el('div', {
      class: 'mc-dis',
      text: 'AI 回答仅供参考，不构成诊断或用药建议',
    }));
  }

  /* ---------------- 启动 ---------------- */

  await loadAll();
  await loadChat(state.chatId);
  paint();
  if (state.error) console.warn('[m-consult] 当前会话错误：', state.error);
  return root;
}

export default { render };
