const elements = {
  fileInput: document.querySelector('#file-input'),
  folderInput: document.querySelector('#folder-input'),
  pickFiles: document.querySelector('#pick-files'),
  pickFolder: document.querySelector('#pick-folder'),
  clearQueue: document.querySelector('#clear-queue'),
  selectedQueue: document.querySelector('#selected-queue'),
  queueCount: document.querySelector('#queue-count'),
  queueSize: document.querySelector('#queue-size'),
  startUpload: document.querySelector('#start-upload'),
  uploadTarget: document.querySelector('#upload-target'),
  progressPanel: document.querySelector('#upload-progress-panel'),
  overallPercent: document.querySelector('#overall-percent'),
  transferVolume: document.querySelector('#transfer-volume'),
  overallFill: document.querySelector('#overall-progress-fill'),
  transferSpeed: document.querySelector('#transfer-speed'),
  transferEta: document.querySelector('#transfer-eta'),
  cancelUpload: document.querySelector('#cancel-upload'),
  activityList: document.querySelector('#activity-list'),
  activityCount: document.querySelector('#activity-count'),
  clearActivity: document.querySelector('#clear-activity'),
  connectionBanner: document.querySelector('#connection-banner'),
  connectionCountdown: document.querySelector('#connection-countdown'),
  stateDot: document.querySelector('#state-dot'),
  stateLabel: document.querySelector('#state-label'),
  themeToggle: document.querySelector('#theme-toggle'),
  modalRoot: document.querySelector('#modal-root'),
  toastContainer: document.querySelector('#toast-container')
};

const THEME_STORAGE_KEY = 'nas-theme';
const imageExtensions = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg', 'ico']);
const wordExtensions = new Set(['doc', 'docx', 'odt', 'rtf']);
const sheetExtensions = new Set(['xls', 'xlsx', 'csv', 'ods']);
const presentationExtensions = new Set(['ppt', 'pptx', 'odp']);
const archiveExtensions = new Set(['zip', 'rar', '7z', 'tar', 'gz']);
const videoExtensions = new Set(['mp4', 'mkv', 'avi', 'mov', 'webm', 'wmv']);
const audioExtensions = new Set(['mp3', 'wav', 'flac', 'ogg', 'aac', 'm4a']);
const codeExtensions = new Set(['cs', 'py', 'js', 'ts', 'html', 'css', 'json', 'xml', 'txt', 'md', 'log', 'bat', 'sh']);
const installerExtensions = new Set(['exe', 'msi', 'apk', 'iso', 'dmg']);

let localIdCounter = 0;
let queueEntries = [];
let queueByPath = new Map();
let activityRecords = [];
let prunedActivityRecordCount = 0;
let currentUploadPath = '';
let isOnline = true;
let isUploading = false;
let cancelAllRequested = false;
let hasCompletedUploads = false;
let sessionAbortController = null;
const connectionWaiters = new Set();
let activeBatch = [];
let currentRecord = null;
let pausedRecord = null;
let transferStartedAt = 0;
let transferTotalBytes = 0;

// Maximum number of silent integrity retries when the server hash differs from the client hash.
const MAX_VERIFY_RETRIES = 3;
// Screen Wake Lock handle kept while an upload session is running.
let screenWakeLock = null;

// Files at or above this size are uploaded in parallel chunks; smaller files use one PUT request.
const CHUNK_UPLOAD_THRESHOLD = 16 * 1024 * 1024;
const UPLOAD_CHUNK_SIZE = 4 * 1024 * 1024;
// Four parallel chunk requests per file stay below the browser's per-host connection limit.
const UPLOAD_CHUNK_CONCURRENCY = 4;

// Backpressure limits for the background verification queue (files uploaded but not yet hashed).
const MAX_PENDING_VERIFY_FILES = 16;
const MAX_PENDING_VERIFY_BYTES = 256 * 1024 * 1024;

const TERMINAL_STATES = new Set(['done', 'skipped', 'error', 'cancelled']);
const MAX_ACTIVITY_RECORDS = 1000;
const QUEUE_FILES_PAGE_SIZE = 100;

// Background verification pipeline state.
const verifyQueue = [];
const priorityQueue = [];
let verifyActive = null;
let verifyBusy = false;
let verifyPendingCount = 0;
let verifyPendingBytes = 0;
const verifySlotWaiters = new Set();
const sessionWorkWaiters = new Set();

// Single lazily created hash worker shared by all verification jobs.
let hashWorker = null;
let activeHashJob = null;
let hashJobCounter = 0;

// Throttled progress rendering state.
const pendingProgressRecords = new Set();
let progressFrameId = 0;

function isTerminalState(state) {
  return TERMINAL_STATES.has(state);
}

function createId() {
  localIdCounter++;
  return `${Date.now().toString(36)}-${localIdCounter.toString(36)}`;
}

function extensionOf(name) {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const unitIndex = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / (1024 ** unitIndex);
  return `${value.toFixed(unitIndex === 0 || value >= 100 ? 0 : 1).replace(/\.0$/, '')} ${units[unitIndex]}`;
}

function plural(count, one, many) {
  return count === 1 ? one : many;
}

