'use strict';

/* ------------------------------------------------------------------ */
/* state + refs                                                        */
/* ------------------------------------------------------------------ */
const $ = (s) => document.querySelector(s);
const audio = $('#audio');
const tracks = new Map();          // token -> payload
const favoriteRecords = new Map(); // favorite id -> persisted record
let favoriteByTrackKey = new Map();
let queue = [];                    // default playback order (ready favorites)
let nextQueue = [];                // independent "play next" queue
let currentToken = null;
let searchES = null;
let sources = [];
const searchCache = new Map();
let searchGeneration = 0;
let activeSearchKey = null;
let playMode = localStorage.getItem('musicdl_play_mode') || 'sequence';
let lastRandomToken = null;
let selectionMode = null; // favorites | results
const selectedFavoriteIds = new Set();
const selectedResultTokens = new Set();

/* ------------------------------------------------------------------ */
/* sources / chips                                                     */
/* ------------------------------------------------------------------ */
async function loadSources() {
  sources = await fetch('/api/sources').then(r => r.json());
  const wrap = $('#chips');
  wrap.innerHTML = '';
  sources.forEach(src => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip on';
    chip.dataset.id = src.id;
    chip.innerHTML = `<span class="dot"></span>${src.label}`;
    chip.onclick = () => {
      chip.classList.toggle('on');
      if (!document.querySelectorAll('.chip.on').length) chip.classList.add('on');
    };
    wrap.appendChild(chip);
  });
}
function activeSources() {
  return [...document.querySelectorAll('.chip.on')].map(c => c.dataset.id);
}

/* ------------------------------------------------------------------ */
/* playback mode                                                       */
/* ------------------------------------------------------------------ */
function initPlayMode() {
  if (!['random', 'sequence', 'repeat-one'].includes(playMode)) playMode = 'sequence';
  const btn = $('#playModeBtn');
  const modes = {
    random: { label: '随机播放', icon: ICON_SHUFFLE },
    sequence: { label: '顺序播放', icon: ICON_REPEAT },
    'repeat-one': { label: '单曲循环', icon: ICON_REPEAT_ONE },
  };
  const current = modes[playMode];
  btn.dataset.mode = playMode;
  btn.innerHTML = current.icon;
  btn.title = `播放模式：${current.label}（点击切换）`;
  btn.setAttribute('aria-label', `当前${current.label}，点击切换`);
  btn.onclick = cyclePlayMode;
}

function cyclePlayMode() {
  const modes = ['random', 'sequence', 'repeat-one'];
  const index = modes.indexOf(playMode);
  setPlayMode(modes[(index + 1) % modes.length]);
}

function setPlayMode(mode) {
  playMode = mode;
  localStorage.setItem('musicdl_play_mode', mode);
  initPlayMode();
  const labels = { random: '随机播放', sequence: '顺序播放', 'repeat-one': '单曲循环' };
  toast('已切换为' + labels[mode]);
}

/* ------------------------------------------------------------------ */
/* favorites                                                           */
/* ------------------------------------------------------------------ */
function trackKey(t) {
  return t.track_key || `${t.source || ''}|${t.identifier || ''}`;
}

function rebuildFavoriteIndex() {
  favoriteByTrackKey = new Map(
    [...favoriteRecords.values()]
      .filter(item => item.track_key)
      .map(item => [item.track_key, item])
  );
  $('#favCount').textContent = favoriteRecords.size;
}

async function loadFavorites() {
  try {
    const items = await fetch('/api/favorites').then(r => r.json());
    favoriteRecords.clear();
    items.forEach(item => favoriteRecords.set(item.id, item));
    rebuildFavoriteIndex();
    syncDefaultQueueFromFavorites();
    renderFavorites();
    syncAllFavoriteButtons();
  } catch {
    toast('收藏列表加载失败');
  }
}

function syncDefaultQueueFromFavorites() {
  const ready = [...favoriteRecords.values()].filter(item => item.status === 'ready');
  ready.forEach(item => {
    const t = favoriteAsTrack(item);
    tracks.set(t.token, t);
  });
  queue = ready.map(item => item.token);
  renderQueue();
}

function favoriteStatusLine(item) {
  if (item.status === 'ready') return `${(item.ext || '').toUpperCase()} · 已保存到本机`;
  if (item.status === 'saving') {
    const total = item.total_bytes || 0;
    const pct = total ? Math.min(99, Math.round((item.downloaded_bytes || 0) / total * 100)) : 0;
    return total ? `正在保存 ${pct}%` : '正在保存到收藏…';
  }
  return `保存失败${item.message ? ' · ' + item.message.slice(0, 34) : ''}`;
}

function renderFavorites() {
  const list = $('#favoritesList');
  const items = [...favoriteRecords.values()];
  if (!items.length) {
    list.innerHTML = '<li class="fav-empty">还没有收藏歌曲<br><span>在搜索结果中点击爱心即可收藏</span></li>';
    updateSelectionUI();
    return;
  }
  list.innerHTML = '';
  items.forEach(item => {
    const li = document.createElement('li');
    const selected = selectedFavoriteIds.has(item.id);
    li.className = 'fav-item'
      + (currentToken === item.token ? ' playing' : '')
      + (selected ? ' selected' : '')
      + (selectionMode === 'favorites' ? ' selectable' : '');
    li.dataset.favoriteId = item.id;
    const cover = item.cover_available
      ? `<img src="/api/favorites/${item.id}/cover" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='grid'"><span style="display:none">♪</span>`
      : '<span>♪</span>';
    const canPlay = item.status === 'ready';
    li.innerHTML = `
      <span class="fav-select-mark">${selected ? '✓' : ''}</span>
      <div class="fav-cover">${cover}</div>
      <div class="fav-main">
        <div class="fav-name">${esc(item.song_name)}</div>
        <div class="fav-artist">${esc(item.singers)} · ${esc(item.source_label || item.source)}</div>
        <div class="fav-status ${esc(item.status)}">${esc(favoriteStatusLine(item))}</div>
      </div>
      <div class="fav-actions">
        <button class="fav-play" title="播放" ${canPlay ? '' : 'disabled'}>${ICON_PLAY}</button>
        <button class="fav-next" title="下一首播放" ${canPlay ? '' : 'disabled'}>${ICON_NEXT}</button>
        <a class="fav-save ${canPlay ? '' : 'disabled'}" title="保存文件" href="/api/favorites/${item.id}/file" download>${ICON_DL}</a>
        <button class="fav-remove" title="取消收藏">${ICON_TRASH}</button>
      </div>`;
    li.querySelector('.fav-play').onclick = () => playFavorite(item);
    li.querySelector('.fav-next').onclick = () => {
      const favoriteTrack = favoriteAsTrack(item);
      tracks.set(favoriteTrack.token, favoriteTrack);
      queueNext(favoriteTrack);
    };
    li.querySelector('.fav-remove').onclick = () => removeFavorite(item.id);
    li.onclick = (event) => {
      if (selectionMode !== 'favorites' || event.target.closest('button,a')) return;
      toggleFavoriteSelection(item.id);
    };
    if (canPlay) li.ondblclick = () => {
      if (selectionMode !== 'favorites') playFavorite(item);
    };
    list.appendChild(li);
  });
  updateSelectionUI();
}

