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

const MAX_DIRECTORY_CACHE_ENTRIES = 100;
const TREE_PAGE_SIZE = 100;
const expandedFolders = new Set();
const directoryCache = new Map();
const renderedTreeNodes = new Map();
let selectedPath = '';
let refreshGeneration = 0;

function listingUrl(path) {
  return `/api/listing?path=${encodeURIComponent(path || '')}`;
}

function trimDirectoryCache() {
  if (directoryCache.size <= MAX_DIRECTORY_CACHE_ENTRIES) return;
  let excess = directoryCache.size - MAX_DIRECTORY_CACHE_ENTRIES;
  for (const key of [...directoryCache.keys()]) {
    if (excess <= 0) break;
    if (key === '' || expandedFolders.has(key)) continue;
    directoryCache.delete(key);
    excess--;
  }
}

function storeDirectoryListing(path, listing) {
  if (directoryCache.has(path)) directoryCache.delete(path);
  directoryCache.set(path, listing);
  trimDirectoryCache();
}

function getCachedListing(path) {
  if (!directoryCache.has(path)) return undefined;
  const listing = directoryCache.get(path);
  if (path !== '') {
    directoryCache.delete(path);
    directoryCache.set(path, listing);
  }
  return listing;
}

function setSelectedPath(path, render = true) {
  selectedPath = path || '';
  window.NasApp.setUploadPath(selectedPath);
  renderBreadcrumbs();
  if (render) renderTree();
  else applyTreeSelection();
}

