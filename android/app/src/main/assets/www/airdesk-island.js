// SPDX-License-Identifier: GPL-3.0-or-later
// Ported from AirDesk (https://github.com/1105355879zzy/AirDesk, GPL-3.0) DynamicIsland.tsx.
// Adapted as a global PhoneBox overlay with auto-fade page dots on 2026-12-07.

import {
  D,
  approvals,
  goPage,
  h,
  haptic,
  pages,
  renderApproval,
  shortDur,
} from './main.js';

// ---------------------------------------------------------------- Global AI Dynamic Island + Auto-Fade Dots
// Ported from AirDesk's DynamicIsland.tsx: floats across every PhoneBox page to surface live AI sessions
// (Antigravity, Claude, Codex, WorkBuddy, Cursor, OpenCode) with tri-state edge breathing aura.

const PROVIDER_META = {
  antigravity: { label: 'Antigravity', color: '#8fd0ff' },
  claude: { label: 'Claude Code', color: '#f6c47f' },
  codex: { label: 'Codex', color: '#6ee7b7' },
  workbuddy: { label: 'WorkBuddy', color: '#a78bfa' },
  cursor: { label: 'Cursor', color: '#93c5fd' },
  opencode: { label: 'OpenCode', color: '#67e8f9' },
  vibe: { label: 'Vibe', color: '#fda4af' },
};

const TONES = {
  working: { label: '执行中', tone: '#8fd0ff', text: '#b5e0ff', glow: 'rgba(120,195,255,0.42)', aura: null },
  waiting: { label: '待确认', tone: '#f5b862', text: '#f7cd8f', glow: 'rgba(245,170,80,0.55)', aura: '245, 170, 80' },
  completed: { label: '已完成', tone: '#5fd4a1', text: '#93e3bf', glow: 'rgba(72,200,150,0.48)', aura: '72, 200, 150' },
  error: { label: '出错', tone: '#f27a8f', text: '#f6a3b1', glow: 'rgba(240,96,120,0.5)', aura: '240, 96, 120' },
};

function providerSvgInner(tool) {
  if (tool === 'antigravity') {
    return `<svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true"><defs><linearGradient id="adiAg" x1="12" y1="3" x2="12" y2="21" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#dbeafe"/><stop offset="0.55" stop-color="#93c5fd"/><stop offset="1" stop-color="#60a5fa"/></linearGradient></defs><path fill="url(#adiAg)" d="M3.2 20.6C5.3 12.9 7.9 3.4 12 3.4s6.7 9.5 8.8 17.2h-3.6C15.8 15.4 14.2 10.2 12 10.2S8.2 15.4 6.8 20.6Z"/><circle cx="12" cy="6.1" r="0.9" fill="#eff6ff" opacity="0.85"/></svg>`;
  }
  if (tool === 'claude') {
    return `<svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true"><g fill="#e8956b">${[0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330].map((a, i) => `<path transform="rotate(${a + 4} 12 12)" d="M11.1 12 L12 ${i % 2 ? 3.8 : 2.5} L12.9 12 Q12 12.9 11.1 12Z"/>`).join('')}</g><circle cx="12" cy="12" r="1.75" fill="#f0a37e"/></svg>`;
  }
  if (tool === 'codex') {
    return `<svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="#6ee7b7" stroke-width="1.5" stroke-linejoin="round">${[0, 60, 120, 180, 240, 300].map((a) => `<rect x="9.2" y="2.9" width="7.2" height="12" rx="3.6" transform="rotate(${a} 12 12)"/>`).join('')}</g></svg>`;
  }
  const col = PROVIDER_META[tool]?.color || '#cbd5e1';
  return `<svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3.5" width="17" height="17" rx="5" fill="none" stroke="${col}" stroke-width="1.5"/><path d="M12 7.5l1.2 3.3 3.3 1.2-3.3 1.2L12 16.5l-1.2-3.3L7.5 12l3.3-1.2Z" fill="${col}"/></svg>`;
}

function providerSvg(tool) {
  const wrap = document.createElement('span');
  wrap.className = 'adi-icon';
  wrap.innerHTML = providerSvgInner(tool);
  return wrap;
}

function normalizeStatus(s) {
  if (!s) return 'idle';
  if (s.status === 'waiting') return 'waiting';
  if (s.status === 'busy' || s.status === 'shell') return 'working';
  if (s.status === 'failed' || s.outcome === 'failed') return 'error';
  if (s.status === 'completed' || s.outcome === 'completed') return 'completed';
  return 'idle';
}

function sessionLabel(s) {
  return s?.title || s?.project || s?.name || PROVIDER_META[s?.tool]?.label || 'AI 任务';
}

