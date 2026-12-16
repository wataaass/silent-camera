import {
  listMediaItems,
  countMediaItems,
  deleteMediaItems,
  getMediaBlob,
  hydrateMediaItems,
  markMediaSaved,
  setMediaFavorite,
  shareMediaItems,
  downloadMediaItem,
  formatBytes,
  formatTimestamp,
  formatDuration,
  canShareFiles,
} from './storage.js';
import { getFilterById } from './filters.js';

export class GalleryController {
  constructor({ onLibraryChange, onQuickUpdate, onToast, onExportItems, onOcrItems, onCorrectItem, onRegionOcrItem }) {
    this.onLibraryChange = onLibraryChange;
    this.onOcrItems = onOcrItems;
    this.onCorrectItem = onCorrectItem;
    this.onRegionOcrItem = onRegionOcrItem;
    this.onExportItems = onExportItems;
    this.onQuickUpdate = onQuickUpdate;
    this.onToast = onToast;

    this.modalEl = document.getElementById('gallery-modal');
    this.closeBtn = document.getElementById('gallery-close-btn');
    this.selectBtn = document.getElementById('gallery-select-btn');
    this.summaryEl = document.getElementById('gallery-summary-text');
    this.unsavedBarEl = document.getElementById('gallery-unsaved-bar');
    this.unsavedLabelEl = document.getElementById('gallery-unsaved-label');
    this.saveUnsavedBtn = document.getElementById('gallery-save-unsaved-btn');
    this.gridEl = document.getElementById('gallery-grid');
    this.emptyEl = document.getElementById('gallery-empty');
    this.gridActionsEl = document.getElementById('gallery-grid-actions');
    this.gridShareBtn = document.getElementById('gallery-grid-share-btn');
    this.gridDownloadBtn = document.getElementById('gallery-grid-download-btn');
    this.gridPdfBtn = document.getElementById('gallery-grid-pdf-btn');
    this.gridDeleteBtn = document.getElementById('gallery-grid-delete-btn');

    // Lightbox elements
    this.lightboxEl = document.getElementById('lightbox-view');
    this.lightboxBackBtn = document.getElementById('lightbox-back-btn');
    this.lightboxCounterEl = document.getElementById('lightbox-counter');
    this.lightboxInfoBtn = document.getElementById('lightbox-info-btn');
    this.lightboxFavBtn = document.getElementById('lightbox-fav-btn');
    this.lightboxOcrBtn = document.getElementById('lightbox-ocr-btn');
    this.lightboxScanBtn = document.getElementById('lightbox-scan-btn');
    this.lightboxRegionBtn = document.getElementById('lightbox-region-btn');
    this.lightboxTextBtn = document.getElementById('lightbox-text-btn');
    this.lightboxTextMenu = document.getElementById('lightbox-text-menu');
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

    this.items = []; // 今のフィルターで見えている項目（グリッド・ライトボックス・選択はこれが対象）
    this.allItems = []; // ライブラリの全項目
    this.filter = 'all'; // 'all' | 'photo' | 'video' | 'fav'
    this.filterBarEl = document.getElementById('gallery-filter-bar');
    this.emptyTextEl = document.getElementById('gallery-empty-text');
    this.selectMode = false;
    this.selectedIds = new Set();
    this.activeIndex = -1;
    this.isZoomed = false;
    this.lightboxScale = 1;
    this._thumbUrls = [];
    this._activeMediaUrl = null;
    this._activeBlob = null;
    this._lightboxReqId = 0;
    this._confirmResolver = null;

    this._bindEvents();
  }

