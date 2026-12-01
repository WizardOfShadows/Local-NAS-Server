const explorerElements = {
  tree: document.querySelector('#file-tree'),
  treeLoading: document.querySelector('#tree-loading'),
  treeEmpty: document.querySelector('#tree-empty'),
  breadcrumbs: document.querySelector('#breadcrumbs'),
  explorerSize: document.querySelector('#explorer-size'),
  explorerCount: document.querySelector('#explorer-count'),
  storageSize: document.querySelector('#storage-size'),
  storageCount: document.querySelector('#storage-file-count'),
  createFolder: document.querySelector('#create-folder'),
  refreshTree: document.querySelector('#refresh-tree')
};

const expandedFolders = new Set();
const directoryCache = new Map();
let selectedPath = '';
let refreshGeneration = 0;

function listingUrl(path) {
  return `/api/listing?path=${encodeURIComponent(path || '')}`;
}

function setSelectedPath(path, render = true) {
  selectedPath = path || '';
  window.NasApp.setUploadPath(selectedPath);
  renderBreadcrumbs();
  if (render) renderTree();
}

function renderBreadcrumbs() {
  const container = explorerElements.breadcrumbs;
  container.replaceChildren();
  const root = document.createElement('button');
  root.type = 'button';
  root.className = `breadcrumb-button${selectedPath ? '' : ' current'}`;
  root.textContent = 'Files';
  root.addEventListener('click', () => setSelectedPath(''));
  container.append(root);

  const segments = selectedPath ? selectedPath.split('/') : [];
  let path = '';
  for (let index = 0; index < segments.length; index++) {
    const separator = document.createElement('span');
    separator.className = 'breadcrumb-separator';
    separator.textContent = '›';
    container.append(separator);
    path = path ? `${path}/${segments[index]}` : segments[index];
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `breadcrumb-button${index === segments.length - 1 ? ' current' : ''}`;
    button.textContent = segments[index];
    button.title = `Выбрать папку /${path}`;
    const selected = path;
    button.addEventListener('click', () => setSelectedPath(selected));
    container.append(button);
  }
}

function updateStorageSummary(stats) {
  const size = window.NasApp.formatBytes(stats.totalBytes || 0);
  const count = window.NasApp.fileCountText(stats.fileCount || 0);
  explorerElements.storageSize.textContent = size;
  explorerElements.storageCount.textContent = count;
  explorerElements.explorerSize.textContent = size;
  explorerElements.explorerCount.textContent = count;
}

function renderTree() {
  const rootListing = directoryCache.get('');
  explorerElements.tree.replaceChildren();
  if (!rootListing) {
    explorerElements.treeEmpty.hidden = true;
    return;
  }
  explorerElements.treeEmpty.hidden = rootListing.items.length > 0;
  for (const item of rootListing.items) {
    explorerElements.tree.append(renderItem(item));
  }
}

function renderItem(item) {
  const node = document.createElement('div');
  node.className = 'tree-node';
  const row = document.createElement('div');
  row.className = `tree-row${item.isDirectory && item.path === selectedPath ? ' is-selected' : ''}`;
  row.setAttribute('role', 'treeitem');
  row.dataset.path = item.path;
  const main = item.isDirectory ? document.createElement('button') : document.createElement('div');
  if (item.isDirectory) {
    main.type = 'button';
    main.className = 'tree-main';
    main.setAttribute('aria-expanded', String(expandedFolders.has(item.path)));
    main.addEventListener('click', () => {
      setSelectedPath(item.path, false);
      void toggleFolder(item.path);
    });
    const toggle = document.createElement('span');
    toggle.className = 'tree-toggle';
    toggle.textContent = expandedFolders.has(item.path) ? '▼' : '▶';
    main.append(toggle, window.NasApp.makeFolderIcon());
  } else {
    main.className = 'tree-main';
    main.append(window.NasApp.makeServerThumbnail(item.path, item.name));
  }

  const label = document.createElement('span');
  label.className = 'tree-label';
  const name = document.createElement('span');
  name.className = 'tree-name';
  name.textContent = item.name;
  name.title = item.name;
  const meta = document.createElement('span');
  meta.className = 'tree-meta';
  meta.textContent = item.isDirectory
    ? `${window.NasApp.fileCountText(item.fileCount)} · ${window.NasApp.formatBytes(item.size)}`
    : window.NasApp.formatBytes(item.size);
  label.append(name, meta);
  main.append(label);
  row.append(main);
  const actions = document.createElement('div');
  actions.className = 'tree-actions';
  if (item.isDirectory) {
    actions.append(createLinkAction('Скачать папку архивом ZIP', 'ZIP', `/api/zip?path=${encodeURIComponent(item.path)}`, 'zip-action'));
  } else {
    actions.append(createLinkAction('Скачать файл', '↓', `/api/download?path=${encodeURIComponent(item.path)}`));
  }
  actions.append(createButtonAction('Переименовать', '✎', () => void renameItem(item)));
  actions.append(createButtonAction('Удалить', '×', () => void deleteItem(item), 'danger'));
  row.append(actions);
  node.append(row);

  if (item.isDirectory && expandedFolders.has(item.path)) {
    const children = document.createElement('div');
    children.className = 'tree-children';
    children.setAttribute('role', 'group');
    const listing = directoryCache.get(item.path);
    if (!listing) {
      const loading = document.createElement('div');
      loading.className = 'tree-empty-child';
      loading.textContent = 'Загрузка…';
      children.append(loading);
    } else if (!listing.items.length) {
      const empty = document.createElement('div');
      empty.className = 'tree-empty-child';
      empty.textContent = 'Папка пуста';
      children.append(empty);
    } else {
      for (const child of listing.items) children.append(renderItem(child));
    }
    node.append(children);
  }
  return node;
}

