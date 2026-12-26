import { type App, Modal, Platform, setIcon } from 'obsidian';
import type { Moment } from 'moment';
import { currentLocale, t } from './i18n';
import { readPreviewImage } from './image-blob';
import { notice } from './notice';
import {
  SHARE_CARD_THEMES,
  buildShareCardFileName,
  formatShareCardDate,
  formatShareCardDateParts,
  isShareCardThemeId,
  prepareShareCardContent,
  renderShareCardToCanvas,
  type LoadedShareImage,
  type PreparedShareCardContent,
  type ShareCardImageRef,
  type ShareCardOptions,
  type ShareCardThemeId,
} from './share-card';

const SHARE_CARD_PREFS_KEY = 'spark-memo-share-card-prefs-v1';

const DEFAULT_PREFS: ShareCardOptions = {
  theme: 'minimal',
  showTime: true,
  showLocation: true,
  showWatermark: true,
};

const THEME_LABEL_KEYS = {
  paper: 'shareCard.theme.paper',
  minimal: 'shareCard.theme.minimal',
  dark: 'shareCard.theme.dark',
  gradient: 'shareCard.theme.gradient',
} as const;

export interface ShareCardModalOptions {
  date: Moment;
  timestamp: string;
  text: string;
  sourcePath: string;
  accentColor: string;
}

function loadShareCardPrefs(): ShareCardOptions {
  try {
    const raw = window.localStorage.getItem(SHARE_CARD_PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_PREFS };
    const data = parsed as Record<string, unknown>;
    return {
      theme: isShareCardThemeId(data.theme) ? data.theme : DEFAULT_PREFS.theme,
      showTime: typeof data.showTime === 'boolean' ? data.showTime : DEFAULT_PREFS.showTime,
      showLocation: typeof data.showLocation === 'boolean' ? data.showLocation : DEFAULT_PREFS.showLocation,
      showWatermark: typeof data.showWatermark === 'boolean' ? data.showWatermark : DEFAULT_PREFS.showWatermark,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function saveShareCardPrefs(prefs: ShareCardOptions): void {
  try {
    window.localStorage.setItem(SHARE_CARD_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or sandbox failures.
  }
}

function decodeBlobToImage(blob: Blob): Promise<LoadedShareImage> {
  const url = URL.createObjectURL(blob);
  return new Promise<LoadedShareImage>((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ source: img, width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(t('preview.errorDecodeFailed')));
    };
    img.src = url;
  });
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error(t('preview.errorEncodeFailed')));
    }, 'image/png');
  });
}

/** Preview modal for exporting a single memo as a styled PNG share card. */
export class ShareCardModal extends Modal {
  private readonly opts: ShareCardModalOptions;
  private readonly prepared: PreparedShareCardContent;
  private prefs: ShareCardOptions;
  private loadedImages: LoadedShareImage[] = [];
  private imagesLoaded = false;
  private hasRendered = false;
  private cachedBlob: Blob | null = null;
  private pendingBlobPromise: Promise<Blob> | null = null;
  private renderSeq = 0;
  private copiedTimer: number | null = null;
  private disposed = false;

  private previewCanvasEl!: HTMLCanvasElement;
  private loadingEl!: HTMLElement;
  private themeButtons = new Map<ShareCardThemeId, HTMLButtonElement>();
  private copyBtn: HTMLButtonElement | null = null;
  private copyBtnLabel: HTMLElement | null = null;
  private copyBtnIcon: HTMLElement | null = null;
  private saveBtn!: HTMLButtonElement;
  private shareBtn: HTMLButtonElement | null = null;

  constructor(app: App, opts: ShareCardModalOptions) {
    super(app);
    this.opts = opts;
    this.prepared = prepareShareCardContent(opts.text);
    this.prefs = loadShareCardPrefs();
  }

