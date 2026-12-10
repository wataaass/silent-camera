import {
  listMediaItems,
  countMediaItems,
  deleteMediaItems,
  shareMediaItems,
  downloadMediaItem,
  formatBytes,
  formatTimestamp,
  formatDuration,
  canShareFiles,
} from './storage.js';
import { getFilterById } from './filters.js';

export class GalleryController {
  constructor({ onLibraryChange, onQuickUpdate, onToast }) {
    this.onLibraryChange = onLibraryChange;
    this.onQuickUpdate = onQuickUpdate;
    this.onToast = onToast;

    this.modalEl = document.getElementById('gallery-modal');
    this.closeBtn = document.getElementById('gallery-close-btn');
    this.selectBtn = document.getElementById('gallery-select-btn');
    this.summaryEl = document.getElementById('gallery-summary-text');
    this.gridEl = document.getElementById('gallery-grid');
    this.emptyEl = document.getElementById('gallery-empty');
    this.gridActionsEl = document.getElementById('gallery-grid-actions');
    this.gridShareBtn = document.getElementById('gallery-grid-share-btn');
    this.gridDownloadBtn = document.getElementById('gallery-grid-download-btn');
    this.gridDeleteBtn = document.getElementById('gallery-grid-delete-btn');

    // Lightbox elements
    this.lightboxEl = document.getElementById('lightbox-view');
    this.lightboxBackBtn = document.getElementById('lightbox-back-btn');
    this.lightboxCounterEl = document.getElementById('lightbox-counter');
    this.lightboxInfoBtn = document.getElementById('lightbox-info-btn');
    this.lightboxStageEl = document.getElementById('lightbox-stage');
    this.lightboxImgEl = document.getElementById('lightbox-img');
    this.lightboxVideoEl = document.getElementById('lightbox-video');
    this.lightboxPrevBtn = document.getElementById('lightbox-prev-btn');
    this.lightboxNextBtn = document.getElementById('lightbox-next-btn');
    this.lightboxShareBtn = document.getElementById('lightbox-share-btn');
    this.lightboxDownloadBtn = document.getElementById('lightbox-download-btn');
    this.lightboxDeleteBtn = document.getElementById('lightbox-delete-btn');

    // Info sheet inside lightbox
    this.infoDrawerEl = document.getElementById('lightbox-info-drawer');
    this.infoListEl = document.getElementById('lightbox-info-list');

    // Confirm sheet
    this.confirmOverlayEl = document.getElementById('confirm-dialog');
    this.confirmTitleEl = document.getElementById('confirm-dialog-title');
    this.confirmDescEl = document.getElementById('confirm-dialog-desc');
    this.confirmOkBtn = document.getElementById('confirm-dialog-ok');
    this.confirmCancelBtn = document.getElementById('confirm-dialog-cancel');

    this.items = [];
    this.selectMode = false;
    this.selectedIds = new Set();
    this.activeIndex = -1;
    this.isZoomed = false;
    this._thumbUrls = [];
    this._activeMediaUrl = null;
    this._confirmResolver = null;

    this._bindEvents();
  }

