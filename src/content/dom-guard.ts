/**
 * B 站页面 Vue SSR 水合安全门禁（全扩展唯一权威判定入口）。
 *
 * 根因约束：
 * B 站视频页主包（video.*.js）在 window.load 之后异步执行 Vue 2 SSR 水合（#app[data-server-rendered="true"]），
 * 随后异步加载 bili-header.umd.js 接管 #biliMainHeader。
 * 在此完成前向 #app 内部插入/修改任何 DOM，都会引发 Vue Hydration Bailout，
 * 导致 bili-header.umd.js 抛出 TypeError: Cannot read properties of null (reading 'nextSibling')，
 * 使 #biliMainHeader 被清空为空白白条。
 *
 * 因此本模块确立两条不可突破的硬红线：
 * 1. 绝不提供「超时后强行向 #app 写入」的后门；
 * 2. 所有向 #app 内部挂载/修改节点的入口在写入前必须再次调用 canMutateBiliAppDom() 校验。
 */

export interface HydrationSnapshot {
  readyState: DocumentReadyState;
  visibilityState: DocumentVisibilityState;
  hasSsrMarker: boolean;
  headerExists: boolean;
  headerHtmlLength: number;
  headerIsSsrSkeleton: boolean;
  headerHasClientContent: boolean;
  hasPlayerReady: boolean;
}

export interface HydrationCheckOptions {
  /** 视频/番剧播放页设为 true，要求播放器核心容器已挂载 */
  requireVideoReady?: boolean;
  /** 允许在隐藏标签页下放行（默认 false，避免后台标签页竞态） */
  allowHidden?: boolean;
}

const CLIENT_HEADER_SELECTORS = [
  '#biliMainHeader .nav-search-input',
  '#biliMainHeader .header-avatar-wrap',
  '#biliMainHeader .header-login-entry',
  '#biliMainHeader .download-entry',
  '#biliMainHeader .bili-header__menu',
  '#biliMainHeader .bili-header--mini'
].join(', ');

const PLAYER_READY_SELECTORS = [
  '.bpx-player-video-wrap',
  '#bilibili-player video',
  '#bilibili-player bwp-video'
].join(', ');

/**
 * 纯函数判定：根据当前页面快照判断向 #app 内部写入 DOM 是否绝对安全。
 * 拆分纯函数便于单元测试直接覆盖所有边界场景。
 */
export function evaluateHydrationSafety(
  snap: HydrationSnapshot,
  options: HydrationCheckOptions = {}
): boolean {
  const { requireVideoReady = false, allowHidden = false } = options;

  if (snap.readyState !== 'complete') {
    return false;
  }

  if (!allowHidden && snap.visibilityState === 'hidden') {
    return false;
  }

  // 硬红线 1：只要页面仍带 SSR 未水合标记，绝对禁止碰 #app 内部 DOM
  if (snap.hasSsrMarker) {
    return false;
  }

  // 硬红线 2：只要存在 #biliMainHeader，就必须等 bili-header.umd.js 完成客户端接管且内容非空
  if (snap.headerExists) {
    if (snap.headerHtmlLength <= 0) {
      return false;
    }
    if (snap.headerIsSsrSkeleton && !snap.headerHasClientContent) {
      return false;
    }
    if (!snap.headerHasClientContent) {
      return false;
    }
  }

  // 视频播放页必须等播放器真实挂载完成
  if (requireVideoReady && !snap.hasPlayerReady) {
    return false;
  }

  return true;
}

/**
 * 采集当前真实页面的水合状态快照（纯读操作，零 DOM 写入）。
 */
export function captureHydrationSnapshot(doc: Document = document): HydrationSnapshot {
  const appEl = doc.getElementById('app');
  const hasSsrMarker = Boolean(
    appEl?.hasAttribute('data-server-rendered') || doc.querySelector('[data-server-rendered]')
  );

  const headerEl = doc.getElementById('biliMainHeader');
  const headerExists = Boolean(headerEl);
  const headerHtmlLength = headerEl ? headerEl.innerHTML.trim().length : 0;
  // B 站 SSR 静态顶栏外层为 .bili-header.fixed-header；bili-header.umd.js 接管后会变为 .bili-header--mini / .bili-header__menu
  const headerIsSsrSkeleton = Boolean(
    headerEl?.querySelector(':scope > .bili-header.fixed-header')
  );
  const headerHasClientContent = Boolean(doc.querySelector(CLIENT_HEADER_SELECTORS));
  const hasPlayerReady = Boolean(doc.querySelector(PLAYER_READY_SELECTORS));

  return {
    readyState: doc.readyState,
    visibilityState: doc.visibilityState,
    hasSsrMarker,
    headerExists,
    headerHtmlLength,
    headerIsSsrSkeleton,
    headerHasClientContent,
    hasPlayerReady
  };
}