  onOpen(): void {
    this.disposed = false;
    this.modalEl.addClass('jp-share-card-modal', 'jp-no-tooltip');
    this.titleEl.setText(t('shareCard.modalTitle'));

    const content = this.contentEl;
    content.empty();

    // 1. Live preview rendered directly on a persistent canvas for flicker-free updates.
    const previewWrap = content.createDiv({ cls: 'jp-share-card-preview-wrap' });
    this.loadingEl = previewWrap.createDiv({ cls: 'jp-share-card-loading', text: t('shareCard.rendering') });
    this.previewCanvasEl = createEl('canvas', {
      cls: 'jp-share-card-preview-canvas is-hidden',
      attr: { role: 'img', 'aria-label': t('shareCard.previewAlt') },
    });
    previewWrap.appendChild(this.previewCanvasEl);

    // 2. Theme selector row.
    const themesRow = content.createDiv({ cls: 'jp-share-card-themes' });
    for (const themeId of SHARE_CARD_THEMES) {
      const btn = themesRow.createEl('button', {
        cls: 'jp-share-theme-btn',
        attr: {
          type: 'button',
          'aria-pressed': this.prefs.theme === themeId ? 'true' : 'false',
        },
      });
      if (this.prefs.theme === themeId) btn.addClass('is-active');
      btn.createSpan({ cls: `jp-share-theme-swatch jp-share-theme-swatch--${themeId}` });
      btn.createSpan({ cls: 'jp-share-theme-label', text: t(THEME_LABEL_KEYS[themeId]) });
      btn.addEventListener('click', () => {
        if (this.prefs.theme === themeId) return;
        this.prefs = { ...this.prefs, theme: themeId };
        saveShareCardPrefs(this.prefs);
        this.syncThemeButtons();
        if (this.imagesLoaded) this.paintCanvasSync();
      });
      this.themeButtons.set(themeId, btn);
    }

    // 3. Metadata toggles row (hide Location toggle if memo has no location).
    const togglesRow = content.createDiv({ cls: 'jp-share-card-toggles' });
    this.createToggleChip(togglesRow, 'clock', t('shareCard.toggleTime'), this.prefs.showTime, () => {
      this.prefs = { ...this.prefs, showTime: !this.prefs.showTime };
      saveShareCardPrefs(this.prefs);
      if (this.imagesLoaded) this.paintCanvasSync();
      return this.prefs.showTime;
    });
    if (this.prepared.location !== null && this.prepared.location.name.length > 0) {
      this.createToggleChip(togglesRow, 'map-pin', t('shareCard.toggleLocation'), this.prefs.showLocation, () => {
        this.prefs = { ...this.prefs, showLocation: !this.prefs.showLocation };
        saveShareCardPrefs(this.prefs);
        if (this.imagesLoaded) this.paintCanvasSync();
        return this.prefs.showLocation;
      });
    }
    this.createToggleChip(togglesRow, 'sparkles', t('shareCard.toggleWatermark'), this.prefs.showWatermark, () => {
      this.prefs = { ...this.prefs, showWatermark: !this.prefs.showWatermark };
      saveShareCardPrefs(this.prefs);
      if (this.imagesLoaded) this.paintCanvasSync();
      return this.prefs.showWatermark;
    });

    // 4. Action buttons row.
    const actionsRow = content.createDiv({ cls: 'jp-share-card-actions' });
    const canShare = Platform.isMobile && typeof navigator !== 'undefined' && typeof navigator.share === 'function';
    if (canShare) {
      const shareBtn = actionsRow.createEl('button', {
        cls: 'jp-share-action-btn mod-cta',
        attr: { type: 'button' },
      });
      const iconEl = shareBtn.createSpan({ cls: 'jp-share-action-icon' });
      setIcon(iconEl, 'share-2');
      shareBtn.createSpan({ text: t('shareCard.shareImage') });
      shareBtn.disabled = true;
      shareBtn.addEventListener('click', () => {
        void this.shareCurrentImage();
      });
      this.shareBtn = shareBtn;
    } else {
      const copyBtn = actionsRow.createEl('button', {
        cls: 'jp-share-action-btn mod-cta',
        attr: { type: 'button' },
      });
      const iconEl = copyBtn.createSpan({ cls: 'jp-share-action-icon' });
      setIcon(iconEl, 'copy');
      const labelEl = copyBtn.createSpan({ text: t('shareCard.copyImage') });
      copyBtn.disabled = true;
      copyBtn.addEventListener('click', () => {
        void this.copyCurrentImage();
      });
      this.copyBtn = copyBtn;
      this.copyBtnIcon = iconEl;
      this.copyBtnLabel = labelEl;
    }

    const saveBtn = actionsRow.createEl('button', {
      cls: 'jp-share-action-btn',
      attr: { type: 'button' },
    });
    const saveIconEl = saveBtn.createSpan({ cls: 'jp-share-action-icon' });
    setIcon(saveIconEl, 'download');
    saveBtn.createSpan({ text: t('shareCard.saveImage') });
    saveBtn.disabled = true;
    saveBtn.addEventListener('click', () => {
      void this.saveCurrentImage();
    });
    this.saveBtn = saveBtn;

    if (this.prepared.images.length === 0) {
      this.imagesLoaded = true;
      this.loadingEl.hide();
      this.paintCanvasSync();
    } else {
      void this.loadAndPaintInitial();
    }
  }