function enterSelection(mode) {
  selectionMode = mode;
  if (mode === 'favorites') selectedResultTokens.clear();
  else selectedFavoriteIds.clear();
  updateSelectionUI();
  renderFavorites();
  syncResultSelectionState();
}

function exitSelection(mode = selectionMode) {
  if (mode === 'favorites') selectedFavoriteIds.clear();
  if (mode === 'results') selectedResultTokens.clear();
  selectionMode = null;
  updateSelectionUI();
  renderFavorites();
  syncResultSelectionState();
}

function toggleFavoriteSelection(id) {
  if (selectionMode !== 'favorites') return;
  if (selectedFavoriteIds.has(id)) selectedFavoriteIds.delete(id);
  else selectedFavoriteIds.add(id);
  const item = document.querySelector(`.fav-item[data-favorite-id="${id}"]`);
  if (item) {
    const selected = selectedFavoriteIds.has(id);
    item.classList.toggle('selected', selected);
    const mark = item.querySelector('.fav-select-mark');
    if (mark) mark.textContent = selected ? '✓' : '';
  }
  updateSelectionUI();
}

function toggleResultSelection(token) {
  if (selectionMode !== 'results') return;
  if (selectedResultTokens.has(token)) selectedResultTokens.delete(token);
  else selectedResultTokens.add(token);
  syncResultSelectionState();
  updateSelectionUI();
}

function syncResultSelectionState() {
  document.querySelectorAll('#results .row').forEach(row => {
    const selected = selectedResultTokens.has(row.dataset.token);
    row.classList.toggle('selected', selected);
    const button = row.querySelector('.a-select');
    if (button) {
      button.classList.toggle('active', selected);
      button.innerHTML = selected ? ICON_CHECK : ICON_SELECT;
      button.setAttribute('aria-pressed', selected ? 'true' : 'false');
    }
  });
}

function updateSelectionUI() {
  const favoritesActive = selectionMode === 'favorites';
  const resultsActive = selectionMode === 'results';
  const favoriteItems = [...favoriteRecords.keys()];
  const resultItems = [...document.querySelectorAll('#results .row')].map(row => row.dataset.token);
  const selectedFavorites = favoriteItems.filter(id => selectedFavoriteIds.has(id)).length;
  const selectedResults = resultItems.filter(token => selectedResultTokens.has(token)).length;

  $('#favoritesDrawer').classList.toggle('selecting', favoritesActive);
  $('#favoritesList').classList.toggle('selecting', favoritesActive);
  $('#favBulkBar').hidden = !favoritesActive;
  $('#favBulkToggle').classList.toggle('on', favoritesActive);
  $('#favBulkToggle').textContent = favoritesActive ? '退出' : '批量';
  $('#favBulkToggle').hidden = favoriteItems.length === 0 && !favoritesActive;
  $('#favSelectedCount').textContent = `已选 ${selectedFavorites} 首`;
  $('#favSelectAll').checked = favoriteItems.length > 0 && selectedFavorites === favoriteItems.length;
  $('#favSelectAll').indeterminate = selectedFavorites > 0 && selectedFavorites < favoriteItems.length;

  $('#results').classList.toggle('selecting', resultsActive);
  $('#resultBulkBar').hidden = !resultsActive;
  $('#resultBulkToggle').classList.toggle('on', resultsActive);
  $('#resultBulkToggle').textContent = resultsActive ? '退出' : '批量';
  $('#resultBulkToggle').hidden = resultItems.length === 0 && !resultsActive;
  $('#resultSelectedCount').textContent = `已选 ${selectedResults} 首`;
  $('#resultSelectAll').checked = resultItems.length > 0 && selectedResults === resultItems.length;
  $('#resultSelectAll').indeterminate = selectedResults > 0 && selectedResults < resultItems.length;
}

function syncFavoriteButton(btn, t) {
  if (!btn) return;
  const favorite = favoriteByTrackKey.get(trackKey(t));
  btn.dataset.favoriteId = favorite?.id || '';
  btn.classList.toggle('active', Boolean(favorite));
  btn.classList.toggle('busy', favorite?.status === 'saving');
  btn.innerHTML = favorite ? ICON_HEART_FILLED : ICON_HEART;
  btn.title = !favorite
    ? '收藏到本机'
    : favorite.status === 'saving' ? '正在保存到收藏…' : '已收藏，点击取消';
  btn.setAttribute('aria-label', btn.title);
}

function syncAllFavoriteButtons() {
  document.querySelectorAll('.row').forEach(row => {
    const t = tracks.get(row.dataset.token);
    if (t) syncFavoriteButton(row.querySelector('.a-fav'), t);
  });
  const playerButton = $('#playerFavoriteBtn');
  const currentTrack = currentToken ? tracks.get(currentToken) : null;
  if (currentTrack) {
    syncFavoriteButton(playerButton, currentTrack);
  } else {
    playerButton.classList.remove('active', 'busy');
    playerButton.dataset.favoriteId = '';
    playerButton.innerHTML = ICON_HEART;
    playerButton.title = '收藏当前歌曲';
  }
}

async function toggleFavorite(t, btn) {
  const favorite = favoriteByTrackKey.get(trackKey(t));
  if (favorite) {
    await removeFavorite(favorite.id);
    return;
  }
  if (btn) btn.classList.add('busy');
  try {
    const res = await fetch('/api/favorites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: t.token }),
    }).then(r => r.json());
    if (res.error) {
      toast(res.error);
      if (btn) btn.classList.remove('busy');
      return;
    }
    favoriteRecords.set(res.favorite.id, res.favorite);
    rebuildFavoriteIndex();
    syncAllFavoriteButtons();
    renderFavorites();
    toast(res.favorite.status === 'ready' ? '已收藏' : '已加入收藏，正在保存到本机…');
    if (res.favorite.status === 'saving') pollFavorite(res.favorite.id);
  } catch {
    toast('收藏失败，请重试');
    if (btn) btn.classList.remove('busy');
  }
}

async function pollFavorite(id) {
  const deadline = Date.now() + 5 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 900));
    try {
      const res = await fetch(`/api/favorites/${id}/status`);
      if (!res.ok) break;
      const item = await res.json();
      favoriteRecords.set(item.id, item);
      rebuildFavoriteIndex();
      syncAllFavoriteButtons();
      renderFavorites();
      if (item.status === 'ready') {
        toast(`已收藏：${item.song_name}`);
        return;
      }
      if (item.status === 'error') {
        toast(`收藏保存失败：${item.message || '未知错误'}`);
        return;
      }
    } catch {
      break;
    }
  }
}

let confirmResolver = null;
let confirmPreviousFocus = null;

function showConfirm({
  title = '确认操作',
  message,
  confirmLabel = '确认',
  cancelLabel = '取消',
}) {
  if (confirmResolver) {
    const pending = confirmResolver;
    confirmResolver = null;
    pending(false);
  }
  $('#confirmTitle').textContent = title;
  $('#confirmMessage').textContent = message || '';
  $('#confirmAccept').textContent = confirmLabel;
  $('#confirmCancel').textContent = cancelLabel;
  $('#confirmDialog').hidden = false;
  confirmPreviousFocus = document.activeElement;
  requestAnimationFrame(() => $('#confirmCancel').focus());
  return new Promise(resolve => {
    confirmResolver = resolve;
  });
}

