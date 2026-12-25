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
let currentUploadPath = '';
let isOnline = true;
let isUploading = false;
let cancelAllRequested = false;
let activeBatch = [];
let currentRecord = null;
let pausedRecord = null;
let reconnectCheck = Promise.resolve();
let transferStartedAt = 0;
let transferTotalBytes = 0;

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
      document.removeEventListener('keydown', onKeyDown);
      layer.hidden = true;
      layer.replaceChildren();
      resolve(result);
    };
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

async function addQueueEntry(entry) {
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
  renderQueue();
}

async function addFiles(fileList) {
  let added = 0;
  for (const file of fileList) {
    const relativePath = file.name;
    if (relativePath.split(/[\\/]/).some(segment => segment.startsWith('.'))) continue;
    await addQueueEntry(createQueueEntry(file, relativePath));
    added++;
  }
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

    const queuedPaths = new Set(queueEntries.map(entry => pathKey(entry.relativePath)));
    for (const item of files) {
      if (queuedPaths.has(pathKey(item.relativePath))) continue;
      await addQueueEntry(createQueueEntry(item.file, item.relativePath, folderName));
      queuedPaths.add(pathKey(item.relativePath));
    }
  }

  if (skipped) toast(`Skipped hidden or unsupported items: ${skipped}.`, 'info');
  if (groups.size) toast(`Folders added: ${groups.size}.`, 'success', 2500);
  else if (!skipped) toast('The selected folder has no files to add.', 'info');
}

function removeQueueEntry(id) {
  const index = queueEntries.findIndex(entry => entry.id === id);
  if (index < 0) return;
  const [entry] = queueEntries.splice(index, 1);
  queueByPath.delete(pathKey(entry.relativePath));
  releasePreview(entry);
  renderQueue();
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

function renderQueue() {
  const container = elements.selectedQueue;
  container.replaceChildren();
  const totalBytes = queueEntries.reduce((sum, entry) => sum + entry.file.size, 0);
  elements.queueCount.textContent = fileCountText(queueEntries.length);
  elements.queueSize.textContent = formatBytes(totalBytes);
  elements.clearQueue.disabled = queueEntries.length === 0 || isUploading;
  elements.startUpload.disabled = queueEntries.length === 0 || isUploading;
  elements.pickFiles.disabled = isUploading;
  elements.pickFolder.disabled = isUploading;
  elements.pickFiles.querySelector('span:last-child').textContent = queueEntries.length ? 'Add more files' : 'Select files';
  elements.pickFolder.querySelector('span:last-child').textContent = queueEntries.length ? 'Add another folder' : 'Add folder';

  if (!queueEntries.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = '<span class="empty-glyph" aria-hidden="true">↥</span><strong>The queue is empty</strong><span>Select individual files or a whole folder</span>';
    container.append(empty);
    return;
  }

  for (const entry of queueEntries.filter(item => !item.folderName)) {
    container.append(createQueueFileRow(entry));
  }

  const groups = new Map();
  for (const entry of queueEntries.filter(item => item.folderName)) {
    if (!groups.has(entry.folderName)) groups.set(entry.folderName, []);
    groups.get(entry.folderName).push(entry);
  }
  for (const [folderName, entries] of groups) {
    const group = document.createElement('section');
    group.className = 'queue-group';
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
    toggle.addEventListener('click', () => {
      if (groupCollapsed.has(folderName)) groupCollapsed.delete(folderName);
      else groupCollapsed.add(folderName);
      renderQueue();
    });
    header.append(toggle, makeFolderIcon());
    const label = document.createElement('strong');
    label.textContent = folderName;
    label.title = folderName;
    const groupSize = entries.reduce((sum, entry) => sum + entry.file.size, 0);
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
    for (const entry of entries) filesContainer.append(createQueueFileRow(entry));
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
    sha256: null,
    state: 'queued',
    progress: 0,
    transferred: 0,
    attempts: 0,
    xhr: null,
    hashController: null,
    cancelReason: null,
    activityElement: null,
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
      group = { batchId, name, records: [], finalStats: null, summaryElement: null };
      groups.set(name, group);
    }
    group.records.push(record);
    record.folderGroup = group;
  }
  return groups;
}