  _bindEvents() {
    this.closeBtn.addEventListener('click', () => {
      if (this.selectMode) {
        this.toggleSelectAll();
      } else {
        this.close();
      }
    });
    this.selectBtn.addEventListener('click', () => this.toggleSelectMode());
    this.filterBarEl?.addEventListener('click', (e) => {
      const btn = e.target.closest('.gallery-filter-btn');
      if (btn) this.setFilter(btn.dataset.filter);
    });
    this.saveUnsavedBtn?.addEventListener('click', () => this._shareUnsaved());

    this.gridShareBtn.addEventListener('click', () => this._shareSelected());
    this.gridDownloadBtn.addEventListener('click', () => this._downloadSelected());
    this.gridDeleteBtn.addEventListener('click', () => this._deleteSelected());

    this.lightboxBackBtn.addEventListener('click', () => this.closeLightbox());
    this.lightboxInfoBtn.addEventListener('click', () => this.toggleInfoDrawer());
    this.lightboxFavBtn?.addEventListener('click', () => this._toggleFavoriteCurrent());
    // 文字の機能はひとつのメニューにまとめている。項目を選んだら閉じてから実行する
    this.lightboxTextBtn?.addEventListener('click', () => this._setTextMenu(!this._textMenuOpen));
    this.lightboxTextMenu?.querySelectorAll('[data-text-menu-close], .text-menu-item').forEach((el) => {
      el.addEventListener('click', () => this._setTextMenu(false));
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this._textMenuOpen) {
        e.stopPropagation();
        this._setTextMenu(false);
      }
    }, true);
    this.lightboxOcrBtn?.addEventListener('click', () => {
      const item = this.items[this.activeIndex];
      if (item && item.type !== 'video') this.onOcrItems?.([item]);
    });
    this.lightboxRegionBtn?.addEventListener('click', () => {
      const item = this.items[this.activeIndex];
      if (item && item.type !== 'video') this.onRegionOcrItem?.(item);
    });
    this.lightboxScanBtn?.addEventListener('click', () => {
      const item = this.items[this.activeIndex];
      if (item && item.type !== 'video') this.onCorrectItem?.(item);
    });
    this.gridPdfBtn?.addEventListener('click', () => {
      // 撮った順（古い順）にページを並べる
      const targets = this.items
        .filter((i) => this.selectedIds.has(i.id) && i.type !== 'video')
        .sort((a, b) => a.createdAt - b.createdAt);
      if (!targets.length) {
        this.onToast?.('PDF にできるのは写真だけです');
        return;
      }
      this.onOcrItems?.(targets);
    });
    this.lightboxPrevBtn.addEventListener('click', () => this.stepLightbox(-1));
    this.lightboxNextBtn.addEventListener('click', () => this.stepLightbox(1));

    this.lightboxShareBtn.addEventListener('click', () => this._shareCurrent());
    this.lightboxDownloadBtn.addEventListener('click', () => this._downloadCurrent());
    this.lightboxDeleteBtn.addEventListener('click', () => this._deleteCurrent());

    // Double tap / double click zoom toggle (1x <-> 2.2x) on lightbox image
    let lastTap = 0;
    let wasPinchSession = false;
    this.lightboxImgEl.addEventListener('click', () => {
      if (wasPinchSession) return;
      const now = Date.now();
      if (now - lastTap < 300) {
        const nextScale = this.lightboxScale > 1.05 ? 1 : 2.2;
        this._applyLightboxTransform(nextScale);
      }
      lastTap = now;
    });

    // Touch gestures in lightbox: 2-finger pinch zoom (1x..4x), horizontal swipe step, swipe-down to close
    let touchStartX = 0;
    let touchStartY = 0;
    let isPinching = false;
    let pinchStartDist = 0;
    let pinchStartScale = 1;

    const getTouchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

    this.lightboxStageEl.addEventListener(
      'touchstart',
      (e) => {
        const activeItem = this.items[this.activeIndex];
        if (e.touches.length === 2 && activeItem?.type !== 'video') {
          isPinching = true;
          wasPinchSession = true;
          pinchStartDist = getTouchDist(e.touches[0], e.touches[1]);
          pinchStartScale = this.lightboxScale || 1;
          this.lightboxImgEl.classList.add('is-pinching');
          return;
        }
        if (e.touches.length === 1 && !wasPinchSession) {
          touchStartX = e.touches[0].clientX;
          touchStartY = e.touches[0].clientY;
        }
      },
      { passive: true }
    );

    this.lightboxStageEl.addEventListener(
      'touchmove',
      (e) => {
        if (isPinching && e.touches.length === 2 && pinchStartDist > 0) {
          e.preventDefault();
          const dist = getTouchDist(e.touches[0], e.touches[1]);
          const nextScale = Math.max(1, Math.min(4, pinchStartScale * (dist / pinchStartDist)));
          this._applyLightboxTransform(nextScale);
        }
      },
      { passive: false }
    );

