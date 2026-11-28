import html2canvas from 'html2canvas';

const CARD_BACKGROUNDS = {
  c1: '#f0ebe5',
  c2: '#f5efe1',
};

const DB_NAME = 'note-card';
const DB_VERSION = 1;
const STORE_NAME = 'directory';
const DIRECTORY_KEY = 'handle';

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readSavedDirectory() {
  try {
    const db = await openDatabase();

    return await new Promise((resolve, reject) => {
      const request = db
        .transaction(STORE_NAME, 'readonly')
        .objectStore(STORE_NAME)
        .get(DIRECTORY_KEY);

      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    console.warn('读取已保存目录失败:', error);
    return null;
  }
}

async function persistDirectory(handle) {
  const db = await openDatabase();

  await new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');

    transaction.objectStore(STORE_NAME).put(handle, DIRECTORY_KEY);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}

function supportsLocalDirectory() {
  return typeof window.showDirectoryPicker === 'function';
}

async function pickDirectory() {
  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });

    await persistDirectory(handle);
    return handle;
  } catch (error) {
    if (error.name === 'AbortError') {
      throw new Error('已取消选择保存目录');
    }

    throw error;
  }
}

// 权限查询/申请加超时：Chrome 把授权状态重置成「待确认」时，权限气泡没被注意到的话
// requestPermission 会一直挂着，页面看起来就是点了保存没反应
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => {
      window.setTimeout(() => resolve('timeout'), ms);
    }),
  ]);
}

async function resolveDirectory() {
  const saved = await readSavedDirectory();

  if (saved) {
    const options = { mode: 'readwrite' };

    try {
      if ((await withTimeout(saved.queryPermission(options), 1000)) === 'granted') {
        return saved;
      }

      // 2 秒内没响应就换下一个方案：目录选择器需要用户手势，等太久会失效
      if ((await withTimeout(saved.requestPermission(options), 1500)) === 'granted') {
        return saved;
      }
    } catch (error) {
      console.warn('目录授权失败，重新选择目录:', error);
    }
  }

  // 拿不到授权（或超时）就直接让用户重新选一次目录，避免按钮卡在「正在保存…」
  return pickDirectory();
}

// 整批卡片共用一个名字：取第一张卡片内容的第一行文字，最多 20 个字
// 链接会被渲染成二维码（不含文字），所以取第一个文本片段的第一行，而不是整段 textContent
function getBatchName(cards) {
  const content = cards.length ? cards[0].querySelector('.card-content') : null;
  let firstLine = '';

  if (content) {
    const textSegments = Array.from(content.querySelectorAll('.card-text'));

    for (const segment of textSegments) {
      const line = segment.textContent
        .split('\n')
        .map((item) => item.trim())
        .find(Boolean);

      if (line) {
        firstLine = line;
        break;
      }
    }

    if (!firstLine) {
      firstLine = content.textContent.split('\n')[0].trim();
    }
  }

  const name = [...firstLine]
    .slice(0, 20)
    .join('')
    .replace(/[\\/:*?"<>|]/g, '')
    .trim();

  return name || 'card';
}

// 同一批卡片用同一个名字，后缀按顺序补零编号
function getCardFileName(batchName, index, total) {
  const digits = Math.max(String(total).length, 2);
  const sequence = String(index + 1).padStart(digits, '0');

  return `${batchName}_${sequence}.png`;
}

function resolveBackgroundColor(card, fallback) {
  const { backgroundColor } = window.getComputedStyle(card);

  if (!backgroundColor || backgroundColor === 'rgba(0, 0, 0, 0)' || backgroundColor === 'transparent') {
    return fallback;
  }

  return backgroundColor;
}

// 二维码是 img 位图，导出前先确认都解码完成，否则可能画出空白
// 图片已加载失败（complete 但 naturalWidth 为 0）或迟迟不响应时不能一直等，否则保存会卡死
function waitForImages(card) {
  const images = Array.from(card.querySelectorAll('img'));

  return Promise.all(
    images.map(
      (image) =>
        new Promise((resolve) => {
          if (image.complete) {
            resolve();
            return;
          }

          const done = () => resolve();

          image.addEventListener('load', done, { once: true });
          image.addEventListener('error', done, { once: true });
          window.setTimeout(done, 2000);
        })
    )
  );
}

async function renderCardImage(card, backgroundColor) {
  const canvas = await html2canvas(card, {
    scale: 2,
    useCORS: true,
    // 图片加载卡住时不至于无限等待
    imageTimeout: 8000,
    backgroundColor: resolveBackgroundColor(card, backgroundColor),
  });

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('生成卡片图片失败'))),
      'image/png'
    );
  });
}

async function writeToDirectory(directory, fileName, blob) {
  const fileHandle = await directory.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();

  await writable.write(blob);
  await writable.close();
}

function downloadImage(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');

  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // 立刻 revoke 会让部分浏览器（如 Safari）中断下载，延迟释放
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function saveCards(cards, template) {
  const total = cards.length;
  const backgroundColor = CARD_BACKGROUNDS[template] || '#ffffff';
  // 整批卡片共用同一个文件名（取第一张卡片内容的第一行）
  const batchName = getBatchName(cards);
  let directory = supportsLocalDirectory() ? await resolveDirectory() : null;

  for (let index = 0; index < cards.length; index++) {
    await waitForImages(cards[index]);

    const blob = await renderCardImage(cards[index], backgroundColor);
    const fileName = getCardFileName(batchName, index, total);

    if (!directory) {
      downloadImage(blob, fileName);
      continue;
    }

    try {
      await writeToDirectory(directory, fileName, blob);
    } catch (error) {
      if (error.name !== 'NotFoundError') {
        throw error;
      }

      directory = await pickDirectory();
      await writeToDirectory(directory, fileName, blob);
    }
  }

  return { total, directoryName: directory ? directory.name : '' };
}
