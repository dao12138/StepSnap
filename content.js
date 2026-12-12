// StepSnap Content Script
// 在 mousedown 捕获阶段拦截左键点击，提取智能中文步骤文案，等待截屏完成后再渲染红圈反馈

(() => {
  // 幂等守卫：防止 background 动态注入时重复绑定监听器
  if (window.__STEPSNAP_CONTENT_LOADED__) {
    return;
  }
  window.__STEPSNAP_CONTENT_LOADED__ = true;

  const FLOATING_BAR_ID = 'stepsnap-floating-bar';
  const STYLE_ID = 'stepsnap-injected-style';
  const MAX_TEXT_LEN = 30;
  const LOCAL_THROTTLE_MS = 500;

  let isRecording = false;
  let stepCount = 0;
  let lastClickTime = 0;

  // 注入轻量样式（悬浮提示条 + 截屏后红圈闪烁动效）
  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      #${FLOATING_BAR_ID} {
        position: fixed;
        right: 20px;
        bottom: 20px;
        z-index: 2147483647;
        display: none;
        align-items: center;
        gap: 8px;
        padding: 9px 15px;
        border-radius: 9999px;
        background: rgba(17, 24, 39, 0.92);
        color: #F9FAFB;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
        font-size: 13px;
        font-weight: 500;
        line-height: 1;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
        border: 1px solid rgba(255, 255, 255, 0.14);
        backdrop-filter: blur(8px);
        user-select: none;
        cursor: default;
      }
      #${FLOATING_BAR_ID} .stepsnap-rec-dot {
        width: 9px;
        height: 9px;
        border-radius: 50%;
        background: #EF4444;
        box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.7);
        animation: stepsnap-pulse 1.5s infinite;
        flex-shrink: 0;
      }
      @keyframes stepsnap-pulse {
        0% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.75); }
        70% { box-shadow: 0 0 0 7px rgba(239, 68, 68, 0); }
        100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0); }
      }
      .stepsnap-click-ripple {
        position: fixed;
        z-index: 2147483646;
        width: 44px;
        height: 44px;
        margin-left: -22px;
        margin-top: -22px;
        border-radius: 50%;
        border: 3px solid rgba(239, 68, 68, 0.92);
        background: rgba(239, 68, 68, 0.22);
        pointer-events: none;
        box-sizing: border-box;
        animation: stepsnap-ripple-fade 0.42s ease-out forwards;
      }
      @keyframes stepsnap-ripple-fade {
        0% { transform: scale(0.65); opacity: 1; }
        100% { transform: scale(1.35); opacity: 0; }
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // 创建或更新右下角极简悬浮提示条
  function renderFloatingBar() {
    ensureStyles();
    let bar = document.getElementById(FLOATING_BAR_ID);
    if (!bar) {
      bar = document.createElement('div');
      bar.id = FLOATING_BAR_ID;
      bar.innerHTML = `<span class="stepsnap-rec-dot"></span><span class="stepsnap-bar-text"></span>`;
      (document.body || document.documentElement).appendChild(bar);
    }

    const textNode = bar.querySelector('.stepsnap-bar-text');
    if (textNode) {
      textNode.textContent = `StepSnap 录制中 · 已记录 ${stepCount} 步`;
    }
    bar.style.display = isRecording ? 'inline-flex' : 'none';
  }

  // 在截屏完成后播放半透明红圈闪烁（严禁在截屏前渲染，避免残影进入原图）
  function showPostCaptureFlash(clientX, clientY) {
    ensureStyles();
    const ripple = document.createElement('div');
    ripple.className = 'stepsnap-click-ripple';
    ripple.style.left = `${clientX}px`;
    ripple.style.top = `${clientY}px`;
    (document.body || document.documentElement).appendChild(ripple);
    setTimeout(() => {
      ripple.remove();
    }, 450);
  }

  // 清洗并截断文本至 30 字内
  function cleanText(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const normalized = raw.replace(/\s+/g, ' ').trim();
    if (!normalized) return '';
    if (normalized.length <= MAX_TEXT_LEN) return normalized;
    return `${normalized.slice(0, MAX_TEXT_LEN)}…`;
  }

  // 推断元素中文语义名词
  function getSemanticRole(el) {
    const tag = (el.tagName || '').toLowerCase();
    const role = (el.getAttribute && el.getAttribute('role') || '').toLowerCase();
    const type = (el.getAttribute && el.getAttribute('type') || '').toLowerCase();

    if (tag === 'input') {
      if (['button', 'submit', 'reset'].includes(type)) return '按钮';
      if (['checkbox', 'radio'].includes(type)) return '选项';
      return '输入框';
    }
    if (tag === 'textarea') return '输入框';
    if (tag === 'select') return '下拉框';
    if (tag === 'button' || role === 'button') return '按钮';
    if (tag === 'a' || role === 'link') return '链接';
    if (role === 'menuitem' || role === 'tab' || role === 'option') return '菜单项';
    if (tag === 'img' || tag === 'svg') return '图标';
    return '按钮';
  }

  // 元素文案智能兜底：innerText -> aria-label -> title -> placeholder -> alt -> 标签语义
  function buildStepDescription(rawTarget) {
    if (!rawTarget || rawTarget.nodeType !== Node.ELEMENT_NODE) {
      return '点击页面区域';
    }

    // 若点到按钮/链接内部的 span/svg，向上吸附到最近可交互祖先元素，提升文案命中率
    const interactiveEl =
      rawTarget.closest(
        'button, a, input, textarea, select, [role="button"], [role="link"], [role="menuitem"], [role="tab"], label'
      ) || rawTarget;

    const candidates = [
      interactiveEl.innerText,
      rawTarget.innerText,
      interactiveEl.getAttribute('aria-label'),
      rawTarget.getAttribute('aria-label'),
      interactiveEl.getAttribute('title'),
      rawTarget.getAttribute('title'),
      interactiveEl.getAttribute('placeholder'),
      rawTarget.getAttribute('placeholder'),
      interactiveEl.getAttribute('alt'),
      rawTarget.getAttribute('alt'),
      interactiveEl.querySelector && interactiveEl.querySelector('img[alt]')?.getAttribute('alt')
    ];

    let label = '';
    for (const item of candidates) {
      const cleaned = cleanText(item);
      if (cleaned) {
        label = cleaned;
        break;
      }
    }

    const semanticNoun = getSemanticRole(interactiveEl);
    if (label) {
      return `点击“${label}”${semanticNoun}`;
    }

    const tag = (interactiveEl.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return '点击输入框';
    if (tag === 'select') return '点击下拉选择框';
    if (tag === 'a') return '点击链接';
    if (tag === 'button') return '点击按钮';
    if (tag === 'img' || tag === 'svg') return '点击图标';
    return '点击页面区域';
  }

  // mousedown 捕获阶段监听左键点击
  function handleMouseDown(event) {
    if (!isRecording) return;
    // 仅拦截鼠标左键
    if (event.button !== 0) return;

    const target = event.target;
    // 避开对 StepSnap 悬浮提示条自身的误录
    if (target && target.closest && target.closest(`#${FLOATING_BAR_ID}`)) {
      return;
    }

    const now = Date.now();
    if (now - lastClickTime < LOCAL_THROTTLE_MS) {
      return;
    }
    lastClickTime = now;

    const clientX = event.clientX;
    const clientY = event.clientY;
    const payload = {
      url: window.location.href,
      title: document.title || '',
      description: buildStepDescription(target),
      clientX,
      clientY,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      docClientWidth: document.documentElement.clientWidth || window.innerWidth,
      docClientHeight: document.documentElement.clientHeight || window.innerHeight,
      dpr: window.devicePixelRatio || 1
    };

    try {
      chrome.runtime.sendMessage(
        { type: 'STEPSNAP_CAPTURE_STEP', payload },
        (response) => {
          if (chrome.runtime.lastError) {
            return;
          }
          if (response && response.ok) {
            stepCount = response.count;
            renderFloatingBar();
            // 截屏完成后再展示半透明红圈闪烁，杜绝残影进图
            showPostCaptureFlash(clientX, clientY);
          }
        }
      );
    } catch (err) {
      // 扩展刷新后旧标签页可能触发 Extension context invalidated，静默降级
    }
  }

  // 监听来自 background 的录制状态同步
  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== 'STEPSNAP_SYNC_STATE') return;
    isRecording = Boolean(message.isRecording);
    if (typeof message.count === 'number') {
      stepCount = message.count;
    }
    renderFloatingBar();
  });

  // 绑定捕获阶段 mousedown（确保在页面跳转或 SPA 阻止冒泡前第一时间捕获）
  window.addEventListener('mousedown', handleMouseDown, { capture: true, passive: true });

  // 页面加载时主动拉取一次状态（确保跨页面跳转后录制条持续存在）
  try {
    chrome.runtime.sendMessage({ type: 'STEPSNAP_GET_STATE' }, (response) => {
      if (chrome.runtime.lastError || !response || !response.ok) return;
      isRecording = Boolean(response.isRecording);
      stepCount = response.count || 0;
      renderFloatingBar();
    });
  } catch (err) {
    // 忽略初始化异常
  }
})();