function settleConfirm(value) {
  if (!confirmResolver) return;
  const resolve = confirmResolver;
  confirmResolver = null;
  $('#confirmDialog').hidden = true;
  if (confirmPreviousFocus?.focus) confirmPreviousFocus.focus();
  confirmPreviousFocus = null;
  resolve(value);
}

$('#confirmCancel').onclick = () => settleConfirm(false);
$('#confirmAccept').onclick = () => settleConfirm(true);
$('#confirmDialog').onclick = (event) => {
  if (event.target === $('#confirmDialog')) settleConfirm(false);
};
$('#confirmCard').onclick = (event) => event.stopPropagation();

async function removeFavorite(id) {
  const item = favoriteRecords.get(id);
  if (!item) return false;
  const confirmed = await showConfirm({
    title: '取消收藏',
    message: `确定取消收藏“${item.song_name}”吗？本地收藏文件也会删除。`,
    confirmLabel: '取消收藏',
  });
  if (!confirmed) return false;
  return deleteFavorite(item, true);
}

async function deleteFavorite(item, notify = true) {
  try {
    const res = await fetch(`/api/favorites/${item.id}`, { method: 'DELETE' }).then(r => r.json());
    if (!res.removed) {
      if (notify) toast('取消收藏失败');
      return false;
    }
    favoriteRecords.delete(item.id);
    rebuildFavoriteIndex();
    syncDefaultQueueFromFavorites();
    syncAllFavoriteButtons();
    renderFavorites();
    nextQueue = nextQueue.filter(token => token !== item.token);
    renderQueue();
    if (currentToken === item.token) {
      audio.pause();
      currentToken = null;
      $('#player').dataset.empty = 'true';
      $('#npTitle').textContent = '未在播放';
      $('#npArtist').textContent = '选择一首歌开始';
    }
    if (notify) toast('已取消收藏');
    return true;
  } catch {
    if (notify) toast('取消收藏失败');
    return false;
  }
}

function selectedFavoriteItemsInOrder() {
  return [...favoriteRecords.values()].filter(item => selectedFavoriteIds.has(item.id));
}

function selectedResultTokensInOrder() {
  return [...document.querySelectorAll('#results .row')]
    .map(row => row.dataset.token)
    .filter(token => selectedResultTokens.has(token));
}

function batchQueueFavoriteSelection() {
  const items = selectedFavoriteItemsInOrder().filter(item => item.status === 'ready');
  if (!items.length) {
    toast('请选择已经保存完成的收藏歌曲');
    return;
  }
  items.forEach(item => {
    const t = favoriteAsTrack(item);
    tracks.set(t.token, t);
  });
  const added = addTokensToNextQueue(items.map(item => item.token));
  renderQueue();
  exitSelection('favorites');
  toast(`已加入下一首列表 ${added} 首`);
}

async function batchRemoveFavoriteSelection() {
  const items = selectedFavoriteItemsInOrder();
  if (!items.length) {
    toast('请先选择歌曲');
    return;
  }
  const confirmed = await showConfirm({
    title: '批量取消收藏',
    message: `将取消 ${items.length} 首歌曲的收藏，并删除对应的本地收藏文件。`,
    confirmLabel: `删除 ${items.length} 首`,
  });
  if (!confirmed) return;
  let removed = 0;
  for (const item of items) {
    if (await deleteFavorite(item, false)) removed++;
  }
  exitSelection('favorites');
  toast(removed === items.length ? `已取消收藏 ${removed} 首` : `已取消 ${removed} 首，部分操作失败`);
}

function batchQueueResultSelection() {
  const tokens = selectedResultTokensInOrder();
  if (!tokens.length) {
    toast('请先选择歌曲');
    return;
  }
  const added = addTokensToNextQueue(tokens);
  renderQueue();
  exitSelection('results');
  toast(`已加入下一首列表 ${added} 首`);
}