function calculateFolderProgress(group) {
  if (group.finalStats) return group.finalStats;
  const records = group.records || [];
  const totalBytes = records.reduce((sum, record) => sum + record.size, 0);
  let transferred = 0;
  let completed = 0;
  let allCompleted = records.length > 0;
  for (const record of records) {
    if (record.state === 'done' || record.state === 'skipped') {
      transferred += record.size;
      completed++;
    } else if (record.state === 'uploading') {
      transferred += record.transferred;
    }
    if (record.state !== 'done' && record.state !== 'skipped') allCompleted = false;
  }
  const percent = totalBytes > 0
    ? Math.min(100, Math.round((transferred / totalBytes) * 100))
    : (allCompleted ? 100 : 0);
  return { totalBytes, transferred, completed, count: records.length, percent };
}

function updateFolderProgressElement(group) {
  const row = group.summaryElement;
  if (!row) return;
  const stats = calculateFolderProgress(group);
  row.querySelector('.activity-folder-meta').textContent = `${stats.completed}/${stats.count} files · ${formatBytes(stats.transferred)} / ${formatBytes(stats.totalBytes)}`;
  row.querySelector('.activity-folder-percent').textContent = `${stats.percent}%`;
  row.querySelector('.activity-folder-progress span').style.width = `${stats.percent}%`;
}

function createFolderActivitySummary(group) {
  const row = document.createElement('div');
  row.className = 'activity-folder-summary';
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
  updateFolderProgressElement(group);
  return row;
}

const activityLabels = {
  queued: 'In queue',
  preparing: 'Verifying integrity',
  uploading: 'Uploading',
  paused: 'Waiting for connection',
  done: 'Completed',
  skipped: 'Skipped',
  error: 'Error',
  cancelled: 'Cancelled'
};

function recordPercent(record) {
  if (record.state === 'done' || record.state === 'skipped') return 100;
  return Math.max(0, Math.min(100, Math.round(record.progress * 100)));
}

function updateActivityElement(record) {
  const row = record.activityElement;
  if (!row) return;
  const label = row.querySelector('.activity-state');
  label.textContent = record.state === 'error' && record.errorMessage
    ? `${activityLabels[record.state]}: ${record.errorMessage}`
    : activityLabels[record.state] || record.state;
  label.className = `activity-state${record.state === 'done' || record.state === 'skipped' ? ' done' : record.state === 'error' ? ' error' : ''}`;
  const percent = recordPercent(record);
  row.querySelector('.activity-progress span').style.width = `${percent}%`;
  row.querySelector('.activity-percent').textContent = `${percent}%`;
  const volume = row.querySelector('.activity-volume');
  volume.textContent = record.state === 'done'
    ? formatBytes(record.size)
    : `${formatBytes(record.transferred)} / ${formatBytes(record.size)}`;
  if (record.folderGroup) updateFolderProgressElement(record.folderGroup);
}

function createActivityRecordRow(record) {
  const row = document.createElement('article');
  row.className = 'activity-item';
  row.dataset.activityId = record.id;
  const main = document.createElement('div');
  main.className = 'activity-main';
  const showPreview = !['done', 'skipped', 'cancelled'].includes(record.state);
  main.append(makeFileIcon(record.fileName, showPreview && record.file ? getPreviewUrl(record.entry) : null));
  const copy = document.createElement('div');
  copy.className = 'activity-copy';
  const titleLine = document.createElement('div');
  titleLine.className = 'activity-title-line';
  const name = document.createElement('span');
  name.className = 'activity-name';
  name.textContent = record.entry.relativePath;
  name.title = record.entry.relativePath;
  const state = document.createElement('span');
  state.className = 'activity-state';
  titleLine.append(name, state);
  const progress = document.createElement('div');
  progress.className = 'activity-progress';
  progress.append(document.createElement('span'));
  copy.append(titleLine, progress);
  main.append(copy);

  const side = document.createElement('div');
  side.className = 'activity-side';
  const volume = document.createElement('span');
  volume.className = 'activity-volume';
  const percent = document.createElement('span');
  percent.className = 'activity-percent';
  side.append(volume, percent);
  if (['queued', 'preparing', 'uploading', 'paused'].includes(record.state)) {
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'activity-cancel';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => cancelRecord(record));
    side.append(cancel);
  }
  row.append(main, side);
  record.activityElement = row;
  updateActivityElement(record);
  return row;
}