  _bindEvents() {
    this.closeBtn.addEventListener('click', () => this.close());
    this.selectBtn.addEventListener('click', () => this.toggleSelectMode());

    this.gridShareBtn.addEventListener('click', () => this._shareSelected());
    this.gridDownloadBtn.addEventListener('click', () => this._downloadSelected());
    this.gridDeleteBtn.addEventListener('click', () => this._deleteSelected());

    this.lightboxBackBtn.addEventListener('click', () => this.closeLightbox());
    this.lightboxInfoBtn.addEventListener('click', () => this.toggleInfoDrawer());
    this.lightboxPrevBtn.addEventListener('click', () => this.stepLightbox(-1));
    this.lightboxNextBtn.addEventListener('click', () => this.stepLightbox(1));

    this.lightboxShareBtn.addEventListener('click', () => this._shareCurrent());
    this.lightboxDownloadBtn.addEventListener('click', () => this._downloadCurrent());
    this.lightboxDeleteBtn.addEventListener('click', () => this._deleteCurrent());

    // Double tap / double click zoom on lightbox image
    let lastTap = 0;
    this.lightboxImgEl.addEventListener('click', () => {
      const now = Date.now();
      if (now - lastTap < 300) {
        this.isZoomed = !this.isZoomed;
        this.lightboxImgEl.classList.toggle('is-zoomed', this.isZoomed);
      }
      lastTap = now;
    });

    // Horizontal swipe in lightbox
    let touchStartX = 0;
    let touchStartY = 0;
    this.lightboxStageEl.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length !== 1) return;
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
      },
      { passive: true }
    );
    this.lightboxStageEl.addEventListener(
      'touchend',
      (e) => {
        if (this.isZoomed || e.changedTouches.length !== 1) return;
        const dx = e.changedTouches[0].clientX - touchStartX;
        const dy = e.changedTouches[0].clientY - touchStartY;
        if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          this.stepLightbox(dx < 0 ? 1 : -1);
        }
      },
      { passive: true }
    );

    this.confirmCancelBtn.addEventListener('click', () => this._resolveConfirm(false));
    this.confirmOkBtn.addEventListener('click', () => this._resolveConfirm(true));
    this.confirmOverlayEl.addEventListener('click', (e) => {
      if (e.target === this.confirmOverlayEl) this._resolveConfirm(false);
    });
  }

  isOpen() {
    return this.modalEl.classList.contains('is-open');
  }

  async open({ openLatest = false } = {}) {
    await this.refresh();
    this.modalEl.classList.add('is-open');
    this.modalEl.setAttribute('aria-hidden', 'false');
    if (openLatest && this.items.length > 0) {
      this.openLightbox(0);
    }
  }

  close() {
    this.closeLightbox();
    this.selectMode = false;
    this.selectedIds.clear();
    this._revokeThumbUrls();
    this.modalEl.classList.remove('is-open');
    this.modalEl.setAttribute('aria-hidden', 'true');
    this._updateSelectUI();
  }

  async refresh() {
    this.items = await listMediaItems();
    this._renderGrid();
    if (typeof this.onLibraryChange === 'function') {
      this.onLibraryChange(this.items);
    }
  }

  async notifyItemAdded(record) {
    if (this.isOpen()) {
      await this.refresh();
      return;
    }
    const totalCount = await countMediaItems();
    if (typeof this.onQuickUpdate === 'function') {
      this.onQuickUpdate(record, totalCount);
    }
  }

  _revokeThumbUrls() {
    for (const url of this._thumbUrls) {
      URL.revokeObjectURL(url);
    }
    this._thumbUrls = [];
  }

  _revokeActiveMediaUrl() {
    if (this._activeMediaUrl) {
      URL.revokeObjectURL(this._activeMediaUrl);
      this._activeMediaUrl = null;
    }
  }

  _renderGrid() {
    this._revokeThumbUrls();
    this.gridEl.innerHTML = '';

    const totalBytes = this.items.reduce((sum, item) => sum + (item.size || 0), 0);
    this.summaryEl.textContent =
      this.items.length > 0
        ? `${this.items.length}件 · ${formatBytes(totalBytes)}`
        : 'ライブラリは空です';

    this.emptyEl.hidden = this.items.length > 0;
    this.selectBtn.disabled = this.items.length === 0;

    this.items.forEach((item, index) => {
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = 'gallery-cell';
      cell.dataset.id = item.id;
      cell.setAttribute('aria-label', `${item.type === 'video' ? '動画' : '写真'} ${item.filename}`);

      const thumbSource = item.thumbBlob || (item.type === 'photo' ? item.blob : null);
      if (thumbSource) {
        const url = URL.createObjectURL(thumbSource);
        this._thumbUrls.push(url);
        const img = document.createElement('img');
        img.src = url;
        img.alt = item.filename;
        img.loading = 'lazy';
        cell.appendChild(img);
      }

      if (item.type === 'video') {
        const badge = document.createElement('span');
        badge.className = 'gallery-badge gallery-badge-video';
        badge.textContent = formatDuration(item.durationMs || 0);
        cell.appendChild(badge);
      } else if (item.mimeType === 'image/png') {
        const badge = document.createElement('span');
        badge.className = 'gallery-badge';
        badge.textContent = 'PNG';
        cell.appendChild(badge);
      } else if (Math.max(item.width || 0, item.height || 0) >= 3800) {
        const badge = document.createElement('span');
        badge.className = 'gallery-badge';
        badge.textContent = '4K';
        cell.appendChild(badge);
      }

      const check = document.createElement('span');
      check.className = 'gallery-check';
      check.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
      cell.appendChild(check);

      if (this.selectedIds.has(item.id)) {
        cell.classList.add('is-selected');
      }

      cell.addEventListener('click', () => {
        if (this.selectMode) {
          this._toggleSelectItem(item.id, cell);
        } else {
          this.openLightbox(index);
        }
      });

      this.gridEl.appendChild(cell);
    });

    this._updateSelectUI();
  }

  toggleSelectMode() {
    this.selectMode = !this.selectMode;
    this.selectedIds.clear();
    this.gridEl.querySelectorAll('.gallery-cell').forEach((el) => el.classList.remove('is-selected'));
    this._updateSelectUI();
  }

  _toggleSelectItem(id, cellEl) {
    if (this.selectedIds.has(id)) {
      this.selectedIds.delete(id);
      cellEl.classList.remove('is-selected');
    } else {
      this.selectedIds.add(id);
      cellEl.classList.add('is-selected');
    }
    this._updateSelectUI();
  }

  _updateSelectUI() {
    this.modalEl.classList.toggle('is-select-mode', this.selectMode);
    this.selectBtn.textContent = this.selectMode ? 'キャンセル' : '選択';
    this.gridActionsEl.hidden = !this.selectMode;
    const count = this.selectedIds.size;
    this.gridShareBtn.disabled = count === 0;
    this.gridDownloadBtn.disabled = count === 0;
    this.gridDeleteBtn.disabled = count === 0;
    this.gridShareBtn.textContent = count > 0 ? `保存 / 共有 (${count})` : '保存 / 共有';
    this.gridDeleteBtn.textContent = count > 0 ? `削除 (${count})` : '削除';
  }

  openLightbox(index) {
    if (index < 0 || index >= this.items.length) return;
    this.activeIndex = index;
    this.isZoomed = false;
    this.infoDrawerEl.classList.remove('is-open');
    this.lightboxEl.classList.add('is-open');
    this.lightboxEl.setAttribute('aria-hidden', 'false');
    this._renderLightboxItem();
  }

  closeLightbox() {
    this.lightboxVideoEl.pause();
    this.lightboxVideoEl.removeAttribute('src');
    this._revokeActiveMediaUrl();
    this.activeIndex = -1;
    this.isZoomed = false;
    this.infoDrawerEl.classList.remove('is-open');
    this.lightboxEl.classList.remove('is-open');
    this.lightboxEl.setAttribute('aria-hidden', 'true');
  }

  stepLightbox(delta) {
    if (this.items.length === 0) return;
    const next = this.activeIndex + delta;
    if (next < 0 || next >= this.items.length) return;
    this.activeIndex = next;
    this.isZoomed = false;
    this._renderLightboxItem();
  }

  _renderLightboxItem() {
    const item = this.items[this.activeIndex];
    if (!item) return;

    this._revokeActiveMediaUrl();
    const url = URL.createObjectURL(item.blob);
    this._activeMediaUrl = url;

    this.lightboxCounterEl.textContent = `${this.activeIndex + 1} / ${this.items.length}`;
    this.lightboxPrevBtn.disabled = this.activeIndex <= 0;
    this.lightboxNextBtn.disabled = this.activeIndex >= this.items.length - 1;

    this.lightboxImgEl.classList.remove('is-zoomed');

    if (item.type === 'video') {
      this.lightboxImgEl.hidden = true;
      this.lightboxVideoEl.hidden = false;
      this.lightboxVideoEl.src = url;
    } else {
      this.lightboxVideoEl.pause();
      this.lightboxVideoEl.hidden = true;
      this.lightboxVideoEl.removeAttribute('src');
      this.lightboxImgEl.hidden = false;
      this.lightboxImgEl.src = url;
      this.lightboxImgEl.alt = item.filename;
    }

    const filter = getFilterById(item.filterId);
    const mp = item.width && item.height ? ((item.width * item.height) / 1_000_000).toFixed(1) : '—';
    const formatLabel = item.type === 'video' ? (item.mimeType.includes('mp4') ? 'MP4' : 'WebM') : item.mimeType === 'image/png' ? 'PNG (無劣化)' : 'JPEG';
    const ispTags = [];
    if (item.enhanced) ispTags.push('スマートHDR');
    if (item.framesUsed && item.framesUsed > 1) ispTags.push(`${item.framesUsed}フレーム合成`);
    if (ispTags.length === 0) {
      ispTags.push(item.filterId && item.filterId !== 'original' ? 'スタイル適用' : '標準 (ネイティブ)');
    }

    this.infoListEl.innerHTML = `
      <div class="info-row"><span>ファイル名</span><strong>${item.filename}</strong></div>
      <div class="info-row"><span>解像度</span><strong>${item.width} × ${item.height} (${mp} MP)</strong></div>
      <div class="info-row"><span>形式 / サイズ</span><strong>${formatLabel} · ${formatBytes(item.size)}</strong></div>
      <div class="info-row"><span>画質 / 補正</span><strong>${ispTags.join(' · ')}</strong></div>
      <div class="info-row"><span>フィルター / 比率</span><strong>${filter.name} · ${item.aspectRatio || '4:3'}</strong></div>
      ${item.type === 'video' ? `<div class="info-row"><span>再生時間</span><strong>${formatDuration(item.durationMs)}</strong></div>` : ''}
      <div class="info-row"><span>撮影日時</span><strong>${formatTimestamp(item.createdAt)}</strong></div>
    `;
  }

  toggleInfoDrawer() {
    this.infoDrawerEl.classList.toggle('is-open');
  }

  async _shareItemsOrFallback(items) {
    const res = await shareMediaItems(items);
    if (res.ok) {
      this.onToast?.('共有メニューを開きました（「画像を保存」でカメラロールに保存できます）');
      return;
    }
    if (res.aborted) return;

    // Fallback to direct download if Web Share API Level 2 is unavailable (e.g., desktop browsers)
    items.forEach((item, i) => {
      setTimeout(() => downloadMediaItem(item), i * 180);
    });
    const dummy = items.map((item) => new File([item.blob], item.filename, { type: item.mimeType }));
    if (!canShareFiles(dummy)) {
      this.onToast?.('この環境では共有メニュー非対応のため直接ダウンロードしました');
    }
  }

  async _shareCurrent() {
    const item = this.items[this.activeIndex];
    if (!item) return;
    await this._shareItemsOrFallback([item]);
  }

  _downloadCurrent() {
    const item = this.items[this.activeIndex];
    if (!item) return;
    downloadMediaItem(item);
    this.onToast?.(`${item.filename} を保存しました`);
  }

  async _deleteCurrent() {
    const item = this.items[this.activeIndex];
    if (!item) return;
    const confirmed = await this._askConfirm(
      'この項目を削除しますか？',
      'アプリ内ライブラリから削除されます（端末の写真アプリに保存済みの項目は消えません）。'
    );
    if (!confirmed) return;

    await deleteMediaItems([item.id]);
    await this.refresh();
    if (this.items.length === 0) {
      this.closeLightbox();
    } else {
      this.activeIndex = Math.min(this.activeIndex, this.items.length - 1);
      this._renderLightboxItem();
    }
    this.onToast?.('削除しました');
  }

  async _shareSelected() {
    const targets = this.items.filter((i) => this.selectedIds.has(i.id));
    if (!targets.length) return;
    await this._shareItemsOrFallback(targets);
  }

  _downloadSelected() {
    const targets = this.items.filter((i) => this.selectedIds.has(i.id));
    targets.forEach((item, i) => {
      setTimeout(() => downloadMediaItem(item), i * 180);
    });
    this.onToast?.(`${targets.length}件のダウンロードを開始しました`);
  }

  async _deleteSelected() {
    const ids = Array.from(this.selectedIds);
    if (!ids.length) return;
    const confirmed = await this._askConfirm(
      `${ids.length}件を削除しますか？`,
      '選択した写真・動画がアプリ内ライブラリから削除されます。'
    );
    if (!confirmed) return;

    await deleteMediaItems(ids);
    this.selectedIds.clear();
    this.selectMode = false;
    await this.refresh();
    this.onToast?.(`${ids.length}件を削除しました`);
  }

  _askConfirm(title, desc) {
    this.confirmTitleEl.textContent = title;
    this.confirmDescEl.textContent = desc;
    this.confirmOverlayEl.classList.add('is-open');
    this.confirmOverlayEl.setAttribute('aria-hidden', 'false');
    return new Promise((resolve) => {
      this._confirmResolver = resolve;
    });
  }

  _resolveConfirm(result) {
    this.confirmOverlayEl.classList.remove('is-open');
    this.confirmOverlayEl.setAttribute('aria-hidden', 'true');
    if (this._confirmResolver) {
      const fn = this._confirmResolver;
      this._confirmResolver = null;
      fn(result);
    }
  }
}
