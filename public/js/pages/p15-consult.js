/**
 * P15 AI 问诊（#/consult）。
 * 几何：内容区左上角 (264,85)；根元素 1152×791（本地 = 屏幕 −(264,85)）。
 *
 * 口径（m3-3-4 设计决议 §7）：
 *   - 左会话卡 [264,85,280,791] r10 白底 + 1px border（BIG）：「+ 新建问诊」252×36 r8 brand @278,99；
 *     4 个会话项 252×53 r8 @x278，y=143/204/265/326（步进 61）：选中 bg-chip + brand-soft 描边，
 *     未选白底 + #EEF4F3 描边；标题 12px/500 primary @+12,+12、meta 10px faint @+12,+30。
 *   - 右对话卡 [560,85,856,791] r10（BIG）：卡片内为纵向 flex（padding 15/19/15，内容宽 816）：
 *     上下文条 816×40 r8 bg-head（BIG）+ 3 chip 24 高 r12 bg-chip（「更换 ∨」为 button，打开档案范围单选弹窗）；
 *     消息流 flex:1 自适应（min-height:0，可滚动）；其下 6px 拖拽把手（.p15-resizer，可调输入区高度 44–200px，
 *     高度存 state.inputH）；底部 composer 行贴底（距卡片底边 16px）= 输入条 766×h r22 bg-subtle（textarea，
 *     Enter 发送 / Shift+Enter 换行）+ 发送圆钮 40×40 brand 行内右侧底部对齐（gap 10）。
 *   - 消息气泡：user 右对齐 brand 底白字（纯文本 pre-wrap）；assistant 左对齐白底 + 头像 28×28 r8 bg-chip，
 *     **内容走 renderMarkdown（js/markdown.js，零 innerHTML）**，错误气泡纯文本。
 *   - 数据：GET /api/ai/chats + GET /api/ai/chats/:id；发送用 ai.js 的 consultStream（SSE）。
 *   - **AI 不可达时给可见错误提示（气泡内错误文案 + toast），不 console.error，ready=1**。
 *   - 无 action 热区（侧栏 10 个 nav 由外壳提供）。
 *   - record_id（本轮后端新增 ai_chats.record_id，可空）：从病历页带 ?record_id= 进入时，新建会话请求体
 *     附 record_id（保留 record_ids 数组语义不变，本页不发送 record_ids）；列表行显示可点的「病历 #N」、
 *     上下文条显示「关联病历 #N」→ #/records/:id；字段为空一律不渲染。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import { ai as aiApi, records as recordsApi, members as membersApi } from '../api.js';
import { consultStream, chats } from '../ai.js';
import { confirmModal, openModal } from '../components/modal.js';
import { toastError, toastWarn, toastOk } from '../components/toast.js';
import { renderMarkdown } from '../markdown.js';
import { date } from '../format.js';
import store from '../store.js';

const DASH = '—';
const MAX_SESSIONS = 8;
const INPUT_MIN_H = 44;   // 输入条拖拽高度下限（px）
const INPUT_MAX_H = 200;  // 输入条拖拽高度上限（px）

const clampInputH = (h) => Math.min(INPUT_MAX_H, Math.max(INPUT_MIN_H, Math.round(h) || INPUT_MIN_H));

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
  const q = (ctx && ctx.query) || {};

  /**
   * 问诊写入口门控（权限 P0 第二步）：
   *   - POST /api/ai/consult 对 viewer 恒 403（src/routes/ai.js:939，「当前账号为只读角色，无法发起 AI 问诊」）；
   *     其余角色需有至少一个可见成员/可读会话（requireRead(member_id)）才能发起。
   *   - viewer / 不可发起会话：输入框与发送按钮 disabled，placeholder 改为只读提示；不渲染「+ 新建问诊」「更换 ∨」。
   *   - 会话删除（DELETE /api/ai/chats/:id → requireWrite(member_id)）：仅该会话成员可写（store.canWriteMember）时显示。
   *   - 历史会话浏览 / 切换 / 消息阅读属读操作，保留。
   */
  const role = (ctx && (ctx.role || (ctx.user && ctx.user.role))) || store.getRole() || '';
  const isViewer = role === 'viewer';

  const state = {
    chats: [],
    chatId: null,
    chat: null,
    messages: [],
    records: [],
    recordsAll: [],
    recordCountByMember: new Map(),
    members: [],
    presetMemberId: Number(q.member_id) || null,
    presetRecordId: Number(q.record_id) || null,
    sending: false,
    error: '',
    inputH: INPUT_MIN_H,   // 输入条高度（拖拽把手调整，仅存页面内存；paint 重建后按此还原）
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
    state.recordsAll = Array.isArray(records) ? records : [];
    const cnt = new Map();
    for (const r of state.recordsAll) {
      cnt.set(Number(r.member_id), (cnt.get(Number(r.member_id)) || 0) + 1);
    }
    state.recordCountByMember = cnt;
    if (!state.chatId) {
      const scoped = state.presetMemberId
        ? state.chats.filter((c) => Number(c.member_id) === state.presetMemberId)
        : state.chats;
      if (scoped.length) state.chatId = scoped[0].id;
    }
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
    paint(true);
  }

  /* ---------------- 发送 ---------------- */

  /** 当前状态是否允许发起 / 续写问诊（viewer 恒不可；无可见成员且无已选会话也不可） */
  function canChatNow() {
    if (isViewer) return false;
    return !!(state.chat || state.members.length > 0 || state.chats.length > 0);
  }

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

  /** AI 气泡 → Markdown 渲染（全部 textContent 落 DOM，见 markdown.js 安全说明） */
  function setBubbleMarkdown(bubble, text) {
    bubble.classList.add('p15-bubble--md');
    bubble.textContent = '';
    bubble.appendChild(renderMarkdown(String(text || '')));
  }

  /** 错误气泡保持纯文本（不解析 markdown） */
  function setBubblePlainError(bubble, msg) {
    bubble.classList.remove('p15-bubble--md');
    bubble.classList.add('is-error');
    bubble.textContent = String(msg || '');
  }

  function bubbleAi(text, isError) {
    const bubble = el('div', { class: `p15-bubble p15-bubble--ai${isError ? ' is-error' : ''}` });
    if (isError) bubble.textContent = String(text || '');
    else setBubbleMarkdown(bubble, text);
    return el('div', { class: 'p15-msg p15-msg--ai' }, [
      el('span', { class: 'p15-avatar', 'aria-hidden': 'true' }),
      bubble,
    ]);
  }

  /** 流式占位气泡（纯文本「正在思考…」，首个 delta 起切换为 Markdown） */
  function aiPlaceholder(text) {
    return el('div', { class: 'p15-msg p15-msg--ai' }, [
      el('span', { class: 'p15-avatar', 'aria-hidden': 'true' }),
      el('div', { class: 'p15-bubble p15-bubble--ai', text: String(text || '') }),
    ]);
  }

  async function send() {
    if (state.sending) return;
    if (!canChatNow()) return;   // 双保险：只读角色 / 无可发起范围不发写请求（后端必 403）
    const text = String((inputEl && inputEl.value) || '').trim();
    if (!text) { toastWarn('请输入要咨询的问题'); return; }

    const chat = state.chat;
    let memberId = chat && chat.member_id;
    if (!memberId) memberId = state.presetMemberId;
    /**
     * 病历 → 问诊（D12 带 ?record_id= 进入）：后端本轮新增 ai_chats.record_id（可空，来源绑定），
     * 入参名 / 响应字段名以 src/routes/ai.js 为准：请求体 record_id、POST 响应与 SSE meta 回传 record_id、
     * GET /api/ai/chats 每行 + GET /api/ai/chats/:id 的 chat 均含 record_id。
     * record_ids（上下文预选数组）语义不变：本页从未发送该字段，继续由后端自行解析。
     * resolveConsultBindRecord 要求 record 属于同一 member_id，否则 400 → 这里先补齐成员，再只在匹配时绑定。
     */
    const presetRecord = state.presetRecordId
      ? (state.recordsAll.find((x) => Number(x.id) === state.presetRecordId) || null)
      : null;
    if (!memberId && presetRecord && presetRecord.member_id) memberId = presetRecord.member_id;
    if (!memberId) {
      // 新建会话：取当前可用成员（优先第一个成员的 id）
      memberId = state.members.length ? state.members[0].id : null;
    }
    if (!memberId) { toastWarn('没有可用成员，无法发起问诊'); return; }
    const bindRecordId = !chat && presetRecord && Number(presetRecord.member_id) === Number(memberId)
      ? Number(presetRecord.id)
      : null;

    state.sending = true;
    state.error = '';
    inputEl.value = '';

    const aiNode = aiPlaceholder('正在思考…');
    const aiBubble = aiNode.querySelector('.p15-bubble');
    let acc = '';
    let started = false;
    let rafId = 0;
    // 流式增量 → rAF 节流整段重绘 Markdown（避免每个 token 全量重建）
    const flushMd = () => {
      rafId = 0;
      setBubbleMarkdown(aiBubble, acc);
      scrollBottom();
    };
    if (msgBox) {
      msgBox.appendChild(bubbleUser(text));
      msgBox.appendChild(aiNode);
      scrollBottom();
    }

    try {
      const res = await consultStream(
        {
          message: text,
          member_id: Number(memberId),
          ...(chat ? { chat_id: chat.id } : {}),
          ...(bindRecordId ? { record_id: bindRecordId } : {}),
        },
        {
          onMeta: (m) => { if (m && m.chat_id) state.chatId = Number(m.chat_id); },
          onDelta: (t) => {
            started = true;
            acc += t;
            if (!rafId) rafId = requestAnimationFrame(flushMd);
          },
          onError: () => {},
        },
      );
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      if (!started && res && res.text) acc = res.text;
      if (acc) setBubbleMarkdown(aiBubble, acc);   // 终绘一次
      else setBubblePlainError(aiBubble, '（本轮未返回内容）');
      scrollBottom();
      state.sending = false;
      await loadAll();
      if (state.chatId) await loadChat(state.chatId);
      paint(true);
    } catch (e) {
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      state.sending = false;
      const msg = (e && e.message) || 'AI 服务暂时不可用';
      state.error = msg;
      setBubblePlainError(aiBubble, `发送失败：${msg}`);
      scrollBottom();
      toastError(`AI 问诊失败：${msg}`);
      // 保留用户刚输入的内容，便于重试
      if (inputEl && !inputEl.value) inputEl.value = text;
    }
  }

  /* ---------------- 绘制 ---------------- */

  /** 拖拽把手：pointerdown/move/up 调整输入区高度（44–200px），消息区 flex 自动收缩 */
  function attachResizer(handle, bar) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      const startY = e.clientY;
      const startH = bar.getBoundingClientRect().height;
      handle.classList.add('is-dragging');
      document.body.classList.add('p15-resizing');   // 拖拽期间全局禁止文本选中 + row-resize 光标
      try { handle.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
      const onMove = (ev) => {
        const h = clampInputH(startH + (startY - ev.clientY)); // 向上拖 → 变高
        if (h !== state.inputH) {
          state.inputH = h;
          bar.style.height = `${h}px`;
        }
      };
      const onUp = (ev) => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        try {
          if (handle.hasPointerCapture && handle.hasPointerCapture(ev.pointerId)) handle.releasePointerCapture(ev.pointerId);
        } catch { /* 忽略 */ }
        handle.classList.remove('is-dragging');
        document.body.classList.remove('p15-resizing');
        scrollBottom();
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
  }

  function sessionItem(chat, idx) {
    const on = state.chatId === chat.id;
    // 删除会话 = 写操作（DELETE /api/ai/chats/:id → requireWrite(member_id)）：不可写不渲染删除按钮
    let delBtn = null;
    if (store.canWriteMember(chat.member_id)) {
      delBtn = el('button', { class: 'p15-sess__del', type: 'button', 'aria-label': '删除会话' });
      delBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">'
        + '<path d="M3.5 3.5l7 7M10.5 3.5l-7 7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const yes = await confirmModal({
          title: '删除问诊会话',
          message: `「${chat.title || '未命名会话'}」删除后不可恢复。`,
          okText: '删除',
          danger: true,
        });
        if (!yes) return;
        try {
          await chats.remove(chat.id);
          toastOk('会话已删除');
          await afterDelete(chat.id);
        } catch (err) {
          toastError((err && err.message) || '删除失败');
        }
      });
    }
    const item = el('div', {
      class: `p15-sess${on ? ' is-active' : ''}`,
      role: 'button',
      tabindex: '0',
      style: { top: `${57 + idx * 61}px` },
      'aria-current': on ? 'true' : 'false',
    }, [
      el('span', { class: 'p15-sess__t', text: chat.title || '未命名会话' }),
      el('span', { class: 'p15-sess__d', text: metaOf(chat) }),
      // 会话列表：GET /api/ai/chats 每行回传 record_id（可空）→ 有值才渲染，点击跳病历详情
      // 注意路由是 #/records/:id（main.js PAGES），不存在单数 #/record/:id
      chat.record_id
        ? (() => {
          const a = el('a', { class: 'p15-sess__rec', href: `#/records/${chat.record_id}`, text: `病历 #${chat.record_id}`, title: `关联病历 #${chat.record_id}` });
          a.addEventListener('click', (ev) => ev.stopPropagation());   // 不触发所在行的「切换会话」
          return a;
        })()
        : null,
      delBtn,
    ]);
    const activate = async () => {
      if (state.chatId === chat.id) return;
      state.chatId = chat.id;
      state.error = '';
      await loadChat(chat.id);
      paint(true);
    };
    item.addEventListener('click', activate);
    item.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); }
    });
    return item;
  }

  /**
   * 「更换 ∨」→ 档案范围单选弹窗（桌面端补充能力；后端问诊会话 member_id 创建后不可变，
   * 故切换范围 = 清空当前会话并从新会话开始，与移动端「更换」挑既有会话的行为不同）。
   */
  function openScopePicker() {
    const members = Array.isArray(state.members) ? state.members : [];
    const currentId = state.chat
      ? Number(state.chat.member_id)
      : (state.presetMemberId ? Number(state.presetMemberId) : null);
    let selectedId = currentId;
    if (!selectedId || !members.some((m) => Number(m.id) === selectedId)) {
      selectedId = members.length ? Number(members[0].id) : null;
    }

    const body = el('div', { class: 'p15-pick' });
    if (!members.length) {
      body.appendChild(el('div', { class: 'p15-pick__empty', text: '暂无成员' }));
    } else {
      for (const m of members) {
        const meta = [m.relationship, m.gender, m.birth_date].filter(Boolean).join(' · ');
        const radio = el('input', { class: 'p15-pick__radio', type: 'radio', name: 'p15-scope', value: String(m.id) });
        radio.checked = Number(m.id) === selectedId;
        radio.addEventListener('change', () => { if (radio.checked) selectedId = Number(m.id); });
        body.appendChild(el('label', { class: 'p15-pick__row' }, [
          radio,
          el('span', { class: 'p15-pick__txt' }, [
            el('span', { class: 'p15-pick__name', text: m.name || DASH }),
            meta ? el('span', { class: 'p15-pick__meta', text: meta }) : null,
          ]),
        ]));
      }
    }

    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '确定' });
    const foot = el('div', { style: { display: 'contents' } }, [cancel, ok]);
    const modal = openModal({ title: '更换档案范围', body, foot, width: 400 });

    cancel.addEventListener('click', () => modal.close('cancel'));
    ok.addEventListener('click', () => {
      modal.close('ok');
      if (!members.length) { toastWarn('暂无成员'); return; }
      const m = members.find((x) => Number(x.id) === Number(selectedId)) || members[0];
      if (!m) { toastWarn('暂无成员'); return; }
      state.presetMemberId = Number(m.id);
      state.presetRecordId = null;
      state.chatId = null;
      state.chat = null;
      state.messages = [];
      state.records = [];
      state.error = '';
      paint(true);
      toastOk('已切换档案：' + (m.name || DASH));
    });
  }

  function contextBar() {
    const chat = state.chat;
    let memberName = (chat && chat.member_name) || DASH;
    if (!chat && state.presetMemberId) {
      const m = state.members.find((x) => Number(x.id) === state.presetMemberId);
      if (m) memberName = m.name || DASH;
    }
    const recs = state.records || [];
    let recTitle;
    if (recs.length) recTitle = `${recs[0].title || '病历'}（全文）`;
    else if (state.presetRecordId) {
      const r = state.recordsAll.find((x) => Number(x.id) === state.presetRecordId);
      recTitle = r ? `${r.title || '病历'}（全文）` : '全部病历（全文）';
    } else recTitle = '全部病历（全文）';
    const memberId = chat ? Number(chat.member_id) : state.presetMemberId;
    const n = memberId ? (state.recordCountByMember.get(memberId) || 0) : 0;
    const sum = `近 ${n} 条病历摘要`;

    const ctxBar = el('div', { class: 'p15-ctx' }, [
      el('span', { class: 'p15-ctx__l', text: '档案范围：' }),
      el('span', { class: 'p15-ctx__chip p15-ctx__chip--1', text: memberName, title: memberName }),
      el('span', { class: 'p15-ctx__chip p15-ctx__chip--2', text: recTitle, title: recTitle }),
      el('span', { class: 'p15-ctx__chip p15-ctx__chip--3', text: sum, title: sum }),
      (() => {
        // 「更换 ∨」= 切换档案范围并新开会话（写入口）：不可发起问诊时不渲染
        if (!canChatNow()) return null;
        const more = el('button', {
          class: 'p15-ctx__more', type: 'button', text: '更换 ∨',
          'aria-haspopup': 'dialog', 'aria-label': '更换档案范围', title: '更换档案范围（从新会话开始）',
        });
        more.addEventListener('click', openScopePicker);
        return more;
      })(),
    ]);
    // 会话详情（GET /api/ai/chats/:id → chat.record_id）：有来源病历才渲染，可点击跳 #/records/:id
    if (chat && chat.record_id) {
      ctxBar.appendChild(el('a', {
        class: 'p15-ctx__chip p15-ctx__chip--rec',
        href: `#/records/${chat.record_id}`,
        text: `关联病历 #${chat.record_id}`,
        title: `打开来源病历 #${chat.record_id}`,
      }));
    }
    return ctxBar;
  }

  function paint(keepInputFocus) {
    const focusVal = inputEl ? inputEl.value : '';
    const canChat = canChatNow();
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
    // 不可发起问诊（viewer / 无可用成员）时不渲染「+ 新建问诊」入口
    if (canChat) left.appendChild(newBtn);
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
        text: state.chatId
          ? '该会话暂无消息记录'
          : (canChat ? '选择左侧会话，或在下方输入框直接发起新的问诊' : '当前账号只读，无法发起问诊'),
      }));
    }
    for (const m of state.messages) {
      if (m.role === 'user') msgBox.appendChild(bubbleUser(m.content));
      else msgBox.appendChild(bubbleAi(m.content, false));
    }
    right.appendChild(msgBox);

    /* 输入条：textarea（Enter 发送 / Shift+Enter 换行 / IME 组词防误发），高度按 state.inputH 还原 */
    const bar = el('div', { class: 'p15-inputbar', style: { height: `${clampInputH(state.inputH)}px` } });
    inputEl = el('textarea', {
      class: 'p15-input', name: 'message', rows: '1',
      placeholder: canChat ? '继续追问，例如「低嘌呤饮食具体怎么吃？」' : '当前账号只读，无法发起问诊',
      autocomplete: 'off', 'aria-label': '输入要咨询的问题',
    });
    inputEl.value = focusVal;
    if (!canChat) inputEl.disabled = true;
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        send();
      }
    });
    bar.appendChild(inputEl);

    /* 拖拽把手（输入区上方，6px）：pointer 事件调整 .p15-inputbar 高度（clamp 44–200px），
       消息区 flex 自动收缩；高度存 state.inputH，paint() 重建后还原 */
    const resizer = el('div', {
      class: 'p15-resizer',
      role: 'separator',
      'aria-orientation': 'horizontal',
      'aria-label': '拖拽调整输入框高度',
      title: '按住上下拖拽调整输入框高度',
    });
    attachResizer(resizer, bar);
    right.appendChild(resizer);

    /* 底部 composer 行：输入条（textarea 可调高，宽 766）+ 发送圆钮 40×40 底部对齐（gap 10） */
    const composer = el('div', { class: 'p15-composer' });
    composer.appendChild(bar);

    const sendBtn = el('button', { class: 'p15-send', type: 'button', 'aria-label': '发送' });
    sendBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">'
      + '<path d="M2.6 15.4L16.2 9 2.6 2.6l2 5.6 7.6.8-7.6.8-2 5.6Z" fill="#fff"/></svg>';  // 静态图标（非用户/模型内容）
    sendBtn.addEventListener('click', send);
    if (!canChat) sendBtn.disabled = true;
    composer.appendChild(sendBtn);
    right.appendChild(composer);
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