    const endStageTouch = (e) => {
      if (isPinching && e.touches.length < 2) {
        isPinching = false;
        pinchStartDist = 0;
        this.lightboxImgEl.classList.remove('is-pinching');
        if (this.lightboxScale < 1.08) {
          this._applyLightboxTransform(1);
        }
      }

      if (e.touches.length === 0) {
        if (wasPinchSession) {
          setTimeout(() => {
            wasPinchSession = false;
          }, 80);
          return;
        }
        if (this.lightboxScale <= 1.05 && e.changedTouches.length === 1) {
          const dx = e.changedTouches[0].clientX - touchStartX;
          const dy = e.changedTouches[0].clientY - touchStartY;
          if (dy > 85 && dy > Math.abs(dx) * 1.5) {
            this.closeLightbox();
            return;
          }
          if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.4) {
            this.stepLightbox(dx < 0 ? 1 : -1);
          }
        }
      }
    };

    this.lightboxStageEl.addEventListener('touchend', endStageTouch, { passive: true });
    this.lightboxStageEl.addEventListener('touchcancel', endStageTouch, { passive: true });

    this.confirmCancelBtn.addEventListener('click', () => this._resolveConfirm(false));
    this.confirmOkBtn.addEventListener('click', () => this._resolveConfirm(true));
    this.confirmOverlayEl.addEventListener('click', (e) => {
      if (e.target === this.confirmOverlayEl) this._resolveConfirm(false);
    });
  }

  _applyLightboxTransform(scale) {
    const clamped = Math.max(1, Math.min(4, scale || 1));
    this.lightboxScale = clamped;
    this.isZoomed = clamped > 1.05;
    this.lightboxImgEl.classList.toggle('is-zoomed', this.isZoomed);
    this.lightboxImgEl.style.transform = clamped > 1.01 ? `scale(${clamped.toFixed(3)})` : '';
  }

  isOpen() {
    return this.modalEl.classList.contains('is-open');
  }

  async open({ openLatest = false } = {}) {
    await this.refresh({ opening: true });
    this.modalEl.classList.add('is-open');
    this.modalEl.setAttribute('aria-hidden', 'false');
    if (openLatest && this.items.length > 0) {
      await this.openLightbox(0);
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

  async refresh({ opening = false, notify = true } = {}) {
    this.allItems = await listMediaItems();
    this._applyFilter();
    // 起動時はカメラ画面のサムネイルだけ。グリッドは開くときに組み立てる。
    if (opening || this.isOpen()) this._renderGrid();
    if (notify && typeof this.onLibraryChange === 'function') {
      this.onLibraryChange(this.allItems);
    }
  }

  _applyFilter() {
    const f = this.filter;
    this.items =
      f === 'photo'
        ? this.allItems.filter((i) => i.type !== 'video')
        : f === 'video'
          ? this.allItems.filter((i) => i.type === 'video')
          : f === 'fav'
            ? this.allItems.filter((i) => i.favorite)
            : this.allItems.slice();
  }

  setFilter(filter) {
    const next = ['all', 'photo', 'video', 'fav'].includes(filter) ? filter : 'all';
    if (next === this.filter) return;
    this.filter = next;
    this.selectedIds.clear();
    this.filterBarEl?.querySelectorAll('.gallery-filter-btn').forEach((btn) => {
      const on = btn.dataset.filter === next;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    this._applyFilter();
    this._renderGrid();
    this._updateUnsavedBar();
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

  _updateUnsavedBar() {
    if (!this.unsavedBarEl) return;
    const unsavedCount = this.allItems.reduce((acc, item) => acc + (item.savedToPhotos ? 0 : 1), 0);
    if (this.unsavedLabelEl) {
      this.unsavedLabelEl.textContent = `未保存 ${unsavedCount}件`;
    }
    this.unsavedBarEl.hidden = this.selectMode || unsavedCount === 0;
  }

  _createSavedBadgeEl() {
    const savedBadge = document.createElement('span');
    savedBadge.className = 'gallery-saved-badge';
    savedBadge.title = '写真アプリに保存済み';
    savedBadge.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
    return savedBadge;
  }

  _createFavBadgeEl() {
    const favBadge = document.createElement('span');
    favBadge.className = 'gallery-fav-badge';
    favBadge.title = 'お気に入り（自動削除されません）';
    favBadge.textContent = '♥';
    return favBadge;
  }

  _syncFavButton() {
    if (!this.lightboxFavBtn) return;
    const item = this.items[this.activeIndex];
    const on = Boolean(item?.favorite);
    this.lightboxFavBtn.classList.toggle('is-active', on);
    this.lightboxFavBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    this.lightboxFavBtn.setAttribute('aria-label', on ? 'お気に入りを解除' : 'お気に入りに追加');
  }

  async _toggleFavoriteCurrent() {
    const item = this.items[this.activeIndex];
    if (!item) return;
    const next = !item.favorite;
    await setMediaFavorite(item.id, next);
    item.favorite = next;
    this._syncFavButton();
    const cell = this.gridEl.querySelector(`.gallery-cell[data-id="${CSS.escape(item.id)}"]`);
    if (cell) {
      cell.querySelector('.gallery-fav-badge')?.remove();
      if (next) cell.appendChild(this._createFavBadgeEl());
    }
    this.onToast?.(next ? '♥ お気に入りに追加（自動削除されません）' : 'お気に入りを解除しました');
  }

  /**
   * Called after items were exported (shared / downloaded). Marks them saved,
   * lets the app run post-export handling (auto-delete), then shows one toast.
   */
  async _finishExport(items, message) {
    await this._markSavedAndRefresh(items);
    let result = null;
    if (typeof this.onExportItems === 'function') {
      try {
        result = await this.onExportItems(items);
      } catch (err) {
        console.warn('post-export handling failed', err);
      }
    }
    let text = message || '';
    if (result && result.deleted > 0) {
      const keptNote = result.kept > 0 ? `（♥ ${result.kept}件は残しました）` : '';
      text = `${text ? `${text} · ` : ''}アプリ内から${result.deleted}件を削除${keptNote}`;
    }
    if (text) this.onToast?.(text);
  }

  /** Re-sync grid / lightbox / selection after items were removed outside the gallery. */
  async syncAfterRemoval() {
    const lightboxOpen = this.activeIndex >= 0;
    const activeId = lightboxOpen ? this.items[this.activeIndex]?.id : null;
    const prevIndex = this.activeIndex;
    this.allItems = await listMediaItems();
    this._applyFilter();
    const liveIds = new Set(this.items.map((i) => i.id));
    for (const id of Array.from(this.selectedIds)) {
      if (!liveIds.has(id)) this.selectedIds.delete(id);
    }
    if (this.selectMode && this.items.length === 0) this.selectMode = false;
    this._renderGrid();
    this._updateUnsavedBar();
    if (typeof this.onLibraryChange === 'function') {
      this.onLibraryChange(this.allItems);
    }
    if (!lightboxOpen) return;
    if (this.items.length === 0) {
      this.closeLightbox();
      return;
    }
    if (activeId && liveIds.has(activeId)) {
      this.activeIndex = this.items.findIndex((i) => i.id === activeId);
      this._syncFavButton();
      this.lightboxCounterEl.textContent = `${this.activeIndex + 1} / ${this.items.length}`;
      this.lightboxPrevBtn.disabled = this.activeIndex <= 0;
      this.lightboxNextBtn.disabled = this.activeIndex >= this.items.length - 1;
      return;
    }
    this.activeIndex = Math.min(prevIndex, this.items.length - 1);
    await this._renderLightboxItem();
  }

  async _markSavedAndRefresh(items) {
    const ids = (items || []).map((i) => i?.id).filter(Boolean);
    if (!ids.length) return;
    await markMediaSaved(ids);
    const idSet = new Set(ids);
    for (const item of this.allItems) {
      if (idSet.has(item.id)) {
        item.savedToPhotos = true;
      }
    }
    this.gridEl.querySelectorAll('.gallery-cell').forEach((cell) => {
      if (idSet.has(cell.dataset.id) && !cell.querySelector('.gallery-saved-badge')) {
        cell.appendChild(this._createSavedBadgeEl());
      }
    });
    this._updateUnsavedBar();
  }

  _renderGrid() {
    this._revokeThumbUrls();
    this.gridEl.innerHTML = '';

    const totalBytes = this.allItems.reduce((sum, item) => sum + (item.size || 0), 0);
    const filterLabel = { photo: '写真', video: '動画', fav: '♥' }[this.filter];
    this.summaryEl.textContent =
      this.allItems.length === 0
        ? 'ライブラリは空です'
        : filterLabel
          ? `${filterLabel} ${this.items.length}件 / 全${this.allItems.length}件 · ${formatBytes(totalBytes)}`
          : `${this.allItems.length}件 · ${formatBytes(totalBytes)}`;

    this.emptyEl.hidden = this.items.length > 0;
    if (this.emptyTextEl) {
      this.emptyTextEl.textContent =
        this.allItems.length === 0
          ? '撮影した写真や無音ビデオがここに保存されます'
          : {
              photo: '写真はありません',
              video: '動画はありません',
              fav: '♥ お気に入りはまだありません。写真を開いて右上の ♥ を押すと追加できます',
            }[this.filter] || '表示できる項目はありません';
    }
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

      if (item.savedToPhotos) {
        cell.appendChild(this._createSavedBadgeEl());
      }

      if (item.favorite) {
        cell.appendChild(this._createFavBadgeEl());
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

  toggleSelectAll() {
    if (!this.selectMode || this.items.length === 0) return;
    const allSelected = this.selectedIds.size >= this.items.length;
    this.selectedIds.clear();
    if (!allSelected) {
      this.items.forEach((item) => this.selectedIds.add(item.id));
    }
    this.gridEl.querySelectorAll('.gallery-cell').forEach((cell) => {
      cell.classList.toggle('is-selected', this.selectedIds.has(cell.dataset.id));
    });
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
    if (this.selectMode) {
      const allSelected = this.items.length > 0 && this.selectedIds.size >= this.items.length;
      this.closeBtn.textContent = allSelected ? '選択解除' : 'すべて選択';
    } else {
      this.closeBtn.textContent = '閉じる';
    }
    this.selectBtn.textContent = this.selectMode ? 'キャンセル' : '選択';
    this.gridActionsEl.hidden = !this.selectMode;
    const count = this.selectedIds.size;
    this.gridShareBtn.disabled = count === 0;
    this.gridDownloadBtn.disabled = count === 0;
    if (this.gridPdfBtn) this.gridPdfBtn.disabled = count === 0;
    this.gridDeleteBtn.disabled = count === 0;
    this.gridShareBtn.textContent = count > 0 ? `保存 / 共有 (${count})` : '保存 / 共有';
    this.gridDeleteBtn.textContent = count > 0 ? `削除 (${count})` : '削除';
    this._updateUnsavedBar();
  }

  async openLightbox(index) {
    if (index < 0 || index >= this.items.length) return;
    this.activeIndex = index;
    this._applyLightboxTransform(1);
    this.infoDrawerEl.classList.remove('is-open');
    this.lightboxEl.classList.add('is-open');
    this.lightboxEl.setAttribute('aria-hidden', 'false');
    await this._renderLightboxItem();
  }

  /** 拡大表示中なら、その写真に切り替える（一覧が増えて番号がずれたとき用） */
  async showItemById(id) {
    if (!this.lightboxEl.classList.contains('is-open')) return;
    const index = this.items.findIndex((i) => i.id === id);
    if (index >= 0) await this.openLightbox(index);
  }

  _setTextMenu(open) {
    if (!this.lightboxTextMenu) return;
    this._textMenuOpen = Boolean(open);
    this.lightboxTextMenu.hidden = !this._textMenuOpen;
    this.lightboxTextBtn?.setAttribute('aria-expanded', this._textMenuOpen ? 'true' : 'false');
    if (this._textMenuOpen) this.lightboxTextMenu.querySelector('.text-menu-item')?.focus();
  }

  closeLightbox() {
    this._setTextMenu(false);
    this._lightboxReqId += 1;
    this.lightboxVideoEl.pause();
    this.lightboxVideoEl.removeAttribute('src');
    this._revokeActiveMediaUrl();
    this._activeBlob = null;
    this.activeIndex = -1;
    this._applyLightboxTransform(1);
    this.infoDrawerEl.classList.remove('is-open');
    this.lightboxEl.classList.remove('is-open');
    this.lightboxEl.setAttribute('aria-hidden', 'true');
  }

  async stepLightbox(delta) {
    if (this.items.length === 0) return;
    const next = this.activeIndex + delta;
    if (next < 0 || next >= this.items.length) return;
    this.activeIndex = next;
    this._applyLightboxTransform(1);
    await this._renderLightboxItem();
  }

  async _renderLightboxItem() {
    const item = this.items[this.activeIndex];
    if (!item) return;

    const reqId = ++this._lightboxReqId;
    this._revokeActiveMediaUrl();
    this._activeBlob = null;
    this.lightboxImgEl.classList.remove('is-pinching');
    this._applyLightboxTransform(1);

    this.lightboxCounterEl.textContent = `${this.activeIndex + 1} / ${this.items.length}`;
    this.lightboxPrevBtn.disabled = this.activeIndex <= 0;
    this.lightboxNextBtn.disabled = this.activeIndex >= this.items.length - 1;
    this._syncFavButton();
    if (this.lightboxTextBtn) this.lightboxTextBtn.hidden = item.type === 'video';
    if (item.type === 'video') this._setTextMenu(false);

    const filter = getFilterById(item.filterId);
    const mp = item.width && item.height ? ((item.width * item.height) / 1_000_000).toFixed(1) : '—';
    const formatLabel =
      item.type === 'video'
        ? item.mimeType.includes('mp4')
          ? 'MP4'
          : 'WebM'
        : item.mimeType === 'image/png'
          ? 'PNG (無劣化)'
          : 'JPEG';
    const ispTags = [];
    if (item.enhanced) ispTags.push('スマートHDR');
    if (item.night && item.framesUsed > 1) ispTags.push(`ナイトモード（${item.framesUsed}コマを重ねて合成）`);
    else if (item.framesUsed && item.framesUsed > 1) ispTags.push(`${item.framesUsed}フレーム合成`);
    if (item.bestShotFrames && item.bestShotFrames > 1) ispTags.push(`ベストショット（${item.bestShotFrames}枚から選択）`);
    if (item.docCorrected) ispTags.push('台形補正');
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

    const blob = item.blob || (await getMediaBlob(item.id));
    if (reqId !== this._lightboxReqId || !this.lightboxEl.classList.contains('is-open')) {
      return;
    }
    if (!blob) return;

    this._activeBlob = blob;
    const url = URL.createObjectURL(blob);
    this._activeMediaUrl = url;

    if (item.type === 'video') {
      this.lightboxImgEl.hidden = true;
      this.lightboxImgEl.removeAttribute('src');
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
  }

  toggleInfoDrawer() {
    this.infoDrawerEl.classList.toggle('is-open');
  }

  async _shareItemsOrFallback(items) {
    const res = await shareMediaItems(items);
    if (res.ok) {
      await this._finishExport(res.hydrated || items, '共有しました');
      return;
    }
    if (res.aborted) return;

    // Fallback to direct download if Web Share API Level 2 is unavailable (e.g., desktop browsers)
    const hydrated = res.hydrated || (await hydrateMediaItems(items));
    const valid = hydrated.filter((t) => t && t.blob);
    valid.forEach((item, i) => {
      setTimeout(() => downloadMediaItem(item), i * 180);
    });
    if (!valid.length) return;
    const dummy = valid.map((item) => new File([item.blob], item.filename, { type: item.mimeType }));
    const note = !canShareFiles(dummy) ? 'この環境では共有メニュー非対応のため直接ダウンロードしました' : '';
    await this._finishExport(valid, note);
  }

  async _shareCurrent() {
    const item = this.items[this.activeIndex];
    if (!item) return;
    const target = this._activeBlob ? { ...item, blob: this._activeBlob } : item;
    await this._shareItemsOrFallback([target]);
  }

  async _shareUnsaved() {
    const targets = this.allItems.filter((i) => !i.savedToPhotos);
    if (!targets.length) {
      this.onToast?.('未保存の写真・動画はありません');
      return;
    }
    await this._shareItemsOrFallback(targets);
  }

  async _downloadCurrent() {
    const item = this.items[this.activeIndex];
    if (!item) return;
    const blob = this._activeBlob || item.blob || (await getMediaBlob(item.id));
    if (!blob) return;
    downloadMediaItem({ ...item, blob });
    await this._finishExport([item], `${item.filename} を保存しました`);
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
      await this._renderLightboxItem();
    }
    this.onToast?.('削除しました');
  }

  async _shareSelected() {
    const targets = this.items.filter((i) => this.selectedIds.has(i.id));
    if (!targets.length) return;
    await this._shareItemsOrFallback(targets);
  }

  async _downloadSelected() {
    const targets = this.items.filter((i) => this.selectedIds.has(i.id));
    if (!targets.length) return;
    const hydrated = (await hydrateMediaItems(targets)).filter((t) => t && t.blob);
    hydrated.forEach((item, i) => {
      setTimeout(() => downloadMediaItem(item), i * 180);
    });
    if (!hydrated.length) return;
    await this._finishExport(hydrated, `${hydrated.length}件のダウンロードを開始しました`);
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

  askConfirm(title, desc, okLabel) {
    return this._askConfirm(title, desc, okLabel);
  }

  isConfirmOpen() {
    return this.confirmOverlayEl.classList.contains('is-open');
  }

  cancelConfirm() {
    this._resolveConfirm(false);
  }

  _askConfirm(title, desc, okLabel = '削除する') {
    // 前の確認がまだ開いていたら「キャンセル」で閉じてから新しい確認を出す
    if (this._confirmResolver) {
      const prev = this._confirmResolver;
      this._confirmResolver = null;
      prev(false);
    }
    this.confirmOkBtn.textContent = okLabel;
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