function fileCountText(count) {
  return `${count} ${plural(count, 'file', 'files')}`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const value = Math.ceil(seconds);
  if (value < 60) return `${value} s`;
  const minutes = Math.floor(value / 60);
  const remainingSeconds = value % 60;
  if (minutes < 60) return remainingSeconds ? `${minutes} m ${remainingSeconds} s` : `${minutes} m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes ? `${hours} h ${remainingMinutes} m` : `${hours} h`;
}

function makeFileIcon(name, previewUrl = null) {
  const extension = extensionOf(name);
  if (imageExtensions.has(extension) && previewUrl) {
    const image = document.createElement('img');
    image.className = 'thumbnail';
    image.alt = '';
    image.loading = 'lazy';
    image.decoding = 'async';
    image.src = previewUrl;
    image.addEventListener('error', () => image.replaceWith(makeFileIcon(name)), { once: true });
    return image;
  }

  const icon = document.createElement('span');
  icon.className = 'file-icon';
  icon.setAttribute('aria-hidden', 'true');
  if (imageExtensions.has(extension)) {
    icon.classList.add('image-fallback');
    icon.innerHTML = '<svg viewBox="0 0 24 24"><rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="9" r="1.5"/><path d="m5 17 4.5-4.5 3 3 2.5-2.5 4 4"/></svg>';
  } else if (wordExtensions.has(extension)) {
    icon.classList.add('word');
    icon.textContent = 'W';
  } else if (sheetExtensions.has(extension)) {
    icon.classList.add('sheet');
    icon.textContent = 'X';
  } else if (presentationExtensions.has(extension)) {
    icon.classList.add('presentation');
    icon.textContent = 'P';
  } else if (extension === 'pdf') {
    icon.classList.add('pdf');
    icon.textContent = 'PDF';
  } else if (archiveExtensions.has(extension)) {
    icon.classList.add('archive');
    icon.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 7h16v13H4zM3 4h18v4H3zM10 11h4M10 14h4M10 17h4"/></svg>';
  } else if (videoExtensions.has(extension)) {
    icon.classList.add('video');
    icon.innerHTML = '<svg viewBox="0 0 24 24"><path d="m9 6 10 6-10 6z" fill="currentColor" stroke="none"/></svg>';
  } else if (audioExtensions.has(extension)) {
    icon.classList.add('audio');
    icon.textContent = '♫';
  } else if (codeExtensions.has(extension)) {
    icon.classList.add('code');
    icon.textContent = '</>';
  } else if (installerExtensions.has(extension)) {
    icon.classList.add('installer');
    icon.innerHTML = '<svg viewBox="0 0 24 24"><path d="M7 3.5h7l4 4V20H7zM14 3.5V8h4M12 11v5m-2-2 2 2 2-2"/></svg>';
  } else {
    icon.classList.add('default');
    icon.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 3.5h8l4 4V20H6zM14 3.5V8h4M9 12h6M9 15h6"/></svg>';
  }
  return icon;
}

function makeFolderIcon() {
  const icon = document.createElement('span');
  icon.className = 'file-icon folder';
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML = '<svg viewBox="0 0 24 24"><path d="M3.5 7.5h7l2 2h8v9h-17zM3.5 7.5v-2h6l2 2"/></svg>';
  return icon;
}

function makeServerThumbnail(path, name) {
  const image = document.createElement('img');
  image.className = 'thumbnail';
  image.alt = '';
  image.loading = 'lazy';
  image.decoding = 'async';
  image.src = `/api/preview?path=${encodeURIComponent(path)}`;
  image.addEventListener('error', () => image.replaceWith(makeFileIcon(name)), { once: true });
  return image;
}

function setUploadPath(path) {
  currentUploadPath = path || '';
  elements.uploadTarget.textContent = currentUploadPath ? `/${currentUploadPath}` : '/';
  elements.uploadTarget.title = elements.uploadTarget.textContent;
}

function joinPaths(parent, child) {
  return [parent, child].filter(Boolean).join('/').replaceAll('\\', '/');
}

function getPreviewUrl(entry) {
  if (!imageExtensions.has(extensionOf(entry.file.name))) return null;
  if (!entry.previewUrl) entry.previewUrl = URL.createObjectURL(entry.file);
  return entry.previewUrl;
}

function releasePreview(entry) {
  if (entry?.previewUrl) {
    URL.revokeObjectURL(entry.previewUrl);
    entry.previewUrl = null;
  }
}

function toast(message, type = 'info', duration = 4200) {
  const item = document.createElement('div');
  item.className = `toast ${type}`;
  item.textContent = message;
  elements.toastContainer.append(item);
  window.setTimeout(() => item.remove(), duration);
}

function showModal(options) {
  return new Promise(resolve => {
    const layer = elements.modalRoot;
    layer.replaceChildren();
    layer.hidden = false;

    const card = document.createElement('section');
    card.className = 'modal-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'modal-title');

    if (options.icon === 'success') {
      // Green/mint success badge shown on informational dialogs such as "Upload complete".
      const icon = document.createElement('div');
      icon.className = 'modal-success-icon';
      icon.innerHTML = '<svg viewBox="0 0 24 24" focusable="false" aria-hidden="true"><path d="m5.5 12.6 4.2 4.2 8.8-9.3"/></svg>';
      card.append(icon);
      card.classList.add('modal-card-centered');
    }

    const title = document.createElement('h3');
    title.id = 'modal-title';
    title.textContent = options.title;
    card.append(title);

    if (options.description) {
      const description = document.createElement('p');
      description.className = 'modal-description';
      description.textContent = options.description;
      card.append(description);
    }

    if (options.summary) {
      const summary = document.createElement('p');
      summary.className = 'modal-summary';
      summary.textContent = options.summary;
      card.append(summary);
    }

    if (options.items?.length) {
      const list = document.createElement('ul');
      list.className = 'modal-list';
      for (const text of options.items) {
        const item = document.createElement('li');
        item.textContent = text;
        list.append(item);
      }
      card.append(list);
    }

    let input = null;
    let error = null;
    if (options.input) {
      input = document.createElement('input');
      input.className = 'modal-input';
      input.type = 'text';
      input.value = options.input.value || '';
      input.placeholder = options.input.placeholder || '';
      input.maxLength = 255;
      input.setAttribute('aria-label', options.input.label || 'Name');
      card.append(input);
      error = document.createElement('p');
      error.className = 'modal-error';
      error.setAttribute('aria-live', 'polite');
      card.append(error);
    }

    const actions = document.createElement('div');
    actions.className = 'modal-actions';
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      layer.removeEventListener('click', onBackdropClick);
      document.removeEventListener('keydown', onKeyDown);
      layer.hidden = true;
      layer.replaceChildren();
      resolve(result);
    };
    // Optional dismissal by clicking the dimmed backdrop (used for informational dialogs).
    function onBackdropClick(event) {
      if (!options.dismissOnBackdrop || event.target !== layer) return;
      finish({ action: 'close', value: input?.value ?? null });
    }
    if (options.dismissOnBackdrop) layer.addEventListener('click', onBackdropClick);
    const buttons = options.buttons?.length ? options.buttons : [{ label: 'Close', action: 'close', style: 'secondary' }];
    for (const buttonOptions of buttons) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `button ${buttonOptions.style === 'danger' ? 'button-danger' : buttonOptions.style === 'warning' ? 'button-warning' : buttonOptions.style === 'primary' ? 'button-primary' : 'button-secondary'}`;
      button.textContent = buttonOptions.label;
      button.addEventListener('click', () => {
        const value = input?.value ?? null;
        if (buttonOptions.action === 'confirm' && options.validate) {
          const validationMessage = options.validate(value);
          if (validationMessage) {
            error.textContent = validationMessage;
            input?.focus();
            input?.select();
            return;
          }
        }
        finish({ action: buttonOptions.action, value });
      });
      actions.append(button);
      if (buttonOptions.primary) window.setTimeout(() => button.focus(), 0);
    }
    card.append(actions);
    layer.append(card);

    function onKeyDown(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish({ action: 'cancel', value: input?.value ?? null });
      } else if (event.key === 'Enter' && input) {
        const confirmButton = [...actions.querySelectorAll('button')].find((button, index) => buttons[index].action === 'confirm');
        confirmButton?.click();
      }
    }
    document.addEventListener('keydown', onKeyDown);
    if (input) {
      window.setTimeout(() => { input.focus(); input.select(); }, 0);
    } else if (!buttons.some(button => button.primary)) {
      actions.querySelector('button')?.focus();
    }
  });
}

function apiRequest(url, options = {}) {
  const headers = new Headers(options.headers || {});
  const request = { ...options, headers, cache: 'no-store' };
  return fetch(url, request).then(async response => {
    const text = await response.text();
    let payload = null;
    if (text) {
      try { payload = JSON.parse(text); } catch { payload = { error: text }; }
    }
    if (!response.ok) {
      const error = new Error(payload?.error || `Server error (${response.status}).`);
      error.status = response.status;
      throw error;
    }
    return payload;
  });
}

function postJson(url, payload) {
  return apiRequest(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

function createQueueEntry(file, relativePath, folderName = null) {
  return {
    id: createId(),
    file,
    relativePath: relativePath.replaceAll('\\', '/'),
    folderName,
    previewUrl: null
  };
}

function pathKey(path) {
  return path.replaceAll('\\', '/').toLowerCase();
}

async function addQueueEntry(entry, render = true) {
  const key = pathKey(entry.relativePath);
  const duplicate = queueByPath.get(key);
  if (duplicate) {
    const result = await showModal({
      title: 'File already in the queue',
      description: `The file "${entry.relativePath}" is already selected. Replace it with the new file?`,
      buttons: [
        { label: "Don't add", action: 'cancel', style: 'secondary' },
        { label: 'Replace', action: 'replace', style: 'warning', primary: true }
      ]
    });
    if (result?.action !== 'replace') {
      releasePreview(entry);
      return;
    }
    removeQueueEntry(duplicate.id);
  }
  queueEntries.push(entry);
  queueByPath.set(key, entry);
  if (render) renderQueue();
}

async function addFiles(fileList) {
  let added = 0;
  for (const file of fileList) {
    const relativePath = file.name;
    if (relativePath.split(/[\\/]/).some(segment => segment.startsWith('.'))) continue;
    await addQueueEntry(createQueueEntry(file, relativePath), false);
    added++;
  }
  if (added) renderQueue();
  if (added === 0 && fileList.length) toast('Hidden files are not added to storage.', 'error');
  else if (added) toast(`Added: ${fileCountText(added)}.`, 'success', 2500);
}

async function addFolderFiles(fileList) {
  const groups = new Map();
  let skipped = 0;
  for (const file of fileList) {
    const relative = file.webkitRelativePath || '';
    if (!relative) {
      skipped++;
      continue;
    }
    const segments = relative.split(/[\\/]/).filter(Boolean);
    if (segments.length < 2 || segments.some(segment => segment.startsWith('.'))) {
      skipped++;
      continue;
    }
    const folderName = segments[0];
    if (!groups.has(folderName)) groups.set(folderName, []);
    groups.get(folderName).push({ file, relativePath: segments.join('/') });
  }

  for (const [folderName, files] of groups) {
    const existing = queueEntries.filter(entry => entry.folderName === folderName);
    if (existing.length) {
      const result = await showModal({
        title: 'Folder already selected',
        description: `Replace the contents of folder "${folderName}" in the queue with the new selection?`,
        buttons: [
          { label: 'Keep current', action: 'cancel', style: 'secondary' },
          { label: 'Replace contents', action: 'replace', style: 'warning', primary: true }
        ]
      });
      if (result?.action !== 'replace') continue;
      removeQueueEntries(existing);
    }

    // Large folders are collapsed by default so hundreds of rows and previews are not created upfront.
    if (files.length > 20) groupCollapsed.add(folderName);
    else groupCollapsed.delete(folderName);

    const queuedPaths = new Set(queueEntries.map(entry => pathKey(entry.relativePath)));
    for (const item of files) {
      if (queuedPaths.has(pathKey(item.relativePath))) continue;
      await addQueueEntry(createQueueEntry(item.file, item.relativePath, folderName), false);
      queuedPaths.add(pathKey(item.relativePath));
    }
  }

  if (groups.size) renderQueue();
  if (skipped) toast(`Skipped hidden or unsupported items: ${skipped}.`, 'info');
  if (groups.size) toast(`Folders added: ${groups.size}.`, 'success', 2500);
  else if (!skipped) toast('The selected folder has no files to add.', 'info');
}

function queueTotalBytes() {
  let total = 0;
  for (let index = 0; index < queueEntries.length; index++) total += queueEntries[index].file.size;
  return total;
}

function updateQueueSummary() {
  elements.queueCount.textContent = fileCountText(queueEntries.length);
  elements.queueSize.textContent = formatBytes(queueTotalBytes());
  elements.clearQueue.disabled = queueEntries.length === 0 || isUploading;
  elements.startUpload.disabled = queueEntries.length === 0 || isUploading;
  elements.pickFiles.disabled = isUploading;
  elements.pickFolder.disabled = isUploading;
  elements.pickFiles.querySelector('span:last-child').textContent = queueEntries.length ? 'Add more files' : 'Select files';
  elements.pickFolder.querySelector('span:last-child').textContent = queueEntries.length ? 'Add another folder' : 'Add folder';
}

// Removes the queue DOM row (or updates its collapsed group header) without rebuilding the whole queue.
function removeQueueEntryDom(entry) {
  const container = elements.selectedQueue;
  if (entry.folderName) {
    const groups = container.querySelectorAll('.queue-group');
    let groupElement = null;
    for (const element of groups) {
      if (element.dataset.folderName === entry.folderName) {
        groupElement = element;
        break;
      }
    }
    if (!groupElement) return;
    const row = groupElement.querySelector(`.queue-file-row[data-entry-id="${entry.id}"]`);
    row?.remove();
    let count = 0;
    let total = 0;
    for (const item of queueEntries) {
      if (item.folderName === entry.folderName) {
        count++;
        total += item.file.size;
      }
    }
    if (!count) {
      groupElement.remove();
      return;
    }
    const meta = groupElement.querySelector('.group-meta');
    if (meta) meta.textContent = `${fileCountText(count)} · ${formatBytes(total)}`;
    return;
  }

  const row = container.querySelector(`.queue-file-row[data-entry-id="${entry.id}"]`);
  row?.remove();
}

function detachQueueEntry(entry) {
  const index = queueEntries.findIndex(item => item.id === entry.id);
  if (index >= 0) queueEntries.splice(index, 1);
  queueByPath.delete(pathKey(entry.relativePath));
  releasePreview(entry);
}

function removeQueueEntry(id) {
  const entry = queueEntries.find(item => item.id === id);
  if (!entry) return;
  detachQueueEntry(entry);
  if (!queueEntries.length) {
    renderQueue();
    return;
  }
  removeQueueEntryDom(entry);
  updateQueueSummary();
}

function removeQueueGroup(folderName) {
  removeQueueEntries(queueEntries.filter(entry => entry.folderName === folderName));
}

function ensurePreview(entry) {
  return getPreviewUrl(entry);
}

function createQueueFileRow(entry) {
  const row = document.createElement('div');
  row.className = 'queue-file-row';
  row.dataset.entryId = entry.id;
  const info = document.createElement('div');
  info.className = 'queue-file-info';
  info.append(makeFileIcon(entry.file.name, ensurePreview(entry)));
  const text = document.createElement('div');
  text.className = 'queue-file-text';
  const name = document.createElement('span');
  name.className = 'queue-file-name';
  name.textContent = entry.file.name;
  name.title = entry.relativePath;
  const meta = document.createElement('span');
  meta.className = 'queue-file-meta';
  meta.textContent = formatBytes(entry.file.size);
  text.append(name, meta);
  info.append(text);
  row.append(info);
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'remove-button';
  remove.textContent = '×';
  remove.title = 'Remove from queue';
  remove.setAttribute('aria-label', `Remove ${entry.file.name} from the queue`);
  remove.addEventListener('click', () => cancelOrRemoveEntry(entry.id));
  row.append(remove);
  return row;
}

function renderQueueFiles(filesContainer, entries) {
  let rendered = 0;
  const renderNextPage = () => {
    for (const child of [...filesContainer.children]) {
      if (child.classList.contains('queue-show-more')) child.remove();
    }
    const liveIds = new Set(queueEntries.map(entry => entry.id));
    const fragment = document.createDocumentFragment();
    let added = 0;
    while (rendered < entries.length && added < QUEUE_FILES_PAGE_SIZE) {
      const entry = entries[rendered++];
      if (!liveIds.has(entry.id)) continue;
      fragment.append(createQueueFileRow(entry));
      added++;
    }
    filesContainer.append(fragment);
    let remaining = 0;
    for (let index = rendered; index < entries.length; index++) {
      if (liveIds.has(entries[index].id)) remaining++;
    }
    if (remaining > 0) {
      const showMore = document.createElement('button');
      showMore.type = 'button';
      showMore.className = 'show-more-button queue-show-more';
      showMore.textContent = `Show more (${remaining} left)`;
      showMore.addEventListener('click', renderNextPage);
      filesContainer.append(showMore);
    }
  };
  filesContainer.dataset.rendered = '1';
  renderNextPage();
}

// Revokes blob preview URLs of a collapsed queue folder unless an active upload still uses them.
function releaseCollapsedGroupPreviews(folderName) {
  const activeEntryIds = new Set();
  for (const record of activeBatch) {
    if (!isTerminalState(record.state) && record.entry?.id) activeEntryIds.add(record.entry.id);
  }
  for (const entry of queueEntries) {
    if (entry.folderName === folderName && !activeEntryIds.has(entry.id)) {
      releasePreview(entry);
    }
  }
}

function renderQueue() {
  const container = elements.selectedQueue;
  container.replaceChildren();
  updateQueueSummary();

  if (!queueEntries.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = '<span class="empty-glyph" aria-hidden="true">↥</span><strong>The queue is empty</strong><span>Select individual files or a whole folder</span>';
    container.append(empty);
    return;
  }

  for (const entry of queueEntries) {
    if (!entry.folderName) container.append(createQueueFileRow(entry));
  }

  const groups = new Map();
  for (const entry of queueEntries) {
    if (!entry.folderName) continue;
    if (!groups.has(entry.folderName)) groups.set(entry.folderName, []);
    groups.get(entry.folderName).push(entry);
  }
  for (const [folderName, entries] of groups) {
    const group = document.createElement('section');
    group.className = 'queue-group';
    group.dataset.folderName = folderName;
    const header = document.createElement('div');
    header.className = 'queue-group-header';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'queue-group-toggle';
    const collapsed = groupCollapsed.has(folderName);
    toggle.textContent = collapsed ? '▶' : '▼';
    toggle.setAttribute('aria-label', collapsed ? 'Expand folder' : 'Collapse folder');
    const filesContainer = document.createElement('div');
    filesContainer.className = 'queue-files';
    filesContainer.hidden = collapsed;
    // Collapsed folders render lazily: no DOM rows and no preview object URLs are created until expanded.
    toggle.addEventListener('click', () => {
      const willExpand = groupCollapsed.has(folderName);
      if (willExpand) {
        groupCollapsed.delete(folderName);
        toggle.textContent = '▼';
        toggle.setAttribute('aria-label', 'Collapse folder');
        filesContainer.hidden = false;
        if (!filesContainer.dataset.rendered) {
          // Resolve entries at expand time: finished uploads may have left the queue while collapsed.
          renderQueueFiles(filesContainer, queueEntries.filter(entry => entry.folderName === folderName));
        }
      } else {
        groupCollapsed.add(folderName);
        toggle.textContent = '▶';
        toggle.setAttribute('aria-label', 'Expand folder');
        filesContainer.hidden = true;
        releaseCollapsedGroupPreviews(folderName);
        filesContainer.replaceChildren();
        delete filesContainer.dataset.rendered;
      }
    });
    header.append(toggle, makeFolderIcon());
    const label = document.createElement('strong');
    label.textContent = folderName;
    label.title = folderName;
    let groupSize = 0;
    for (const entry of entries) groupSize += entry.file.size;
    const meta = document.createElement('span');
    meta.className = 'group-meta';
    meta.textContent = `${fileCountText(entries.length)} · ${formatBytes(groupSize)}`;
    const removeGroup = document.createElement('button');
    removeGroup.type = 'button';
    removeGroup.className = 'remove-button';
    removeGroup.textContent = '×';
    removeGroup.title = 'Remove the whole folder from the queue';
    removeGroup.setAttribute('aria-label', `Remove folder ${folderName} from the queue`);
    removeGroup.addEventListener('click', () => cancelOrRemoveGroup(folderName));
    header.append(label, meta, removeGroup);
    if (!collapsed) renderQueueFiles(filesContainer, entries);
    group.append(header, filesContainer);
    container.append(group);
  }
}

const groupCollapsed = new Set();

function createActivityRecord(entry, batchId) {
  return {
    id: createId(),
    batchId,
    entry,
    file: entry.file,
    fileName: entry.file.name,
    targetPath: joinPaths(currentUploadPath, entry.relativePath),
    size: entry.file.size,
    clientSha256: null,
    serverSha256: null,
    verifyRetries: 0,
    state: 'queued',
    progress: 0,
    transferred: 0,
    attempts: 0,
    xhr: null,
    chunkSession: null,
    chunkActive: new Map(),
    chunkXhrs: new Set(),
    activeFetchController: null,
    verifySlotHeld: false,
    cancelController: new AbortController(),
    overwrite: false,
    cancelReason: null,
    errorMessage: null,
    activityElement: null,
    activityRefs: null,
    folderGroup: null
  };
}

function createFolderProgressGroups(records, batchId) {
  const groups = new Map();
  for (const record of records) {
    const name = record.entry.folderName;
    if (!name) continue;
    let group = groups.get(name);
    if (!group) {
      group = { batchId, name, records: [], totalBytes: 0, finalStats: null, summaryElement: null, summaryRefs: null };
      groups.set(name, group);
    }
    group.records.push(record);
    group.totalBytes += record.size;
    record.folderGroup = group;
  }
  return groups;
}

function calculateFolderProgress(group) {
  if (group.finalStats) return group.finalStats;
  const records = group.records;
  const totalBytes = group.totalBytes;
  let transferred = 0;
  let completed = 0;
  let allCompleted = records.length > 0;
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    const state = record.state;
    if (state === 'done' || state === 'skipped') {
      transferred += record.size;
      completed++;
    } else if (state === 'uploading' || state === 'verifying' || state === 'paused') {
      transferred += record.transferred;
      allCompleted = false;
    } else {
      allCompleted = false;
    }
  }
  const percent = totalBytes > 0
    ? Math.min(100, Math.round((transferred / totalBytes) * 100))
    : (allCompleted ? 100 : 0);
  return { totalBytes, transferred, completed, count: records.length, percent };
}

function updateFolderCancelButton(group) {
  const row = group.summaryElement;
  if (!row) return;
  const heading = row.querySelector('.activity-folder-heading');
  if (!heading) return;
  let cancel = heading.querySelector('.activity-cancel');
  let hasActive = false;
  if (!group.finalStats && group.records) {
    for (const record of group.records) {
      if (!isTerminalState(record.state)) {
        hasActive = true;
        break;
      }
    }
  }
  if (hasActive && !cancel) {
    cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'activity-cancel';
    cancel.textContent = 'Cancel folder';
    cancel.addEventListener('click', () => void cancelOrRemoveGroup(group.name));
    heading.append(cancel);
  } else if (!hasActive && cancel) {
    cancel.remove();
  }
}

function updateFolderProgressElement(group) {
  const row = group.summaryElement;
  if (!row) return;
  const stats = calculateFolderProgress(group);
  const refs = group.summaryRefs || (group.summaryRefs = {
    meta: row.querySelector('.activity-folder-meta'),
    percent: row.querySelector('.activity-folder-percent'),
    fill: row.querySelector('.activity-folder-progress span')
  });
  const metaText = `${stats.completed}/${stats.count} files · ${formatBytes(stats.transferred)} / ${formatBytes(stats.totalBytes)}`;
  if (refs.meta.textContent !== metaText) refs.meta.textContent = metaText;
  const percentText = `${stats.percent}%`;
  if (refs.percent.textContent !== percentText) refs.percent.textContent = percentText;
  const width = `${stats.percent}%`;
  if (refs.fill.style.width !== width) refs.fill.style.width = width;
  updateFolderCancelButton(group);
}

function createFolderActivitySummary(group) {
  const row = document.createElement('div');
  row.className = 'activity-folder-summary';
  row.dataset.folderGroupKey = `${group.batchId}:${group.name}`;
  const heading = document.createElement('div');
  heading.className = 'activity-folder-heading';
  heading.append(makeFolderIcon());
  const copy = document.createElement('div');
  copy.className = 'activity-folder-copy';
  const titleLine = document.createElement('div');
  titleLine.className = 'activity-folder-title-line';
  const name = document.createElement('strong');
  name.className = 'activity-folder-name';
  name.textContent = group.name;
  const percent = document.createElement('span');
  percent.className = 'activity-folder-percent';
  titleLine.append(name, percent);
  const meta = document.createElement('span');
  meta.className = 'activity-folder-meta';
  copy.append(titleLine, meta);
  heading.append(copy);

  if (!group.finalStats && group.records?.some(record => !['done', 'skipped', 'error', 'cancelled'].includes(record.state))) {
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'activity-cancel';
    cancel.textContent = 'Cancel folder';
    cancel.addEventListener('click', () => void cancelOrRemoveGroup(group.name));
    heading.append(cancel);
  }

  const progress = document.createElement('div');
  progress.className = 'activity-folder-progress';
  progress.append(document.createElement('span'));
  row.append(heading, progress);
  group.summaryElement = row;
  group.summaryRefs = null;
  updateFolderProgressElement(group);
  return row;
}

const activityLabels = {
  queued: 'In queue',
  preparing: 'Verifying integrity',
  uploading: 'Uploading…',
  verifying: 'Verifying…',
  paused: 'Paused (waiting for connection)…',
  done: 'Completed',
  skipped: 'Skipped',
  error: 'Error',
  cancelled: 'Cancelled'
};

function recordPercent(record) {
  if (record.state === 'done' || record.state === 'skipped') return 100;
  return Math.max(0, Math.min(100, Math.round(record.progress * 100)));
}

function attachCancelButton(record, side, refs) {
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'activity-cancel';
  cancel.textContent = 'Cancel';
  cancel.addEventListener('click', () => cancelRecord(record));
  side.append(cancel);
  refs.cancel = cancel;
}

// Updates the existing activity row in place: used for every state/progress transition so the
// DOM list is never rebuilt while a session runs.
function updateActivityElement(record) {
  const row = record.activityElement;
  const refs = record.activityRefs;
  if (!row || !refs) return;
  refs.label.textContent = record.state === 'error' && record.errorMessage
    ? `${activityLabels[record.state]}: ${record.errorMessage}`
    : activityLabels[record.state] || record.state;
  refs.label.className = `activity-state${record.state === 'done' || record.state === 'skipped' ? ' done' : record.state === 'error' ? ' error' : ''}`;
  const percent = recordPercent(record);
  const width = `${percent}%`;
  if (refs.fill.style.width !== width) refs.fill.style.width = width;
  const percentText = `${percent}%`;
  if (refs.percent.textContent !== percentText) refs.percent.textContent = percentText;
  const volumeText = record.state === 'done' || record.state === 'skipped'
    ? formatBytes(record.size)
    : `${formatBytes(record.transferred)} / ${formatBytes(record.size)}`;
  if (refs.volume.textContent !== volumeText) refs.volume.textContent = volumeText;
  if (isTerminalState(record.state)) {
    if (refs.cancel) {
      refs.cancel.remove();
      refs.cancel = null;
    }
    // Free the blob preview image once the record reaches a terminal state.
    if (refs.icon && refs.icon.tagName === 'IMG') {
      const replacement = makeFileIcon(record.fileName);
      refs.icon.replaceWith(replacement);
      refs.icon = replacement;
    }
  } else if (!refs.cancel) {
    const side = row.querySelector('.activity-side');
    if (side) attachCancelButton(record, side, refs);
  }
  if (record.folderGroup) updateFolderProgressElement(record.folderGroup);
}

function createActivityRecordRow(record) {
  const row = document.createElement('article');
  row.className = 'activity-item';
  row.dataset.activityId = record.id;
  const main = document.createElement('div');
  main.className = 'activity-main';
  const showPreview = !isTerminalState(record.state) && Boolean(record.file);
  const icon = makeFileIcon(record.fileName, showPreview ? getPreviewUrl(record.entry) : null);
  main.append(icon);
  const copy = document.createElement('div');
  copy.className = 'activity-copy';
  const titleLine = document.createElement('div');
  titleLine.className = 'activity-title-line';
  const name = document.createElement('span');
  name.className = 'activity-name';
  name.textContent = record.entry.relativePath;
  name.title = record.entry.relativePath;
  const label = document.createElement('span');
  label.className = 'activity-state';
  titleLine.append(name, label);
  const progress = document.createElement('div');
  progress.className = 'activity-progress';
  const fill = document.createElement('span');
  progress.append(fill);
  copy.append(titleLine, progress);
  main.append(copy);

  const side = document.createElement('div');
  side.className = 'activity-side';
  const volume = document.createElement('span');
  volume.className = 'activity-volume';
  const percent = document.createElement('span');
  percent.className = 'activity-percent';
  side.append(volume, percent);
  const refs = { icon, label, fill, volume, percent, cancel: null };
  if (!isTerminalState(record.state)) attachCancelButton(record, side, refs);
  row.append(main, side);
  record.activityElement = row;
  record.activityRefs = refs;
  updateActivityElement(record);
  return row;
}

function updateActivityCount() {
  if (!activityRecords.length) {
    elements.activityCount.textContent = prunedActivityRecordCount > 0 ? '0 transfers (older cleared)' : 'No transfers yet';
    return;
  }

  const suffix = prunedActivityRecordCount > 0 ? ' (older cleared)' : '';
  elements.activityCount.textContent = `${activityRecords.length} ${plural(activityRecords.length, 'transfer', 'transfers')}${suffix}`;
}

// Removes the oldest terminal records (and their DOM rows) above the configured cap.
// Active/non-terminal records are never removed.
function pruneActivityRecords() {
  if (activityRecords.length <= MAX_ACTIVITY_RECORDS) return;
  let excess = activityRecords.length - MAX_ACTIVITY_RECORDS;
  const kept = [];
  const affectedFolderKeys = new Set();
  let removed = false;
  for (const record of activityRecords) {
    if (excess > 0 && isTerminalState(record.state)) {
      if (record.entry?.folderName) {
        affectedFolderKeys.add(`${record.batchId}:${record.entry.folderName}`);
      }
      releaseRecordFile(record);
      pendingProgressRecords.delete(record);
      const element = record.activityElement;
      if (element) element.remove();
      record.activityElement = null;
      record.activityRefs = null;
      excess--;
      prunedActivityRecordCount++;
      removed = true;
      continue;
    }
    kept.push(record);
  }
  if (!removed) return;
  activityRecords = kept;
  for (const summary of elements.activityList.querySelectorAll('.activity-folder-summary')) {
    const key = summary.dataset.folderGroupKey;
    if (!key || !affectedFolderKeys.has(key)) continue;
    const hasRecords = kept.some(record => record.entry?.folderName && `${record.batchId}:${record.entry.folderName}` === key);
    if (!hasRecords) summary.remove();
  }
  updateActivityCount();
  updateClearActivityButton();
}

function renderActivity() {
  const container = elements.activityList;
  container.replaceChildren();
  updateActivityCount();
  updateClearActivityButton();
  if (!activityRecords.length) {
    const empty = document.createElement('div');
    empty.className = 'activity-empty';
    empty.textContent = 'Active and completed uploads will appear here.';
    container.append(empty);
    return;
  }

  const displayItems = [];
  const visibleGroups = new Map();
  for (const record of activityRecords) {
    if (!record.folderGroup) {
      displayItems.push({ record });
      continue;
    }

    const key = `${record.batchId}:${record.entry.folderName}`;
    let item = visibleGroups.get(key);
    if (!item) {
      item = { group: record.folderGroup, records: [] };
      visibleGroups.set(key, item);
      displayItems.push(item);
    }
    item.records.push(record);
  }

  for (const item of displayItems) {
    if (item.group) {
      container.append(createFolderActivitySummary(item.group));
      for (const record of item.records) container.append(createActivityRecordRow(record));
    } else {
      container.append(createActivityRecordRow(item.record));
    }
  }
}

function recordSentBytes(record) {
  if (record.state === 'done' || record.state === 'skipped') return record.size;
  if (record.state === 'uploading' || record.state === 'verifying' || record.state === 'paused') return record.transferred;
  return 0;
}

function updateGlobalProgress() {
  let sentBytes = 0;
  for (let index = 0; index < activeBatch.length; index++) {
    sentBytes += recordSentBytes(activeBatch[index]);
  }
  const percent = transferTotalBytes > 0
    ? Math.min(100, Math.round((sentBytes / transferTotalBytes) * 100))
    : (isUploading ? 0 : 100);
  const percentText = `${percent}%`;
  if (elements.overallPercent.textContent !== percentText) elements.overallPercent.textContent = percentText;
  const volumeText = `${formatBytes(sentBytes)} / ${formatBytes(transferTotalBytes)}`;
  if (elements.transferVolume.textContent !== volumeText) elements.transferVolume.textContent = volumeText;
  const width = `${percent}%`;
  if (elements.overallFill.style.width !== width) elements.overallFill.style.width = width;
  const hidden = !isUploading && activeBatch.length === 0;
  if (elements.progressPanel.hidden !== hidden) elements.progressPanel.hidden = hidden;

  if (transferStartedAt && sentBytes > 0) {
    const elapsed = Math.max(0.5, (Date.now() - transferStartedAt) / 1000);
    const speed = sentBytes / elapsed;
    const speedText = `${formatBytes(speed)}/s`;
    if (elements.transferSpeed.textContent !== speedText) elements.transferSpeed.textContent = speedText;
    const etaText = formatDuration((transferTotalBytes - sentBytes) / speed);
    if (elements.transferEta.textContent !== etaText) elements.transferEta.textContent = etaText;
  } else {
    if (elements.transferSpeed.textContent !== '—') elements.transferSpeed.textContent = '—';
    const etaText = sentBytes >= transferTotalBytes ? '0 s' : '—';
    if (elements.transferEta.textContent !== etaText) elements.transferEta.textContent = etaText;
  }
}

// Coalesces high-frequency progress events into one DOM update per animation frame.
function scheduleProgressUpdate(record) {
  pendingProgressRecords.add(record);
  if (progressFrameId) return;
  progressFrameId = requestAnimationFrame(() => {
    progressFrameId = 0;
    for (const pending of pendingProgressRecords) updateActivityElement(pending);
    pendingProgressRecords.clear();
    updateGlobalProgress();
  });
}

function removeQueueEntries(entries) {
  const ids = new Set(entries.map(entry => entry.id));
  for (const entry of queueEntries) {
    if (ids.has(entry.id)) {
      queueByPath.delete(pathKey(entry.relativePath));
      releasePreview(entry);
    }
  }
  queueEntries = queueEntries.filter(entry => !ids.has(entry.id));
  renderQueue();
}

// Removes one finished/cancelled entry from the selection queue without rebuilding all rows.
function removeRecordFromQueue(record) {
  const entry = record.entry;
  if (!entry) return;
  let found = null;
  for (let index = 0; index < queueEntries.length; index++) {
    if (queueEntries[index].id === entry.id) {
      found = queueEntries[index];
      queueEntries.splice(index, 1);
      break;
    }
  }
  if (!found) return;
  queueByPath.delete(pathKey(found.relativePath));
  releasePreview(found);
  if (!queueEntries.length) {
    renderQueue();
    return;
  }
  removeQueueEntryDom(found);
  updateQueueSummary();
}

function releaseRecordFile(record) {
  releasePreview(record.entry);
  record.file = null;
  record.entry = { relativePath: record.entry.relativePath, folderName: record.entry.folderName, previewUrl: null };
}

async function cancelOrRemoveEntry(id) {
  const record = activeBatch.find(item => item.entry.id === id && !isTerminalState(item.state));
  if (record) {
    cancelRecord(record);
    return;
  }
  removeQueueEntry(id);
}

async function cancelOrRemoveGroup(folderName) {
  const records = activeBatch.filter(item => item.entry.folderName === folderName && !isTerminalState(item.state));
  if (records.length) {
    const result = await showModal({
      title: 'Cancel folder upload?',
      description: `Files in the folder "${folderName}" that are not finished yet will be cancelled.`,
      buttons: [
        { label: 'Keep', action: 'cancel', style: 'secondary' },
        { label: 'Cancel folder', action: 'confirm', style: 'danger', primary: true }
      ]
    });
    if (result?.action !== 'confirm') return;
    for (const record of records) cancelRecord(record);
    return;
  }
  removeQueueGroup(folderName);
}

function abortActiveUpload(record) {
  if (!record) return;
  if (record.xhr) {
    try { record.xhr.abort(); } catch { /* Already finished. */ }
  }
  for (const xhr of record.chunkXhrs) {
    try { xhr.abort(); } catch { /* Already finished. */ }
  }
  record.chunkXhrs.clear();
  if (record.activeFetchController) {
    try { record.activeFetchController.abort(); } catch { /* Already finished. */ }
    record.activeFetchController = null;
  }
}

// Aborts any in-flight chunk requests and asks the server to drop the temporary session file.
function discardChunkSession(record) {
  const session = record?.chunkSession;
  if (!session || session.cancelled) return;
  session.cancelled = true;
  record.chunkSession = null;
  record.chunkActive?.clear();
  for (const xhr of record.chunkXhrs) {
    try { xhr.abort(); } catch { /* Already finished. */ }
  }
  record.chunkXhrs.clear();
  void fetch(`/api/upload/chunked/${encodeURIComponent(session.uploadId)}`, { method: 'DELETE', keepalive: true }).catch(() => {});
}

function cancelRecord(record) {
  if (isTerminalState(record.state)) return;
  record.cancelReason = 'file';
  record.state = 'cancelled';
  record.cancelController?.abort();
  abortActiveUpload(record);
  if (verifyActive === record) cancelActiveHashJob();
  removeFromVerifyQueue(record);
  const priorityIndex = priorityQueue.indexOf(record);
  if (priorityIndex >= 0) priorityQueue.splice(priorityIndex, 1);
  discardChunkSession(record);
  removeRecordFromQueue(record);
  releaseRecordFile(record);
  if (currentRecord === record) currentRecord = null;
  pendingProgressRecords.delete(record);
  updateActivityElement(record);
  updateGlobalProgress();
  pruneActivityRecords();
  notifySessionWork();
}

function cancelAllUploads() {
  if (!isUploading) return;
  cancelAllRequested = true;
  elements.cancelUpload.disabled = true;
  sessionAbortController?.abort();
  for (const record of activeBatch) record.cancelController?.abort();
  if (currentRecord) {
    currentRecord.cancelReason = 'all';
    abortActiveUpload(currentRecord);
  }
  // Drop queued verification jobs and stop the active hash job; the verifier loop releases the active slot.
  const queuedVerify = verifyQueue.splice(0, verifyQueue.length);
  for (const record of queuedVerify) {
    if (record.cancelReason !== 'file') record.cancelReason = 'all';
    releaseVerifySlot(record);
  }
  priorityQueue.length = 0;
  if (verifyActive) cancelActiveHashJob();
  for (const record of activeBatch) {
    if (record.state === 'uploading' || record.state === 'paused') {
      if (record.cancelReason !== 'file') record.cancelReason = 'all';
      abortActiveUpload(record);
    }
    if (record.cancelReason !== 'file') discardChunkSession(record);
  }
  notifyVerifySlotWaiters();
  notifySessionWork();
}

// Standard cancellable timer delay: setTimeout sleeps without consuming CPU and wakes
// immediately when the signal is aborted.
function cancellableDelay(milliseconds, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }

    let settled = false;
    let timer = 0;
    const finish = completed => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(completed);
    };
    const onAbort = () => finish(false);
    timer = window.setTimeout(() => finish(true), milliseconds);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Lazily creates the single reusable hashing worker shared by all verification jobs.
function getHashWorker() {
  if (hashWorker) return hashWorker;
  const worker = new Worker('/hash-worker.js');
  worker.addEventListener('message', onHashWorkerMessage);
  worker.addEventListener('error', onHashWorkerError);
  hashWorker = worker;
  return worker;
}

function onHashWorkerMessage(event) {
  const data = event.data || {};
  const job = activeHashJob;
  if (!job) return;
  if (data.jobId != null && data.jobId !== job.id) return;
  if (data.type === 'done') {
    activeHashJob = null;
    job.resolve(String(data.sha256 || '').toLowerCase());
  } else if (data.type === 'error') {
    activeHashJob = null;
    job.reject(new Error(data.message || 'Failed to compute the checksum.'));
  } else if (data.type === 'cancelled') {
    activeHashJob = null;
    job.reject(new DOMException('Operation cancelled.', 'AbortError'));
  }
}

function onHashWorkerError() {
  const job = activeHashJob;
  activeHashJob = null;
  if (hashWorker) {
    try { hashWorker.terminate(); } catch { /* The worker may already be gone. */ }
    hashWorker = null; // Recreate lazily on the next job.
  }
  job?.reject(new Error('The hash worker stopped unexpectedly.'));
}

// Computes the SHA-256 digest of a file in the background worker. Resolves with lowercase hex.
function computeFileHash(file) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = getHashWorker();
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    const id = `job-${++hashJobCounter}`;
    activeHashJob = { id, resolve, reject };
    try {
      worker.postMessage({ type: 'hash', jobId: id, file });
    } catch (error) {
      if (activeHashJob?.id === id) activeHashJob = null;
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

// Forced cancellation of the current hash job: terminates and drops the worker so the next
// verification starts with a fresh instance.
function cancelActiveHashJob() {
  const job = activeHashJob;
  activeHashJob = null;
  if (hashWorker) {
    try { hashWorker.postMessage({ type: 'cancel', jobId: job?.id ?? null }); } catch { /* Ignore. */ }
    try { hashWorker.terminate(); } catch { /* Ignore. */ }
    hashWorker = null;
  }
  job?.reject(new DOMException('Operation cancelled.', 'AbortError'));
}

function canAcceptVerifySlot(size) {
  if (verifyPendingCount === 0) return true;
  if (verifyPendingCount >= MAX_PENDING_VERIFY_FILES) return false;
  if (verifyPendingBytes + size > MAX_PENDING_VERIFY_BYTES) return false;
  return true;
}

function notifyVerifySlotWaiters() {
  for (const waiter of [...verifySlotWaiters]) waiter();
}

function notifySessionWork() {
  for (const waiter of [...sessionWorkWaiters]) waiter();
}

// Resolves true once the verification queue has room for a file of the given size; resolves false
// when the record or the session is cancelled while waiting.
function waitForVerifySlot(size, signal) {
  if (cancelAllRequested || signal?.aborted) return Promise.resolve(false);
  if (canAcceptVerifySlot(size)) return Promise.resolve(true);
  return new Promise(resolve => {
    let settled = false;
    let waiter = null;
    const finish = result => {
      if (settled) return;
      settled = true;
      if (waiter) verifySlotWaiters.delete(waiter);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => finish(false);
    waiter = () => {
      if (cancelAllRequested || signal?.aborted) {
        finish(false);
      } else if (canAcceptVerifySlot(size)) {
        finish(true);
      }
    };
    verifySlotWaiters.add(waiter);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Waits for a verification completion, a queued priority retry, or session cancellation.
function waitForSessionWork(signal) {
  if (cancelAllRequested || signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      sessionWorkWaiters.delete(finish);
      signal?.removeEventListener('abort', finish);
      resolve(!cancelAllRequested && !signal?.aborted);
    };
    sessionWorkWaiters.add(finish);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function releaseVerifySlot(record) {
  if (!record?.verifySlotHeld) return;
  record.verifySlotHeld = false;
  verifyPendingCount = Math.max(0, verifyPendingCount - 1);
  verifyPendingBytes = Math.max(0, verifyPendingBytes - record.size);
  notifyVerifySlotWaiters();
  notifySessionWork();
}

function removeFromVerifyQueue(record) {
  const index = verifyQueue.indexOf(record);
  if (index < 0) return false;
  verifyQueue.splice(index, 1);
  releaseVerifySlot(record);
  return true;
}

function enqueueVerification(record) {
  record.state = 'verifying';
  record.verifySlotHeld = true;
  verifyPendingCount++;
  verifyPendingBytes += record.size;
  verifyQueue.push(record);
  pendingProgressRecords.delete(record);
  updateActivityElement(record);
  updateGlobalProgress();
  notifySessionWork();
  void runVerifyQueue();
}

// Background verifier: hashes uploaded files strictly one at a time in the shared worker while
// the main upload loop keeps sending the next files.
async function runVerifyQueue() {
  if (verifyBusy) return;
  verifyBusy = true;
  try {
    while (verifyQueue.length && !cancelAllRequested) {
      const record = verifyQueue.shift();
      if (!record) continue;
      if (record.state !== 'verifying' || record.cancelReason === 'file') {
        releaseVerifySlot(record);
        continue;
      }

      verifyActive = record;
      let clientSha256 = null;
      try {
        clientSha256 = await computeFileHash(record.file);
      } catch {
        // The worker failed or was cancelled; trust the server-accepted result without comparison.
        clientSha256 = null;
      }
      verifyActive = null;

      // A cancellation during verification must not resurrect the record as completed.
      if (record.state === 'cancelled' || record.cancelReason === 'file' || cancelAllRequested || record.state !== 'verifying') {
        releaseVerifySlot(record);
        continue;
      }

      if (clientSha256) record.clientSha256 = clientSha256;
      const serverSha256 = record.serverSha256;
      const mismatch = Boolean(clientSha256 && serverSha256 && clientSha256 !== serverSha256);
      if (mismatch) {
        record.verifyRetries++;
        if (record.verifyRetries <= MAX_VERIFY_RETRIES) {
          // Silent retry: no toast. The main loop picks the record from the priority queue and re-sends it.
          record.overwrite = true;
          record.transferred = 0;
          record.progress = 0;
          record.serverSha256 = null;
          record.state = 'queued';
          record.cancelReason = null;
          pendingProgressRecords.delete(record);
          updateActivityElement(record);
          updateGlobalProgress();
          priorityQueue.push(record);
          releaseVerifySlot(record);
          continue;
        }

        record.state = 'error';
        record.errorMessage = 'Integrity check failed.';
        pendingProgressRecords.delete(record);
        updateActivityElement(record);
        toast(`${record.entry.relativePath}: integrity check still failed after ${MAX_VERIFY_RETRIES} retries.`, 'error', 6500);
        releaseVerifySlot(record);
        continue;
      }

      releaseVerifySlot(record);
      finishRecord(record);
    }
  } finally {
    verifyBusy = false;
    if (verifyQueue.length && !cancelAllRequested) void runVerifyQueue();
  }
}

function setRecordState(record, state) {
  record.state = state;
  pendingProgressRecords.delete(record);
  updateActivityElement(record);
  updateGlobalProgress();
}

function uploadWithProgress(record, overwrite) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    record.xhr = xhr;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      if (record.xhr === xhr) record.xhr = null;
      callback(value);
    };
    // overwrite=true is requested only for explicit conflict decisions and automatic retries.
    const overwriteQuery = overwrite ? '&overwrite=true' : '';
    xhr.open('PUT', `/api/upload?path=${encodeURIComponent(record.targetPath)}${overwriteQuery}`);
    xhr.setRequestHeader('X-File-Size', String(record.size));
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.responseType = 'json';
    xhr.upload.addEventListener('progress', event => {
      if (!event.lengthComputable || settled) return;
      const transferred = Math.min(event.loaded, record.size);
      if (transferred > record.transferred) {
        record.transferred = transferred;
        record.progress = record.size > 0 ? transferred / record.size : 0;
      }
      scheduleProgressUpdate(record);
    });
    xhr.addEventListener('load', () => {
      const payload = xhr.response || {};
      if (xhr.status >= 200 && xhr.status < 300) {
        finish(resolve, payload);
      } else {
        const error = new Error(payload.error || `Transfer failed (${xhr.status}).`);
        error.status = xhr.status;
        finish(reject, error);
      }
    }, { once: true });
    xhr.addEventListener('error', () => finish(reject, new Error('Connection lost during the transfer.')), { once: true });
    xhr.addEventListener('abort', () => finish(reject, new DOMException('Transfer cancelled.', 'AbortError')), { once: true });
    try {
      xhr.send(record.file);
    } catch (error) {
      finish(reject, error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function createLinkedController(record) {
  const controller = new AbortController();
  const signal = record.cancelController?.signal;
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  controller.cleanup = () => signal?.removeEventListener('abort', onAbort);
  return controller;
}

function chunkLengthFor(session, index) {
  if (index < session.chunkCount - 1) return session.chunkSize;
  return session.totalSize - index * session.chunkSize;
}

function updateChunkProgress(record) {
  const session = record.chunkSession;
  if (!session) return;
  let transferred = session.uploadedBytes || 0;
  for (const loaded of record.chunkActive.values()) transferred += loaded;
  transferred = Math.min(record.size, transferred);
  if (transferred > record.transferred) {
    record.transferred = transferred;
    record.progress = record.size > 0 ? transferred / record.size : 0;
  }
}

// Uploads one chunk body with XHR so upload progress events are available per chunk.
function sendChunkXhr(record, session, index) {
  return new Promise((resolve, reject) => {
    const length = chunkLengthFor(session, index);
    const start = index * session.chunkSize;
    const xhr = new XMLHttpRequest();
    let settled = false;
    record.chunkXhrs.add(xhr);
    record.chunkActive.set(index, 0);
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      record.chunkXhrs.delete(xhr);
      callback(value);
    };
    xhr.open('PUT', `/api/upload/chunked/${encodeURIComponent(session.uploadId)}/part?index=${index}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.responseType = 'json';
    xhr.upload.addEventListener('progress', event => {
      if (!event.lengthComputable || settled) return;
      const loaded = Math.min(event.loaded, length);
      const previous = record.chunkActive.get(index) || 0;
      if (loaded > previous) record.chunkActive.set(index, loaded);
      updateChunkProgress(record);
      scheduleProgressUpdate(record);
    });
    xhr.addEventListener('load', () => {
      const payload = xhr.response || {};
      if (xhr.status >= 200 && xhr.status < 300) {
        finish(resolve, payload);
      } else {
        const error = new Error(payload.error || `Chunk transfer failed (${xhr.status}).`);
        error.status = xhr.status;
        if (xhr.status === 404) error.sessionExpired = true;
        finish(reject, error);
      }
    }, { once: true });
    xhr.addEventListener('error', () => finish(reject, new Error('Connection lost during the transfer.')), { once: true });
    xhr.addEventListener('abort', () => finish(reject, new DOMException('Transfer cancelled.', 'AbortError')), { once: true });
    try {
      xhr.send(record.file.slice(start, start + length));
    } catch (error) {
      finish(reject, error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function runChunkWorkers(record, session, missing) {
  let cursor = 0;
  let failure = null;
  let stopped = false;
  const abortOtherChunks = () => {
    for (const xhr of [...record.chunkXhrs]) {
      try { xhr.abort(); } catch { /* Already finished. */ }
    }
  };
  const worker = async () => {
    while (!stopped && !failure) {
      if (record.cancelReason === 'file' || record.cancelReason === 'all' || cancelAllRequested) return;
      const position = cursor++;
      if (position >= missing.length) return;
      const index = missing[position];
      try {
        await sendChunkXhr(record, session, index);
        record.chunkActive.delete(index);
        if (!session.uploaded.has(index)) {
          session.uploaded.add(index);
          session.uploadedBytes += chunkLengthFor(session, index);
        }
        updateChunkProgress(record);
        scheduleProgressUpdate(record);
      } catch (error) {
        record.chunkActive.delete(index);
        if (!failure) {
          failure = error;
          stopped = true;
          abortOtherChunks();
        }
        return;
      }
    }
  };
  const workerCount = Math.min(UPLOAD_CHUNK_CONCURRENCY, missing.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (failure) throw failure;
  if (record.cancelReason === 'file' || record.cancelReason === 'all' || cancelAllRequested) {
    throw new DOMException('Transfer cancelled.', 'AbortError');
  }
}

// Hybrid chunked sender for large files: init -> parallel part PUTs -> complete. Keeps the
// session across transient connection losses and transparently re-initializes it after a 404.
async function uploadChunked(record, overwrite) {
  for (let sessionAttempt = 0; sessionAttempt <= 1; sessionAttempt++) {
    let session = record.chunkSession;
    try {
      if (!session) {
        // The init request is intentionally not aborted on cancel: if the server already created a
        // session, receiving its uploadId lets us DELETE it and avoid orphan temporary files.
        const payload = await apiRequest('/api/upload/chunked/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: record.targetPath, size: record.size, chunkSize: UPLOAD_CHUNK_SIZE, overwrite })
        });
        if (!payload?.uploadId || payload.chunkCount === undefined || payload.chunkCount === null) {
          throw new Error('The server did not return a valid chunk upload session.');
        }
        session = {
          uploadId: String(payload.uploadId),
          chunkSize: Number(payload.chunkSize) || UPLOAD_CHUNK_SIZE,
          chunkCount: Number(payload.chunkCount),
          totalSize: record.size,
          uploaded: new Set(),
          uploadedBytes: 0,
          cancelled: false
        };
        record.chunkSession = session;
        record.chunkActive.clear();
        record.transferred = 0;
        record.progress = 0;
      }

      const missing = [];
      for (let index = 0; index < session.chunkCount; index++) {
        if (!session.uploaded.has(index)) missing.push(index);
      }
      if (missing.length) await runChunkWorkers(record, session, missing);

      const completeController = createLinkedController(record);
      record.activeFetchController = completeController;
      let result;
      try {
        result = await apiRequest(`/api/upload/chunked/${encodeURIComponent(session.uploadId)}/complete`, {
          method: 'POST',
          signal: completeController.signal
        });
      } finally {
        completeController.cleanup();
        if (record.activeFetchController === completeController) record.activeFetchController = null;
      }
      record.chunkSession = null;
      record.chunkActive.clear();
      return result;
    } catch (error) {
      const cancelled = record.cancelReason === 'file' || record.cancelReason === 'all' || cancelAllRequested;
      if (cancelled) {
        discardChunkSession(record);
        throw error;
      }
      const sessionExpired = Boolean(error?.sessionExpired) || error?.status === 404;
      if (sessionExpired && record.chunkSession && sessionAttempt === 0) {
        // The server forgot the session: start over transparently with a fresh uploadId.
        discardChunkSession(record);
        record.transferred = 0;
        record.progress = 0;
        continue;
      }
      if (error?.status && error.status < 500) discardChunkSession(record);
      throw error;
    }
  }
  throw new Error('Failed to start the chunked upload.');
}

async function pingServer() {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 2500);
  try {
    const response = await fetch('/api/health', { cache: 'no-store', signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timeout);
  }
}

function markOffline() {
  if (!isOnline) return;
  isOnline = false;
  document.body.classList.add('is-offline');
  elements.connectionBanner.hidden = false;
  elements.stateLabel.textContent = 'Offline';
  if (currentRecord && currentRecord.state === 'uploading') {
    currentRecord.cancelReason = 'offline';
    currentRecord.state = 'paused';
    pausedRecord = currentRecord;
    abortActiveUpload(currentRecord);
    updateActivityElement(currentRecord);
  }
  updateGlobalProgress();
}

function markOnline() {
  if (isOnline) return;
  isOnline = true;
  document.body.classList.remove('is-offline');
  elements.connectionBanner.hidden = true;
  elements.stateLabel.textContent = 'Connected';
  for (const notify of [...connectionWaiters]) notify();
}

// Re-checks server availability immediately when the tab becomes visible again or the browser reports connectivity.
async function probeConnection() {
  const healthy = await pingServer();
  if (healthy) markOnline();
  else markOffline();
}

// Waits until connectivity is restored or the upload session is cancelled. Relies on window
// online and document visibilitychange events, plus a rare 5-second fallback probe while the
// tab is visible; all listeners and timers are removed before the promise settles.
function waitForConnection(signal) {
  if (cancelAllRequested || signal?.aborted) return Promise.resolve(false);
  if (isOnline) return Promise.resolve(true);

  return new Promise(resolve => {
    let settled = false;
    let fallbackTimer = null;
    let probeInFlight = false;

    function clearFallback() {
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    }

    function cleanup() {
      connectionWaiters.delete(onRestored);
      window.removeEventListener('online', onConnectionEvent);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      signal?.removeEventListener('abort', onCancel);
      clearFallback();
    }

    function finish(result) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    }

    function onRestored() {
      finish(!cancelAllRequested && !signal?.aborted);
    }

    function onCancel() {
      finish(false);
    }

    function scheduleFallback() {
      clearFallback();
      if (settled || cancelAllRequested || signal?.aborted || document.hidden) return;
      fallbackTimer = window.setTimeout(() => {
        fallbackTimer = null;
        void checkConnection();
      }, 5000);
    }

    async function checkConnection() {
      if (settled) return;
      if (cancelAllRequested || signal?.aborted) {
        finish(false);
        return;
      }
      if (isOnline) {
        finish(true);
        return;
      }
      if (probeInFlight) return;
      probeInFlight = true;
      try {
        if (await pingServer()) markOnline();
      } finally {
        probeInFlight = false;
      }
      if (settled) return;
      if (cancelAllRequested || signal?.aborted) finish(false);
      else if (isOnline) finish(true);
      else scheduleFallback();
    }

    function onConnectionEvent() {
      if (!isOnline) void checkConnection();
    }

    function onVisibilityChange() {
      if (document.visibilityState !== 'visible') {
        clearFallback();
        return;
      }
      if (isOnline) {
        finish(true);
        return;
      }
      void checkConnection();
    }

    connectionWaiters.add(onRestored);
    window.addEventListener('online', onConnectionEvent);
    document.addEventListener('visibilitychange', onVisibilityChange);
    signal?.addEventListener('abort', onCancel, { once: true });
    scheduleFallback();
  });
}

async function connectionMonitor() {
  while (true) {
    const started = Date.now();
    const healthy = await pingServer();
    if (healthy) markOnline();
    else markOffline();

    let remaining = Math.max(0, 5 - Math.floor((Date.now() - started) / 1000));
    while (remaining > 0) {
      elements.connectionCountdown.textContent = String(remaining);
      await new Promise(resolve => window.setTimeout(resolve, 1000));
      remaining = Math.max(0, 5 - Math.floor((Date.now() - started) / 1000));
    }
  }
}

function finishRecord(record) {
  if (record.state === 'done' || record.state === 'cancelled') return;
  record.state = 'done';
  hasCompletedUploads = true;
  record.transferred = record.size;
  record.progress = 1;
  record.cancelReason = null;
  record.xhr = null;
  record.errorMessage = null;
  if (pausedRecord === record) pausedRecord = null;
  removeRecordFromQueue(record);
  releaseRecordFile(record);
  pendingProgressRecords.delete(record);
  updateActivityElement(record);
  updateGlobalProgress();
  pruneActivityRecords();
}

// Sends a single record: one PUT for small files, parallel chunk PUTs for large files. When the
// server confirms the complete body, the record is handed to the background verifier and true is
// returned immediately so the main loop can start the next file without waiting for hashing.
async function uploadRecord(record) {
  const chunked = record.size >= CHUNK_UPLOAD_THRESHOLD;
  let retryWithOverwrite = false;
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (record.state === 'cancelled' || record.state === 'error') return false;
    if (record.cancelReason === 'file' || cancelAllRequested) return false;
    if (!await waitForConnection(record.cancelController?.signal)) return false;
    if (record.state === 'cancelled' || record.state === 'error') return false;
    if (cancelAllRequested) return false;

    currentRecord = record;
    record.cancelReason = null;
    record.attempts = attempt;

    // Chunked uploads keep their session and already-uploaded chunks across an offline pause.
    const keepChunkProgress = chunked && record.chunkSession && !record.chunkSession.cancelled;
    if (!keepChunkProgress) {
      record.transferred = 0;
      record.progress = 0;
    } else {
      updateChunkProgress(record);
    }
    setRecordState(record, 'uploading');
    if (!transferStartedAt) transferStartedAt = Date.now();

    try {
      // Request overwrite only for explicit conflict decisions and automatic retries
      // (integrity retries, network retries after a dropped connection).
      const overwrite = record.overwrite || retryWithOverwrite || attempt > 1;
      const payload = chunked
        ? await uploadChunked(record, overwrite)
        : await uploadWithProgress(record, overwrite);
      currentRecord = null;
      record.serverSha256 = String(payload?.sha256 || '').toLowerCase() || null;
      record.transferred = record.size;
      record.progress = 1;
      enqueueVerification(record);
      return true;
    } catch (error) {
      currentRecord = null;
      // Re-check at failure time: the chunk session may have been created during this attempt.
      const keepChunkSession = chunked && record.chunkSession && !record.chunkSession.cancelled;
      if (record.cancelReason === 'file' || record.state === 'cancelled') {
        discardChunkSession(record);
        record.state = 'cancelled';
        removeRecordFromQueue(record);
        releaseRecordFile(record);
        pendingProgressRecords.delete(record);
        updateActivityElement(record);
        updateGlobalProgress();
        pruneActivityRecords();
        return false;
      }
      if (record.cancelReason === 'all' || cancelAllRequested) {
        discardChunkSession(record);
        record.cancelReason = null;
        record.state = 'queued';
        record.transferred = 0;
        record.progress = 0;
        pendingProgressRecords.delete(record);
        updateActivityElement(record);
        return false;
      }
      if (record.cancelReason === 'offline' || !isOnline) {
        // Connection dropped in the background: keep the queue (and chunk session) and wait.
        record.cancelReason = null;
        record.state = 'paused';
        if (!keepChunkSession) {
          record.transferred = 0;
          record.progress = 0;
        }
        pendingProgressRecords.delete(record);
        updateActivityElement(record);
        updateGlobalProgress();
        if (await waitForConnection(record.cancelController?.signal)) {
          retryWithOverwrite = true;
          attempt--;
          continue;
        }
        return false;
      }

      // Network failure while the tab is active: offline immediately when the browser says so, or when the ping fails.
      const serverUnreachable = !error.status && error.name !== 'AbortError' && (!navigator.onLine || !(await pingServer()));
      if (serverUnreachable) {
        record.cancelReason = null;
        record.state = 'paused';
        if (!keepChunkSession) {
          record.transferred = 0;
          record.progress = 0;
        }
        pausedRecord = record;
        pendingProgressRecords.delete(record);
        updateActivityElement(record);
        updateGlobalProgress();
        markOffline();
        if (await waitForConnection(record.cancelController?.signal)) {
          retryWithOverwrite = true;
          attempt--;
          continue;
        }
        return false;
      }

      if (error instanceof DOMException && error.name === 'AbortError') return false;
      if (error.status && error.status < 500 && error.status !== 422) {
        discardChunkSession(record);
        record.state = 'error';
        record.errorMessage = error.message;
        pendingProgressRecords.delete(record);
        updateActivityElement(record);
        updateGlobalProgress();
        pruneActivityRecords();
        toast(`${record.entry.relativePath}: ${error.message}`, 'error');
        return false;
      }
      if (attempt === 3) {
        discardChunkSession(record);
        record.state = 'error';
        record.errorMessage = error.message;
        pendingProgressRecords.delete(record);
        updateActivityElement(record);
        updateGlobalProgress();
        pruneActivityRecords();
        toast(`${record.entry.relativePath}: failed to transfer the file after 3 attempts. ${error.message}`, 'error', 6500);
        return false;
      }
      record.state = 'queued';
      if (!keepChunkSession) {
        record.transferred = 0;
        record.progress = 0;
      }
      pendingProgressRecords.delete(record);
      updateActivityElement(record);
      // Short backoff (1 s -> 2 s) with a cancellable timer that keeps CPU idle.
      if (!await cancellableDelay(1000 * (2 ** (attempt - 1)), record.cancelController?.signal)) return false;
    }
  }
  return false;
}

// Requests a Screen Wake Lock so the mobile screen stays on during an active upload. The API is only
// available in secure contexts (localhost/HTTPS); failures are ignored silently.
async function requestScreenWakeLock() {
  try {
    if (!('wakeLock' in navigator) || screenWakeLock || document.visibilityState !== 'visible') return;
    screenWakeLock = await navigator.wakeLock.request('screen');
    screenWakeLock.addEventListener('release', () => { screenWakeLock = null; });
  } catch {
    // Wake Lock unavailable or denied (e.g. plain HTTP on a LAN address); uploads continue without it.
    screenWakeLock = null;
  }
}

// Releases the Screen Wake Lock right after the upload finishes or is cancelled.
function releaseScreenWakeLock() {
  if (!screenWakeLock) return;
  try { void screenWakeLock.release(); } catch { /* Already released by the browser. */ }
  screenWakeLock = null;
}

// Guards against an accidental page close/refresh while an upload is running.
function preventAccidentalUnload(event) {
  event.preventDefault();
  event.returnValue = '';
}

// Shows the "Upload complete" notification modal after a fully successful, non-cancelled session.
function showUploadCompletionNotice() {
  if (cancelAllRequested || !activeBatch.length) return;
  const completedCount = activeBatch.filter(record => ['done', 'skipped'].includes(record.state)).length;
  if (completedCount !== activeBatch.length) return; // Partial failure: keep the standard error indicators.
  if (!elements.modalRoot.hidden) return; // Never stack on top of another open modal dialog.
  const uploaded = activeBatch.filter(record => record.state === 'done');
  if (!uploaded.length) return;
  const totalBytes = uploaded.reduce((sum, record) => sum + record.size, 0);
  const skippedCount = activeBatch.length - uploaded.length;
  const summary = `${fileCountText(uploaded.length)} · ${formatBytes(totalBytes)}` + (skippedCount ? ` · ${skippedCount} already existed` : '');
  void showModal({
    icon: 'success',
    title: 'Upload complete',
    description: 'All data has been uploaded successfully.',
    summary,
    dismissOnBackdrop: true,
    buttons: [{ label: 'OK', action: 'close', style: 'primary', primary: true }]
  });
}

// The Clear button is only shown when there are records to remove and no upload session is running.
function updateClearActivityButton() {
  elements.clearActivity.hidden = isUploading || activityRecords.length === 0;
}

async function startUpload() {
  if (isUploading || !queueEntries.length) return;
  isUploading = true;
  cancelAllRequested = false;
  hasCompletedUploads = false;
  sessionAbortController = new AbortController();
  transferStartedAt = 0;
  verifyQueue.length = 0;
  priorityQueue.length = 0;
  verifyPendingCount = 0;
  verifyPendingBytes = 0;
  verifyActive = null;
  verifyBusy = false;
  pendingProgressRecords.clear();
  elements.cancelUpload.disabled = false;
  elements.progressPanel.hidden = false;
  void requestScreenWakeLock(); // Keep the mobile screen awake for the whole session.
  window.addEventListener('beforeunload', preventAccidentalUnload);
  const batchId = createId();
  activeBatch = queueEntries.map(entry => createActivityRecord(entry, batchId));
  createFolderProgressGroups(activeBatch, batchId);
  activityRecords.push(...activeBatch);
  pruneActivityRecords();
  renderActivity();
  renderQueue();
  transferTotalBytes = activeBatch.reduce((sum, record) => sum + record.size, 0);
  updateGlobalProgress();

  try {
    // No pre-upload hashing: files start transferring immediately and are verified in the background.
    if (cancelAllRequested) return;
    if (!await waitForConnection(sessionAbortController.signal)) return;
    const conflictResponse = await postJson('/api/conflicts', {
      paths: activeBatch.filter(record => record.state === 'queued').map(record => record.targetPath)
    });
    if (!conflictResponse || cancelAllRequested) return;
    const conflictPaths = new Set((conflictResponse?.paths || []).map(pathKey));
    const conflicts = activeBatch.filter(record => conflictPaths.has(pathKey(record.targetPath)) && record.state === 'queued');
    let skipConflicts = false;
    if (conflicts.length) {
      const displayItems = conflicts.slice(0, 250).map(record => record.targetPath);
      if (conflicts.length > displayItems.length) displayItems.push(`…and ${conflicts.length - displayItems.length} more`);
      const result = await showModal({
        title: 'Files already exist',
        description: `Found ${conflicts.length} matches. Choose an action for the existing files.`,
        items: displayItems,
        buttons: [
          { label: 'Cancel', action: 'cancel', style: 'secondary' },
          { label: 'Skip existing', action: 'skip', style: 'secondary' },
          { label: 'Overwrite', action: 'overwrite', style: 'warning', primary: true }
        ]
      });
      if (result?.action === 'cancel') {
        for (const record of activeBatch) {
          record.state = 'queued';
          updateActivityElement(record);
        }
        return;
      }
      skipConflicts = result?.action === 'skip';
      if (result?.action === 'overwrite' || result?.action === 'overwrite-all') {
        for (const record of conflicts) record.overwrite = true;
      }
    }

    if (skipConflicts) {
      for (const record of conflicts) {
        record.state = 'skipped';
        record.progress = 1;
        record.transferred = record.size;
        removeRecordFromQueue(record);
        releaseRecordFile(record);
        pendingProgressRecords.delete(record);
        updateActivityElement(record);
      }
      updateGlobalProgress();
      pruneActivityRecords();
    }

    // Main send loop: files are sent strictly one after another, while completed uploads are
    // verified in the background. Silent integrity retries arrive through the priority queue.
    const sendQueue = activeBatch.filter(record => record.state === 'queued');
    let sendIndex = 0;
    transferTotalBytes = sendQueue.reduce((sum, record) => sum + record.size, 0);
    updateGlobalProgress();

    while (!cancelAllRequested) {
      let record = null;
      if (priorityQueue.length) {
        record = priorityQueue.shift();
      } else if (sendIndex < sendQueue.length) {
        record = sendQueue[sendIndex++];
      } else {
        // Everything has been sent: wait for background verifications and possible silent retries.
        if (verifyPendingCount === 0 && !verifyActive && !priorityQueue.length) break;
        await waitForSessionWork(sessionAbortController.signal);
        continue;
      }
      if (!record) continue;
      if (record.cancelReason === 'file' || isTerminalState(record.state)) continue;

      // Backpressure: pause the send loop when too many uploaded files wait for verification.
      if (!await waitForVerifySlot(record.size, record.cancelController?.signal)) {
        if (cancelAllRequested) break;
        continue;
      }
      if (record.cancelReason === 'file' || isTerminalState(record.state)) continue;
      if (cancelAllRequested) break;
      await uploadRecord(record);
    }

    // The session only finishes after the send loop, every background verification, and every
    // silent retry have completed (or the queue was cancelled).
    showUploadCompletionNotice();
  } catch (error) {
    if (isOnline) {
      const message = error.message || 'Failed to prepare the upload.';
      for (const record of activeBatch) {
        if (record.state === 'queued' || record.state === 'preparing') {
          record.state = 'error';
          record.errorMessage = message;
          pendingProgressRecords.delete(record);
          updateActivityElement(record);
        }
      }
      updateGlobalProgress();
      pruneActivityRecords();
      toast(message, 'error', 6500);
    } else {
      markOffline();
    }
  } finally {
    currentRecord = null;
    releaseScreenWakeLock();
    window.removeEventListener('beforeunload', preventAccidentalUnload);
    isUploading = false;
    cancelAllRequested = false;
    elements.cancelUpload.disabled = false;

    // Whatever is left in the verification pipeline is discarded (cancel path or failure).
    const leftoverVerify = verifyQueue.splice(0, verifyQueue.length);
    for (const record of leftoverVerify) {
      record.verifySlotHeld = false;
      discardChunkSession(record);
    }
    priorityQueue.length = 0;
    verifyPendingCount = 0;
    verifyPendingBytes = 0;
    verifyActive = null;
    if (activeHashJob) cancelActiveHashJob();
    pendingProgressRecords.clear();
    if (progressFrameId) {
      cancelAnimationFrame(progressFrameId);
      progressFrameId = 0;
    }

    const folderGroups = new Set(activeBatch.map(record => record.folderGroup).filter(Boolean));
    for (const record of activeBatch) {
      record.verifySlotHeld = false;
      if (['preparing', 'uploading', 'verifying', 'paused'].includes(record.state)) {
        record.state = 'queued';
        record.transferred = 0;
        record.progress = 0;
        record.cancelReason = null;
        pendingProgressRecords.delete(record);
        updateActivityElement(record);
      }
      if (['done', 'skipped', 'cancelled'].includes(record.state)) {
        releaseRecordFile(record);
      } else {
        record.errorMessage = record.state === 'error' ? record.errorMessage : null;
        record.cancelController?.abort();
      }
      discardChunkSession(record);
    }
    for (const group of folderGroups) {
      group.finalStats = calculateFolderProgress(group);
      group.records = null;
      updateFolderProgressElement(group);
      group.summaryElement = null;
      group.summaryRefs = null;
    }
    activeBatch = [];
    pausedRecord = null;
    sessionAbortController = null;
    verifyBusy = false;
    // Queue rows and counters are already updated in place; only refresh the summary strip.
    updateQueueSummary();
    updateGlobalProgress();
    pruneActivityRecords();
    updateClearActivityButton();
    if (hasCompletedUploads) {
      hasCompletedUploads = false;
      window.dispatchEvent(new CustomEvent('nas:refresh-tree'));
    }
  }
}

function isValidName(name) {
  if (!name || !name.trim() || name.length > 255 || name.startsWith('.') || name.endsWith(' ') || name.endsWith('.')) return false;
  return !/[<>:"/\\|?*\u0000-\u001f]/.test(name);
}

function applyTheme(theme, persist = false) {
  const isDark = theme === 'dark';
  if (isDark) document.documentElement.dataset.theme = 'dark';
  else delete document.documentElement.dataset.theme;

  const label = isDark ? 'Switch to light theme' : 'Switch to dark theme';
  elements.themeToggle.setAttribute('aria-pressed', String(isDark));
  elements.themeToggle.setAttribute('aria-label', label);
  elements.themeToggle.title = label;

  const themeColorMeta = document.querySelector('meta[name="theme-color"]');
  if (themeColorMeta) themeColorMeta.setAttribute('content', isDark ? '#0b1220' : '#101a2d');

  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, isDark ? 'dark' : 'light');
    } catch {
      // Ignore storage failures (private mode or disabled storage).
    }
  }
}

