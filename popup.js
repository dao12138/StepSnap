// StepSnap Popup 控制面板逻辑

const btnStart = document.getElementById('btnStart');
const btnStop = document.getElementById('btnStop');
const btnClear = document.getElementById('btnClear');
const stepCountEl = document.getElementById('stepCount');
const statusTextEl = document.getElementById('statusText');
const statusDotEl = document.getElementById('statusDot');
const errorBoxEl = document.getElementById('errorBox');

function showError(msg) {
  if (!msg) {
    errorBoxEl.hidden = true;
    errorBoxEl.textContent = '';
    return;
  }
  errorBoxEl.hidden = false;
  errorBoxEl.textContent = msg;
}

function renderUI(isRecording, count) {
  stepCountEl.textContent = String(count || 0);
  statusDotEl.classList.toggle('recording', isRecording);
  statusTextEl.classList.toggle('recording', isRecording);
  statusTextEl.textContent = isRecording ? '录制中' : '待机中';

  btnStart.disabled = isRecording;
  btnStart.textContent = isRecording ? '正在录制网页操作…' : '开始录制';
  btnStop.disabled = !isRecording && (count || 0) === 0;
  btnClear.disabled = (count || 0) === 0;
}

function sendMessage(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false, error: '未收到后台响应' });
    });
  });
}

async function refreshState() {
  const res = await sendMessage({ type: 'STEPSNAP_GET_STATE' });
  if (res.ok) {
    renderUI(res.isRecording, res.count);
  } else {
    showError(res.error || '读取状态失败');
  }
}

btnStart.addEventListener('click', async () => {
  showError('');
  const res = await sendMessage({ type: 'STEPSNAP_START_RECORDING' });
  if (res.ok) {
    renderUI(true, res.count);
    // 自动收起弹窗，方便用户直接在网页开始点击录制
    window.close();
  } else {
    showError(res.error || '无法开始录制');
  }
});

btnStop.addEventListener('click', async () => {
  showError('');
  const res = await sendMessage({ type: 'STEPSNAP_STOP_AND_OPEN' });
  if (res.ok) {
    renderUI(false, res.count);
    window.close();
  } else {
    showError(res.error || '生成教程失败');
  }
});

btnClear.addEventListener('click', async () => {
  showError('');
  const res = await sendMessage({ type: 'STEPSNAP_CLEAR_STEPS' });
  if (res.ok) {
    renderUI(res.isRecording, 0);
  } else {
    showError(res.error || '清空失败');
  }
});

refreshState();