function renderActivity() {
  const container = elements.activityList;
  container.replaceChildren();
  const visible = activityRecords.slice(-60);
  elements.activityCount.textContent = activityRecords.length ? `${activityRecords.length} ${plural(activityRecords.length, 'transfer', 'transfers')}` : 'No transfers yet';
  if (!visible.length) {
    const empty = document.createElement('div');
    empty.className = 'activity-empty';
    empty.textContent = 'Active and completed uploads will appear here.';
    container.append(empty);
    return;
  }

  const displayItems = [];
  const visibleGroups = new Map();
  for (const record of visible) {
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

function updateGlobalProgress() {
  const sentBytes = activeBatch.reduce((sum, record) => {
    if (record.state === 'done') return sum + record.size;
    if (record === currentRecord) return sum + record.transferred;
    return sum;
  }, 0);
  const percent = transferTotalBytes > 0
    ? Math.min(100, Math.round((sentBytes / transferTotalBytes) * 100))
    : (isUploading ? 0 : 100);
  elements.overallPercent.textContent = `${percent}%`;
  elements.transferVolume.textContent = `${formatBytes(sentBytes)} / ${formatBytes(transferTotalBytes)}`;
  elements.overallFill.style.width = `${percent}%`;
  elements.progressPanel.hidden = !isUploading && activeBatch.length === 0;

  if (transferStartedAt && sentBytes > 0) {
    const elapsed = Math.max(0.5, (Date.now() - transferStartedAt) / 1000);
    const speed = sentBytes / elapsed;
    elements.transferSpeed.textContent = `${formatBytes(speed)}/s`;
    elements.transferEta.textContent = formatDuration((transferTotalBytes - sentBytes) / speed);
  } else {
    elements.transferSpeed.textContent = '—';
    elements.transferEta.textContent = sentBytes >= transferTotalBytes ? '0 s' : '—';
  }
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

function removeRecordFromQueue(record) {
  removeQueueEntries([record.entry]);
}

function releaseRecordFile(record) {
  releasePreview(record.entry);
  record.file = null;
  record.entry = { relativePath: record.entry.relativePath, folderName: record.entry.folderName, previewUrl: null };
}

async function cancelOrRemoveEntry(id) {
  const record = activeBatch.find(item => item.entry.id === id && !['done', 'skipped', 'error', 'cancelled'].includes(item.state));
  if (record) {
    cancelRecord(record);
    return;
  }
  removeQueueEntry(id);
}

async function cancelOrRemoveGroup(folderName) {
  const records = activeBatch.filter(item => item.entry.folderName === folderName && !['done', 'skipped', 'error', 'cancelled'].includes(item.state));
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

function cancelRecord(record) {
  if (['done', 'skipped', 'error', 'cancelled'].includes(record.state)) return;
  record.cancelReason = 'file';
  record.state = 'cancelled';
  record.xhr?.abort();
  record.hashController?.abort();
  removeRecordFromQueue(record);
  releaseRecordFile(record);
  renderActivity();
  updateGlobalProgress();
}

function cancelAllUploads() {
  if (!isUploading) return;
  cancelAllRequested = true;
  if (currentRecord) {
    currentRecord.cancelReason = 'all';
    currentRecord.xhr?.abort();
    currentRecord.hashController?.abort();
  }
  elements.cancelUpload.disabled = true;
}

function createSha256() {
  const constants = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);
  const state = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const buffer = new Uint8Array(64);
  let bufferLength = 0;
  let totalBytes = 0n;

  function rotateRight(value, count) {
    return (value >>> count) | (value << (32 - count));
  }

  function processBlock(bytes, offset) {
    const words = new Uint32Array(64);
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 64);
    for (let index = 0; index < 16; index++) words[index] = view.getUint32(index * 4, false);
    for (let index = 16; index < 64; index++) {
      const x = words[index - 15];
      const y = words[index - 2];
      const sigma0 = rotateRight(x, 7) ^ rotateRight(x, 18) ^ (x >>> 3);
      const sigma1 = rotateRight(y, 17) ^ rotateRight(y, 19) ^ (y >>> 10);
      words[index] = (words[index - 16] + sigma0 + words[index - 7] + sigma1) >>> 0;
    }

    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];
    let f = state[5];
    let g = state[6];
    let h = state[7];
    for (let index = 0; index < 64; index++) {
      const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choose = (e & f) ^ (~e & g);
      const temp1 = (h + sum1 + choose + constants[index] + words[index]) >>> 0;
      const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (sum0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
    state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0;
    state[7] = (state[7] + h) >>> 0;
  }

  function update(data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    totalBytes += BigInt(bytes.byteLength);
    let offset = 0;
    if (bufferLength) {
      const copied = Math.min(64 - bufferLength, bytes.length);
      buffer.set(bytes.subarray(0, copied), bufferLength);
      bufferLength += copied;
      offset += copied;
      if (bufferLength === 64) {
        processBlock(buffer, 0);
        bufferLength = 0;
      }
    }
    while (offset + 64 <= bytes.length) {
      processBlock(bytes, offset);
      offset += 64;
    }
    if (offset < bytes.length) {
      buffer.set(bytes.subarray(offset), 0);
      bufferLength = bytes.length - offset;
    }
  }

  function digestHex() {
    const paddingLength = bufferLength < 56 ? 64 : 128;
    const tail = new Uint8Array(paddingLength);
    tail.set(buffer.subarray(0, bufferLength));
    tail[bufferLength] = 0x80;
    const bitLength = totalBytes * 8n;
    const view = new DataView(tail.buffer);
    view.setUint32(paddingLength - 8, Number((bitLength >> 32n) & 0xffffffffn), false);
    view.setUint32(paddingLength - 4, Number(bitLength & 0xffffffffn), false);
    for (let offset = 0; offset < paddingLength; offset += 64) processBlock(tail, offset);
    return [...state].map(value => value.toString(16).padStart(8, '0')).join('');
  }

  return { update, digestHex };
}

async function hashFile(file, signal, onProgress) {
  const hash = createSha256();
  let loaded = 0;
  const checkCancelled = () => {
    if (signal.aborted) throw new DOMException('Operation cancelled.', 'AbortError');
  };

  if (typeof file.stream === 'function') {
    const reader = file.stream().getReader();
    const cancelReader = () => { void reader.cancel(); };
    signal.addEventListener('abort', cancelReader, { once: true });
    try {
      while (true) {
        checkCancelled();
        const { done, value } = await reader.read();
        if (done) break;
        hash.update(value);
        loaded += value.byteLength;
        onProgress(loaded);
      }
    } finally {
      signal.removeEventListener('abort', cancelReader);
      reader.releaseLock();
    }
  } else {
    const chunkSize = 1024 * 1024;
    while (loaded < file.size) {
      checkCancelled();
      const chunk = await file.slice(loaded, Math.min(file.size, loaded + chunkSize)).arrayBuffer();
      hash.update(new Uint8Array(chunk));
      loaded += chunk.byteLength;
      onProgress(loaded);
    }
  }
  checkCancelled();
  return hash.digestHex();
}

function setRecordState(record, state) {
  record.state = state;
  updateActivityElement(record);
  updateGlobalProgress();
}

function uploadWithProgress(record) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    record.xhr = xhr;
    xhr.open('PUT', `/api/upload?path=${encodeURIComponent(record.targetPath)}`);
    xhr.setRequestHeader('X-File-Size', String(record.size));
    xhr.setRequestHeader('X-File-Sha256', record.sha256);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.responseType = 'json';
    xhr.upload.addEventListener('progress', event => {
      if (event.lengthComputable) {
        record.transferred = Math.min(event.loaded, record.size);
        record.progress = record.size > 0 ? record.transferred / record.size : 0;
        updateActivityElement(record);
        updateGlobalProgress();
      }
    });
    xhr.addEventListener('load', () => {
      record.xhr = null;
      const payload = xhr.response || {};
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(payload);
      } else {
        const error = new Error(payload.error || `Transfer failed (${xhr.status}).`);
        error.status = xhr.status;
        reject(error);
      }
    }, { once: true });
    xhr.addEventListener('error', () => {
      record.xhr = null;
      reject(new Error('Connection lost during the transfer.'));
    }, { once: true });
    xhr.addEventListener('abort', () => {
      record.xhr = null;
      const error = new DOMException('Transfer cancelled.', 'AbortError');
      reject(error);
    }, { once: true });
    xhr.send(record.file);
  });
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
    currentRecord.xhr?.abort();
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
  const record = pausedRecord;
  if (record?.sha256) {
    reconnectCheck = verifyInterruptedRecord(record);
  }
}