async function batchFavoriteResultSelection() {
  const tokens = selectedResultTokensInOrder();
  if (!tokens.length) {
    toast('请先选择歌曲');
    return;
  }
  let added = 0;
  let skipped = 0;
  let failed = 0;
  for (const token of tokens) {
    const track = tracks.get(token);
    if (!track) continue;
    if (favoriteByTrackKey.get(trackKey(track))) {
      skipped++;
      continue;
    }
    try {
      const res = await fetch('/api/favorites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      }).then(r => r.json());
      if (res.error) {
        failed++;
        continue;
      }
      favoriteRecords.set(res.favorite.id, res.favorite);
      added++;
      if (res.favorite.status === 'saving') pollFavorite(res.favorite.id);
    } catch {
      failed++;
    }
  }
  rebuildFavoriteIndex();
  syncAllFavoriteButtons();
  renderFavorites();
  exitSelection('results');
  const suffix = [
    skipped ? `跳过 ${skipped} 首已收藏` : '',
    failed ? `${failed} 首失败` : '',
  ].filter(Boolean).join('，');
  toast(`已收藏 ${added} 首${suffix ? `，${suffix}` : ''}`);
}

async function batchDownloadResultSelection() {
  const tokens = selectedResultTokensInOrder();
  if (!tokens.length) {
    toast('请先选择歌曲');
    return;
  }
  exitSelection('results');
  toast(`开始下载 ${tokens.length} 首`);
  for (const token of tokens) await startDownload(token);
}

function favoriteAsTrack(item) {
  return { ...item, favorite_id: item.id, track_key: item.track_key };
}

function playFavorite(item) {
  if (item.status !== 'ready') {
    toast('收藏文件尚未保存完成');
    return;
  }
  const t = favoriteAsTrack(item);
  tracks.set(item.token, t);
  queue = [...favoriteRecords.values()]
    .filter(row => row.status === 'ready')
    .map(row => row.token);
  play(item.token);
  renderFavorites();
  renderQueue();
}

/* ------------------------------------------------------------------ */
/* play queue                                                          */
/* ------------------------------------------------------------------ */
function renderQueue() {
  queue = queue.filter(token => tracks.has(token));
  nextQueue = nextQueue.filter(token => tracks.has(token));
  const list = $('#queueList');
  const nextVisible = nextQueue;
  const defaultVisible = queue.filter(token => !nextQueue.includes(token));
  $('#queueCount').textContent = nextVisible.length + defaultVisible.length;
  if (!nextVisible.length && !defaultVisible.length) {
    list.innerHTML = '<li class="queue-empty">收藏夹会作为默认播放顺序<br><span>点击“下一首”可建立独立播放列表</span></li>';
    return;
  }
  list.innerHTML = '';
  if (nextVisible.length) {
    list.appendChild(queueSection('下一首播放', '独立列表 · 不会改写收藏夹顺序', 'next'));
    nextVisible.forEach((token, index) => list.appendChild(renderQueueItem(token, index, 'next')));
  }
  if (defaultVisible.length) {
    list.appendChild(queueSection('收藏夹', '默认顺序', 'favorites'));
    defaultVisible.forEach((token, index) => list.appendChild(renderQueueItem(token, index, 'favorites')));
  }
}

function queueSection(title, hint, kind) {
  const li = document.createElement('li');
  li.className = `queue-section ${kind}`;
  li.innerHTML = `<strong>${title}</strong><span>${hint}</span>`;
  return li;
}

function renderQueueItem(token, index, context) {
  const t = tracks.get(token);
  if (!t) return document.createDocumentFragment();
  const isFavorite = Boolean(t.favorite_id || String(token).startsWith('fav:'));
  const favoriteId = t.favorite_id || (String(token).startsWith('fav:') ? String(token).slice(4) : '');
  const cover = isFavorite && t.cover_available
    ? `<img src="/api/favorites/${encodeURIComponent(favoriteId)}/cover" loading="lazy">`
    : t.cover_url && !isFavorite
      ? `<img src="/api/cover/${encodeURIComponent(token)}" loading="lazy">`
      : '<span>♪</span>';
  const li = document.createElement('li');
  li.className = `queue-item ${context}` + (token === currentToken ? ' playing' : '');
  li.dataset.queueContext = context;
  li.innerHTML = `
    <div class="queue-cover">${cover}</div>
    <div class="queue-main">
      <div class="queue-name">${esc(t.song_name)}</div>
      <div class="queue-artist">${esc(t.singers)} · ${esc(t.source_label || t.source || '收藏')}</div>
      <div class="queue-status ${token === currentToken ? 'current' : ''}">${token === currentToken ? '正在播放' : (context === 'next' ? '独立队列' : '默认顺序') + ` · 第 ${index + 1} 首`}</div>
    </div>
    <div class="queue-actions">
      <button class="queue-play" title="播放">${ICON_PLAY}</button>
      <button class="queue-remove" title="${context === 'next' ? '移出下一首列表' : '移出本次播放顺序'}">${ICON_TRASH}</button>
    </div>`;
  li.querySelector('.queue-play').onclick = () => play(token);
  li.querySelector('.queue-remove').onclick = () => removeFromQueue(token, context);
  return li;
}

function queueNext(t) {
  tracks.set(t.token, t);
  if (t.token === currentToken && nextQueue.includes(t.token)) {
    toast('这首歌已在下一首列表中播放');
    return;
  }
  const added = addTokensToNextQueue([t.token]);
  renderQueue();
  if (added) toast(`已加入独立下一首列表：${t.song_name}`);
}

function addTokensToNextQueue(tokens) {
  const ordered = [...new Set(tokens)].filter(token => token !== currentToken && tracks.has(token));
  if (!ordered.length) return 0;
  nextQueue = nextQueue.filter(token => !ordered.includes(token));
  const currentIndex = currentToken ? nextQueue.indexOf(currentToken) : -1;
  if (currentIndex >= 0) nextQueue.splice(currentIndex + 1, 0, ...ordered);
  else nextQueue.push(...ordered);
  return ordered.length;
}

function removeFromQueue(token, context = 'favorites') {
  if (token === currentToken) {
    toast('请先切换到其他歌曲');
    return;
  }
  if (context === 'next') nextQueue = nextQueue.filter(item => item !== token);
  else queue = queue.filter(item => item !== token);
  renderQueue();
}

function preserveFavoriteTracks() {
  [...favoriteRecords.values()]
    .filter(item => item.status === 'ready')
    .forEach(item => {
      const t = favoriteAsTrack(item);
      tracks.set(t.token, t);
    });
}

/* ------------------------------------------------------------------ */
/* search (real-time SSE stream)                                       */
/* ------------------------------------------------------------------ */
$('#searchForm').addEventListener('submit', (e) => { e.preventDefault(); runSearch(); });

function runSearch() {
  const q = $('#searchInput').value.trim();
  if (!q) return;
  if (selectionMode === 'results') exitSelection('results');
  const srcs = activeSources();
  const key = `${q.toLocaleLowerCase('zh-CN')}|${srcs.slice().sort().join(',')}`;
  if (activeSearchKey === key && searchES) {
    setStatus(true, '正在搜索相同内容…');
    return;
  }
  const cached = searchCache.get(key);
  if (cached?.status === 'done') {
    if (searchES) { searchES.close(); searchES = null; }
    activeSearchKey = null;
    renderCachedSearch(cached);
    return;
  }
  if (searchES) { searchES.close(); searchES = null; }

  const generation = ++searchGeneration;
  activeSearchKey = key;
  const cacheEntry = { key, tracks: [], status: 'loading' };
  searchCache.set(key, cacheEntry);
  if (searchCache.size > 20) searchCache.delete(searchCache.keys().next().value);

  const playingTrack = currentToken ? tracks.get(currentToken) : null;
  tracks.clear();
  preserveFavoriteTracks();
  if (playingTrack) tracks.set(currentToken, playingTrack);
  renderQueue();
  $('#results').innerHTML = '';
  $('#placeholder').hidden = true;
  $('#resultsHead').hidden = false;

  const pending = new Set(srcs);
  let count = 0;
  let finished = false;
  setStatus(true, `搜索中 · 正在从 ${srcs.length} 个音乐源获取结果…`);

  const url = `/api/search?q=${encodeURIComponent(q)}&sources=${srcs.join(',')}`;
  const es = new EventSource(url);
  searchES = es;

  es.addEventListener('result', (ev) => {
    if (generation !== searchGeneration) return;
    const t = JSON.parse(ev.data);
    cacheEntry.tracks.push(t);
    tracks.set(t.token, t);
    addRow(t);
    renderQueue();
    count++;
    setStatus(true, `已找到 ${count} 首…`);
  });
  es.addEventListener('source_start', () => {});
  es.addEventListener('source_done', (ev) => {
    if (generation !== searchGeneration) return;
    const d = JSON.parse(ev.data);
    pending.delete(d.source);
  });
  es.addEventListener('source_error', (ev) => {
    if (generation !== searchGeneration) return;
    const d = JSON.parse(ev.data);
    pending.delete(d.source);
  });
  es.addEventListener('done', () => {
    if (generation !== searchGeneration) return;
    finished = true;
    cacheEntry.status = 'done';
    activeSearchKey = null;
    es.close(); searchES = null;
    if (count === 0) {
      $('#resultsHead').hidden = true;
      $('#placeholder').hidden = false;
      $('#placeholder').querySelector('h2').textContent = '没有找到结果';
      $('#placeholder').querySelector('p').textContent = '换个关键词，或在上方启用更多音乐源。';
      setStatus(false, '');
    } else {
      setStatus(false, `共 ${count} 首`);
    }
    updateSelectionUI();
  });
  es.onerror = () => {
    if (finished || generation !== searchGeneration) return;
    cacheEntry.status = 'error';
    activeSearchKey = null;
    es.close(); searchES = null;
    setStatus(false, count ? `共 ${count} 首` : '');
    if (count === 0) toast('搜索连接中断，请重试');
  };
}

function renderCachedSearch(entry) {
  const playingTrack = currentToken ? tracks.get(currentToken) : null;
  tracks.clear();
  preserveFavoriteTracks();
  if (playingTrack) tracks.set(currentToken, playingTrack);
  $('#results').innerHTML = '';
  entry.tracks.forEach(t => {
    tracks.set(t.token, t);
    addRow(t);
  });
  renderQueue();
  $('#resultsHead').hidden = entry.tracks.length === 0;
  $('#placeholder').hidden = entry.tracks.length !== 0;
  if (entry.tracks.length === 0) {
    $('#placeholder').querySelector('h2').textContent = '没有找到结果';
    $('#placeholder').querySelector('p').textContent = '换个关键词，或在上方启用更多音乐源。';
    setStatus(false, '');
  } else {
    setStatus(false, `已使用缓存 · 共 ${entry.tracks.length} 首`);
  }
  updateSelectionUI();
}

function setStatus(busy, text) {
  const el = $('#searchStatus');
  el.innerHTML = (busy ? '<span class="spin"></span>' : '') + (text || '');
}

/* ------------------------------------------------------------------ */
/* result rows                                                         */
/* ------------------------------------------------------------------ */
function addRow(t) {
  const li = document.createElement('li');
  li.className = 'row' + (selectedResultTokens.has(t.token) ? ' selected' : '');
  li.dataset.token = t.token;
  li.dataset.trackKey = trackKey(t);
  const cover = t.cover_url
    ? `<img src="/api/cover/${t.token}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='grid'"><span class="ph" style="display:none">♪</span>`
    : `<span class="ph">♪</span>`;
  li.innerHTML = `
    <div class="r-cover">
      ${cover}
      <span class="eq"><i></i><i></i><i></i></span>
    </div>
    <div class="r-title">
      <div class="name">${esc(t.song_name)}</div>
      <div class="artist">${esc(t.singers)}</div>
    </div>
    <div class="r-album">${esc(t.album) || '—'}</div>
    <div class="r-dur">${esc(t.duration) || '—'}</div>
    <div class="r-size ${t.lossless ? 'lossless' : ''}">${esc(t.file_size) || '—'}</div>
    <div class="r-src"><span class="tag">${esc(t.source)}</span></div>
    <div class="r-act">
      <button class="a-select active" title="选择歌曲" aria-pressed="true">${ICON_CHECK}</button>
      <button class="a-play" title="播放">${ICON_PLAY}</button>
      <button class="a-fav" title="收藏到本机">${ICON_HEART}</button>
      <button class="a-next" title="下一首播放">${ICON_NEXT}</button>
      <button class="a-dl" title="下载">${ICON_DL}</button>
    </div>`;
  const selectButton = li.querySelector('.a-select');
  selectButton.classList.toggle('active', selectedResultTokens.has(t.token));
  selectButton.innerHTML = selectedResultTokens.has(t.token) ? ICON_CHECK : ICON_SELECT;
  selectButton.setAttribute('aria-pressed', selectedResultTokens.has(t.token) ? 'true' : 'false');
  selectButton.onclick = (e) => {
    e.stopPropagation();
    if (selectionMode !== 'results') enterSelection('results');
    toggleResultSelection(t.token);
  };
  li.querySelector('.a-play').onclick = (e) => { e.stopPropagation(); playSearchTrack(t.token); };
  li.querySelector('.a-fav').onclick = (e) => { e.stopPropagation(); toggleFavorite(t, e.currentTarget); };
  li.querySelector('.a-next').onclick = (e) => { e.stopPropagation(); queueNext(t); };
  li.querySelector('.a-dl').onclick = (e) => { e.stopPropagation(); startDownload(t.token, e.currentTarget); };
  li.onclick = (event) => {
    if (selectionMode === 'results' && !event.target.closest('button,a')) {
      toggleResultSelection(t.token);
    }
  };
  li.ondblclick = () => {
    if (selectionMode !== 'results') playSearchTrack(t.token);
  };
  syncFavoriteButton(li.querySelector('.a-fav'), t);
  $('#results').appendChild(li);
  updateSelectionUI();
}

const ICON_PLAY = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>`;
const ICON_DL = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 3v10m0 0l-4-4m4 4l4-4M5 19h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_HEART = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 20s-7-4.4-9-8.4C1.2 8 3 4.8 6.3 4.8c2 0 3.4 1.1 4.2 2.3.8-1.2 2.2-2.3 4.2-2.3C18 4.8 19.8 8 18 11.6 16 15.6 12 20 12 20z" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>`;
const ICON_HEART_FILLED = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 20s-7-4.4-9-8.4C1.2 8 3 4.8 6.3 4.8c2 0 3.4 1.1 4.2 2.3.8-1.2 2.2-2.3 4.2-2.3C18 4.8 19.8 8 18 11.6 16 15.6 12 20 12 20z" fill="currentColor"/></svg>`;
const ICON_TRASH = `<svg viewBox="0 0 24 24" width="15" height="15"><path d="M4 7h16M9 7V4h6v3m-8 0 1 13h8l1-13M10 11v5m4-5v5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`;
const ICON_NEXT = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M4 6h9M4 12h9M4 18h6M16 10l4 3-4 3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_SELECT = `<svg viewBox="0 0 24 24" width="16" height="16"><rect x="5" y="5" width="14" height="14" rx="3" fill="none" stroke="currentColor" stroke-width="1.7"/></svg>`;
const ICON_CHECK = `<svg viewBox="0 0 24 24" width="16" height="16"><rect x="4.5" y="4.5" width="15" height="15" rx="4" fill="currentColor" opacity=".2"/><path d="M8 12.2l2.6 2.6 5.5-5.6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_SHUFFLE = `<svg viewBox="0 0 24 24" width="18" height="18"><path d="M4 7h3c5 0 5 10 10 10h3m-3-3 3 3-3 3M4 17h3c2.2 0 3.5-2 4.7-4M14 8.5c.9-.9 1.8-1.5 3-1.5h3m-3-3 3 3-3 3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_REPEAT = `<svg viewBox="0 0 24 24" width="18" height="18"><path d="M6 7h11l-3-3m3 3-3 3M18 17H7l3 3m-3-3 3-3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_REPEAT_ONE = `<svg viewBox="0 0 24 24" width="18" height="18"><path d="M6 7h11l-3-3m3 3-3 3M18 17H7l3 3m-3-3 3-3M12 9v6m-1-5 1-1 1 1" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const esc = (s) => (s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ------------------------------------------------------------------ */
/* playback + Web Audio visualizer                                     */
/* ------------------------------------------------------------------ */
let audioCtx = null, analyser = null, srcNode = null, vizData = null, vizRAF = null;

function ensureAudioGraph() {
  if (audioCtx) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  audioCtx = new AC();
  srcNode = audioCtx.createMediaElementSource(audio);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 128;
  analyser.smoothingTimeConstant = 0.8;
  srcNode.connect(analyser);
  analyser.connect(audioCtx.destination);
  vizData = new Uint8Array(analyser.frequencyBinCount);
  drawViz();
}

function play(token) {
  const t = tracks.get(token);
  if (!t) return;
  currentToken = token;
  const favoriteId = t.favorite_id || (String(t.token).startsWith('fav:') ? String(t.token).slice(4) : '');
  ensureAudioGraph();
  if (audioCtx.state === 'suspended') audioCtx.resume();

  audio.src = favoriteId ? `/api/favorites/${encodeURIComponent(favoriteId)}/stream` : `/api/stream/${token}`;
  audio.play().catch(() => toast('无法播放该曲目'));

  // now-playing meta
  $('#player').dataset.empty = 'false';
  $('#npTitle').textContent = t.song_name;
  $('#npArtist').textContent = t.singers;
  const cv = $('#npCover');
  cv.innerHTML = `<div class="np-cover-fallback">♪</div>`;
  if (favoriteId && t.cover_available) {
    const img = new Image();
    img.onload = () => { cv.innerHTML = ''; cv.appendChild(img); };
    img.src = `/api/favorites/${encodeURIComponent(favoriteId)}/cover`;
  } else if (!favoriteId && t.cover_url) {
    const img = new Image();
    img.onload = () => { cv.innerHTML = ''; cv.appendChild(img); };
    img.src = `/api/cover/${token}`;
  }

  document.querySelectorAll('.row.playing').forEach(r => r.classList.remove('playing'));
  const row = document.querySelector(`.row[data-token="${token}"]`);
  if (row) row.classList.add('playing');

  loadLyrics(token);
  renderFavorites();
  renderQueue();
  syncAllFavoriteButtons();
}

function playSearchTrack(token) {
  const resultTokens = [...document.querySelectorAll('#results .row')]
    .map(row => row.dataset.token)
    .filter(Boolean);
  nextQueue = resultTokens.length ? resultTokens : [token];
  play(token);
}

function step(dir, automatic = false) {
  queue = queue.filter(token => tracks.has(token));
  nextQueue = nextQueue.filter(token => tracks.has(token));
  const inNextQueue = currentToken && nextQueue.includes(currentToken);
  const activeQueue = inNextQueue ? nextQueue : queue;
  if (!activeQueue.length && !(dir > 0 && nextQueue.length)) return;
  if (!currentToken || !tracks.has(currentToken)) {
    play(nextQueue.length ? nextQueue[0] : queue[0]);
    return;
  }
  if (dir > 0 && !inNextQueue && nextQueue.length) {
    play(nextQueue[0]);
    return;
  }
  if (playMode === 'random') {
    const choices = activeQueue.filter(token => token !== currentToken);
    const pool = choices.length ? choices : activeQueue;
    let next = pool[Math.floor(Math.random() * pool.length)];
    if (pool.length > 1 && next === lastRandomToken) {
      next = pool[(pool.indexOf(next) + 1) % pool.length];
    }
    lastRandomToken = currentToken;
    play(next);
    return;
  }
  const index = activeQueue.indexOf(currentToken);
  let nextIndex = index + dir;
  if (nextIndex < 0 || nextIndex >= activeQueue.length) {
    if (automatic) return;
    nextIndex = (nextIndex + activeQueue.length) % activeQueue.length;
  }
  if (activeQueue[nextIndex]) play(activeQueue[nextIndex]);
}

$('#playBtn').onclick = () => {
  if (!currentToken) {
    if (nextQueue.length) play(nextQueue[0]);
    else if (queue.length) play(queue[0]);
    return;
  }
  if (audio.paused) { if (audioCtx?.state === 'suspended') audioCtx.resume(); audio.play(); }
  else audio.pause();
};
$('#prevBtn').onclick = () => step(-1);
$('#nextBtn').onclick = () => step(1);
$('#playerFavoriteBtn').onclick = () => {
  const t = currentToken ? tracks.get(currentToken) : null;
  if (t) toggleFavorite(t, $('#playerFavoriteBtn'));
};
audio.addEventListener('ended', () => {
  if (playMode === 'repeat-one' && currentToken) {
    audio.currentTime = 0;
    audio.play().catch(() => toast('无法重新播放该曲目'));
    return;
  }
  step(1, true);
});
audio.addEventListener('play', () => syncPlayIcon(true));
audio.addEventListener('pause', () => syncPlayIcon(false));

function syncPlayIcon(playing) {
  $('.ic-play').style.display = playing ? 'none' : 'block';
  $('.ic-pause').style.display = playing ? 'block' : 'none';
}

/* time + seek */
audio.addEventListener('loadedmetadata', () => { $('#durTime').textContent = fmt(audio.duration); });
audio.addEventListener('timeupdate', () => {
  const d = audio.duration || 0, c = audio.currentTime || 0;
  $('#curTime').textContent = fmt(c);
  const p = d ? (c / d) * 100 : 0;
  $('#seekFill').style.width = p + '%';
  $('#seekKnob').style.left = p + '%';
  syncLyric(c);
});
function fmt(s) { if (!isFinite(s)) return '0:00'; s = Math.floor(s); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }

dragControl($('#seekTrack'), (ratio) => { if (audio.duration) audio.currentTime = ratio * audio.duration; });
const volFill = $('#volFill');
audio.volume = 0.75;
dragControl($('#volTrack'), (ratio) => { audio.volume = ratio; volFill.style.width = (ratio * 100) + '%'; });

function dragControl(track, onSet) {
  const handle = (e) => {
    const rect = track.getBoundingClientRect();
    const x = (e.touches ? e.touches[0].clientX : e.clientX) - rect.left;
    onSet(Math.min(1, Math.max(0, x / rect.width)));
  };
  let dragging = false;
  const down = (e) => { dragging = true; handle(e); e.preventDefault(); };
  track.addEventListener('mousedown', down);
  track.addEventListener('touchstart', down, { passive: false });
  window.addEventListener('mousemove', (e) => dragging && handle(e));
  window.addEventListener('touchmove', (e) => dragging && handle(e), { passive: false });
  window.addEventListener('mouseup', () => dragging = false);
  window.addEventListener('touchend', () => dragging = false);
}

/* visualizer */
function drawViz() {
  const canvas = $('#viz'), ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.width = 220 * dpr, H = canvas.height = 44 * dpr;
  const render = () => {
    vizRAF = requestAnimationFrame(render);
    ctx.clearRect(0, 0, W, H);
    const bars = 40;
    let data;
    if (analyser && !audio.paused) { analyser.getByteFrequencyData(vizData); data = vizData; }
    const grad = ctx.createLinearGradient(0, 0, W, 0);
    grad.addColorStop(0, '#FFB46B'); grad.addColorStop(1, '#FF6B9D');
    ctx.fillStyle = grad;
    const gap = 2 * dpr, bw = (W - gap * (bars - 1)) / bars;
    for (let i = 0; i < bars; i++) {
      let v;
      if (data) { v = (data[Math.floor(i * data.length / bars)] / 255); }
      else { v = 0.06 + 0.04 * Math.abs(Math.sin(Date.now() / 600 + i)); }
      const bh = Math.max(2 * dpr, v * H);
      const x = i * (bw + gap), y = (H - bh) / 2;
      const r = Math.min(bw / 2, 2 * dpr);
      roundRect(ctx, x, y, bw, bh, r); ctx.fill();
    }
  };
  render();
}
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* ------------------------------------------------------------------ */
/* lyrics (synced LRC)                                                 */
/* ------------------------------------------------------------------ */
let lyricLines = [];   // {t, text, translation}
let lyricActive = -1;
let showLyricTranslation = localStorage.getItem('musicdl_lyrics_translation') !== 'off';

function initLyricTranslationToggle() {
  const button = $('#lyricsTranslateToggle');
  const apply = (visible, announce = false) => {
    showLyricTranslation = visible;
    localStorage.setItem('musicdl_lyrics_translation', visible ? 'on' : 'off');
    $('#lyricsPanel').classList.toggle('show-translation', visible);
    button.classList.toggle('on', visible);
    button.textContent = visible ? '翻译 开' : '翻译 关';
    button.setAttribute('aria-pressed', visible ? 'true' : 'false');
    renderLyrics();
    if (announce) toast(visible ? '歌词翻译已开启' : '歌词翻译已关闭');
  };
  button.onclick = () => apply(!showLyricTranslation, true);
  apply(showLyricTranslation);
}

async function loadLyrics(token) {
  lyricLines = []; lyricActive = -1;
  const scroll = $('#lyricsScroll');
  scroll.innerHTML = '<div class="empty">加载歌词…</div>';
  try {
    const t = tracks.get(token);
    const favoriteId = t?.favorite_id || (String(token).startsWith('fav:') ? String(token).slice(4) : '');
    const lyricUrl = favoriteId
      ? `/api/favorites/${encodeURIComponent(favoriteId)}/lyric`
      : `/api/lyric/${encodeURIComponent(token)}`;
    const { lyric } = await fetch(lyricUrl).then(r => r.json());
    lyricLines = parseLRC(lyric);
    if (!lyricLines.length) { scroll.innerHTML = '<div class="empty">暂无歌词</div>'; return; }
    renderLyrics();
  } catch { scroll.innerHTML = '<div class="empty">暂无歌词</div>'; }
}

function renderLyrics() {
  const scroll = $('#lyricsScroll');
  if (!lyricLines.length) return;
  scroll.innerHTML = '';
  lyricLines.forEach((line, index) => {
    const block = document.createElement('div');
    block.className = 'lr' + (index === lyricActive ? ' active' : '');
    block.dataset.i = index;
    const original = document.createElement('div');
    original.className = 'lr-original';
    original.textContent = line.text;
    block.appendChild(original);
    if (line.translation) {
      const translation = document.createElement('div');
      translation.className = 'lr-translation';
      translation.textContent = line.translation;
      block.appendChild(translation);
    }
    block.onclick = () => {
      if (audio.duration) audio.currentTime = line.t;
    };
    scroll.appendChild(block);
  });
  requestAnimationFrame(() => scrollActiveLyric('auto'));
}

function parseLRC(text) {
  if (!text) return [];
  const grouped = new Map();
  for (const line of text.split('\n')) {
    const times = [...line.matchAll(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    const content = line.replace(/\[[^\]]*\]/g, '').trim();
    if (!content || /^以下歌词翻译由.+提供$/.test(content)) continue;
    for (const m of times) {
      const t = (+m[1]) * 60 + (+m[2]) + (m[3] ? (+('0.' + m[3])) : 0);
      const key = t.toFixed(3);
      if (!grouped.has(key)) grouped.set(key, { t, lines: [] });
      const group = grouped.get(key);
      if (!group.lines.includes(content)) group.lines.push(content);
    }
  }
  return [...grouped.values()]
    .sort((a, b) => a.t - b.t)
    .map(group => ({
      t: group.t,
      text: group.lines[0],
      translation: group.lines.slice(1).join('\n'),
    }));
}

function scrollActiveLyric(behavior = 'smooth') {
  const scroll = $('#lyricsScroll');
  const el = scroll.querySelector('.lr.active');
  if (!el || !$('#lyricsPanel').classList.contains('open')) return;
  const top = el.offsetTop - scroll.clientHeight / 2 + el.clientHeight / 2;
  scroll.scrollTo({ top, behavior });
}

function syncLyric(c) {
  if (!lyricLines.length) return;
  let idx = -1;
  for (let i = 0; i < lyricLines.length; i++) { if (lyricLines[i].t <= c + 0.2) idx = i; else break; }
  if (idx === lyricActive) return;
  lyricActive = idx;
  const scroll = $('#lyricsScroll');
  scroll.querySelectorAll('.lr.active').forEach(e => e.classList.remove('active'));
  const el = scroll.querySelector(`.lr[data-i="${idx}"]`);
  if (el) {
    el.classList.add('active');
    scrollActiveLyric();
  }
}

initLyricTranslationToggle();
$('#lyricsToggle').onclick = () => {
  const p = $('#lyricsPanel');
  p.classList.toggle('open');
  $('#lyricsToggle').classList.toggle('on', p.classList.contains('open'));
  if (p.classList.contains('open')) {
    $('#dlDrawer').classList.remove('open');
    $('#favoritesDrawer').classList.remove('open');
    $('#favoritesBtn').classList.remove('on');
    if (selectionMode === 'favorites') exitSelection('favorites');
    $('#queueDrawer').classList.remove('open');
    $('#playlistBtn').classList.remove('on');
  }
};
$('#lyricsClose').onclick = () => { $('#lyricsPanel').classList.remove('open'); $('#lyricsToggle').classList.remove('on'); };

/* ------------------------------------------------------------------ */
/* downloads                                                           */
/* ------------------------------------------------------------------ */
let dlCount = 0;
const fab = document.createElement('button');
fab.className = 'dl-fab'; fab.title = '下载列表';
fab.innerHTML = `${ICON_DL}<span class="badge">0</span>`;
fab.onclick = () => {
  $('#dlDrawer').classList.toggle('open');
  $('#lyricsPanel').classList.remove('open');
  $('#favoritesDrawer').classList.remove('open');
  $('#favoritesBtn').classList.remove('on');
  if (selectionMode === 'favorites') exitSelection('favorites');
  $('#queueDrawer').classList.remove('open');
  $('#playlistBtn').classList.remove('on');
};
document.body.appendChild(fab);
$('#dlClose').onclick = () => $('#dlDrawer').classList.remove('open');

/* favorites + queue drawers */
$('#favoritesBtn').onclick = () => {
  const drawer = $('#favoritesDrawer');
  drawer.classList.toggle('open');
  $('#favoritesBtn').classList.toggle('on', drawer.classList.contains('open'));
  $('#lyricsPanel').classList.remove('open');
  $('#lyricsToggle').classList.remove('on');
  $('#dlDrawer').classList.remove('open');
  $('#queueDrawer').classList.remove('open');
  $('#playlistBtn').classList.remove('on');
  if (drawer.classList.contains('open')) loadFavorites();
  else if (selectionMode === 'favorites') exitSelection('favorites');
};
$('#favoritesClose').onclick = () => {
  $('#favoritesDrawer').classList.remove('open');
  $('#favoritesBtn').classList.remove('on');
  if (selectionMode === 'favorites') exitSelection('favorites');
};
$('#playlistBtn').onclick = () => {
  const drawer = $('#queueDrawer');
  drawer.classList.toggle('open');
  $('#playlistBtn').classList.toggle('on', drawer.classList.contains('open'));
  $('#lyricsPanel').classList.remove('open');
  $('#lyricsToggle').classList.remove('on');
  $('#dlDrawer').classList.remove('open');
  $('#favoritesDrawer').classList.remove('open');
  $('#favoritesBtn').classList.remove('on');
  if (selectionMode === 'favorites') exitSelection('favorites');
  if (drawer.classList.contains('open')) renderQueue();
};
$('#queueClose').onclick = () => {
  $('#queueDrawer').classList.remove('open');
  $('#playlistBtn').classList.remove('on');
};

$('#favBulkToggle').onclick = () => {
  if (selectionMode === 'favorites') exitSelection('favorites');
  else enterSelection('favorites');
};
$('#resultBulkToggle').onclick = () => {
  if (selectionMode === 'results') exitSelection('results');
  else enterSelection('results');
};
$('#favSelectAll').onchange = (event) => {
  selectedFavoriteIds.clear();
  if (event.currentTarget.checked) {
    [...favoriteRecords.keys()].forEach(id => selectedFavoriteIds.add(id));
  }
  renderFavorites();
};
$('#resultSelectAll').onchange = (event) => {
  selectedResultTokens.clear();
  if (event.currentTarget.checked) {
    document.querySelectorAll('#results .row').forEach(row => selectedResultTokens.add(row.dataset.token));
  }
  syncResultSelectionState();
  updateSelectionUI();
};
document.querySelectorAll('#favBulkBar [data-bulk-action]').forEach(button => {
  button.onclick = () => {
    if (button.dataset.bulkAction === 'next') batchQueueFavoriteSelection();
    if (button.dataset.bulkAction === 'remove') batchRemoveFavoriteSelection();
    if (button.dataset.bulkAction === 'exit') exitSelection('favorites');
  };
});
document.querySelectorAll('#resultBulkBar [data-bulk-action]').forEach(button => {
  button.onclick = () => {
    if (button.dataset.bulkAction === 'next') batchQueueResultSelection();
    if (button.dataset.bulkAction === 'favorite') batchFavoriteResultSelection();
    if (button.dataset.bulkAction === 'download') batchDownloadResultSelection();
    if (button.dataset.bulkAction === 'exit') exitSelection('results');
  };
});

async function startDownload(token, btn) {
  const t = tracks.get(token);
  if (!t) return;
  if (btn) btn.classList.add('busy');
  try {
    const res = await fetch('/api/download', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    }).then(r => r.json());
    if (res.error) { toast(res.error); if (btn) btn.classList.remove('busy'); return; }
    const item = addDlItem(t);
    trackDownload(res.download_id, item, btn);
  } catch {
    toast('下载启动失败'); if (btn) btn.classList.remove('busy');
  }
}

function addDlItem(t) {
  const list = $('#dlList');
  const empty = list.querySelector('.dl-empty'); if (empty) empty.remove();
  const li = document.createElement('li');
  li.className = 'dl-item';
  li.innerHTML = `
    <div class="dl-name">${esc(t.song_name)} · ${esc(t.singers)}</div>
    <div class="dl-bar"><i></i></div>
    <div class="dl-stat"><span class="prog">准备中…</span><span class="s"></span></div>`;
  list.prepend(li);
  dlCount++; fab.classList.add('has'); fab.querySelector('.badge').textContent = dlCount;
  return li;
}

function trackDownload(id, item, btn) {
  const es = new EventSource(`/api/download/${id}/progress`);
  es.addEventListener('progress', (ev) => {
    const d = JSON.parse(ev.data);
    const bar = item.querySelector('.dl-bar i');
    const prog = item.querySelector('.prog');
    const s = item.querySelector('.s');
    if (d.status === 'error') {
      item.classList.add('error'); prog.textContent = '失败';
      s.textContent = (d.message || '').slice(0, 24);
      es.close(); if (btn) btn.classList.remove('busy'); return;
    }
    const total = d.total || 0, done = d.downloaded || 0;
    const pct = total ? Math.min(100, done / total * 100) : 0;
    bar.style.width = (total ? pct : 8) + '%';
    prog.textContent = mb(done) + (total ? ' / ' + mb(total) : '');
    if (d.status === 'downloading' && d.speed) s.textContent = mb(d.speed) + '/s';
    if (d.status === 'done') {
      item.classList.add('done');
      bar.style.width = '100%';
      prog.textContent = mb(d.total || done);
      s.textContent = '完成';
      const a = document.createElement('a');
      a.className = 'dl-save'; a.href = `/api/file/${id}`; a.textContent = '↓ 保存到本地';
      a.setAttribute('download', '');
      item.appendChild(a);
      es.close(); if (btn) btn.classList.remove('busy');
      toast('下载完成：' + (d.name || ''));
    }
  });
  es.onerror = () => { es.close(); if (btn) btn.classList.remove('busy'); };
}
function mb(b) { return (b / 1048576).toFixed(1) + 'MB'; }

/* ------------------------------------------------------------------ */
/* misc                                                                */
/* ------------------------------------------------------------------ */
let toastTimer = null;
function toast(msg) {
  const el = $('#toast'); el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}
document.addEventListener('keydown', (e) => {
  if (!$('#confirmDialog').hidden) {
    if (e.key === 'Escape') {
      e.preventDefault();
      settleConfirm(false);
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      settleConfirm(true);
    }
    return;
  }
  if (e.target.tagName === 'INPUT') return;
  if (e.code === 'Space') { e.preventDefault(); $('#playBtn').click(); }
  if (e.code === 'ArrowRight' && e.altKey) step(1);
  if (e.code === 'ArrowLeft' && e.altKey) step(-1);
});

function bindWindowControls() {
  const api = window.pywebview?.api;
  if (!api || typeof api.window_minimize !== 'function') {
    setTimeout(bindWindowControls, 100);
    return;
  }
  $('#windowMinimize').onclick = () => api.window_minimize();
  $('#windowMaximize').onclick = () => api.window_toggle_maximize();
  $('#windowClose').onclick = () => api.window_close();
  bindResizeHandles(api);
}

function bindResizeHandles(api) {
  if ($('#resizeLayer')) return;
  const layer = document.createElement('div');
  layer.id = 'resizeLayer';
  layer.className = 'resize-layer';
  const handles = {
    top: 'resize-n',
    right: 'resize-e',
    bottom: 'resize-s',
    left: 'resize-w',
    'top-left': 'resize-nw',
    'top-right': 'resize-ne',
    'bottom-left': 'resize-sw',
    'bottom-right': 'resize-se',
  };
  Object.entries(handles).forEach(([edge, className]) => {
    const handle = document.createElement('div');
    handle.className = `resize-handle ${className}`;
    handle.setAttribute('aria-hidden', 'true');
    handle.onmousedown = (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const startX = event.screenX;
      const startY = event.screenY;
      let pendingDelta = null;
      let frame = 0;
      let apiQueue = Promise.resolve();
      const reportError = (error) => {
        toast(`调整窗口失败：${error.message || error}`);
      };
      const flush = () => {
        frame = 0;
        if (!pendingDelta) return;
        const [deltaX, deltaY] = pendingDelta;
        pendingDelta = null;
        apiQueue = apiQueue
          .then(() => api.window_update_resize(deltaX, deltaY))
          .catch(reportError);
      };
      const move = (moveEvent) => {
        pendingDelta = [
          moveEvent.screenX - startX,
          moveEvent.screenY - startY,
        ];
        if (!frame) frame = requestAnimationFrame(flush);
      };
      const finish = () => {
        if (frame) {
          cancelAnimationFrame(frame);
          flush();
        }
        window.removeEventListener('mousemove', move, true);
        window.removeEventListener('mouseup', finish, true);
        apiQueue = apiQueue
          .then(() => api.window_end_resize())
          .catch(reportError);
      };
      window.addEventListener('mousemove', move, true);
      window.addEventListener('mouseup', finish, true);
      apiQueue = apiQueue
        .then(() => api.window_begin_resize(edge))
        .catch(reportError);
    };
    layer.appendChild(handle);
  });
  document.body.appendChild(layer);
}

initPlayMode();
bindWindowControls();
loadSources();
loadFavorites();
renderQueue();
updateSelectionUI();
