/**
 * 应用内自动更新：查 GitHub 最新发行版 → 比版本号 → 下载 APK → 拉起安装器。
 *
 * 两条通道：
 * - 安卓包内走原生 Update 插件（OkHttp，能收进度、能直接装）；
 * - 网页版走 fetch + 跳发行页（浏览器里装不了 APK，只能给下载链接）。
 *
 * 自动检查的节奏：启动 4 秒后查一次，之后每 24 小时最多一次，结果缓存进设置里；
 * 用户点过「稍后再说」的那个版本不再自动弹，避免每次开 App 都被拦一次。
 */

import { APP_VERSION } from './version.js';
import { T } from './i18n.js';
import { openSheet, toast } from './ui.js';
import { setSettings } from './store.js';

const OWNER = 'andyzhang201310-coder';
const REPO = 'tingwen';
const API = `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;
const RELEASES = `https://github.com/${OWNER}/${REPO}/releases`;
/** 自动检查的最小间隔 */
const CHECK_INTERVAL = 24 * 60 * 60 * 1000;

function nativeUpdate() {
  return (typeof window !== 'undefined' && window.Capacitor?.Plugins?.Update) || null;
}

/** 版本号拆成数字数组：'v3.9.0' → [3,9,0] */
function parts(v) {
  return String(v || '')
    .replace(/^v/i, '')
    .split(/[.+-]/)
    .map((x) => parseInt(x, 10) || 0);
}

/** a > b 返回正数，相等返回 0（段数不同时短的补 0） */
export function compareVersions(a, b) {
  const x = parts(a);
  const y = parts(b);
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i += 1) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