function createLinkAction(title, text, href, extraClass = '') {
  const link = document.createElement('a');
  link.className = `tree-action${extraClass ? ` ${extraClass}` : ''}`;
  link.href = href;
  link.download = '';
  link.title = title;
  link.setAttribute('aria-label', title);
  link.textContent = text;
  link.addEventListener('click', event => event.stopPropagation());
  return link;
}

function createButtonAction(title, text, action, extraClass = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `tree-action${extraClass ? ` ${extraClass}` : ''}`;
  button.title = title;
  button.setAttribute('aria-label', title);
  button.textContent = text;
  button.addEventListener('click', event => {
    event.stopPropagation();
    action();
  });
  return button;
}

async function toggleFolder(path) {
  if (expandedFolders.has(path)) {
    expandedFolders.delete(path);
    renderTree();
    return;
  }
  expandedFolders.add(path);
  renderTree();
  if (directoryCache.has(path)) return;
  try {
    const listing = await window.NasApp.apiRequest(listingUrl(path));
    directoryCache.set(path, listing);
    renderTree();
  } catch (error) {
    expandedFolders.delete(path);
    renderTree();
    window.NasApp.toast(`Не удалось открыть папку: ${error.message}`, 'error');
  }
}

async function refreshTree() {
  const generation = ++refreshGeneration;
  explorerElements.treeLoading.hidden = false;
  try {
    const rootListing = await window.NasApp.apiRequest(listingUrl(''));
    if (generation !== refreshGeneration) return;
    directoryCache.clear();
    directoryCache.set('', rootListing);
    updateStorageSummary(rootListing.stats);

    const paths = [...expandedFolders].sort((left, right) => left.length - right.length);
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(5, paths.length) }, async () => {
      while (nextIndex < paths.length) {
        const path = paths[nextIndex++];
        try {
          const listing = await window.NasApp.apiRequest(listingUrl(path));
          if (generation === refreshGeneration) directoryCache.set(path, listing);
        } catch (error) {
          if (error.status === 404) {
            expandedFolders.delete(path);
            for (const expandedPath of [...expandedFolders]) {
              if (expandedPath.startsWith(`${path}/`)) expandedFolders.delete(expandedPath);
            }
            if (selectedPath === path || selectedPath.startsWith(`${path}/`)) {
              selectedPath = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
              window.NasApp.setUploadPath(selectedPath);
            }
          }
        }
      }
    });
    await Promise.all(workers);
    if (generation !== refreshGeneration) return;
    explorerElements.treeLoading.hidden = true;
    renderBreadcrumbs();
    renderTree();
  } catch (error) {
    if (generation !== refreshGeneration) return;
    explorerElements.treeLoading.hidden = true;
    if (!directoryCache.has('')) {
      explorerElements.tree.replaceChildren();
      explorerElements.treeEmpty.hidden = false;
    }
    window.NasApp.toast(`Не удалось обновить хранилище: ${error.message}`, 'error');
  }
}