  private createToggleChip(
    parent: HTMLElement,
    icon: string,
    label: string,
    initial: boolean,
    onToggle: () => boolean,
  ): HTMLButtonElement {
    const btn = parent.createEl('button', {
      cls: 'jp-share-toggle-btn',
      attr: { type: 'button', 'aria-pressed': initial ? 'true' : 'false' },
    });
    if (initial) btn.addClass('is-active');
    const iconEl = btn.createSpan({ cls: 'jp-share-toggle-icon' });
    setIcon(iconEl, icon);
    btn.createSpan({ text: label });
    btn.addEventListener('click', () => {
      const next = onToggle();
      btn.toggleClass('is-active', next);
      btn.setAttribute('aria-pressed', next ? 'true' : 'false');
    });
    return btn;
  }

  private syncThemeButtons(): void {
    for (const [id, btn] of this.themeButtons.entries()) {
      const active = this.prefs.theme === id;
      btn.toggleClass('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  private setActionsEnabled(enabled: boolean): void {
    if (this.copyBtn) this.copyBtn.disabled = !enabled;
    if (this.shareBtn) this.shareBtn.disabled = !enabled;
    if (this.saveBtn) this.saveBtn.disabled = !enabled;
  }

  private resolveVaultImagePath(ref: ShareCardImageRef): string | null {
    if (ref.kind !== 'vault') return null;
    const linked = this.app.metadataCache?.getFirstLinkpathDest(ref.src, this.opts.sourcePath);
    if (linked) return linked.path;
    const direct = this.app.vault.getAbstractFileByPath(ref.src);
    return direct ? direct.path : null;
  }

  private async ensureImagesLoaded(): Promise<void> {
    if (this.imagesLoaded) return;
    const results: LoadedShareImage[] = [];
    for (const ref of this.prepared.images) {
      try {
        const path = this.resolveVaultImagePath(ref);
        if (ref.kind === 'vault' && !path) continue;
        const blob = await readPreviewImage(this.app.vault, {
          src: ref.src,
          path: path ?? undefined,
        });
        results.push(await decodeBlobToImage(blob));
      } catch {
        // Skip unreadable images so the rest of the card still renders cleanly.
      }
    }
    this.loadedImages = results;
    this.imagesLoaded = true;
  }

  private async loadAndPaintInitial(): Promise<void> {
    await this.ensureImagesLoaded();
    if (this.disposed) return;
    this.paintCanvasSync();
  }

  private paintCanvasSync(): void {
    const seq = ++this.renderSeq;
    try {
      const dateObj = this.opts.date.toDate();
      const locale = currentLocale();
      renderShareCardToCanvas(this.previewCanvasEl, {
        dateLabel: formatShareCardDate(dateObj, locale),
        dateParts: formatShareCardDateParts(dateObj, locale),
        timestamp: this.opts.timestamp,
        content: this.prepared,
        images: this.loadedImages,
        options: this.prefs,
        accentColor: this.opts.accentColor,
        labels: {
          audioLabel: t('shareCard.audioAttachment'),
          emptyLabel: t('shareCard.emptyCard'),
          watermark: t('app.name'),
        },
      });
    } catch (err) {
      const msg =
        err instanceof Error && err.message === 'CANVAS_UNAVAILABLE'
          ? t('preview.errorCanvasUnavailable')
          : err instanceof Error
            ? err.message
            : String(err);
      if (!this.hasRendered) {
        this.loadingEl.setText(t('shareCard.renderFailed', { error: msg }));
      }
      notice(t('shareCard.renderFailed', { error: msg }));
      return;
    }

    this.hasRendered = true;
    this.loadingEl.hide();
    this.previewCanvasEl.removeClass('is-hidden');
    this.setActionsEnabled(true);

    this.cachedBlob = null;
    const blobPromise = canvasToPngBlob(this.previewCanvasEl).then(blob => {
      if (!this.disposed && seq === this.renderSeq) {
        this.cachedBlob = blob;
      }
      return blob;
    });
    void blobPromise.catch(() => {});
    this.pendingBlobPromise = blobPromise;
  }

  private async resolveCurrentBlob(): Promise<Blob | null> {
    if (this.cachedBlob) return this.cachedBlob;
    if (this.pendingBlobPromise !== null) {
      const blob = await this.pendingBlobPromise;
      return this.disposed ? null : blob;
    }
    if (this.hasRendered) {
      return canvasToPngBlob(this.previewCanvasEl);
    }
    return null;
  }

  private getFileName(): string {
    return buildShareCardFileName(this.opts.date.format('YYYY-MM-DD'), this.opts.timestamp);
  }

  private async copyCurrentImage(): Promise<void> {
    try {
      const blob = await this.resolveCurrentBlob();
      if (!blob) return;
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      notice(t('notice.imageCopied'));
      if (this.copyBtnLabel && this.copyBtnIcon) {
        this.copyBtnLabel.setText(t('shareCard.copied'));
        setIcon(this.copyBtnIcon, 'check');
        if (this.copiedTimer !== null) window.clearTimeout(this.copiedTimer);
        this.copiedTimer = window.setTimeout(() => {
          this.copiedTimer = null;
          if (this.disposed || !this.copyBtnLabel || !this.copyBtnIcon) return;
          this.copyBtnLabel.setText(t('shareCard.copyImage'));
          setIcon(this.copyBtnIcon, 'copy');
        }, 1600);
      }
    } catch (err) {
      notice(t('notice.imageCopyFailed', { error: err instanceof Error ? err.message : String(err) }));
    }
  }

  private async saveCurrentImage(): Promise<void> {
    try {
      const blob = await this.resolveCurrentBlob();
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const anchor = createEl('a');
      anchor.href = url;
      anchor.download = this.getFileName();
      activeDocument.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      notice(t('notice.imageSaved'));
    } catch (err) {
      notice(t('notice.imageSaveFailed', { error: err instanceof Error ? err.message : String(err) }));
    }
  }

  private async shareCurrentImage(): Promise<void> {
    const fileName = this.getFileName();
    try {
      const blob = await this.resolveCurrentBlob();
      if (!blob) return;
      const file = new File([blob], fileName, { type: 'image/png' });
      const nav = navigator as Navigator & {
        canShare?: (data: ShareData) => boolean;
      };
      if (typeof nav.share === 'function' && (!nav.canShare || nav.canShare({ files: [file] }))) {
        await nav.share({ files: [file], title: fileName });
        return;
      }
      await this.saveCurrentImage();
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      notice(t('shareCard.shareFailed', { error: err instanceof Error ? err.message : String(err) }));
    }
  }

  onClose(): void {
    this.disposed = true;
    this.renderSeq += 1;
    if (this.copiedTimer !== null) {
      window.clearTimeout(this.copiedTimer);
      this.copiedTimer = null;
    }
    this.cachedBlob = null;
    this.pendingBlobPromise = null;
    this.hasRendered = false;
    this.loadedImages = [];
    this.themeButtons.clear();
    this.contentEl.empty();
  }
}