function applyTreeSelection() {
  for (const row of explorerElements.tree.querySelectorAll('.tree-row.is-selected')) {
    row.classList.remove('is-selected');
  }
  if (!selectedPath) return;
  const node = renderedTreeNodes.get(selectedPath);
  const row = node?.querySelector(':scope > .tree-row');
  row?.classList.add('is-selected');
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
    button.title = `Select folder /${path}`;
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

function appendTreeChildPage(container, listing) {
  for (const child of [...container.children]) {
    if (child.classList.contains('tree-show-more')) child.remove();
  }
  const start = Number(container.dataset.renderedCount || '0');
  const end = Math.min(listing.items.length, start + TREE_PAGE_SIZE);
  for (let index = start; index < end; index++) {
    container.append(renderItem(listing.items[index]));
  }
  container.dataset.renderedCount = String(end);
  const remaining = listing.items.length - end;
  if (remaining > 0) {
    const showMore = document.createElement('button');
    showMore.type = 'button';
    showMore.className = 'show-more-button tree-show-more';
    showMore.textContent = `Show more (${remaining} left)`;
    showMore.addEventListener('click', event => {
      event.stopPropagation();
      appendTreeChildPage(container, listing);
    });
    container.append(showMore);
  }
}

function createTreeChildren(path) {
  const children = document.createElement('div');
  children.className = 'tree-children';
  children.setAttribute('role', 'group');
  const listing = getCachedListing(path);
  if (!listing) {
    const loading = document.createElement('div');
    loading.className = 'tree-empty-child';
    loading.textContent = 'Loading…';
    children.append(loading);
  } else if (!listing.items.length) {
    const empty = document.createElement('div');
    empty.className = 'tree-empty-child';
    empty.textContent = 'Folder is empty';
    children.append(empty);
  } else {
    children.dataset.renderedCount = '0';
    appendTreeChildPage(children, listing);
  }
  return children;
}

function renderTree() {
  const rootListing = getCachedListing('');
  renderedTreeNodes.clear();
  explorerElements.tree.replaceChildren();
  if (!rootListing) {
    explorerElements.treeEmpty.hidden = true;
    return;
  }
  explorerElements.treeEmpty.hidden = rootListing.items.length > 0;
  explorerElements.tree.dataset.renderedCount = '0';
  appendTreeChildPage(explorerElements.tree, rootListing);
}

function renderItem(item) {
  const node = document.createElement('div');
  node.className = 'tree-node';
  if (item.isDirectory) node.dataset.path = item.path;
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
    actions.append(createLinkAction('Download folder as a ZIP archive', 'ZIP', `/api/zip?path=${encodeURIComponent(item.path)}`, 'zip-action'));
  } else {
    actions.append(createLinkAction('Download file', '↓', `/api/download?path=${encodeURIComponent(item.path)}`));
  }
  actions.append(createButtonAction('Rename', '✎', () => void renameItem(item)));
  actions.append(createButtonAction('Delete', '×', () => void deleteItem(item), 'danger'));
  row.append(actions);
  node.append(row);

  if (item.isDirectory) {
    renderedTreeNodes.set(item.path, node);
    if (expandedFolders.has(item.path)) node.append(createTreeChildren(item.path));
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

function updateTreeNodeExpansion(path, expanded) {
  const node = renderedTreeNodes.get(path);
  if (!node) return;
  const main = node.querySelector(':scope > .tree-row > .tree-main');
  if (!main) return;
  main.setAttribute('aria-expanded', String(expanded));
  const toggle = main.querySelector('.tree-toggle');
  if (toggle) toggle.textContent = expanded ? '▼' : '▶';
}

function unregisterTreeNodes(container) {
  for (const node of container.querySelectorAll('.tree-node')) {
    if (node.dataset.path) renderedTreeNodes.delete(node.dataset.path);
  }
}

async function toggleFolder(path) {
  if (expandedFolders.has(path)) {
    expandedFolders.delete(path);
    const node = renderedTreeNodes.get(path);
    const children = node?.querySelector(':scope > .tree-children');
    if (children) {
      unregisterTreeNodes(children);
      children.remove();
    }
    updateTreeNodeExpansion(path, false);
    return;
  }

  expandedFolders.add(path);
  const node = renderedTreeNodes.get(path);
  if (node) {
    updateTreeNodeExpansion(path, true);
    if (!node.querySelector(':scope > .tree-children')) {
      node.append(createTreeChildren(path));
    }
  }
  if (getCachedListing(path)) return;
  try {
    const listing = await window.NasApp.apiRequest(listingUrl(path));
    storeDirectoryListing(path, listing);
    if (!expandedFolders.has(path)) return;
    const currentNode = renderedTreeNodes.get(path);
    if (!currentNode || !currentNode.isConnected) return;
    const existing = currentNode.querySelector(':scope > .tree-children');
    if (existing) {
      unregisterTreeNodes(existing);
      existing.remove();
    }
    currentNode.append(createTreeChildren(path));
  } catch (error) {
    expandedFolders.delete(path);
    updateTreeNodeExpansion(path, false);
    const currentNode = renderedTreeNodes.get(path);
    currentNode?.querySelector(':scope > .tree-children')?.remove();
    window.NasApp.toast(`Failed to open the folder: ${error.message}`, 'error');
  }
}

async function refreshTree() {
  const generation = ++refreshGeneration;
  explorerElements.treeLoading.hidden = false;
  try {
    const rootListing = await window.NasApp.apiRequest(listingUrl(''));
    if (generation !== refreshGeneration) return;
    directoryCache.clear();
    storeDirectoryListing('', rootListing);
    updateStorageSummary(rootListing.stats);

    const paths = [...expandedFolders].sort((left, right) => left.length - right.length);
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(5, paths.length) }, async () => {
      while (nextIndex < paths.length) {
        const path = paths[nextIndex++];
        try {
          const listing = await window.NasApp.apiRequest(listingUrl(path));
          if (generation === refreshGeneration) storeDirectoryListing(path, listing);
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
      renderedTreeNodes.clear();
      explorerElements.tree.replaceChildren();
      explorerElements.treeEmpty.hidden = false;
    }
    window.NasApp.toast(`Failed to refresh storage: ${error.message}`, 'error');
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
    title: 'New folder',
    description: `The new folder will be created in "/${selectedPath}".`,
    input: { value: '', placeholder: 'Folder name', label: 'Folder name' },
    validate: name => window.NasApp.isValidName(name) ? '' : 'Enter a valid name without invalid characters and with no leading dot.',
    buttons: [
      { label: 'Cancel', action: 'cancel', style: 'secondary' },
      { label: 'Create', action: 'confirm', style: 'primary', primary: true }
    ]
  });
  if (result?.action !== 'confirm') return;
  try {
    await window.NasApp.postJson('/api/folders', { parentPath: selectedPath, name: result.value });
    if (selectedPath) expandedFolders.add(selectedPath);
    await refreshTree();
    window.NasApp.toast(`Folder "${result.value}" created.`, 'success');
  } catch (error) {
    await showActionError('Failed to create the folder', error);
  }
}

async function renameItem(item) {
  const result = await window.NasApp.showModal({
    title: 'Rename',
    description: `Current name: ${item.name}`,
    input: { value: item.name, placeholder: 'New name', label: 'New name' },
    validate: name => window.NasApp.isValidName(name) ? '' : 'Enter a valid name without invalid characters and with no leading dot.',
    buttons: [
      { label: 'Cancel', action: 'cancel', style: 'secondary' },
      { label: 'Save', action: 'confirm', style: 'primary', primary: true }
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
    window.NasApp.toast('Item renamed.', 'success');
  } catch (error) {
    await showActionError('Failed to rename', error);
  }
}

async function deleteItem(item) {
  const description = item.isDirectory
    ? `The folder "/${item.path}" and all its contents will be deleted permanently.`
    : `The file "/${item.path}" will be deleted permanently.`;
  const result = await window.NasApp.showModal({
    title: item.isDirectory ? 'Delete folder?' : 'Delete file?',
    description,
    buttons: [
      { label: 'Cancel', action: 'cancel', style: 'secondary' },
      { label: 'Delete', action: 'confirm', style: 'danger', primary: true }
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
    window.NasApp.toast('Item deleted.', 'success');
  } catch (error) {
    await showActionError('Failed to delete the item', error);
  }
}

async function showActionError(title, error) {
  await window.NasApp.showModal({
    title,
    description: error?.message || 'An error occurred while performing the operation.',
    buttons: [{ label: 'Close', action: 'close', style: 'primary', primary: true }]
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
