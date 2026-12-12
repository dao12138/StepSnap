// StepSnap MV3 Background Service Worker
// 负责录制状态持久化、500ms 截屏节流、captureVisibleTab 捕获与结果页跳转

const STORAGE_KEYS = {
  IS_RECORDING: 'stepsnap_is_recording',
  STEPS: 'stepsnap_steps'
};

const THROTTLE_MS = 500;
let lastCaptureTime = 0;
let isCapturing = false;

// 检查 URL 是否允许注入脚本与截屏
function isRestrictedUrl(url) {
  if (!url) return true;
  return (
    url.startsWith('chrome://') ||
    url.startsWith('edge://') ||
    url.startsWith('about:') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('https://chrome.google.com/webstore') ||
    url.startsWith('https://chromewebstore.google.com')
  );
}

// 同步扩展图标角标状态
async function updateBadge(isRecording, count) {
  try {
    if (isRecording) {
      await chrome.action.setBadgeBackgroundColor({ color: '#EF4444' });
      await chrome.action.setBadgeText({ text: count > 0 ? String(count) : 'REC' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch (err) {
    console.warn('[StepSnap] 更新角标失败:', err);
  }
}

// 读取持久化状态（防止 Service Worker 休眠导致内存状态丢失）
async function getState() {
  const data = await chrome.storage.local.get([
    STORAGE_KEYS.IS_RECORDING,
    STORAGE_KEYS.STEPS
  ]);
  const isRecording = Boolean(data[STORAGE_KEYS.IS_RECORDING]);
  const steps = Array.isArray(data[STORAGE_KEYS.STEPS]) ? data[STORAGE_KEYS.STEPS] : [];
  return { isRecording, steps };
}

// 向所有普通网页标签页广播状态变化（用于显示/隐藏右下角悬浮提示条）
async function broadcastStateToTabs(isRecording, count) {
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!tab.id || isRestrictedUrl(tab.url)) continue;
      chrome.tabs.sendMessage(
        tab.id,
        { type: 'STEPSNAP_SYNC_STATE', isRecording, count },
        () => {
          // 忽略未加载 content script 的标签页报错
          void chrome.runtime.lastError;
        }
      );
    }
  } catch (err) {
    console.warn('[StepSnap] 广播状态异常:', err);
  }
}

// 封装 captureVisibleTab 为 Promise，统一捕获 Chrome 频控/权限错误
function captureTabScreenshot(windowId) {
  return new Promise((resolve, reject) => {
    chrome.tabs.captureVisibleTab(
      windowId,
      { format: 'jpeg', quality: 75 },
      (dataUrl) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (!dataUrl) {
          reject(new Error('截屏返回为空'));
          return;
        }
        resolve(dataUrl);
      }
    );
  });
}

// 扩展安装/启动时恢复角标状态
chrome.runtime.onInstalled.addListener(async () => {
  const { isRecording, steps } = await getState();
  await updateBadge(isRecording, steps.length);
});

chrome.runtime.onStartup.addListener(async () => {
  const { isRecording, steps } = await getState();
  await updateBadge(isRecording, steps.length);
});

// 统一消息分发
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === 'STEPSNAP_GET_STATE') {
    getState()
      .then(({ isRecording, steps }) => {
        sendResponse({ ok: true, isRecording, count: steps.length });
      })
      .catch((err) => {
        sendResponse({ ok: false, error: err.message });
      });
    return true;
  }

  if (message.type === 'STEPSNAP_START_RECORDING') {
    (async () => {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!activeTab || isRestrictedUrl(activeTab.url)) {
        sendResponse({
          ok: false,
          error: '当前是浏览器受保护页面，请先切换到普通网页（如 GitHub）再开始录制。'
        });
        return;
      }

      const { steps } = await getState();
      await chrome.storage.local.set({ [STORAGE_KEYS.IS_RECORDING]: true });
      await updateBadge(true, steps.length);

      // 主动向当前已打开的标签页注入 content.js（防止安装插件前已打开的页面未加载脚本）
      try {
        await chrome.scripting.executeScript({
          target: { tabId: activeTab.id },
          files: ['content.js']
        });
      } catch (injectErr) {
        console.warn('[StepSnap] 动态注入 content.js 提示:', injectErr.message);
      }

      await broadcastStateToTabs(true, steps.length);
      sendResponse({ ok: true, isRecording: true, count: steps.length });
    })().catch((err) => {
      sendResponse({ ok: false, error: err.message });
    });
    return true;
  }

  if (message.type === 'STEPSNAP_STOP_AND_OPEN') {
    (async () => {
      const { steps } = await getState();
      await chrome.storage.local.set({ [STORAGE_KEYS.IS_RECORDING]: false });
      await updateBadge(false, 0);
      await broadcastStateToTabs(false, steps.length);

      const resultUrl = chrome.runtime.getURL('result.html');
      await chrome.tabs.create({ url: resultUrl });
      sendResponse({ ok: true, isRecording: false, count: steps.length });
    })().catch((err) => {
      sendResponse({ ok: false, error: err.message });
    });
    return true;
  }

  if (message.type === 'STEPSNAP_CLEAR_STEPS') {
    (async () => {
      const { isRecording } = await getState();
      await chrome.storage.local.set({ [STORAGE_KEYS.STEPS]: [] });
      await updateBadge(isRecording, 0);
      await broadcastStateToTabs(isRecording, 0);
      sendResponse({ ok: true, isRecording, count: 0 });
    })().catch((err) => {
      sendResponse({ ok: false, error: err.message });
    });
    return true;
  }

  if (message.type === 'STEPSNAP_CAPTURE_STEP') {
    (async () => {
      const { isRecording, steps } = await getState();
      if (!isRecording) {
        sendResponse({ ok: false, reason: 'not_recording' });
        return;
      }

      const now = Date.now();
      // 500ms 节流与并发锁，防止快速连点触发 Chrome captureVisibleTab 频控崩溃
      if (isCapturing || now - lastCaptureTime < THROTTLE_MS) {
        sendResponse({ ok: false, reason: 'throttled', count: steps.length });
        return;
      }

      const tab = sender.tab;
      if (!tab || typeof tab.windowId !== 'number') {
        sendResponse({ ok: false, reason: 'no_tab' });
        return;
      }

      isCapturing = true;
      lastCaptureTime = now;

      try {
        const screenshot = await captureTabScreenshot(tab.windowId);
        // 截屏期间重新读取一次 steps 避免并发覆盖
        const latest = await getState();
        const newStep = {
          id: `step_${now}_${Math.random().toString(36).slice(2, 7)}`,
          timestamp: now,
          url: message.payload.url || tab.url || '',
          title: message.payload.title || tab.title || '',
          description: message.payload.description || '点击页面元素',
          clientX: message.payload.clientX,
          clientY: message.payload.clientY,
          viewportWidth: message.payload.viewportWidth,
          viewportHeight: message.payload.viewportHeight,
          docClientWidth: message.payload.docClientWidth,
          docClientHeight: message.payload.docClientHeight,
          dpr: message.payload.dpr || 1,
          screenshot
        };

        const updatedSteps = [...latest.steps, newStep];
        await chrome.storage.local.set({ [STORAGE_KEYS.STEPS]: updatedSteps });
        await updateBadge(true, updatedSteps.length);
        sendResponse({ ok: true, count: updatedSteps.length });
      } catch (err) {
        console.warn('[StepSnap] 截屏失败（已降级忽略）:', err.message);
        sendResponse({ ok: false, reason: 'capture_failed', error: err.message, count: steps.length });
      } finally {
        isCapturing = false;
      }
    })();
    return true;
  }

  return false;
});