async function verifyInterruptedRecord(record) {
  try {
    const result = await postJson('/api/verify', {
      files: [{ path: record.targetPath, size: record.size, sha256: record.sha256 }]
    });
    if (result?.[0]?.matches && record.state === 'paused' && !record.cancelReason) {
      finishRecord(record);
    }
  } catch (error) {
    if (isOnline) toast(`Could not verify the file after connection was restored: ${error.message}`, 'error');
  } finally {
    if (pausedRecord === record) pausedRecord = null;
  }
}

async function waitForConnection() {
  while (!isOnline && !cancelAllRequested) await new Promise(resolve => window.setTimeout(resolve, 300));
  if (cancelAllRequested) return false;
  await reconnectCheck;
  return isOnline && !cancelAllRequested;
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
  if (record.state === 'done') return;
  record.state = 'done';
  record.transferred = record.size;
  record.progress = 1;
  record.cancelReason = null;
  record.xhr = null;
  if (pausedRecord === record) pausedRecord = null;
  removeRecordFromQueue(record);
  releaseRecordFile(record);
  renderActivity();
  updateGlobalProgress();
  window.dispatchEvent(new CustomEvent('nas:refresh-tree'));
}

function resetRecordForRetry(record) {
  record.transferred = 0;
  record.progress = 0;
  record.cancelReason = null;
  record.state = 'queued';
  updateActivityElement(record);
  updateGlobalProgress();
}

