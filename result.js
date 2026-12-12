// StepSnap 结果页逻辑
// 负责高分屏 DPI 校准 Canvas 红圈绘制、步骤行内编辑/删除、单文件 HTML 导出与 Markdown/AI 提示词复制

const STORAGE_STEPS_KEY = 'stepsnap_steps';

const guideTitleInput = document.getElementById('guideTitle');
const stepSummaryEl = document.getElementById('stepSummary');
const stepsListEl = document.getElementById('stepsList');
const emptyStateEl = document.getElementById('emptyState');
const btnExportHtml = document.getElementById('btnExportHtml');
const btnCopyMd = document.getElementById('btnCopyMd');
const btnCopyAi = document.getElementById('btnCopyAi');
const toastEl = document.getElementById('toast');

let currentSteps = [];
let annotatedImages = new Map(); // step.id -> annotated base64 JPEG dataURL
let toastTimer = null;

function showToast(message) {
  toastEl.textContent = message;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 2400);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 加载图片为 HTMLImageElement
function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = src;
  });
}

// 核心：结合 devicePixelRatio 与图片真实分辨率，自动校准 Windows 高分屏缩放与滚动条偏差
async function renderAnnotatedImage(step, stepNumber) {
  const img = await loadImage(step.screenshot);
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');

  ctx.drawImage(img, 0, 0);

  const dpr = step.dpr || 1;
  const innerW = step.viewportWidth || img.naturalWidth / dpr;
  const docW = step.docClientWidth || innerW;
  const baseW =
    Math.abs(img.naturalWidth - docW * dpr) < Math.abs(img.naturalWidth - innerW * dpr)
      ? docW
      : innerW;

  const innerH = step.viewportHeight || img.naturalHeight / dpr;
  const docH = step.docClientHeight || innerH;
  const baseH =
    Math.abs(img.naturalHeight - docH * dpr) < Math.abs(img.naturalHeight - innerH * dpr)
      ? docH
      : innerH;

  const scaleX = img.naturalWidth / baseW;
  const scaleY = img.naturalHeight / baseH;
  const visualScale = (scaleX + scaleY) / 2;

  const cx = Math.max(0, Math.min(img.naturalWidth, step.clientX * scaleX));
  const cy = Math.max(0, Math.min(img.naturalHeight, step.clientY * scaleY));

  const ringRadius = Math.round(24 * visualScale);
  const outerStrokeWidth = Math.max(2, Math.round(7 * visualScale));
  const redStrokeWidth = Math.max(2, Math.round(4 * visualScale));

  // 1. 半透明红色高亮底圆
  ctx.beginPath();
  ctx.arc(cx, cy, ringRadius, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(239, 68, 68, 0.22)';
  ctx.fill();

  // 2. 白色外描边（确保在深色网页背景下红圈依然高对比度清晰可见）
  ctx.beginPath();
  ctx.arc(cx, cy, ringRadius, 0, Math.PI * 2);
  ctx.lineWidth = outerStrokeWidth;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
  ctx.stroke();

  // 3. 醒目红色主圆环
  ctx.beginPath();
  ctx.arc(cx, cy, ringRadius, 0, Math.PI * 2);
  ctx.lineWidth = redStrokeWidth;
  ctx.strokeStyle = '#EF4444';
  ctx.stroke();

  // 4. 红色序号徽章 + 白色数字（靠近边缘时自动翻转位置，防止裁切）
  const badgeRadius = Math.round(13 * visualScale);
  const offset = Math.round(ringRadius * 0.82);
  let bx = cx + offset;
  let by = cy - offset;
  if (bx + badgeRadius + 4 > img.naturalWidth) bx = cx - offset;
  if (by - badgeRadius - 4 < 0) by = cy + offset;

  ctx.beginPath();
  ctx.arc(bx, by, badgeRadius + Math.round(2 * visualScale), 0, Math.PI * 2);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();

  ctx.beginPath();
  ctx.arc(bx, by, badgeRadius, 0, Math.PI * 2);
  ctx.fillStyle = '#EF4444';
  ctx.fill();

  ctx.fillStyle = '#FFFFFF';
  ctx.font = `700 ${Math.round(14 * visualScale)}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(stepNumber), bx, by + Math.round(0.5 * visualScale));

  return canvas.toDataURL('image/jpeg', 0.86);
}

async function saveSteps() {
  await chrome.storage.local.set({ [STORAGE_STEPS_KEY]: currentSteps });
}

function updateActionButtons() {
  const hasSteps = currentSteps.length > 0;
  stepSummaryEl.textContent = `共 ${currentSteps.length} 步`;
  emptyStateEl.hidden = hasSteps;
  btnExportHtml.disabled = !hasSteps;
  btnCopyMd.disabled = !hasSteps;
  btnCopyAi.disabled = !hasSteps;
}

async function renderAllSteps() {
  stepsListEl.innerHTML = '';
  annotatedImages.clear();
  updateActionButtons();

  if (currentSteps.length === 0) return;

  for (let i = 0; i < currentSteps.length; i++) {
    const step = currentSteps[i];
    const stepNum = i + 1;

    let imgSrc = step.screenshot;
    try {
      imgSrc = await renderAnnotatedImage(step, stepNum);
    } catch (err) {
      console.warn('[StepSnap] Canvas 标注降级为原图:', err);
    }
    annotatedImages.set(step.id, imgSrc);

    const li = document.createElement('li');
    li.className = 'step-card';
    li.innerHTML = `
      <div class="step-card-header">
        <span class="step-number">${stepNum}</span>
        <div class="step-desc-wrap">
          <input class="step-desc-input" type="text" value="${escapeHtml(step.description)}" aria-label="步骤 ${stepNum} 文案">
          <div class="step-url" title="${escapeHtml(step.url)}">${escapeHtml(step.url)}</div>
        </div>
        <button class="btn-delete" type="button">删除</button>
      </div>
      <div class="step-image-wrap">
        <img class="step-image" src="${imgSrc}" alt="步骤 ${stepNum} 截图">
      </div>
    `;

    const descInput = li.querySelector('.step-desc-input');
    descInput.addEventListener('input', (e) => {
      currentSteps[i].description = e.target.value;
      saveSteps();
    });

    const deleteBtn = li.querySelector('.btn-delete');
    deleteBtn.addEventListener('click', async () => {
      currentSteps.splice(i, 1);
      await saveSteps();
      await renderAllSteps();
      showToast('已删除该步骤并重新编号');
    });

    stepsListEl.appendChild(li);
  }
}

// 生成独立单文件 HTML（离线发给任何人双击即可打开）
function buildStandaloneHtml() {
  const title = guideTitleInput.value.trim() || '网页操作分步指南';
  const nowStr = new Date().toLocaleString('zh-CN', { hour12: false });

  const stepItemsHtml = currentSteps
    .map((step, idx) => {
      const stepNum = idx + 1;
      const imgData = annotatedImages.get(step.id) || step.screenshot;
      return `
      <article class="step">
        <div class="step-head">
          <span class="badge">${stepNum}</span>
          <div class="step-meta">
            <h2>${escapeHtml(step.description)}</h2>
            ${step.url ? `<a class="url" href="${escapeHtml(step.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(step.url)}</a>` : ''}
          </div>
        </div>
        <div class="img-box">
          <img src="${imgData}" alt="步骤 ${stepNum}：${escapeHtml(step.description)}" loading="lazy">
        </div>
      </article>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: #F3F4F6;
      color: #111827;
      line-height: 1.6;
      padding: 36px 16px 64px;
    }
    .wrap { max-width: 880px; margin: 0 auto; }
    .hero {
      background: #FFFFFF;
      border: 1px solid #E5E7EB;
      border-radius: 16px;
      padding: 28px 32px;
      margin-bottom: 24px;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.04);
    }
    .hero h1 { font-size: 28px; font-weight: 800; letter-spacing: -0.02em; margin-bottom: 8px; }
    .hero .meta { font-size: 13px; color: #6B7280; }
    .step {
      background: #FFFFFF;
      border: 1px solid #E5E7EB;
      border-radius: 16px;
      overflow: hidden;
      margin-bottom: 22px;
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.04);
    }
    .step-head {
      display: flex;
      align-items: flex-start;
      gap: 14px;
      padding: 18px 24px;
      border-bottom: 1px solid #F3F4F6;
    }
    .badge {
      width: 30px;
      height: 30px;
      border-radius: 50%;
      background: #EF4444;
      color: #FFFFFF;
      font-weight: 700;
      font-size: 14px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      margin-top: 2px;
    }
    .step-meta { min-width: 0; flex: 1; }
    .step-meta h2 { font-size: 17px; font-weight: 600; color: #111827; }
    .step-meta .url {
      display: block;
      margin-top: 3px;
      font-size: 12px;
      color: #9CA3AF;
      text-decoration: none;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .step-meta .url:hover { color: #EF4444; text-decoration: underline; }
    .img-box { padding: 18px 24px 24px; background: #F9FAFB; }
    .img-box img {
      width: 100%;
      height: auto;
      display: block;
      border-radius: 10px;
      border: 1px solid #E5E7EB;
    }
    footer {
      text-align: center;
      font-size: 12px;
      color: #9CA3AF;
      margin-top: 32px;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="hero">
      <h1>${escapeHtml(title)}</h1>
      <div class="meta">共 ${currentSteps.length} 步 · 生成时间：${escapeHtml(nowStr)} · 由 StepSnap 本地生成</div>
    </header>
    ${stepItemsHtml}
    <footer>由 StepSnap 浏览器插件本地生成（零云端上传，安全离线可分享）</footer>
  </div>
</body>
</html>`;
}

// 一键导出单文件 HTML
btnExportHtml.addEventListener('click', () => {
  if (currentSteps.length === 0) return;
  const htmlContent = buildStandaloneHtml();
  const blob = new Blob([htmlContent], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);

  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    '-',
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0')
  ].join('');

  const a = document.createElement('a');
  a.href = url;
  a.download = `StepSnap-教程-${stamp}.html`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('已导出独立单文件 HTML 教程！');
});

// 生成 Markdown 文本步骤
function buildMarkdownText() {
  const title = guideTitleInput.value.trim() || '网页操作分步指南';
  const lines = [`# ${title}`, ''];
  currentSteps.forEach((step, idx) => {
    lines.push(`${idx + 1}. **${step.description}**`);
    if (step.url) {
      lines.push(`   - 页面链接：${step.url}`);
    }
  });
  return lines.join('\n');
}

// 一键复制 Markdown/文字步骤
btnCopyMd.addEventListener('click', async () => {
  if (currentSteps.length === 0) return;
  try {
    await navigator.clipboard.writeText(buildMarkdownText());
    showToast('已复制 Markdown 步骤到剪贴板');
  } catch (err) {
    showToast('复制失败，请检查剪贴板权限');
  }
});

// 一键复制“发给 AI 润色成专业 SOP”提示词（零 API 成本呼应 AI 工作流）
btnCopyAi.addEventListener('click', async () => {
  if (currentSteps.length === 0) return;
  const prompt = [
    '你是一位资深运营与技术文档专家。请将以下我用浏览器插件自动捕获的原始操作步骤，润色为一份清晰、专业、可直接发给新人或客户照着操作的中文 SOP 文档。',
    '要求：',
    '1. 补充一句简短的“操作目标与前置条件”；',
    '2. 保留原有的步骤编号顺序，将每一步改写为更自然准确的动作指引（如“在页面顶部导航栏点击……”）；',
    '3. 在容易踩坑的地方补充简短的“注意事项”；',
    '4. 输出干净的 Markdown 格式。',
    '',
    '--- 原始捕获步骤 ---',
    buildMarkdownText()
  ].join('\n');

  try {
    await navigator.clipboard.writeText(prompt);
    showToast('已复制 AI 润色提示词，直接粘贴给大模型即可！');
  } catch (err) {
    showToast('复制失败，请检查剪贴板权限');
  }
});

// 初始化读取录制步骤
async function init() {
  const data = await chrome.storage.local.get([STORAGE_STEPS_KEY]);
  currentSteps = Array.isArray(data[STORAGE_STEPS_KEY]) ? data[STORAGE_STEPS_KEY] : [];

  if (currentSteps.length > 0 && currentSteps[0].title) {
    const cleanTitle = currentSteps[0].title.replace(/\s+/g, ' ').trim().slice(0, 40);
    guideTitleInput.value = `${cleanTitle} - 操作指南`;
  }

  await renderAllSteps();
}

init();