/**
 * 同步校验当前是否允许向 B 站 #app 内部写入 DOM。
 * 任何向 #app 子树插入节点的函数，都必须在执行 appendChild/insertBefore 前调用本函数。
 */
export function canMutateBiliAppDom(
  options: HydrationCheckOptions = {},
  doc: Document = document
): boolean {
  return evaluateHydrationSafety(captureHydrationSnapshot(doc), options);
}

/**
 * 检查页面是否仍处于 SSR 未水合状态（即便在极端情况下兜底也不允许触碰 #app）。
 */
export function isBiliSsrPending(doc: Document = document): boolean {
  const appEl = doc.getElementById('app');
  return Boolean(
    appEl?.hasAttribute('data-server-rendered') || doc.querySelector('[data-server-rendered]')
  );
}

export interface WaitHydrationOptions extends HydrationCheckOptions {
  /** 门禁首次通过后再次复检的稳定缓冲毫秒数，默认 450ms */
  settleDelayMs?: number;
  /** 可选取消信号 */
  signal?: AbortSignal;
}

/**
 * 持续等待直到 B 站 Vue SSR 与 #biliMainHeader 客户端微前端全部完成水合。
 *
 * 刻意不设「超时放行」：哪怕慢网或后台标签页延迟 15 秒甚至更久，
 * 也绝不会提前放行向 #app 写入节点；一旦真正水合完成立即通过 MutationObserver 毫秒级唤醒。
 */
export function waitForBiliAppSafeToMutate(options: WaitHydrationOptions = {}): Promise<boolean> {
  const { requireVideoReady = false, allowHidden = false, settleDelayMs = 450, signal } = options;

  if (signal?.aborted) {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let settleTimer: number | null = null;
    let pollTimer: number | null = null;
    let observer: MutationObserver | null = null;

    let throttleTimer: number | null = null;

    const cleanup = () => {
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (throttleTimer !== null) {
        window.clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
      observer?.disconnect();
      observer = null;
      window.removeEventListener('load', scheduleCheck);
      document.removeEventListener('visibilitychange', scheduleCheck);
      signal?.removeEventListener('abort', onAbort);
    };

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ok);
    };

    const onAbort = () => finish(false);

    const checkNow = () => {
      if (settled) return;
      if (signal?.aborted) {
        finish(false);
        return;
      }

      const safe = canMutateBiliAppDom({ requireVideoReady, allowHidden });
      if (!safe) {
        if (settleTimer !== null) {
          window.clearTimeout(settleTimer);
          settleTimer = null;
        }
        return;
      }

      if (settleTimer !== null) return;
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        if (settled) return;
        // 缓冲期结束后二次复检，确保没有刚好处于组件重挂载瞬间
        if (canMutateBiliAppDom({ requireVideoReady, allowHidden })) {
          finish(true);
        }
      }, settleDelayMs);
    };

    const scheduleCheck = () => {
      if (settled || throttleTimer !== null) return;
      throttleTimer = window.setTimeout(() => {
        throttleTimer = null;
        checkNow();
      }, 80);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    window.addEventListener('load', scheduleCheck);
    document.addEventListener('visibilitychange', scheduleCheck);

    // 仅监听 #app 属性与 #biliMainHeader / 顶层挂载变更，零 DOM 写入
    const observeTarget = document.getElementById('app') ?? document.documentElement;
    if (observeTarget) {
      observer = new MutationObserver(scheduleCheck);
      observer.observe(observeTarget, {
        attributes: true,
        attributeFilter: ['data-server-rendered', 'class'],
        childList: true,
        subtree: true
      });
    }

    // 低频兜底检查，覆盖观察目标在 observer 建立后才替换等边界情况
    pollTimer = window.setInterval(scheduleCheck, 300);

    checkNow();
  });
}