async function prepareRecord(record) {
  record.hashController = new AbortController();
  record.state = 'preparing';
  record.progress = 0;
  record.transferred = 0;
  updateActivityElement(record);
  try {
    record.sha256 = await hashFile(record.file, record.hashController.signal, loaded => {
      record.progress = record.size > 0 ? loaded / record.size : 1;
      updateActivityElement(record);
    });
    record.progress = 0;
    record.hashController = null;
    setRecordState(record, 'queued');
    return true;
  } catch (error) {
    record.hashController = null;
    if (record.cancelReason === 'file') {
      record.state = 'cancelled';
      removeRecordFromQueue(record);
      releaseRecordFile(record);
      updateActivityElement(record);
      return false;
    }
    if (record.cancelReason === 'all' || cancelAllRequested) {
      record.state = 'queued';
      record.progress = 0;
      updateActivityElement(record);
      return false;
    }
    if (error instanceof DOMException && error.name === 'AbortError') return false;
    throw error;
  }
}

async function uploadRecord(record) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (record.state === 'done') return true;
    if (record.cancelReason === 'file' || cancelAllRequested) return false;
    if (!await waitForConnection()) return false;
    if (record.state === 'done') return true;
    currentRecord = record;
    record.cancelReason = null;
    record.attempts = attempt;
    record.transferred = 0;
    record.progress = 0;
    setRecordState(record, 'uploading');
    if (!transferStartedAt) transferStartedAt = Date.now();

    try {
      await uploadWithProgress(record);
      finishRecord(record);
      currentRecord = null;
      return true;
    } catch (error) {
      currentRecord = null;
      if (record.cancelReason === 'file') {
        record.state = 'cancelled';
        removeRecordFromQueue(record);
        releaseRecordFile(record);
        updateActivityElement(record);
        return false;
      }
      if (record.cancelReason === 'all' || cancelAllRequested) {
        record.cancelReason = null;
        record.state = 'queued';
        record.transferred = 0;
        record.progress = 0;
        updateActivityElement(record);
        return false;
      }
      if (record.cancelReason === 'offline' || !isOnline) {
        record.cancelReason = null;
        record.state = 'paused';
        record.transferred = 0;
        record.progress = 0;
        updateActivityElement(record);
        updateGlobalProgress();
        if (await waitForConnection()) {
          if (record.state === 'done') return true;
          attempt--;
          continue;
        }
        return false;
      }

      if (!error.status && error.name !== 'AbortError' && !await pingServer()) {
        record.cancelReason = null;
        record.state = 'paused';
        record.transferred = 0;
        record.progress = 0;
        pausedRecord = record;
        updateActivityElement(record);
        updateGlobalProgress();
        markOffline();
        if (await waitForConnection()) {
          if (record.state === 'done') return true;
          attempt--;
          continue;
        }
        return false;
      }

      if (error instanceof DOMException && error.name === 'AbortError') return false;
      if (error.status && error.status < 500 && error.status !== 422) {
        record.state = 'error';
        record.errorMessage = error.message;
        updateActivityElement(record);
        toast(`${record.entry.relativePath}: ${error.message}`, 'error');
        return false;
      }
      if (attempt === 3) {
        record.state = 'error';
        record.errorMessage = error.message;
        updateActivityElement(record);
        toast(`${record.entry.relativePath}: failed to transfer the file after 3 attempts. ${error.message}`, 'error', 6500);
        return false;
      }
      record.state = 'queued';
      record.transferred = 0;
      record.progress = 0;
      updateActivityElement(record);
      await new Promise(resolve => window.setTimeout(resolve, attempt * 500));
    }
  }
  return false;
}