function fmtSize(bytes) {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 取最新发行版信息（原生优先，失败再退回网页 fetch） */
export async function fetchLatest() {
  const P = nativeUpdate();
  if (P) {
    const r = await P.latest({ url: API });
    return {
      tag: r.tag,
      name: r.name,
      notes: r.notes,
      publishedAt: r.publishedAt,
      pageUrl: r.pageUrl || RELEASES,
      apkUrl: r.apkUrl || '',
      apkName: r.apkName || '',
      apkSize: r.apkSize || 0,
    };
  }
  const res = await fetch(API, {
    headers: { Accept: 'application/vnd.github+json' },
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  const apk = (j.assets || []).find((a) => /\.apk$/i.test(a.name || ''));
  return {
    tag: j.tag_name || '',
    name: j.name || '',
    notes: j.body || '',
    publishedAt: j.published_at || '',
    pageUrl: j.html_url || RELEASES,
    apkUrl: apk?.browser_download_url || '',
    apkName: apk?.name || '',
    apkSize: apk?.size || 0,
  };
}

/**
 * 检查是否有新版本。
 * @returns {Promise<{available: boolean, latest: string, current: string, info: object}>}
 */
export async function checkForUpdate() {
  const info = await fetchLatest();
  const latest = String(info.tag || '').replace(/^v/i, '');
  if (!latest) throw new Error('no tag');
  return {
    available: compareVersions(latest, APP_VERSION) > 0,
    latest,
    current: APP_VERSION,
    info,
  };
}

/**
 * 更新说明是 GitHub Release 里的 Markdown，弹窗里按纯文本展示，
 * 所以先把标题井号、加粗星号、反引号、引用符号去掉，列表项换成圆点。
 * 不做完整渲染——只求看起来不像代码。
 */
function plainNotes(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^[-*]\s+/gm, '• ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 更新说明太长时截断，弹窗里不铺满三屏 */
function trimNotes(text, max = 900) {
  const s = plainNotes(text);
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}

/**
 * 打开更新弹窗。
 * 安卓包内是「下载并安装」，网页版降级为「打开发行页」。
 */
export function openUpdateSheet(result, { auto = false } = {}) {
  const { info, latest, current } = result;
  const canInstall = !!nativeUpdate() && !!info.apkUrl;
  const size = fmtSize(info.apkSize);
  const notes = trimNotes(info.notes);
  const box = document.createElement('div');
  box.innerHTML = `
    <p class="sheet-desc">${T('upd.desc', { cur: current, v: latest })}${size ? ` · ${size}` : ''}</p>
    ${notes ? `<div class="upd-notes">${escapeHtml(notes)}</div>` : ''}
    ${canInstall ? `
      <div class="upd-progress" id="updProg" hidden>
        <div class="storage-bar"><i style="width:0%"></i></div>
        <div class="hint" id="updProgText"></div>
      </div>
      <button class="btn-primary" id="updGo" style="margin-top:12px">${T(canInstall ? 'upd.download' : 'upd.openPage')}</button>
    ` : `<button class="btn-primary" id="updGo" style="margin-top:12px">${T('upd.openPage')}</button>`}
    <div class="hint" style="margin-top:8px">${canInstall ? '' : T('upd.webOnly')}</div>`;

  const close = openSheet({
    title: T('upd.title', { v: latest }),
    content: box,
    onClose: () => { if (auto) markSkipped(latest); },
  });

  const go = box.querySelector('#updGo');
  go?.addEventListener('click', async () => {
    if (!canInstall) {
      window.open(info.pageUrl || RELEASES, '_blank');
      close?.();
      return;
    }
    go.disabled = true;
    const prog = box.querySelector('#updProg');
    const bar = prog?.querySelector('i');
    const text = box.querySelector('#updProgText');
    if (prog) prog.hidden = false;
    try {
      const P = nativeUpdate();
      const onProgress = (ev) => {
        const { received = 0, total = 0 } = ev || {};
        const pct = total > 0 ? Math.min(100, (received / total) * 100) : 0;
        if (bar) bar.style.width = `${pct.toFixed(1)}%`;
        if (text) {
          text.textContent = total > 0
            ? T('upd.downloading', { pct: pct.toFixed(0) })
            : fmtSize(received);
        }
      };
      const handle = await P.addListener('progress', onProgress);
      let res;
      try {
        res = await P.download({ url: info.apkUrl, name: info.apkName || `tingwen-v${latest}.apk` });
      } finally {
        handle?.remove?.();
      }
      if (text) text.textContent = T('upd.installing');
      await P.install({ path: res.path });
      close?.();
    } catch (e) {
      const code = e?.code || '';
      const msg = code === 'NEED_PERMISSION'
        ? T('upd.needPermission')
        : `${T('upd.dlFailed')}${e?.message ? `：${e.message}` : ''}`;
      if (text) text.textContent = msg;
      toast(msg, 3600);
      go.disabled = false;
    }
  });

  return close;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function markSkipped(version) {
  try {
    await setSettings({ updateSkipped: version });
  } catch { /* 忽略写入失败 */ }
}

/**
 * 启动时的静默检查：开关关掉、24 小时内查过、或这个版本已被「稍后再说」过，都直接返回。
 * 任何网络异常都吞掉——更新检查失败不该打扰用户。
 */
export async function autoCheckUpdate(settings = {}) {
  if (settings.autoUpdateCheck === false) return null;
  const now = Date.now();
  const last = Number(settings.updateCheckedAt || 0);
  if (last && now - last < CHECK_INTERVAL) return null;
  try {
    const res = await checkForUpdate();
    await setSettings({ updateCheckedAt: now });
    if (res.available && settings.updateSkipped !== res.latest) {
      openUpdateSheet(res, { auto: true });
    }
    return res;
  } catch {
    return null;
  }
}

/** 设置页手动检查：失败要给出明确提示，不能静默 */
export async function manualCheckUpdate() {
  toast(T('upd.checking'));
  try {
    const res = await checkForUpdate();
    if (res.available) {
      openUpdateSheet(res);
    } else {
      openSheet({
        title: T('set.checkUpdate'),
        content: `<p class="sheet-desc">${T('upd.none', { v: APP_VERSION })}</p>`,
      });
    }
    await setSettings({ updateCheckedAt: Date.now() });
  } catch (e) {
    openSheet({
      title: T('set.checkUpdate'),
      content: `<p class="sheet-desc">${T('upd.failed')}</p>
        <p class="hint">${escapeHtml(e?.message || '')}</p>`,
      actions: [{ label: T('upd.openPage'), icon: 'download', onClick: () => window.open(RELEASES, '_blank') }],
    });
  }
}
