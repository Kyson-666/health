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
 * record_id：从病历 / 提醒页成对带 record_id + member_id 进入时，新建会话上送 record_id
 *            （record_ids 数组语义不变）；「选择问诊会话」弹窗行内显示可点的「关联病历 #N」
 *            （390 视口上下文条已满 322px，详情入口走弹窗，避免横向溢出）。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { ai as aiApi, members as membersApi } from '../../api.js';
import { consultStream, chats } from '../../ai.js';
import { toastError, toastWarn, toastOk } from '../../components/toast.js';
import { openModal, confirmModal } from '../../components/modal.js';
import { renderMarkdown } from '../../markdown.js';
import { date } from '../../format.js';
// 统一移动端图标系统
import { mIcon } from '../../components/m-icons.js';
// 写入口门控复用 store（消费后端 perms，不复制 acl 规则）
import { getRole, canWriteMember } from '../../store.js';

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
  const q = (ctx && ctx.query) || {};
  const state = {
    chats: [],
    members: [],
    chatId: null,
    chat: null,
    messages: [],
    records: [],
    presetMemberId: Number(q.member_id) || null,
    presetRecordId: Number(q.record_id) || null,
    sending: false,
    error: '',
    input: '',
  };

  function goto(hash) {
    if (ctx && typeof ctx.navigate === 'function') ctx.navigate(hash);
    else location.hash = hash;
  }

  /* ---------------- 写入口门控 ----------------
   * POST /api/ai/consult 对 viewer 角色恒 403（src/routes/ai.js）→ 只读账号禁用输入 / 发送（placeholder 说明）；
   * 删除会话 = DELETE /api/ai/chats/:id → acl.requireWrite(chat.member_id)，按会话所属成员逐条门控。
   * 历史会话与消息仍正常阅读。
   */
  const role = (ctx && ctx.role) || getRole() || '';
  const canConsult = role !== 'viewer';

  /* ---------------- 数据 ---------------- */

  async function loadAll() {
    const [chats, members] = await Promise.all([
      aiApi.chats().catch((e) => { console.warn('[m-consult] 会话列表加载失败：', e && e.message); return []; }),
      membersApi.list().catch(() => []),
    ]);
    state.chats = Array.isArray(chats) ? chats : [];
    state.members = Array.isArray(members) ? members : [];
    if (state.chatId == null) {
      const scoped = state.presetMemberId
        ? state.chats.filter((c) => Number(c.member_id) === state.presetMemberId)
        : state.chats;
      if (scoped.length) state.chatId = scoped[0].id;
    }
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

  async function afterDelete(deletedId) {
    const wasCurrent = Number(state.chatId) === Number(deletedId);
    await loadAll();
    if (wasCurrent) {
      const next = state.chats[0];
      state.chatId = next ? next.id : null;
      state.chat = null;
      state.messages = [];
      state.records = [];
      state.error = '';
      await loadChat(state.chatId);
    }
    paint();
  }

  /* ---------------- 发送（SSE） ---------------- */

  let inputEl = null;
  let msgBox = null;

  function activeMemberId() {
    if (state.chat && state.chat.member_id) return Number(state.chat.member_id);
    if (state.presetMemberId) return Number(state.presetMemberId);
    if (state.chats.length && state.chats[0].member_id) return Number(state.chats[0].member_id);
    if (state.members.length) return Number(state.members[0].id);
    return null;
  }

  async function send() {
    if (state.sending || !inputEl) return;
    if (!canConsult) { toastWarn('当前账号只读，无法发起问诊'); return; }
    const text = String(inputEl.value || '').trim();
    if (!text) { toastWarn('请输入要咨询的问题'); return; }
    const memberId = activeMemberId();
    if (!memberId) { toastWarn('没有可用成员，无法发起问诊'); return; }

    const chat = state.chat;
    /**
     * 来源病历绑定（ai_chats.record_id，可空）：入参 / 响应字段名以 src/routes/ai.js 为准。
     * 仅在「新建会话 + 从病历 / 提醒页同时带了 record_id 与 member_id」时上送 record_id：
     * 后端 resolveConsultBindRecord 要求 record 属于同一 member_id（否则 400），移动端不加载 records
     * 列表，无法本地校验归属，故以入口成对参数为准。record_ids（上下文预选数组）语义不变，本页不发送。
     */
    const bindRecordId = !chat && state.presetRecordId && state.presetMemberId
      && Number(memberId) === Number(state.presetMemberId)
      ? Number(state.presetRecordId)
      : null;

    state.sending = true;
    state.error = '';
    state.input = '';
    inputEl.value = '';
    state.messages = [...state.messages, { role: 'user', content: text }];
    paint();

    let acc = '';
    let started = false;
    let rafId = 0;
    const flushMd = () => { rafId = 0; if (aiBubble) setBubbleMarkdown(aiBubble, acc); };
    const aiBubble = msgBox ? el('div', { class: 'mc-bubble mc-bubble--ai', text: '正在思考…' }) : null;
    if (aiBubble && msgBox) {
      msgBox.appendChild(el('div', { class: 'mc-msg mc-msg--ai' }, [
        el('span', { class: 'mc-av', 'aria-hidden': 'true', text: 'AI' }),
        aiBubble,
      ]));
    }

    try {
      const res = await consultStream(
        {
          message: text,
          member_id: memberId,
          ...(chat ? { chat_id: chat.id } : {}),
          ...(bindRecordId ? { record_id: bindRecordId } : {}),
        },
        {
          onMeta: (m) => { if (m && m.chat_id) state.chatId = Number(m.chat_id); },
          onDelta: (t) => {
            started = true;
            acc += t;
            if (aiBubble && !rafId) rafId = requestAnimationFrame(flushMd); // rAF 节流重绘 markdown
          },
          onError: () => {},
        },
      );
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      if (!started && res && res.text) acc = res.text;
      if (acc && aiBubble) setBubbleMarkdown(aiBubble, acc); // 终绘一次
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
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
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

    function renderRows() {
      list.textContent = '';
      if (!state.chats.length) {
        list.appendChild(el('div', { class: 'mc-picker__empty', text: '暂无历史会话' }));
        return;
      }
      state.chats.forEach((c) => {
        const info = el('div', { class: 'mc-picker__info' }, [
          el('span', { class: 'mc-picker__t', text: c.title || '未命名会话' }),
          el('span', { class: 'mc-picker__m', text: `${c.member_name || DASH} · ${date(c.updated_at) || DASH}` }),
          // GET /api/ai/chats 每行回传 record_id（可空）→ 有值才渲染；点击跳病历详情（路由 #/records/:id）
          c.record_id ? el('a', {
            class: 'mc-picker__rec',
            href: `#/records/${c.record_id}`,
            text: `关联病历 #${c.record_id}`,
            title: `打开来源病历 #${c.record_id}`,
          }) : null,
        ]);
        // 写入口门控：DELETE /api/ai/chats/:id = acl.requireWrite(member_id) → 不可写会话不渲染「删除」
        const del = canWriteMember(c.member_id) ? el('button', { class: 'mc-picker__del', type: 'button', text: '删除' }) : null;
        const row = el('div', {
          class: `mc-picker__row${state.chatId === c.id ? ' is-active' : ''}`,
          role: 'button',
          tabindex: '0',
        }, [info, del]);
        row.addEventListener('click', async () => {
          modal.close('pick');
          state.chatId = c.id;
          state.error = '';
          await loadChat(c.id);
          paint();
        });
        row.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); }
        });
        if (del) del.addEventListener('click', async (e) => {
          e.stopPropagation();
          const yes = await confirmModal({
            title: '删除问诊会话',
            message: `「${c.title || '未命名会话'}」删除后不可恢复。`,
            okText: '删除',
            danger: true,
          });
          if (!yes) return;
          try {
            await chats.remove(c.id);
            toastOk('会话已删除');
            await afterDelete(c.id);
            renderRows();
          } catch (err) {
            toastError((err && err.message) || '删除失败');
          }
        });
        list.appendChild(row);
      });
    }
    renderRows();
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
    let memberName = (chat && chat.member_name) || (state.chats[0] && state.chats[0].member_name) || DASH;
    if (!chat && state.presetMemberId) {
      const m = state.members.find((x) => Number(x.id) === state.presetMemberId);
      if (m) memberName = m.name || DASH;
    }
    const rec = state.records && state.records.length ? state.records[0] : null;
    const scope = rec ? `${rec.title || '病历'}（全文）` : '全部病历（全文）';
    return `范围：${memberName} · ${scope}`;
  }

  /** AI 气泡内容 → Markdown（零 innerHTML，见 markdown.js）；错误气泡保持纯文本 */
  function setBubbleMarkdown(bubble, text) {
    bubble.classList.add('mc-bubble--md');
    bubble.textContent = '';
    bubble.appendChild(renderMarkdown(String(text || '')));
  }

  function aiBubbleNode(text, isError) {
    const bubble = el('div', { class: `mc-bubble mc-bubble--ai${isError ? ' is-error' : ''}` });
    if (isError) bubble.textContent = String(text || '');
    else setBubbleMarkdown(bubble, text);
    return el('div', { class: 'mc-msg mc-msg--ai' }, [
      el('span', { class: 'mc-av', 'aria-hidden': 'true', text: 'AI' }),
      bubble,
    ]);
  }

  function messageNode(m) {
    if (m.role === 'user') {
      return el('div', { class: 'mc-msg mc-msg--user' }, [
        el('div', { class: 'mc-bubble mc-bubble--user', text: String(m.content || '') }),
      ]);
    }
    return aiBubbleNode(m.content, !!m.error);
  }

  function paint() {
    root.textContent = '';

    /* 页头 */
    // 写入口门控：「+ 新建」= 发起新会话（POST /api/ai/consult 对 viewer 恒 403）→ 只读账号不渲染
    const newBtn = canConsult
      ? el('button', { class: 'mc-new', type: 'button' }, [
        mIcon('plus', 'mc-new__ico'),
        el('span', { text: '新建' }),
      ])
      : null;
    if (newBtn) newBtn.addEventListener('click', newChat);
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
        text: state.chatId == null
          ? (canConsult ? '在下方输入问题，开始一次新的问诊' : '当前账号只读，仅可查看历史会话')
          : '该会话暂无消息记录',
      }));
    }
    for (const m of state.messages) msgBox.appendChild(messageNode(m));
    root.appendChild(msgBox);

    /* AI 输入中气泡 [48.5,716.5,69,33]（基线门禁块，仅发送进行中显示：
       state.sending 由 send() 置 true / 置 false 后都会 paint()，故初始加载不渲染，
       done 或 error 后随 root.textContent='' 一并移除） */
    if (state.sending) root.appendChild(typingBubble());

    /* 输入条 [14,766,312,44] + 发送圆钮 [336,768,40,40] */
    // 写入口门控：viewer 只读 → 输入框与发送按钮禁用并写明原因（历史消息照常阅读）
    inputEl = el('input', {
      class: 'mc-input', type: 'text', name: 'message', autocomplete: 'off',
      placeholder: canConsult ? '继续追问…' : '当前账号只读，无法发起问诊',
      'aria-label': '输入要咨询的问题',
      disabled: !canConsult,
    });
    inputEl.value = state.input || '';
    inputEl.addEventListener('keydown', (e) => {
      // Enter 发送；IME 组词中的 Enter 不发送（isComposing / keyCode 229 防误发）
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
    });
    root.appendChild(el('div', { class: 'mc-composer' }, [inputEl]));

    const sendBtn = el('button', {
      class: 'mc-send', type: 'button', 'aria-label': '发送',
      title: canConsult ? '发送' : '当前账号只读，无法发起问诊',
      disabled: !canConsult,
    }, [sendIcon()]);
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