async function startUpload() {
  if (isUploading || !queueEntries.length) return;
  isUploading = true;
  cancelAllRequested = false;
  transferStartedAt = 0;
  elements.cancelUpload.disabled = false;
  elements.progressPanel.hidden = false;
  const batchId = createId();
  activeBatch = queueEntries.map(entry => createActivityRecord(entry, batchId));
  createFolderProgressGroups(activeBatch, batchId);
  activityRecords.push(...activeBatch);
  renderActivity();
  renderQueue();
  transferTotalBytes = activeBatch.reduce((sum, record) => sum + record.size, 0);
  updateGlobalProgress();

  try {
    for (const record of activeBatch) {
      if (cancelAllRequested) break;
      currentRecord = record;
      const prepared = await prepareRecord(record);
      currentRecord = null;
      if (!prepared && (record.cancelReason === 'file' || cancelAllRequested)) continue;
    }
    if (cancelAllRequested) return;

    if (!await waitForConnection()) return;
    const conflictResponse = await postJson('/api/conflicts', {
      paths: activeBatch.filter(record => record.state === 'queued').map(record => record.targetPath)
    });
    if (!conflictResponse) return;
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
        renderActivity();
        return;
      }
      skipConflicts = result?.action === 'skip';
    }

    if (skipConflicts) {
      for (const record of conflicts) {
        record.state = 'skipped';
        record.progress = 1;
        removeRecordFromQueue(record);
        updateActivityElement(record);
      }
    }

    const uploadRecords = activeBatch.filter(record => record.state === 'queued');
    transferTotalBytes = uploadRecords.reduce((sum, record) => sum + record.size, 0);
    updateGlobalProgress();
    for (const record of uploadRecords) {
      if (cancelAllRequested) break;
      if (record.cancelReason === 'file') continue;
      await uploadRecord(record);
      if (record.state === 'cancelled' || record.state === 'done') continue;
    }
  } catch (error) {
    if (isOnline) {
      const message = error.message || 'Failed to prepare the upload.';
      for (const record of activeBatch) {
        if (record.state === 'queued' || record.state === 'preparing') {
          record.state = 'error';
          record.errorMessage = message;
          updateActivityElement(record);
        }
      }
      toast(message, 'error', 6500);
    } else {
      markOffline();
    }
  } finally {
    currentRecord = null;
    isUploading = false;
    cancelAllRequested = false;
    elements.cancelUpload.disabled = false;
    const folderGroups = new Set(activeBatch.map(record => record.folderGroup).filter(Boolean));
    for (const record of activeBatch) {
      if (record.state === 'preparing' || record.state === 'uploading' || record.state === 'paused') {
        record.state = 'queued';
        record.transferred = 0;
        record.progress = 0;
        record.cancelReason = null;
        updateActivityElement(record);
      }
      if (['done', 'skipped', 'cancelled'].includes(record.state)) {
        releaseRecordFile(record);
      } else {
        record.errorMessage = record.state === 'error' ? record.errorMessage : null;
      }
    }
    for (const group of folderGroups) {
      group.finalStats = calculateFolderProgress(group);
      group.records = null;
      group.summaryElement = null;
    }
    activeBatch = [];
    pausedRecord = null;
    reconnectCheck = Promise.resolve();
    renderQueue();
    renderActivity();
    updateGlobalProgress();
    window.dispatchEvent(new CustomEvent('nas:refresh-tree'));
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