function parentPath(path) {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

function replacePathPrefix(path, oldPath, newPath) {
  if (path === oldPath) return newPath;
  return path.startsWith(`${oldPath}/`) ? `${newPath}${path.slice(oldPath.length)}` : path;
}

async function createFolder() {
  const result = await window.NasApp.showModal({
    title: 'Создать папку',
    description: `Новая папка будет создана в «/${selectedPath}».`,
    input: { value: '', placeholder: 'Название папки', label: 'Название папки' },
    validate: name => window.NasApp.isValidName(name) ? '' : 'Введите корректное имя без недопустимых символов и точки в начале.',
    buttons: [
      { label: 'Отмена', action: 'cancel', style: 'secondary' },
      { label: 'Создать', action: 'confirm', style: 'primary', primary: true }
    ]
  });
  if (result?.action !== 'confirm') return;
  try {
    await window.NasApp.postJson('/api/folders', { parentPath: selectedPath, name: result.value });
    if (selectedPath) expandedFolders.add(selectedPath);
    await refreshTree();
    window.NasApp.toast(`Папка «${result.value}» создана.`, 'success');
  } catch (error) {
    await showActionError('Не удалось создать папку', error);
  }
}

async function renameItem(item) {
  const result = await window.NasApp.showModal({
    title: 'Переименовать',
    description: `Текущее имя: ${item.name}`,
    input: { value: item.name, placeholder: 'Новое имя', label: 'Новое имя' },
    validate: name => window.NasApp.isValidName(name) ? '' : 'Введите корректное имя без недопустимых символов и точки в начале.',
    buttons: [
      { label: 'Отмена', action: 'cancel', style: 'secondary' },
      { label: 'Сохранить', action: 'confirm', style: 'primary', primary: true }
    ]
  });
  if (result?.action !== 'confirm' || result.value === item.name) return;
  try {
    const response = await window.NasApp.postJson('/api/rename', { path: item.path, newName: result.value });
    if (item.isDirectory) {
      const nextExpanded = new Set();
      for (const path of expandedFolders) nextExpanded.add(replacePathPrefix(path, item.path, response.path));
      expandedFolders.clear();
      for (const path of nextExpanded) expandedFolders.add(path);
      selectedPath = replacePathPrefix(selectedPath, item.path, response.path);
      window.NasApp.setUploadPath(selectedPath);
    }
    await refreshTree();
    window.NasApp.toast('Имя объекта изменено.', 'success');
  } catch (error) {
    await showActionError('Не удалось переименовать', error);
  }
}

async function deleteItem(item) {
  const description = item.isDirectory
    ? `Папка «/${item.path}» и всё её содержимое будут удалены без возможности восстановления.`
    : `Файл «/${item.path}» будет удалён без возможности восстановления.`;
  const result = await window.NasApp.showModal({
    title: item.isDirectory ? 'Удалить папку?' : 'Удалить файл?',
    description,
    buttons: [
      { label: 'Отмена', action: 'cancel', style: 'secondary' },
      { label: 'Удалить', action: 'confirm', style: 'danger', primary: true }
    ]
  });
  if (result?.action !== 'confirm') return;
  try {
    await window.NasApp.apiRequest(`/api/item?path=${encodeURIComponent(item.path)}`, { method: 'DELETE' });
    if (item.isDirectory) {
      for (const path of [...expandedFolders]) {
        if (path === item.path || path.startsWith(`${item.path}/`)) expandedFolders.delete(path);
      }
      if (selectedPath === item.path || selectedPath.startsWith(`${item.path}/`)) {
        selectedPath = parentPath(item.path);
        window.NasApp.setUploadPath(selectedPath);
      }
    }
    await refreshTree();
    window.NasApp.toast('Объект удалён.', 'success');
  } catch (error) {
    await showActionError('Не удалось удалить объект', error);
  }
}

async function showActionError(title, error) {
  await window.NasApp.showModal({
    title,
    description: error?.message || 'Произошла ошибка при выполнении операции.',
    buttons: [{ label: 'Закрыть', action: 'close', style: 'primary', primary: true }]
  });
}

function initExplorer() {
  explorerElements.createFolder.addEventListener('click', createFolder);
  explorerElements.refreshTree.addEventListener('click', () => void refreshTree());
  window.addEventListener('nas:refresh-tree', () => void refreshTree());
  setSelectedPath('');
  void refreshTree();
  window.setInterval(async () => {
    if (document.hidden) return;
    try {
      updateStorageSummary(await window.NasApp.apiRequest('/api/stats'));
    } catch {
    }
  }, 30000);
}

initExplorer();