/* ── Auto-Fade Page Dots (#dots) ──────────────────────────── */
function initAutoFadeDots() {
  let timer = 0;
  const wakeDots = () => {
    document.body.classList.remove('dots-dim');
    clearTimeout(timer);
    timer = setTimeout(() => {
      document.body.classList.add('dots-dim');
    }, 3500);
  };
  for (const ev of ['pointerdown', 'touchstart', 'wheel', 'keydown']) {
    window.addEventListener(ev, wakeDots, { passive: true, capture: true });
  }
  const pager = document.getElementById('pager');
  pager?.addEventListener('scroll', wakeDots, { passive: true });
  wakeDots();
}

/* ── Global AI Dynamic Island ─────────────────────────────── */
export function initAirDeskIsland() {
  if (document.getElementById('adIsland')) return;
  initAutoFadeDots();

  const aura = h('div', null, h('div', 'ad-aura-glow'));
  aura.id = 'adAura';
  aura.setAttribute('aria-hidden', 'true');

  const backdrop = h('div', 'adi-backdrop');
  backdrop.hidden = true;

  const iconSlot = h('span', 'adi-icon');
  const dotWrap = h('span', 'adi-dot-wrap', h('span', 'adi-dot-halo'), h('span', 'adi-dot'));
  const badgeEl = h('span', 'adi-badge', '');
  const summaryEl = h('span', 'adi-summary', '');
  const thinkEl = h('span', 'adi-think', h('i'), h('i'), h('i'));
  const countEl = h('span', 'adi-count', '');
  const dismissBtn = h('button', 'adi-dismiss', '×');
  dismissBtn.type = 'button';
  dismissBtn.setAttribute('aria-label', '收起提示');
  const flowBar = h('div', 'adi-flow');

  const capsule = h('div', 'adi-capsule', iconSlot, dotWrap, badgeEl, h('span', 'adi-sep', '·'), summaryEl, thinkEl, countEl, dismissBtn, flowBar);
  capsule.setAttribute('role', 'button');
  capsule.tabIndex = 0;

  const sheetHead = h('div', 'adi-sheet-head', h('span', null, 'AI 会话动态'), h('span', null, ''));
  const sheetList = h('div', 'adi-sheet-list');
  const goSessBtn = h('button', 'adi-foot-btn', '查看 Sessions');
  goSessBtn.type = 'button';
  const closeSheetBtn = h('button', 'adi-foot-btn', '收起');
  closeSheetBtn.type = 'button';
  const sheet = h('div', 'adi-sheet', sheetHead, sheetList, h('div', 'adi-sheet-foot', goSessBtn, closeSheetBtn));
  sheet.hidden = true;

  const root = h('div', null, capsule, sheet);
  root.id = 'adIsland';
  document.body.append(aura, backdrop, root);

  const prevStates = new Map();
  const recentDone = new Map(); // id -> { session, expiresAt }
  const dismissedKeys = new Set();
  let sheetOpen = false;
  let currentKey = '';
  let currentKind = 'idle';

  const closeSheet = () => {
    sheetOpen = false;
    sheet.hidden = true;
    backdrop.hidden = true;
  };

  const gotoSessionsPage = () => {
    closeSheet();
    const idx = pages.findIndex((p) => (p.widgets || []).some((w) => w.type === 'sessions'));
    if (idx >= 0) {
      haptic();
      goPage(idx);
    }
  };

  goSessBtn.addEventListener('click', gotoSessionsPage);
  closeSheetBtn.addEventListener('click', closeSheet);
  backdrop.addEventListener('click', closeSheet);

  dismissBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    haptic();
    if (currentKey) dismissedKeys.add(currentKey);
    closeSheet();
    refresh();
  });

  capsule.addEventListener('click', () => {
    haptic();
    if (approvals.length > 0) {
      closeSheet();
      renderApproval();
      return;
    }
    sheetOpen = !sheetOpen;
    sheet.hidden = !sheetOpen;
    backdrop.hidden = !sheetOpen;
    if (sheetOpen) renderSheet();
  });

  const renderSheet = () => {
    const sessions = D.work?.sessions || [];
    sheetHead.lastChild.textContent = `${sessions.length} 个会话`;
    sheetList.replaceChildren();
    if (!sessions.length) {
      sheetList.append(h('div', 'adi-row-sub', '当前没有活跃的 AI 会话'));
      return;
    }
    for (const s of sessions.slice(0, 8)) {
      const kind = normalizeStatus(s);
      const tone = TONES[kind] || { label: '空闲', text: 'rgba(255,255,255,0.5)' };
      const provider = PROVIDER_META[s.tool]?.label || s.tool || 'AI';
      const age = s.since > 0 ? shortDur(Math.max(0, Date.now() - s.since)) : '';
      const sub = [provider, s.title && s.project ? s.project : '', age ? `${age}前` : ''].filter(Boolean).join(' · ');
      const tag = h('span', 'adi-row-tag', tone.label);
      tag.style.color = tone.text;
      const row = h('button', 'adi-row', providerSvg(s.tool), h('div', 'adi-row-body', h('div', 'adi-row-title', sessionLabel(s)), h('div', 'adi-row-sub', sub)), tag);
      row.type = 'button';
      row.addEventListener('click', gotoSessionsPage);
      sheetList.append(row);
    }
  };

  const refresh = () => {
    const now = Date.now();
    const sessions = D.work?.sessions || [];

    // Track busy/waiting -> completed/idle transitions so completed tasks glow green briefly
    for (const s of sessions) {
      const id = s.id || `${s.tool}:${s.name || s.project}`;
      const st = normalizeStatus(s);
      const prev = prevStates.get(id);
      if ((prev === 'working' || prev === 'waiting') && (st === 'completed' || st === 'idle')) {
        recentDone.set(id, { session: s, expiresAt: now + 18_000 });
      } else if (st === 'working' || st === 'waiting') {
        recentDone.delete(id);
      }
      prevStates.set(id, st);
    }
    for (const [id, rec] of recentDone) {
      if (rec.expiresAt <= now) recentDone.delete(id);
    }

    // Priority: 1. Approvals/waiting -> 2. Working -> 3. Recent completed -> 4. Error
    let kind = 'idle';
    let tool = 'antigravity';
    let summary = '';
    let key = '';
    let extraCount = 0;

    if (approvals.length > 0) {
      const a = approvals[0];
      kind = 'waiting';
      tool = String(a.source || 'claude').toLowerCase().includes('workbuddy') ? 'workbuddy' : 'claude';
      summary = `${a.project || a.source || 'AI'} · ${a.tool || '等待确认'}`;
      key = `ap:${a.id}`;
      extraCount = approvals.length;
    } else {
      const waitingList = sessions.filter((s) => normalizeStatus(s) === 'waiting');
      const workingList = sessions.filter((s) => normalizeStatus(s) === 'working');
      const failedList = sessions.filter((s) => normalizeStatus(s) === 'error' && (!s.since || now - s.since < 180_000));
      const completedRecent = [...recentDone.values()].map((r) => r.session);
      const completedFresh = sessions.filter((s) => normalizeStatus(s) === 'completed' && s.since > 0 && now - s.since < 25_000);

      if (waitingList.length) {
        const s = waitingList[0];
        kind = 'waiting'; tool = s.tool; summary = sessionLabel(s); key = `w:${s.id}:${s.since}`;
        extraCount = waitingList.length;
      } else if (workingList.length) {
        const s = workingList[0];
        kind = 'working'; tool = s.tool; summary = sessionLabel(s); key = `b:${s.id}`;
        extraCount = workingList.length;
      } else if (completedRecent.length || completedFresh.length) {
        const s = completedRecent[0] || completedFresh[0];
        const k = `d:${s.id}:${s.since || 0}`;
        if (!dismissedKeys.has(k)) {
          kind = 'completed'; tool = s.tool; summary = sessionLabel(s); key = k;
        }
      } else if (failedList.length) {
        const s = failedList[0];
        const k = `e:${s.id}:${s.since || 0}`;
        if (!dismissedKeys.has(k)) {
          kind = 'error'; tool = s.tool; summary = sessionLabel(s); key = k;
        }
      }
    }

    currentKey = key;
    currentKind = kind;

    const visible = kind !== 'idle';
    root.classList.toggle('visible', visible);
    root.className = `${visible ? 'visible ' : ''}state-${kind}`;

    if (!visible) {
      aura.classList.remove('on');
      if (sheetOpen) closeSheet();
      return;
    }

    const t = TONES[kind];
    root.style.setProperty('--adi-tone', t.tone);
    root.style.setProperty('--adi-text', t.text);
    root.style.setProperty('--adi-glow', t.glow);
    if (iconSlot.dataset.tool !== tool) {
      iconSlot.dataset.tool = tool;
      iconSlot.innerHTML = providerSvgInner(tool);
    }

    badgeEl.textContent = t.label;
    summaryEl.textContent = summary;
    thinkEl.hidden = kind !== 'working';
    countEl.hidden = extraCount <= 1;
    countEl.textContent = extraCount > 1 ? `+${extraCount - 1}` : '';
    dismissBtn.hidden = kind === 'working' || kind === 'waiting';

    if (t.aura) {
      aura.style.setProperty('--ad-aura-rgb', t.aura);
      aura.classList.add('on');
    } else {
      aura.classList.remove('on');
    }

    if (sheetOpen) renderSheet();
  };

  window.addEventListener('phonebox-island-sync', refresh);
  setInterval(refresh, 1500);
  refresh();
}