function initUploadUi() {
  applyTheme(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
  elements.themeToggle.addEventListener('click', () => {
    const nextTheme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(nextTheme, true);
  });
  window.addEventListener('storage', event => {
    if (event.key !== THEME_STORAGE_KEY && event.key !== null) return;
    applyTheme(event.newValue === 'dark' ? 'dark' : 'light');
  });
  elements.pickFiles.addEventListener('click', () => elements.fileInput.click());
  elements.pickFolder.addEventListener('click', () => elements.folderInput.click());
  elements.fileInput.addEventListener('change', async () => {
    await addFiles([...elements.fileInput.files]);
    elements.fileInput.value = '';
  });
  elements.folderInput.addEventListener('change', async () => {
    await addFolderFiles([...elements.folderInput.files]);
    elements.folderInput.value = '';
  });
  elements.clearQueue.addEventListener('click', async () => {
    const result = await showModal({
      title: 'Clear the queue?',
      description: `Selected files (${queueEntries.length}) will be removed from the upload queue.`,
      buttons: [
        { label: 'Keep', action: 'cancel', style: 'secondary' },
        { label: 'Clear all', action: 'confirm', style: 'danger', primary: true }
      ]
    });
    if (result?.action === 'confirm') {
      for (const entry of queueEntries) releasePreview(entry);
      queueEntries = [];
      queueByPath.clear();
      renderQueue();
    }
  });
  elements.startUpload.addEventListener('click', startUpload);
  elements.cancelUpload.addEventListener('click', cancelAllUploads);
  elements.clearActivity.addEventListener('click', () => {
    if (isUploading || !activityRecords.length) return;
    activityRecords = [];
    prunedActivityRecordCount = 0;
    renderActivity();
  });
  // Auto-resume detection and Wake Lock re-acquisition when the tab becomes visible again.
  window.addEventListener('online', () => void probeConnection());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (!isOnline) void probeConnection();
    if (isUploading) void requestScreenWakeLock();
  });
  renderQueue();
  renderActivity();
  setUploadPath('');
  void connectionMonitor();
}

window.NasApp = {
  apiRequest,
  postJson,
  formatBytes,
  fileCountText,
  makeFileIcon,
  makeFolderIcon,
  makeServerThumbnail,
  toast,
  showModal,
  isValidName,
  setUploadPath,
  getUploadPath: () => currentUploadPath,
  isUploading: () => isUploading
};

initUploadUi();
