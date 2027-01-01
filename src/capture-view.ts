/**
 * Quick-capture sidebar view.
 *
 * Layout:
 *   1. Toolbar — refresh + sort toggle
 *   2. Input card — multi-line textarea + NOTE submit button (always
 *      writes to today)
 *   3. Timeline — continuous-scroll stream of days. Today is rendered at
 *      the top; scrolling near the bottom auto-loads earlier non-empty
 *      days. Each day is a sub-section: date header node + its entries.
 *
 * Reads daily notes (via obsidian-daily-notes-interface) and renders the
 * `## Journal` section of each day. Submitting writes `- HH:MM text` to
 * today's file, creating the file or heading if needed.
 */

import { bindMobileMenu, guardMobileMenu } from './mobile-context-menu';
import { createMoment } from './moment';
import type { Moment } from 'moment';
import { createPcmCapture, type PcmCapture } from './pcm-capture';
import {
  Component,
  FuzzySuggestModal,
  ItemView,
  MarkdownRenderer,
  MarkdownView,
  Menu,
  Modal,
  Platform,
  Scope,
  TFile,
  WorkspaceLeaf,
  getAllTags,
  normalizePath,
  requestUrl,
  setIcon,
} from 'obsidian';
import {
  appHasDailyNotesPluginLoaded,
  getAllDailyNotes,
  getDailyNote,
  getDateFromFile,
} from 'obsidian-daily-notes-interface';

import {
  JournalEntry,
  TAG_TOKEN_RE,
  deleteEntryFromSection,
  extractAudioEmbeds,
  extractFileEmbeds,
  extractImageEmbeds,
  findSection,
  formatTimeHHMM,
  generateTimestamp,
  isContinuationLine,
  parseJournalEntries,
  rankEmptyQueryTagSuggestions,
  recordRecentTags,
  removeAudioEmbedsFromEntry,
  replaceEntryTextInSection,
  rewriteRecentTags,
  rewriteTagsInSection,
  splitMarkdownBlocks,
  stripAttachmentEmbeds,
  updateEntryLocationName,
} from './section';
import {
  CLUSTER_RADIUS_PX,
  LAKES_PATH,
  MAP_DETAIL_ZOOM,
  MAP_MAX_ZOOM,
  MAP_MIN_ZOOM,
  VIEW_H,
  VIEW_TOP,
  WORLD_ASPECT,
  WORLD_W,
  type MapPinchSession,
  beginPinchSession,
  buildSites,
  clusterSites,
  commitPinchSession,
  dotRadius,
  hoverRadius,
  panPinchSession,
  pickCenterLon,
  pickClusterLabelName,
  pickClusterLabels,
  rebasePinchSession,
  updatePinchZoom,
} from './map-view';
import { LAND_PATH } from './land-data';
import { ZenBackdrop, ZenLocation, runZenTransition } from './zen-presentation';
import { CapturePlaceholder } from './capture-placeholder';
import {
  type CaptureComposerHandle,
  type CaptureInputElement,
  createCaptureComposer,
} from './capture-composer';
import type { MarkdownFormatAction } from './markdown-editing';
import { isPosInFencedCode } from './markdown-live-preview';
import {
  getMentionFileBadge,
  isMentionableVaultFile,
  pickReferencePillIcon,
  enhanceNoteReferencePills,
} from './note-reference-pills';
import { isKodaEnabled } from './myclaudian-bridge';
import { enhanceTagPills } from './tag-pills';
import { EXIF_HEADER_MAX_BYTES, type ExifGpsCoordinate, readExifMetadata } from './exif';
import { reverseGeocodeCity } from './geocode';
import { compressImageFile } from './image-compression';
import { readPreviewImage } from './image-blob';
import {
  YearStats,
  AllTimeStats,
  computeYearStats,
  computeAllTimeStats,
  formatWordCount,
  getHeatmapLevel,
} from './stats';
import type SparkMemoPlugin from './main';
import { t, currentLocale } from './i18n';
import type { TranslationKey } from './locales/en';
import { LANGUAGE_PROFILES } from './languages';
import { notice } from './notice';
import { isMyClaudianAvailable, openMemoInMyClaudian } from './myclaudian-bridge';
import {
  extractPrimaryBasenameFromConflict,
  planConflictMerge,
} from './conflict-merge';
import {
  buildRandomDayQueue,
  findMatchingEntry,
  pickRandomEntry,
  recordRecentRandomKey,
  selectOnThisDayItems,
  sortEntriesChronologically,
} from './search-rewind';
import {
  type EntryThreadMeta,
  type ThreadGroup,
  type ThreadIndex,
  appendThreadMetadataToText,
  attachFollowUpToEntryInSection,
  buildThreadIndex,
  ensureEntryBlockIdInSection,
  extractThreadMetadata,
  isEntryAlreadyLinkedInThread,
  makeThreadEntryKey,
  makeThreadKey,
} from './threads';
import { ShareCardModal } from './share-card-modal';

export const CAPTURE_VIEW_TYPE = 'spark-memo-capture-view';

/** Delay until shortly after local midnight, capped at 60s so sleep/wake stays bounded. */
export function computeNextRolloverDelay(now: Date = new Date()): number {
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 250);
  const msUntilMidnight = Math.max(1000, nextMidnight.getTime() - now.getTime());
  return Math.min(msUntilMidnight, 60_000);
}

/** Guard against minimal Moment test doubles that only stub `{ year() }`. */
function safeTodayMoment(): Moment | null {
  const raw: unknown = createMoment();
  if (raw !== null && typeof raw === 'object' && 'startOf' in raw && typeof raw.startOf === 'function') {
    return (raw as Moment).startOf('day');
  }
  return null;
}

/**
 * Which "delete" action the context menu picked. Surfacing this as a type
 * (instead of two booleans) keeps `executeDelete` and the confirm modal
 * exhaustive — adding a fourth mode in the future will fail to type-check
 * any switch that doesn't handle it.
 */
type DeleteMode = 'memo' | 'memo+audio' | 'audio-only';

/** One node ("segment") of the `/`-nested tag tree used by the tag-aggregation tab. */
interface TagTreeNode {
  /** This segment's own name, e.g. "child" for "#parent/child". */
  name: string;
  /** Full tag path from root, e.g. "#parent/child". */
  fullPath: string;
  /** Aggregated data for memos tagged with exactly `fullPath`, if any were. */
  own: { count: number; lastTs: number; entries: Array<{ file: TFile; date: Moment; entry: JournalEntry }> } | null;
  children: Map<string, TagTreeNode>;
  /** own.count plus every descendant's count. */
  totalCount: number;
  /** Most recent lastTs across own + all descendants. */
  lastTs: number;
}

/** Per-day rendered chunk in the infinite-scroll timeline. */
interface DaySection {
  /** Local-day moment (00:00) for stable identity. */
  date: Moment;
  /** Wrapper element for the day's date-header + entry rows. */
  el: HTMLElement;
  /** Lifecycle owner for this day's MarkdownRenderer.render calls. */
  scope: Component;
  /** Path of the daily note backing this day (may be null on a missing file). */
  filePath: string | null;
  /** Set on Search-tab empty-state rewind sections so in-place refresh preserves review headers and layout. */
  reviewKind?: 'on-this-day' | 'random-memo';
}

/** One geo-tagged memo, as held by the location index and plotted on the map. */
interface LocatedEntry {
  file: TFile;
  date: Moment;
  entry: JournalEntry;
  location: EntryLocation;
  /** Epoch ms of the entry's timestamp, used for newest-first ordering. */
  ts: number;
}

export class JournalCaptureView extends ItemView {
  private plugin: SparkMemoPlugin;
  private memoTextSelection?: { bubble: HTMLElement; clear: () => void };

  // Top-level tab state
  private currentTab: 'capture' | 'stats' | 'search' | 'location' | 'tag' = 'capture';
  private tabBarEl!: HTMLElement;
  private zenMode = false;
  private zenBackdrop: ZenBackdrop | null = null;
  private zenTransition: (() => void) | null = null;
  private zenLocations: ZenLocation[] | null = null;
  private zenLocationLoad: Promise<void> | null = null;
  private zenMapRevision = 0;
  private zenRefreshTimer: number | null = null;
  private zenClosed = false;
  private zenBtn: HTMLButtonElement | null = null;
  private zenCloseBtn: HTMLButtonElement | null = null;
  private cardHoverRoot: HTMLElement | null = null;
  private cardHovered = false;
  private cardHoverSuppressedLeave = false;
  private cardHoverReconcileTimer: number | null = null;
  private cardHoverOutsidePointerCleanup: (() => void) | null = null;
  /** Serialize rapid toggles so the last choice is the last persisted write. */
  private zenSaveQueue: Promise<void> = Promise.resolve();
  private recentTagsSaveQueue: Promise<void> = Promise.resolve();
  private capturePaneEl!: HTMLElement;
  private statsPaneEl!: HTMLElement;
  private captureTabBtn!: HTMLButtonElement;
  private statsTabBtn!: HTMLButtonElement;
  private searchTabBtn!: HTMLButtonElement;
  private locationTabBtn!: HTMLButtonElement;
  private tagAggTabBtn!: HTMLButtonElement;


  // Search state
  private searchBarEl!: HTMLElement;
  private searchInputEl!: HTMLInputElement;
  private searchClearBtn!: HTMLButtonElement;
  private searchActive = false;
  private searchComposing = false;
  private searchDebounceTimer: number | null = null;
  private searchQuery = '';
  private searchVersion = 0;
  private searchLoadingVersion: number | null = null;
  private showingSearchRewind = false;
  private lastRandomMemo: { filePath: string; date: Moment; entry: JournalEntry } | null = null;
  private recentRandomDayPaths: string[] = [];
  /** All daily note files sorted newest→oldest, set at search start. */
  private searchFileQueue: TFile[] = [];
  /** Index into searchFileQueue: next file to scan in loadMoreSearchResults. */
  private searchCursor = 0;

  // Location-aggregation tab state
  private locationBarEl!: HTMLElement;
  private locationBackBtn!: HTMLButtonElement;
  private locationTitleEl!: HTMLElement;
  /** City name → aggregated memo data, built by a one-time full scan. Invalidated on any md file change. */
  private locationIndex: Map<
    string,
    { count: number; lastTs: number; entries: Array<LocatedEntry> }
  > | null = null;
  private locationLoading = false;
  private locationLoadPromise: Promise<void> | null = null;
  /** Non-null while viewing a single city's memo list; null while viewing the city list. */
  private selectedLocationCity: string | null = null;
  /** Which of the two top-level location views is showing. Drill-downs sit on top of it. */
  private locationViewMode: 'list' | 'map' = 'map';
  /**
   * True while a memo list is open on top of either view. Distinct from
   * `selectedLocationCity`, which stays empty for map drill-downs (they have no
   * city name), so a late-finishing index scan can still tell that the user has
   * navigated and must not repaint underneath them.
   */
  private locationDrilled = false;
  private locationViewToggleEl!: HTMLElement;
  private locationListBtn!: HTMLButtonElement;
  private locationMapBtn!: HTMLButtonElement;
  /** Where the current drill-down was opened from, so Back returns to the right place. */
  private locationDrillSource: 'list' | 'map' = 'list';
  /** Return context when a location drill-down was opened from a memo's location chip. */
  private locationReturnState: {
    tab: 'capture' | 'search' | 'tag';
    scrollTop: number;
    selectedTag: string | null;
    threadKey: string | null;
    threadReturnState: JournalCaptureView['threadReturnState'];
  } | null = null;
  /** Zoom & scroll state of the map, remembered across drill-downs. */
  private mapZoom = MAP_MIN_ZOOM;
  private mapScrollLeft: number | null = null;
  private mapScrollTop = 0;
  /** Vertical scroll offset of the city list, remembered across drill-downs. */
  private locationListScrollTop = 0;
  /** Vertical scroll offset of the tag list, remembered across drill-downs. */
  private tagListScrollTop = 0;
  private mapResizeObserver: ResizeObserver | null = null;
  private mapResizeTimer: number | null = null;
  private mapCleanup: (() => void) | null = null;
  private mapRenderSeq = 0;

  // Tag-aggregation tab state
  private tagAggBarEl!: HTMLElement;
  private tagAggBackBtn!: HTMLButtonElement;
  private tagAggTitleEl!: HTMLElement;
  /** `#tag` → aggregated memo data, built by a one-time full scan. Invalidated on any md file change. */
  private tagAggIndex: Map<
    string,
    { count: number; lastTs: number; entries: Array<{ file: TFile; date: Moment; entry: JournalEntry }> }
  > | null = null;
  private tagAggLoading = false;
  /** Debounce timer for rebuilding `tagAggIndex` after vault writes, so the tag autocomplete stays warm. */
  private tagIndexRefreshTimer: number | null = null;
  /** In-flight `loadTagIndex` scan, so concurrent callers await the same build instead of racing past a half-built index. */
  private tagAggLoadPromise: Promise<void> | null = null;
  /** Non-null while viewing a single tag's memo list; null while viewing the tag list. */
  private selectedTag: string | null = null;
  /**
   * Tab the user was on when they clicked a `#tag` inside a memo. The back
   * button returns there instead of to the tag list. Null when the tag was
   * opened from the tag list itself.
   */
  private tagReturnTab: 'capture' | 'search' | 'location' | null = null;
  /** Full paths (e.g. "#parent/child") of tag-tree nodes currently expanded in the tag list. */
  private expandedTagPaths: Set<string> = new Set();
  private tagSearchBtn!: HTMLButtonElement;
  private tagSearchInputEl!: HTMLInputElement;
  /** Current tag-name filter. Empty means the normal tree view; non-empty switches the list to flat matches. */
  private tagSearchQuery = '';

  // DOM references (capture pane)
  private inputCardEl!: HTMLElement;
  private conflictBannerEl!: HTMLElement;
  private conflictBannerTextEl!: HTMLElement;
  private conflictMergeBtn!: HTMLButtonElement;
  private conflictOpenBtn!: HTMLButtonElement;
  private pendingConflicts: Array<{ conflictFile: TFile; primaryFile: TFile }> = [];
  private conflictScanTimer: number | null = null;
  private isMergingConflicts = false;
  private onThisDayBarEl!: HTMLElement;
  private onThisDayPillTextEl!: HTMLElement;
  private onThisDayCount = 0;
  private onThisDayPaths = new Set<string>();
  private onThisDayRefreshTimer: number | null = null;
  private onThisDayRefreshVersion = 0;
  private composerFocused = false;
  private composerBlurTimer: number | null = null;
  private composerActionPointerTimer: number | null = null;
  private activePlusMenu: Menu | null = null;
  private composerFilePickerPending = false;
  private dayNavEl!: HTMLElement;
  private prevDayBtn!: HTMLButtonElement;
  private nextDayBtn!: HTMLButtonElement;
  private calendarBtn!: HTMLButtonElement;
  private timelineScrollEl!: HTMLElement;
  private timelineEl!: HTMLElement;
  private sentinelEl!: HTMLElement;
  private inputWrapperEl!: HTMLElement;
  private composerHandle: CaptureComposerHandle | null = null;
  private textareaEl!: CaptureInputElement;
  private readonly usesNativeFieldSizing =
    typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content');
  private lastTextareaLength = 0;
  private lastTextareaHeight = 0;
  /** Vault-wide tag list (frontmatter + inline `#tags`), sorted by usage. Rebuilt lazily; invalidated on metadata changes. */
  private tagCache: { tag: string; count: number; mtime: number }[] | null = null;
  private tagSuggestEl!: HTMLElement;
  /** Character range in `textareaEl.value` of the `#partial` currently being completed, or null while the popup is closed. */
  private tagSuggestRange: { start: number; end: number } | null = null;
  private tagSuggestMatches: string[] = [];
  private tagSuggestIndex = 0;
  /** Vault-wide mentionable file list, sorted by recency. Rebuilt lazily; invalidated on vault/metadata changes. */
  private mentionCache: TFile[] | null = null;
  private mentionCacheIncludeRemix: boolean | null = null;
  private mentionSuggestEl!: HTMLElement;
  /** Character range in `textareaEl.value` of the `@partial` currently being completed, or null while the popup is closed. */
  private mentionSuggestRange: { start: number; end: number } | null = null;
  private mentionSuggestMatches: TFile[] = [];
  private mentionSuggestIndex = 0;
  private submitBtn!: HTMLButtonElement;
  /** Shared by mouse and keyboard submission, including asynchronous writes. */
  private isSubmitting = false;
  /** Includes microphone permission, recording and the final attachment/transcript flush. */
  private recordingBusy = false;
  private inputComposing = false;
  private mobilePaddingCleanup: (() => void) | null = null;
  /** Protect the confirmation key when compositionend arrives before keydown. */
  private compositionEndedAt = -Infinity;
  private capturePlaceholder: CapturePlaceholder | null = null;
  private attachmentListEl!: HTMLElement;
  private captureTimePillEl!: HTMLElement;
  private locationPillEl!: HTMLElement;
  private metadataHintPillEl!: HTMLElement;
  /** Images picked but not yet appended to the note text; flushed on submit. */
  private pendingImages: TFile[] = [];
  /** In-flight images being decoded, compressed or saved to the vault. */
  private processingImages: Array<{ id: number; name: string; previewUrl: string | null }> = [];
  private nextProcessingImageId = 1;
  private composerSessionVersion = 0;
  /** Hard cap on pending images per entry — keeps the preview grid to a single row/2×2 square. */
  private static readonly MAX_PENDING_IMAGES = 9;
  private static readonly MAX_PENDING_AUDIO = 1;
  /** Hard cap on pending files (non-image, non-audio attachments) per entry. */
  private static readonly MAX_PENDING_FILES = 9;
  /** Per-file size cap (bytes). Images can exceed this if compression brings them under. */
  private static readonly MAX_FILE_BYTES = 10 * 1024 * 1024;
  /** Recordings made but not yet appended to the note text; flushed on submit. */
  private pendingAudio: { file: TFile; duration: string }[] = [];
  /** Files (non-image, non-audio) picked but not yet appended; flushed on submit. */
  private pendingFiles: TFile[] = [];
  /**
   * Date + HH:MM taken from a photo's capture time, overriding "today, now"
   * for the next submit — the entry is written into `date`'s daily note
   * instead of today's. Set when the user opts into a captured-time
   * mismatch prompt (see `maybeCheckImageTime`); cleared once the pending
   * images are empty or the entry is submitted.
   */
  private pendingCaptureOverride: { date: Moment; time: string } | null = null;
  /**
   * GPS coordinate read from a photo's EXIF, plus its (async-resolved)
   * coarse place name. Set as soon as GPS is found — `name` starts `null`
   * while reverse geocoding is in flight. Cleared once the pending images
   * are empty or the entry is submitted.
   */
  private pendingLocation: {
    latitude: number;
    longitude: number;
    name: string | null;
    source?: 'exif' | 'manual' | 'existing';
  } | null = null;
  /**
   * Detected capture-time/GPS metadata that the user declined or dismissed
   * (e.g. an accidental click while several photos were still being
   * processed) — kept around so the "apply photo info?" hint pill can bring
   * the confirm modal back without re-adding the photo. New-entry
   * composition only (see `confirmAndApplyMetadata`); never populated while
   * editing an existing entry. Cleared once applied, dismissed, the pending
   * images are emptied, or the entry is submitted/edit is cancelled.
   */
  private pendingMetadataHint: {
    capturedAt: Date | null;
    diffMinutes: number;
    gpsCoord: { latitude: number; longitude: number } | null;
  } | null = null;
  /**
   * Snapshot of the metadata last *applied* from `confirmAndApplyMetadata`
   * (i.e. the pill(s) it turned into `pendingCaptureOverride`/`pendingLocation`).
   * If the user then removes both of those pills, `maybeRestoreMetadataHintAfterClear`
   * turns this back into a `pendingMetadataHint` instead of silently losing the
   * offer — same lifecycle/edit-mode rules as the hint itself.
   */
  private lastAppliedMetadata: {
    capturedAt: Date | null;
    diffMinutes: number;
    gpsCoord: { latitude: number; longitude: number } | null;
  } | null = null;
  /**
   * Set while the input box holds an existing entry's text for editing
   * (triggered from the entry's context menu). While set, submit rewrites
   * this entry in place instead of appending a new one. Cleared on submit
   * or cancel.
   */
  private editingEntry: { day: DaySection; entry: JournalEntry; preservedThreadMeta?: EntryThreadMeta } | null = null;
  private editingPillEl!: HTMLElement;
  private followUpPillEl!: HTMLElement;
  private pendingFollowUp: {
    rootFilePath: string;
    rootLinkText: string;
    rootDate: Moment;
    existingBlockId: string | null;
    sourceLineIndex: number;
    sourceTimestamp: string;
    sourceText: string;
    preview: string;
  } | null = null;
  private threadBarEl!: HTMLElement;
  private threadBackBtn!: HTMLButtonElement;
  private threadTitleEl!: HTMLElement;
  private threadIndex: ThreadIndex | null = null;
  private threadLoadPromise: Promise<void> | null = null;
  private threadRefreshTimer: number | null = null;
  private activeThreadKey: string | null = null;
  private draftThreadSource: {
    filePath: string;
    dateKey: string;
    entry: JournalEntry;
    meta: EntryThreadMeta;
  } | null = null;
  private pendingThreadFocusComposer = false;
  private pendingThreadHighlight: { dateKey: string; timestamp: string } | null = null;
  private stashedHomeComposer: {
    text: string;
    images: TFile[];
    audio: JournalCaptureView['pendingAudio'];
    files: TFile[];
    location: JournalCaptureView['pendingLocation'];
    captureOverride: JournalCaptureView['pendingCaptureOverride'];
    metadataHint: JournalCaptureView['pendingMetadataHint'];
    lastAppliedMetadata: JournalCaptureView['lastAppliedMetadata'];
    followUp: JournalCaptureView['pendingFollowUp'];
  } | null = null;
  private threadReturnState: {
    tab: 'capture' | 'stats' | 'search' | 'location' | 'tag';
    scrollTop: number;
    selectedTag: string | null;
    selectedLocationCity: string | null;
    locationDrilled: boolean;
  } | null = null;
  private mountedEntryHeads = new Set<{
    head: HTMLElement;
    filePath: string;
    entry: JournalEntry;
    meta: EntryThreadMeta;
  }>();
  /** Paths of attachments loaded from an existing entry during edit — never trashed when removed from the composer. */
  private existingEditAttachmentPaths = new Set<string>();
  /** Snapshot of composer content when entering edit mode, used to detect unsaved edits. */
  private editInitialSnapshot: string | null = null;
  private static readonly DRAFT_STORAGE_KEY = 'spark-memo-capture-draft';
  private draftSaveTimer: number | null = null;
  /**
   * Marks the entry (identified by day + timestamp) that was just written by
   * `handleSubmit`. On the next `renderDayContent` pass, the matching row
   * gets scrolled into view and briefly highlighted so the user sees where
   * the new memo landed — even when it's backdated to a past daily note.
   * Cleared once applied.
   */
  private pendingHighlight: { dateKey: string; timestamp: string } | null = null;
  /** setTimeout handle that clears `pendingHighlight` after the flash animation window. */
  private highlightClearTimer: number | null = null;
  /** Wrapper above the textarea that holds editing / capture-time / location / metadata-hint pills side by side. */
  private topPillRowEl!: HTMLElement;
  /** The 📍 button (mobile only). Kept as a ref so it can be disabled while a `pendingLocation` is already set. */
  private geoBtnEl: HTMLButtonElement | null = null;

  // DOM references (stats pane)
  private statsToolbarEl!: HTMLElement;
  private statsBodyEl!: HTMLElement;
  private statsYearLabelEl!: HTMLElement;

  // Stats state
  private statsLoading = false;
  private statsRefreshTimer: number | null = null;
  /** Current year's stats (only one entry — kept as a map for renderer reuse). */
  private allYearStats: Map<number, YearStats> = new Map();
  /** Aggregated stats across every year found in the vault. */
  private allTimeStats: AllTimeStats | null = null;
  /** Distinct cities visited (location tags), cached per year alongside `allYearStats`. */
  private yearCities: Map<number, Set<string>> = new Map();
  /** Distinct cities across every cached year — merged from `yearCities`. */
  private statsLocationCount = 0;
  /**
   * Years that need re-scanning on the next `loadAllStats` pass. `null` means
   * "rescan everything" (initial load, or after a rename/delete we can't
   * attribute to a single year) — otherwise only these years' daily notes are
   * re-read; every other year keeps its previously cached `YearStats`. Keeps
   * the cost of a single memo save independent of how many years of journal
   * history the vault holds.
   */
  private dirtyYears: Set<number> | null = null;

  // Cached state
  private days: DaySection[] = [];
  /** The single day currently shown in the capture timeline. Changed via the prev/next/calendar nav. */
  private currentDate: Moment = createMoment().startOf('day');
  /** Most recent calendar day observed as "today", used to detect midnight/sleep rollover. */
  private observedToday: Moment = createMoment().startOf('day');
  /** Day immediately older than the oldest loaded day; next `loadMore` starts here. */
  private nextProbeDate: Moment = createMoment().startOf('day').subtract(1, 'day');
  /** True once we've scanned far enough back that nothing earlier exists. */
  private exhausted = false;
  private loadingMore = false;
  /** Max calendar days we'll probe in a single loadMore call. */
  private readonly probeWindow = 30;
  /** Hard floor: refuse to scan further back than this many days from today. */
  private readonly maxLookbackDays = 365;
  private rerenderTimer: number | null = null;
  private rebuildVersion = 0;
  private dateRolloverTimer: number | null = null;
  private dateRolloverClosed = false;
  private intersectionObs: IntersectionObserver | null = null;

  // ── Quick-record via URL scheme ──────────────────────────────────────────
  /** Bound to the inner startRecording closure once buildInputCard runs. */
  private startRecordingFn: (() => Promise<void>) | null = null;
  /** Releases this composer's recording resources when its view closes. */
  private closeRecordingFn: (() => void) | null = null;

  /**
   * Called by the plugin's URL handler when `cmd=record` is received.
   * Ensures the capture pane is visible, then starts recording immediately.
   * Safe to call before `buildInputCard` finishes (startRecordingFn will be
   * null until then, so we schedule a short retry).
   */
  public async beginRecording(): Promise<void> {
    // Make sure we're on the capture tab so the mic button is visible
    if (this.currentTab !== 'capture') this.switchTab('capture');

    if (this.startRecordingFn) {
      await this.startRecordingFn();
    } else {
      // If the view isn't fully built yet, retry once the event loop settles
      window.setTimeout(() => {
        if (this.startRecordingFn) void this.startRecordingFn().catch((error: unknown) => {
          console.error('[Spark Memo] recording retry failed', error);
          notice(t('notice.micAccessFailed', { error: error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error' }));
        });
      }, 200);
    }
  }

  // ── Mobile toolbar auto-hide (scroll-direction triggered) ──
  /** Last observed scrollTop, for direction detection. */
  private lastScrollTop = 0;
  /** Bound scroll handler we install on the view's scroll container. */
  private onScrollBound: (() => void) | null = null;
  /** Element we attached the scroll listener to, kept for clean removal. */
  private scrollEl: HTMLElement | null = null;
  /** Min pixel delta between events that counts as a real scroll move. */
  private readonly scrollDeltaThreshold = 6;

  constructor(leaf: WorkspaceLeaf, plugin: SparkMemoPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return CAPTURE_VIEW_TYPE;
  }

  getDisplayText(): string {
    return t('app.name');
  }

  getIcon(): string {
    return 'sparkle';
  }

  async onOpen(): Promise<void> {
    const root = this.containerEl.children[1];
    root.empty();
    root.addClass('jp-capture-root', 'jp-no-tooltip');
    root.removeClass('jp-capture-card-hovered');
    this.setupMobileRootPadding(root as HTMLElement);
    this.zenClosed = false;

    // Top-level tab bar — switches between "Quick capture" and "Yearly stats".
    this.buildTabBar(root as HTMLElement);

    // Capture pane (default visible)
    this.capturePaneEl = (root as HTMLElement).createDiv({ cls: 'jp-pane jp-pane-capture' });
    this.buildInputCard(this.capturePaneEl);
    this.setupCardHoverTracking(root as HTMLElement);
    this.setupCapturePlaceholder();
    this.restoreSavedDraft();
    this.buildConflictBanner(this.capturePaneEl);
    this.buildOnThisDayBar();
    this.buildTimeline(this.capturePaneEl);
    this.syncTimelineLayoutMode();
    this.setupComposerCompactListeners();
    this.buildZenExitButton(root as HTMLElement);
    // Apply before the first async render so a remembered Zen view never flashes the tabs.
    this.applyZenMode(this.plugin.settings.captureZenMode === true);
    this.syncComposerCompactState();
    this.registerDomEvent(root as HTMLElement, 'keydown', (e: KeyboardEvent) => {
      this.handleZenEscape(e);
    });

    // Stats pane (hidden initially; built lazily on first switch)
    this.statsPaneEl = (root as HTMLElement).createDiv({ cls: 'jp-pane jp-pane-stats' });
    this.statsPaneEl.hide();
    this.setupZenBackdrop(root as HTMLElement);

    // ── Vault listeners ──
    // modify: refresh the affected day's section in place (no full rebuild)
    this.registerEvent(
      this.app.vault.on('modify', file => {
        if (!(file instanceof TFile)) return;
        const day = this.days.find(d => d.filePath === file.path);
        if (day) {
          this.scheduleDayRefresh(day);
        }
        if (isMentionableVaultFile(file, { includeRemix: isKodaEnabled(this.app) })) {
          this.mentionCache = null;
        }
        if (file.extension === 'md') {
          this.markStatsDirtyForFile(file);
          this.scheduleStatsRefresh();
          this.locationIndex = null;
          this.invalidateZenBackdrop();
          this.tagAggIndex = null;
          this.scheduleTagIndexRefresh();
          this.threadIndex = null;
          this.scheduleThreadIndexRefresh();
          if (this.isPotentialOnThisDayFile(file)) {
            this.scheduleOnThisDayRefresh();
          }
        }
      }),
    );
    // create: a new daily note (today, or an older one) — full rebuild
    this.registerEvent(
      this.app.vault.on('create', file => {
        if (file instanceof TFile && file.extension === 'md') {
          this.scheduleFullRebuild();
          this.scheduleConflictScan();
          this.scheduleOnThisDayRefresh();
          this.markStatsDirtyForFile(file);
          this.scheduleStatsRefresh();
          this.locationIndex = null;
          this.invalidateZenBackdrop();
          this.tagAggIndex = null;
          this.scheduleTagIndexRefresh();
          this.threadIndex = null;
          this.scheduleThreadIndexRefresh();
        }
      }),
    );
    // delete: drop the day if it was loaded, then rebuild
    this.registerEvent(
      this.app.vault.on('delete', file => {
        if (file instanceof TFile && this.days.some(d => d.filePath === file.path)) {
          this.scheduleFullRebuild();
        }
        if (file instanceof TFile && file.extension === 'md') {
          this.scheduleConflictScan();
          this.scheduleOnThisDayRefresh();
          this.markStatsDirtyForFile(file);
          this.scheduleStatsRefresh();
          this.locationIndex = null;
          this.invalidateZenBackdrop();
          this.tagAggIndex = null;
          this.scheduleTagIndexRefresh();
          this.threadIndex = null;
          this.scheduleThreadIndexRefresh();
        }
      }),
    );
    // rename: the year encoded in a daily note's filename could change, and
    // we can't cheaply re-derive the *old* year from a bare path string —
    // fall back to a full rescan on the next stats pass rather than risk a
    // stale cached year.
    this.registerEvent(
      this.app.vault.on('rename', (file) => {
        if (file instanceof TFile && file.extension === 'md') {
          this.scheduleConflictScan();
          this.scheduleOnThisDayRefresh();
          this.locationIndex = null;
          this.invalidateZenBackdrop();
          this.dirtyYears = null;
          this.scheduleStatsRefresh();
          this.threadIndex = null;
          this.scheduleThreadIndexRefresh();
        }
      }),
    );

    this.dateRolloverClosed = false;
    this.setupDateRolloverWatcher();
    await this.fullRebuild();
    void this.refreshOnThisDayEntry();
    this.setupIntersectionObserver();
    this.setupMobileToolbarAutoHide();

    // Warm the tag index in the background so typing "#" ranks by real memo
    // recency from the first keystroke, without waiting for the tag tab to be
    // opened. No-op if it's already built.
    void this.loadTagIndex();
    void this.loadThreadIndex?.();
  }

  async onClose(): Promise<void> {
    this.setCardHovered(false);
    this.cardHoverRoot = null;
    this.mobilePaddingCleanup?.();
    this.mobilePaddingCleanup = null;
    this.closeRecordingFn?.();
    this.closeRecordingFn = null;
    this.startRecordingFn = null;
    this.zenClosed = true;
    this.dateRolloverClosed = true;
    if (this.dateRolloverTimer !== null) {
      window.clearTimeout(this.dateRolloverTimer);
      this.dateRolloverTimer = null;
    }
    this.capturePlaceholder?.dispose();
    this.capturePlaceholder = null;
    this.zenTransition?.();
    this.zenTransition = null;
    this.zenBackdrop?.dispose();
    this.zenBackdrop = null;
    if (this.zenRefreshTimer !== null) window.clearTimeout(this.zenRefreshTimer);
    this.zenRefreshTimer = null;
    this.teardownMap();
    if (this.rerenderTimer !== null) {
      window.clearTimeout(this.rerenderTimer);
      this.rerenderTimer = null;
    }
    if (this.statsRefreshTimer !== null) {
      window.clearTimeout(this.statsRefreshTimer);
      this.statsRefreshTimer = null;
    }
    if (this.tagIndexRefreshTimer !== null) {
      window.clearTimeout(this.tagIndexRefreshTimer);
      this.tagIndexRefreshTimer = null;
    }
    if (typeof this.threadRefreshTimer === 'number') {
      window.clearTimeout(this.threadRefreshTimer);
      this.threadRefreshTimer = null;
    }
    this.mountedEntryHeads?.clear();
    if (this.searchDebounceTimer !== null) {
      window.clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = null;
    }
    if (this.conflictScanTimer !== null) {
      window.clearTimeout(this.conflictScanTimer);
      this.conflictScanTimer = null;
    }
    this.onThisDayRefreshVersion = (this.onThisDayRefreshVersion ?? 0) + 1;
    if (typeof this.onThisDayRefreshTimer === 'number') {
      window.clearTimeout(this.onThisDayRefreshTimer);
      this.onThisDayRefreshTimer = null;
    }
    if (typeof this.composerBlurTimer === 'number') {
      window.clearTimeout(this.composerBlurTimer);
      this.composerBlurTimer = null;
    }
    if (typeof this.composerActionPointerTimer === 'number') {
      window.clearTimeout(this.composerActionPointerTimer);
      this.composerActionPointerTimer = null;
    }
    this.activePlusMenu = null;
    this.composerFilePickerPending = false;
    this.composerSessionVersion += 1;
    this.clearProcessingImages();
    if (this.intersectionObs) {
      this.intersectionObs.disconnect();
      this.intersectionObs = null;
    }
    if (typeof this.draftSaveTimer === 'number') {
      window.clearTimeout(this.draftSaveTimer);
      this.draftSaveTimer = null;
    }
    if (!this.editingEntry && this.textareaEl) {
      this.writeSavedDraft(this.textareaEl.value);
    }
    this.composerHandle?.destroy();
    this.composerHandle = null;
    this.teardownMobileToolbarAutoHide();
    this.disposeDays();
    this.containerEl.children[1].empty();
  }

  /** The mobile leaf already ends above the keyboard; a second host inset collapses the timeline. */
  private setupMobileRootPadding(root: HTMLElement): void {
    this.mobilePaddingCleanup?.();
    this.mobilePaddingCleanup = null;
    if (!Platform.isMobile) return;
    let hostPadding = root.style.getPropertyValue('padding-bottom');
    let hostPriority = root.style.getPropertyPriority('padding-bottom');
    const removeHostInset = () => {
      const value = root.style.getPropertyValue('padding-bottom');
      if (!value) return;
      hostPadding = value;
      hostPriority = root.style.getPropertyPriority('padding-bottom');
      // Let the plugin's CSS supply its normal zero inset; retain all other host styles.
      root.style.removeProperty('padding-bottom');
    };
    removeHostInset();
    const observer = new MutationObserver(removeHostInset);
    observer.observe(root, { attributes: true, attributeFilter: ['style'] });
    this.mobilePaddingCleanup = () => {
      observer.disconnect();
      // A reused host content element must not keep our keyboard adjustment after closing.
      if (hostPadding) root.style.setProperty('padding-bottom', hostPadding, hostPriority);
    };
  }

  // ── DOM construction ────────────────────────────────────────────────────

  private buildTabBar(root: HTMLElement) {
    this.tabBarEl = root.createDiv({ cls: 'jp-tab-bar' });

    this.captureTabBtn = this.makeTabBtn('zap', true, t('capture.quickCapture'));
    this.captureTabBtn.addEventListener('click', () => this.switchTab('capture'));

    this.searchTabBtn = this.makeTabBtn('search', false, t('search.searchJournal'));
    this.searchTabBtn.addEventListener('click', () => this.switchTab('search'));

    this.tagAggTabBtn = this.makeTabBtn('tags', false, t('tag.aggregation'));
    this.tagAggTabBtn.addEventListener('click', () => this.switchTab('tag'));

    this.locationTabBtn = this.makeTabBtn('map-pin', false, t('location.aggregation'));
    this.locationTabBtn.addEventListener('click', () => this.switchTab('location'));

    this.statsTabBtn = this.makeTabBtn('bar-chart-2', false, t('stats.yearlyStats'));
    this.statsTabBtn.addEventListener('click', () => this.switchTab('stats'));

    // Search bar — collapsed by default, shown when search tab is active
    this.searchBarEl = root.createDiv({ cls: 'jp-search-bar' });
    this.searchBarEl.hide();

    const searchIcon = this.searchBarEl.createSpan({ cls: 'jp-search-bar-icon' });
    setIcon(searchIcon, 'search');
    searchIcon.addEventListener('click', () => this.searchInputEl.focus());

    this.searchInputEl = this.searchBarEl.createEl('input', {
      cls: 'jp-search-input',
      attr: { placeholder: t('search.searchJournalPlaceholder'), type: 'text' },
    });
    const scheduleSearch = () => {
      const q = this.searchInputEl.value.trim();
      this.searchQuery = q;
      this.updateSearchActionBtn();
      if (this.searchDebounceTimer !== null) {
        window.clearTimeout(this.searchDebounceTimer);
        this.searchDebounceTimer = null;
      }
      if (q.length === 0) {
        if (!this.showingSearchRewind) {
          void this.showSearchRewind({ rerollRandom: false });
        }
        return;
      }
      this.showingSearchRewind = false;
      this.searchDebounceTimer = window.setTimeout(() => {
        this.searchDebounceTimer = null;
        void this.runSearch(this.searchQuery);
      }, 300);
    };
    this.searchInputEl.addEventListener('compositionstart', () => {
      this.searchComposing = true;
    });
    this.searchInputEl.addEventListener('compositionend', () => {
      this.searchComposing = false;
      scheduleSearch();
    });
    this.searchInputEl.addEventListener('input', () => {
      if (this.searchComposing) {
        this.updateSearchActionBtn();
        return;
      }
      scheduleSearch();
    });
    this.searchInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.searchComposing && this.searchInputEl.value.length > 0) {
        e.preventDefault();
        this.clearSearchQuery();
      }
    });

    this.searchClearBtn = this.searchBarEl.createEl('button', {
      cls: 'jp-search-bar-clear-btn is-hidden',
      attr: { 'aria-label': t('search.clearQuery') },
    });
    setIcon(this.searchClearBtn, 'x');
    this.searchClearBtn.addEventListener('click', () => {
      this.clearSearchQuery();
    });
    this.updateSearchActionBtn();

    // Tag bar — collapsed by default, shown when the tag tab is active
    this.tagAggBarEl = root.createDiv({ cls: 'jp-location-bar' });
    this.tagAggBarEl.hide();

    this.tagAggBackBtn = this.tagAggBarEl.createEl('button', {
      cls: 'jp-location-back-btn',
      attr: { 'aria-label': t('tag.backToList') },
    });
    setIcon(this.tagAggBackBtn, 'arrow-left');
    this.tagAggBackBtn.classList.add('is-hidden');
    this.tagAggBackBtn.addEventListener('click', () => this.backToTagList());

    this.tagAggTitleEl = this.tagAggBarEl.createDiv({ cls: 'jp-location-bar-title', text: t('tag.all') });

    // Tag name filter. Collapsed to an icon button by default; expanding swaps
    // the bar title for an input and the tree below for flat matches.
    this.tagSearchInputEl = this.tagAggBarEl.createEl('input', {
      cls: 'jp-search-input jp-tag-search-input',
      attr: { type: 'text', placeholder: t('tag.searchPlaceholder') },
    });
    this.tagSearchInputEl.hide();
    this.tagSearchInputEl.addEventListener('input', () => {
      this.tagSearchQuery = this.tagSearchInputEl.value.trim();
      this.renderTagList();
    });
    this.tagSearchInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (this.tagSearchInputEl.value.length > 0) {
          this.tagSearchInputEl.value = '';
          this.tagSearchQuery = '';
          this.renderTagList();
        } else {
          this.closeTagSearch();
        }
      }
    });

    this.tagSearchBtn = this.tagAggBarEl.createEl('button', {
      cls: 'jp-location-view-btn jp-tag-search-btn',
      attr: { 'aria-label': t('tag.search') },
    });
    setIcon(this.tagSearchBtn, 'search');
    this.tagSearchBtn.addEventListener('click', () => {
      if (this.tagSearchInputEl.isShown()) this.closeTagSearch();
      else this.openTagSearch();
    });

    // Location bar — collapsed by default, shown when location tab is active
    this.locationBarEl = root.createDiv({ cls: 'jp-location-bar' });
    this.locationBarEl.hide();

    this.locationBackBtn = this.locationBarEl.createEl('button', {
      cls: 'jp-location-back-btn',
      attr: { 'aria-label': t('location.backToList') },
    });
    setIcon(this.locationBackBtn, 'arrow-left');
    this.locationBackBtn.classList.add('is-hidden');
    this.locationBackBtn.addEventListener('click', () => this.backFromLocationDrill());

    this.locationTitleEl = this.locationBarEl.createDiv({ cls: 'jp-location-bar-title', text: t('location.all') });

    // Map/list switch — hidden while drilled into a memo list, where neither applies.
    // Map sits first because it is the default view.
    this.locationViewToggleEl = this.locationBarEl.createDiv({ cls: 'jp-location-view-toggle' });
    this.locationMapBtn = this.locationViewToggleEl.createEl('button', {
      cls: 'jp-location-view-btn is-active',
      attr: { 'aria-label': t('location.viewMap') },
    });
    setIcon(this.locationMapBtn, 'map');
    this.locationMapBtn.addEventListener('click', () => this.setLocationViewMode('map'));

    this.locationListBtn = this.locationViewToggleEl.createEl('button', {
      cls: 'jp-location-view-btn',
      attr: { 'aria-label': t('location.viewList') },
    });
    setIcon(this.locationListBtn, 'list');
    this.locationListBtn.addEventListener('click', () => this.setLocationViewMode('list'));

    // Thread detail bar — shown when drilling into a follow-up thread
    this.threadBarEl = root.createDiv({ cls: 'jp-location-bar' });
    this.threadBarEl.hide();

    this.threadBackBtn = this.threadBarEl.createEl('button', {
      cls: 'jp-location-back-btn',
      attr: { 'aria-label': t('thread.back') },
    });
    setIcon(this.threadBackBtn, 'arrow-left');
    this.threadBackBtn.addEventListener('click', () => { void this.closeThreadView(); });

    this.threadTitleEl = this.threadBarEl.createDiv({ cls: 'jp-location-bar-title', text: t('thread.title') });
  }

  /** Build one icon-only tab button. */
  private makeTabBtn(icon: string, active: boolean, accessibleName?: string): HTMLButtonElement {
    const btn = this.tabBarEl.createEl('button', {
      cls: 'jp-tab-btn' + (active ? ' is-active' : ''),
      attr: accessibleName ? { 'aria-label': accessibleName } : {},
    });
    const iconEl = btn.createSpan({ cls: 'jp-tab-btn-icon' });
    setIcon(iconEl, icon);
    return btn;
  }

  private switchTab(
    tab: 'capture' | 'stats' | 'search' | 'location' | 'tag',
    options?: { focusSearchInput?: boolean; rerollRandom?: boolean },
  ) {
    if (this.zenMode && tab !== 'capture') return;
    const wasInThread = this.isInThreadView();
    if (wasInThread) {
      this.clearThreadViewState();
    }
    if (!wasInThread && this.currentTab === tab) return;
    if (this.recordingBusy) {
      notice(t('notice.stopRecordingFirst'));
      return;
    }
    const prevTab = wasInThread ? null : this.currentTab;
    this.currentTab = tab;
    this.updateOnThisDayBarVisibility();
    this.syncTimelineLayoutMode();
    if (tab !== 'capture') this.setCardHovered(false);
    // Any navigation other than "into the tag tab" drops the remembered origin.
    if (tab !== 'tag') this.tagReturnTab = null;
    if (tab !== 'location') this.locationReturnState = null;
    if (prevTab === 'location' && tab !== 'location') this.teardownMap();

    this.captureTabBtn.toggleClass('is-active', tab === 'capture');
    this.searchTabBtn.toggleClass('is-active', tab === 'search');
    this.statsTabBtn.toggleClass('is-active', tab === 'stats');
    this.locationTabBtn.toggleClass('is-active', tab === 'location');
    this.tagAggTabBtn.toggleClass('is-active', tab === 'tag');

    // Always clean up search state when leaving the search tab
    if (tab !== 'search' && (this.searchActive || prevTab === 'search')) {
      this.searchActive = false;
      this.showingSearchRewind = false;
      this.searchVersion++;
      if (this.searchDebounceTimer !== null) {
        window.clearTimeout(this.searchDebounceTimer);
        this.searchDebounceTimer = null;
      }
    }

    if (tab === 'search') {
      this.capturePaneEl.show();
      this.statsPaneEl.hide();
      this.inputCardEl.hide();
      this.searchBarEl.show();
      this.locationBarEl.hide();
      this.tagAggBarEl.hide();
      this.searchActive = true;

      if (prevTab !== 'search') {
        const focusSearchInput = options?.focusSearchInput ?? false;
        const rerollRandom = options?.rerollRandom ?? true;
        if (!focusSearchInput) {
          const active = this.searchInputEl?.ownerDocument?.activeElement as { blur?: () => void } | null | undefined;
          if (active && active !== this.searchInputEl && typeof active.blur === 'function') {
            active.blur();
          }
        }
        this.searchInputEl.value = this.searchQuery;
        this.updateSearchActionBtn();
        if (this.searchQuery.length === 0) {
          this.disposeDays();
          this.timelineEl.empty();
          this.exhausted = false;
          this.searchFileQueue = [];
          this.searchCursor = 0;
          void this.showSearchRewind({ rerollRandom });
        } else {
          void this.runSearch(this.searchQuery);
        }
        if (focusSearchInput) {
          window.setTimeout(() => this.searchInputEl.focus(), 50);
        }
      }
    } else if (tab === 'capture') {
      this.capturePaneEl.show();
      this.statsPaneEl.hide();
      this.inputCardEl.show();
      this.capturePlaceholder?.enter();
      this.searchBarEl.hide();
      this.locationBarEl.hide();
      this.tagAggBarEl.hide();

      // Rebuild if coming from any non-capture tab, or if timeline looks stale
      // (e.g. capture → search → capture leaves search content in timelineEl)
      if (prevTab !== 'capture') {
        if (!this.editingEntry) this.reconcileCurrentDay();
        void this.fullRebuild();
        void this.refreshOnThisDayEntry();
      }
    } else if (tab === 'location') {
      this.capturePaneEl.show();
      this.statsPaneEl.hide();
      this.inputCardEl.hide();
      this.searchBarEl.hide();
      this.locationBarEl.show();
      this.tagAggBarEl.hide();

      if (prevTab !== 'location') {
        this.disposeDays();
        this.timelineEl.empty();
        this.selectedLocationCity = null;
        this.locationDrilled = false;
        this.locationBackBtn.classList.add('is-hidden');
        this.locationViewToggleEl.show();
        this.mapZoom = MAP_MIN_ZOOM;
        this.mapScrollLeft = null;
        this.mapScrollTop = 0;
        this.locationTitleEl.setText(t('location.all'));
        void this.loadLocationIndex().then(() => {
          // Bail if the user already navigated away or picked a city while scanning
          if (this.currentTab === 'location' && !this.locationDrilled) {
            if (this.locationViewMode === 'map') this.renderLocationMap();
            else this.renderLocationList();
          }
        });
      }
    } else if (tab === 'tag') {
      this.capturePaneEl.show();
      this.statsPaneEl.hide();
      this.inputCardEl.hide();
      this.searchBarEl.hide();
      this.locationBarEl.hide();
      this.tagAggBarEl.show();

      if (prevTab !== 'tag') {
        this.disposeDays();
        this.timelineEl.empty();
        this.selectedTag = null;
        this.tagAggBackBtn.classList.add('is-hidden');
        this.tagAggTitleEl.setText(t('tag.all'));
        this.tagSearchBtn.classList.remove('is-hidden');
        this.closeTagSearch();
        void this.loadTagIndex().then(() => {
          // Bail if the user already navigated away or picked a tag while scanning
          if (this.currentTab === 'tag' && this.selectedTag === null) {
            this.renderTagList();
          }
        });
      }
    } else {
      // stats tab
      this.capturePaneEl.hide();
      this.statsPaneEl.show();
      this.inputCardEl.show();
      this.searchBarEl.hide();
      this.locationBarEl.hide();
      this.tagAggBarEl.hide();

      if (this.statsPaneEl.childElementCount === 0) {
        this.buildStatsPane();
      }
      void this.loadAllStats();
    }
  }

  private toggleSearch() {
    if (this.currentTab === 'search') {
      this.switchTab('capture');
    } else {
      this.switchTab('search');
    }
  }

  private async runSearch(query: string) {
    if (!this.searchActive) return;

    if (query.length === 0) {
      await this.showSearchRewind({ rerollRandom: false });
      return;
    }

    // Version stamp — any newer call invalidates this one
    const version = ++this.searchVersion;

    this.showingSearchRewind = false;
    this.disposeDays();
    this.timelineEl.empty();
    this.resetTimelineSentinel();
    this.exhausted = false;
    this.searchFileQueue = [];
    this.searchCursor = 0;
    if (this.timelineScrollEl) this.timelineScrollEl.scrollTop = 0;

    if (!appHasDailyNotesPluginLoaded()) {
      this.renderTopLevelMessage(t('notice.dailyNotesRequired'));
      return;
    }

    this.renderTopLevelMessage(t('search.searching'));

    // Build the sorted file queue (newest → oldest) once, then scan lazily
    const allNotes = getAllDailyNotes();
    const queue: Array<{ date: Moment; file: TFile }> = [];
    for (const file of Object.values(allNotes)) {
      if (!(file instanceof TFile)) continue;
      const date = getDateFromFile(file, 'day');
      if (date) queue.push({ date: date.clone().startOf('day'), file });
    }
    queue.sort((a, b) => (a.date.isBefore(b.date) ? 1 : -1));
    this.searchFileQueue = queue.map(q => q.file);

    if (this.searchVersion !== version) return;

    // Kick off the first batch — sentinel / intersection observer handles the rest
    await this.loadMoreSearchResults();
  }

  /** Scan the next batch of files in searchFileQueue and append matching days. */
  private async loadMoreSearchResults(): Promise<void> {
    const version = this.searchVersion;
    if (!this.searchActive) return;
    if (this.loadingMore && this.searchLoadingVersion === version) return;
    // No queue built yet (user hasn't typed anything) — do nothing
    if (this.searchFileQueue.length === 0) return;
    this.loadingMore = true;
    this.searchLoadingVersion = version;

    const query = this.searchQuery;
    const lower = query.toLowerCase();
    const batchSize = 20;
    let found = 0;

    try {
      while (this.searchCursor < this.searchFileQueue.length && found < batchSize) {
        if (this.searchVersion !== version) return;

        const file = this.searchFileQueue[this.searchCursor++];
        const date = getDateFromFile(file, 'day');
        if (!date) continue;

        try {
          const content = await this.app.vault.cachedRead(file);
          if (!this.searchActive || this.searchVersion !== version) return;
          const section = findSection(
            content,
            this.plugin.settings.targetHeading,
            this.plugin.settings.headingLevel,
          );
          if (!section) continue;
          const text = content.slice(section.from, section.to);
          const entries = parseJournalEntries(text, this.plugin.settings.timestampPattern);
          const matched = entries.filter(e => this.entryMatchesQuery(e.text, lower));
          if (matched.length === 0) continue;

          // Remove the "searching…" placeholder on first hit
          if (this.days.length === 0) this.timelineEl.empty();

          const day: DaySection = {
            date: date.clone().startOf('day'),
            el: createDiv({ cls: 'jp-timeline-day' }),
            scope: new Component(),
            filePath: file.path,
          };
          day.scope.load();
          this.renderSearchDayContent(day, matched, query);
          this.timelineEl.appendChild(day.el);
          this.days.push(day);
          found++;
        } catch {
          // skip unreadable files
        }
      }

      if (!this.searchActive || this.searchVersion !== version) return;

      if (this.searchCursor >= this.searchFileQueue.length) {
        this.exhausted = true;
        if (this.days.length === 0) {
          this.timelineEl.empty();
          this.renderTopLevelMessage(t('search.noResults', { query }));
        } else {
          this.markEndOfTimeline();
        }
      }
    } finally {
      if (this.searchLoadingVersion === version) {
        this.loadingMore = false;
        this.searchLoadingVersion = null;
      }
    }
  }

  /**
   * Check whether the searchable text of an entry contains the query.
   * Strips wiki-embeds and markdown image syntax before matching so that
   * file paths (e.g. "Recordings/2024-01-01_...m4a") don't cause false hits.
   */
  private entryMatchesQuery(text: string, lowerQuery: string): boolean {
    const stripped = extractThreadMetadata(text).cleanText
      .replace(/!\[\[[^\]]*\]\]/g, '')  // remove ![[...]] embeds
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')  // remove ![alt](url) images
      .toLowerCase();
    return stripped.includes(lowerQuery);
  }

  /** Render search result entries with keyword highlight. */
  private renderSearchDayContent(day: DaySection, entries: JournalEntry[], query: string) {
    const headerLabel = this.formatDateHeader(day.date, entries.length);
    const headerRow = day.el.createDiv({ cls: 'jp-timeline-entry jp-timeline-entry--header' });
    headerRow.createDiv({ cls: 'jp-timeline-dot jp-timeline-dot--header' });
    const headerCard = headerRow.createDiv({ cls: 'jp-timeline-header-card' });
    const headerText = headerCard.createDiv({ cls: 'jp-timeline-header-text' });
    headerText.createDiv({ cls: 'jp-timeline-header-title', text: headerLabel.title });
    headerText.createDiv({ cls: 'jp-timeline-header-sub', text: t('search.matchCount', { count: String(entries.length) }) });
    this.addOpenNoteBtn(headerCard, day);

    const sourcePath = day.filePath ?? '';
    const sorted = [...entries].sort((a, b) =>
      a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : b.lineIndex - a.lineIndex,
    );

    for (const entry of sorted) {
      const row = day.el.createDiv({ cls: 'jp-timeline-entry' });
      row.createDiv({ cls: 'jp-timeline-dot' });

      const head = row.createDiv({ cls: 'jp-timeline-entry-head' });
      head.createSpan({ cls: 'jp-timestamp', text: entry.timestamp });
      const { bodyText, location, threadMeta } = this.prepareEntryDisplay(entry);
      if (location) this.renderLocationChip(head, day, entry, location);
      this.attachThreadChipSlot(head, day, entry, threadMeta);

      const bubble = row.createDiv({ cls: 'jp-timeline-bubble jp-search-bubble' });
      // Render markdown first, then highlight keywords in the resulting DOM text nodes
      void this.renderEntryBody(bodyText, bubble, sourcePath, day.scope).then(() => {
        this.highlightKeyword(bubble, query);
        this.applyImageGrid(bubble);
        this.attachImagePreviews(bubble);
        this.renderFileEmbedCards(bubble);
        this.attachTagClickHandlers(bubble);
      });

      this.registerEntryMenu(day, entry, row, head, bubble);
    }
  }

  /**
   * When a memo's images were submitted together (see `handleSubmit`, which
   * joins all pending images/audio into one space-separated line of
   * `![[...]]` embeds), Obsidian's renderer places them as sibling embed
   * spans wherever that line ends up in the DOM — not reliably inside a
   * `<p>`. If the memo body ends with a list (numbered notes, etc.) right
   * before the images with no blank line between them, the image line gets
   * absorbed as a "tight list" continuation directly inside that list
   * item's `<li>`, with no paragraph wrapper at all, only a `<br>`
   * separating it from the preceding text.
   *
   * So instead of assuming a wrapper tag, this groups image embeds by
   * whatever DOM parent they actually share, and — as long as nothing but
   * the embeds themselves and `<br>` separators sit between the first and
   * last embed in that parent — lifts that run out into its own grid
   * `<div>`, leaving any other sibling content (like the list item's text)
   * untouched.
   */
  /**
   * Render an entry body into `bubble`, one container per blank-line-separated
   * block, so the gaps the user typed survive into the card.
   *
   * Rendering the text in one pass would lose them: markdown keeps no record
   * of where a blank line sat inside a list, so no amount of CSS can tell an
   * item the user spaced out from one they didn't. The trade-off is that a
   * list broken across blocks becomes several lists — invisible for bullets,
   * but an ordered list restarts its numbering at each gap.
   */
  private renderEntryBody(
    bodyText: string,
    bubble: HTMLElement,
    sourcePath: string,
    scope: Component,
  ): Promise<void> {
    const blocks = splitMarkdownBlocks(bodyText);
    if (blocks.length <= 1) {
      return MarkdownRenderer.render(this.app, bodyText, bubble, sourcePath, scope)
        .then(() => {
          this.shortenBareLinks(bubble);
          enhanceNoteReferencePills(bubble);
          enhanceTagPills(bubble);
        });
    }
    // Create every holder up front so the blocks keep their order regardless
    // of which render promise settles first.
    const holders = blocks.map(() => bubble.createDiv({ cls: 'jp-md-block' }));
    return Promise.all(
      blocks.map((block, i) =>
        MarkdownRenderer.render(this.app, block, holders[i], sourcePath, scope),
      ),
    ).then(() => {
      this.shortenBareLinks(bubble);
      enhanceNoteReferencePills(bubble);
      enhanceTagPills(bubble);
    });
  }

  /**
   * Collapse bare URLs in a rendered entry down to their host name.
   *
   * A pasted link arrives as its own label — text identical to href — and a
   * long one can swamp the memo it belongs to. Only that case is rewritten:
   * a link the user gave a label to (`[title](url)`) already reads short and
   * is left alone. The href is untouched, so clicking still goes where it
   * always did, and the full address remains its accessible name.
   */
  private shortenBareLinks(bubble: HTMLElement) {
    for (const embed of Array.from(bubble.querySelectorAll<HTMLElement>('.internal-embed'))) {
      embed.toggleClass('jp-timeline-audio-embed', embed.querySelector('audio') !== null);
    }
    for (const a of Array.from(bubble.querySelectorAll('a'))) {
      const href = a.getAttribute('href') ?? '';
      if (!/^https?:\/\//i.test(href)) continue;
      const text = (a.textContent ?? '').trim();
      if (text !== href && text !== href.replace(/\/+$/, '')) continue;
      let host: string;
      try {
        host = new URL(href).hostname.replace(/^www\./i, '');
      } catch {
        continue;
      }
      if (!host) continue;
      a.setText(host);
      a.addClass('jp-short-link');
      a.setAttr('aria-label', href);
    }
  }

  private applyImageGrid(bubble: HTMLElement) {
    const embeds = Array.from(bubble.querySelectorAll('.internal-embed'))
      .filter(el => el.querySelector('img'));

    const byParent = new Map<Element, Element[]>();
    for (const embed of embeds) {
      const parent = embed.parentElement;
      if (!parent) continue;
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push(embed);
    }

    for (const [parent, group] of byParent) {
      if (group.length < 2) continue;

      const elementChildren = Array.from(parent.children);
      const first = elementChildren.indexOf(group[0]);
      const last = elementChildren.indexOf(group[group.length - 1]);
      const between = elementChildren.slice(first, last + 1);
      if (between.some(el => !group.includes(el) && el.tagName !== 'BR')) continue;

      const wrapper = createDiv();
      wrapper.className = 'jp-timeline-image-grid';
      wrapper.setAttribute('data-count', String(group.length));
      parent.insertBefore(wrapper, group[0]);
      for (const el of between) {
        if (el.tagName === 'BR') el.remove();
      }
      for (const embed of group) wrapper.appendChild(embed);
    }
  }

  /**
   * Makes every embedded image in a rendered bubble clickable for a
   * full-screen preview (reuses the same `ImagePreviewModal` as the
   * pending-attachment thumbnails). Applies to single images too, not just
   * grid ones — otherwise a memo with exactly one photo would be the odd
   * one out.
   */
  private attachImagePreviews(bubble: HTMLElement) {
    const embeds = Array.from(bubble.querySelectorAll('.internal-embed')).filter(
      (el): el is HTMLElement => !!el.querySelector('img'),
    );
    const items: ImagePreviewItem[] = embeds.map(el => {
      const img = el.querySelector('img');
      // `.internal-embed[src]` holds the raw wikilink text; resolve it to a
      // real vault path so the preview can offer "copy image link".
      const linktext = el.getAttribute('src') ?? '';
      const dest = linktext ? this.app.metadataCache.getFirstLinkpathDest(linktext, '') : null;
      return {
        src: img.getAttribute('src') ?? '',
        alt: img.getAttribute('alt') ?? '',
        path: dest?.path,
      };
    });
    embeds.forEach((embed, idx) => {
      embed.addEventListener('click', evt => {
        evt.preventDefault();
        evt.stopPropagation();
        new ImagePreviewModal(this.app, items, idx).open();
      });
    });
  }

  /**
   * Replace generic-file `![[...]]` embeds (PDFs, docs, archives, video —
   * anything that isn't image/audio/note) in a rendered bubble with a
   * compact file card. Clicking the card defers to Obsidian's default open
   * behaviour — matches the pending-attachment strip's click handler so the
   * timeline and composer feel consistent.
   */
  private renderFileEmbedCards(bubble: HTMLElement): void {
    const embeds = Array.from(bubble.querySelectorAll<HTMLElement>('.internal-embed'));
    for (const embed of embeds) {
      if (embed.querySelector('img')) continue; // handled by image code path
      const src = embed.getAttribute('src') ?? '';
      const path = src.split('#')[0].split('|')[0].trim();
      if (path.length === 0) continue;
      const abstract = this.app.metadataCache.getFirstLinkpathDest(path, '');
      if (!(abstract instanceof TFile)) continue;
      const ext = abstract.extension.toLowerCase();
      // Audio still needs Obsidian's own player; notes are legitimate embeds;
      // images are handled above. Only intercept the "generic file" shape.
      if (/^(m4a|mp3|wav|ogg|flac|opus|aac|webm)$/.test(ext)) continue;
      if (ext === 'md' || ext === '') continue;
      if (/^(png|jpe?g|gif|webp|bmp|svg|heic|heif|tiff?)$/.test(ext)) continue;

      const card = createEl('a');
      card.className = 'jp-timeline-file-card';
      card.setAttribute('href', '#');
      card.setAttribute('aria-label', t('capture.openFile'));
      const iconEl = card.createSpan({ cls: 'jp-timeline-file-card-icon' });
      setIcon(iconEl, fileIconName(ext));
      const meta = card.createDiv({ cls: 'jp-timeline-file-card-meta' });
      meta.createSpan({ cls: 'jp-timeline-file-card-name', text: abstract.name });
      meta.createSpan({
        cls: 'jp-timeline-file-card-size',
        text: formatBytes(abstract.stat.size),
      });
      card.addEventListener('click', evt => {
        evt.preventDefault();
        evt.stopPropagation();
        this.openFileWithDefaultApp(abstract);
      });
      embed.replaceWith(card);
    }
  }

  /**
   * Redirects clicks on rendered `#tag` links (Obsidian's own `a.tag`
   * anchors) away from core's default tag search and into this plugin's
   * tag aggregation tab instead.
   */
  private attachTagClickHandlers(bubble: HTMLElement) {
    for (const a of Array.from(bubble.querySelectorAll<HTMLAnchorElement>('a.tag'))) {
      a.addEventListener('click', evt => {
        evt.preventDefault();
        evt.stopPropagation();
        const tag = a.getAttribute('href') || a.textContent || '';
        if (tag) void this.openTagAggregation(tag);
      });
    }
    // 在侧栏里渲染出来的 wikilink（`.internal-link`），Obsidian 全局委托
    // 不总能可靠触发（点了没反应）。手动接管：把点击派发到主编辑区，
    // 而不是在侧栏内部打开。
    for (const a of Array.from(bubble.querySelectorAll<HTMLAnchorElement>('a.internal-link'))) {
      a.addEventListener('click', evt => {
        evt.preventDefault();
        evt.stopPropagation();
        const href = a.getAttribute('data-href') || a.getAttribute('href') || '';
        if (!href) return;
        const newLeaf = evt.metaKey || evt.ctrlKey;
        this.openInternalLink(href, newLeaf);
      });
    }
  }

  /**
   * 打开 wikilink 指向的笔记。若已经有 tab 打开了这个文件，直接激活该 tab；
   * 否则再新开。按住 ⌘/Ctrl 时强制新开一个 tab。
   */
  private openInternalLink(href: string, forceNewLeaf: boolean): void {
    if (!forceNewLeaf && !href.includes('#')) {
      const target = this.app.metadataCache.getFirstLinkpathDest(href, '');
      if (target) {
        let existing: import('obsidian').WorkspaceLeaf | null = null;
        this.app.workspace.iterateAllLeaves(leaf => {
          if (existing) return;
          const viewFile = (leaf.view as { file?: TFile | null } | undefined)?.file;
          const stateFile = (leaf.getViewState().state as { file?: string } | undefined)?.file;
          if (viewFile?.path === target.path || stateFile === target.path) {
            existing = leaf;
          }
        });
        if (existing) {
          this.app.workspace.setActiveLeaf(existing, { focus: true });
          return;
        }
      }
    }
    void this.app.workspace.openLinkText(href, '', forceNewLeaf);
  }

  /** Switches to the tag aggregation tab and drills straight into `tag`. */
  private async openTagAggregation(tag: string) {
    const normalized = tag.startsWith('#') ? tag : `#${tag}`;
    const from = this.currentTab;
    this.tagReturnTab =
      from === 'capture' || from === 'search' || from === 'location' ? from : null;
    this.switchTab('tag');
    await this.ensureTagIndexAndRenderList();
    this.selectTag(normalized);
  }

  /** Walk DOM text nodes and wrap keyword occurrences in highlight spans. */
  private highlightKeyword(el: HTMLElement, query: string) {
    const lower = query.toLowerCase();
    const walker = activeDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    let node: Node | null;
    while ((node = walker.nextNode())) nodes.push(node as Text);

    for (const textNode of nodes) {
      const text = textNode.nodeValue ?? '';
      const idx = text.toLowerCase().indexOf(lower);
      if (idx === -1) continue;

      const frag = createFragment();
      let cursor = 0;
      let pos = text.toLowerCase().indexOf(lower, cursor);
      while (pos !== -1) {
        if (pos > cursor) frag.appendChild(activeDocument.createTextNode(text.slice(cursor, pos)));
        const mark = createEl('mark');
        mark.className = 'jp-search-highlight';
        mark.textContent = text.slice(pos, pos + query.length);
        frag.appendChild(mark);
        cursor = pos + query.length;
        pos = text.toLowerCase().indexOf(lower, cursor);
      }
      if (cursor < text.length) frag.appendChild(activeDocument.createTextNode(text.slice(cursor)));
      textNode.parentNode?.replaceChild(frag, textNode);
    }
  }


  // Store translation keys, not rendered strings: every pick uses the current language.
  private static readonly INPUT_PLACEHOLDERS = [
    'capture.placeholder.happening',
    'capture.placeholder.onYourMind',
    'capture.placeholder.goingOn',
    'capture.placeholder.jotDown',
    'capture.placeholder.justHappened',
    'capture.placeholder.worthRemembering',
    'capture.placeholder.upTo',
    'capture.placeholder.saySomething',
    'capture.placeholder.whatsNew',
    'capture.placeholder.beforeItFades',
  ] as const satisfies readonly TranslationKey[];

  private pickRandomPlaceholder(): string {
    const pool = JournalCaptureView.INPUT_PLACEHOLDERS;
    return t(pool[Math.floor(Math.random() * pool.length)]);
  }

  private static readonly LOCATION_EMPTY_PLACEHOLDERS = [
    'location.emptyPlaceholder.noFootprints',
    'location.emptyPlaceholder.noPlaceYet',
    'location.emptyPlaceholder.blankMap',
    'location.emptyPlaceholder.somewhereSomeday',
    'location.emptyPlaceholder.waitingForStories',
    'location.emptyPlaceholder.noDots',
    'location.emptyPlaceholder.noMarkYet',
    'location.emptyPlaceholder.firstCoordinate',
  ] as const satisfies readonly TranslationKey[];

  private pickRandomLocationEmptyPlaceholder(): string {
    const pool = JournalCaptureView.LOCATION_EMPTY_PLACEHOLDERS;
    return t(pool[Math.floor(Math.random() * pool.length)]);
  }

  private setupCapturePlaceholder() {
    const wrapper = this.inputWrapperEl || this.textareaEl.parentElement;
    if (!wrapper) return;
    this.capturePlaceholder = new CapturePlaceholder(this.textareaEl, wrapper,
      () => this.isInThreadView()
        ? [t('thread.composerPlaceholder')]
        : JournalCaptureView.INPUT_PLACEHOLDERS.map(key => t(key)),
      () => (this.currentTab === 'capture' || this.isInThreadView()) && !this.editingEntry && !this.inputComposing && !this.isSubmitting,
      this.containerEl);
  }

  private buildInputCard(root: HTMLElement) {
    this.inputCardEl = root.createDiv({ cls: 'jp-capture-card' });

    // Top-of-card pill row — holds the editing pill plus the capture-time /
    // location / metadata-hint pills, all lined up above the textarea so the
    // context of what will be submitted is visible in one place.
    this.topPillRowEl = this.inputCardEl.createDiv({ cls: 'jp-capture-top-pill-row' });

    // Editing-mode pill — shown once an existing entry is loaded into the
    // input box for editing. Clicking × cancels the edit.
    this.editingPillEl = this.topPillRowEl.createDiv({ cls: 'jp-capture-time-pill jp-capture-editing-pill jp-location-pill--hidden' });

    // Pending follow-up pill — shown while composing a follow-up to an older memo.
    this.followUpPillEl = this.topPillRowEl.createDiv({ cls: 'jp-capture-time-pill jp-followup-pill jp-location-pill--hidden' });

    // Pending-image thumbnail strip — sits above the textarea, pushing it
    // down, so added images preview like an attachment card would.
    this.attachmentListEl = this.inputCardEl.createDiv({ cls: 'jp-capture-attachments jp-capture-attachments--empty' });

    // Wrapper for composer input
    const inputWrapper = this.inputCardEl.createDiv({ cls: 'jp-capture-input-wrapper' });
    this.inputWrapperEl = inputWrapper;

    this.composerHandle = createCaptureComposer(inputWrapper, this.pickRandomPlaceholder(), {
      isMobile: Platform.isMobile,
    });
    this.textareaEl = this.composerHandle.element;
    this.textareaEl.addEventListener('input', () => {
      this.refreshSubmitState();
      this.autoResizeTextarea(false);
      this.scheduleDraftSave();
      // Run synchronously (desktop / normal case) and again on the next tick.
      // On iOS software keyboards, `selectionStart` sometimes still points
      // *before* the just-inserted character when 'input' fires — the sync
      // pass would see caret=0 for a value of "#" and bail out. Deferring
      // gives the selection a chance to catch up so a lone "#" still opens
      // the popup.
      this.updateTagSuggestions();
      this.updateMentionSuggestions();
      if (Platform.isMobile) {
        window.setTimeout(() => {
          this.updateTagSuggestions();
          this.updateMentionSuggestions();
        }, 0);
      }
    });
    // Cursor moves (arrow keys, clicks) don't fire 'input' — re-check the
    // trigger so the popup follows the caret / closes when it leaves the tag.
    this.textareaEl.addEventListener('keyup', (e: KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === 'Escape') this.compositionEndedAt = -Infinity;
      // Navigation/selection keys are handled (and preventDefault'd) on
      // keydown below when a popup is open — nothing left to do here.
      // Closing a suggestion on Escape must not immediately reopen it on keyup.
      if (e.key === 'Escape' || this.inputComposing) return;
      const navKey = ['ArrowUp', 'ArrowDown', 'Enter', 'Tab'].includes(e.key);
      if (!(this.tagSuggestRange && navKey)) this.updateTagSuggestions();
      if (!(this.mentionSuggestRange && navKey)) this.updateMentionSuggestions();
    });
    this.textareaEl.addEventListener('click', () => {
      this.updateTagSuggestions();
      this.updateMentionSuggestions();
    });
    this.textareaEl.addEventListener('blur', () => {
      // Defer so a mousedown on the popup (which fires before blur) can
      // still register its click before we tear the list down.
      window.setTimeout(() => {
        const activeEl = this.textareaEl.ownerDocument?.activeElement;
        if (activeEl && (activeEl === this.textareaEl || this.textareaEl.contains(activeEl))) {
          return;
        }
        this.closeTagSuggest();
        this.closeMentionSuggest();
      }, 0);
    });
    this.textareaEl.addEventListener('compositionstart', () => {
      this.inputComposing = true;
      this.compositionEndedAt = -Infinity;
      this.onCardCompositionStart();
    });
    this.textareaEl.addEventListener('compositionend', (event: CompositionEvent) => {
      this.inputComposing = false;
      this.compositionEndedAt = event.timeStamp;
      this.onCardCompositionEnd();
    });
    this.textareaEl.addEventListener('keydown', (e: KeyboardEvent) => {
      // IME confirmation must never save or select a tag/note suggestion.
      if (this.isInputMethodEvent(e)) return;
      if (this.handleSubmitShortcut(e)) return;
      if (this.handleFormatShortcut(e)) return;
      if (this.handleZenEscape(e)) return;
      // Mention popup takes priority when both would otherwise react, since
      // the two triggers ('#' and '@') can never be active at the same time.
      if (this.mentionSuggestRange) {
        this.handleMentionSuggestKeydown(e);
      } else {
        this.handleTagSuggestKeydown(e);
      }
    }, { capture: true });

    this.tagSuggestEl = inputWrapper.createDiv({ cls: 'jp-tag-suggest jp-tag-suggest--hidden' });
    this.mentionSuggestEl = inputWrapper.createDiv({ cls: 'jp-tag-suggest jp-mention-suggest jp-tag-suggest--hidden' });

    this.registerEvent(this.app.metadataCache.on('changed', () => {
      this.tagCache = null;
      this.mentionCache = null;
    }));
    this.registerEvent(this.app.vault.on('create', () => { this.mentionCache = null; }));
    this.registerEvent(this.app.vault.on('delete', () => { this.mentionCache = null; }));
    this.registerEvent(this.app.vault.on('rename', () => { this.mentionCache = null; }));
    // Attachment paste (images + generic files): intercept at document level
    // (capture phase) for reliability
    this.registerDomEvent(document, 'paste', (e: ClipboardEvent) => this.runAttachmentAction(async () => {
      const items = e.clipboardData?.items;
      if (!items) return;
      // Only intercept if focus is inside our textarea
      if (!this.inputCardEl.contains(activeDocument.activeElement)) return;
      const images: File[] = [];
      const others: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind !== 'file') continue;
        const blob = item.getAsFile();
        if (!blob) continue;
        if (item.type.startsWith('image/')) images.push(blob);
        else others.push(blob);
      }
      if (images.length === 0 && others.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (images.length > 0) await this.addImageFiles(images);
      if (others.length > 0) await this.addFiles(others);
    }), true);
    // Attachment drag & drop (images route to image pipeline for compression;
    // non-image files go through the file pipeline with the 10MB cap).
    this.textareaEl.addEventListener('drop', (e) => this.runAttachmentAction(async () => {
      const files = e.dataTransfer?.files;
      if (!files) return;
      const all = Array.from(files);
      const images = all.filter(f => f.type.startsWith('image/'));
      const others = all.filter(f => !f.type.startsWith('image/'));
      if (images.length === 0 && others.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      if (images.length > 0) await this.addImageFiles(images);
      if (others.length > 0) await this.addFiles(others);
    }));
    this.textareaEl.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
    }, true);

    // Hidden file input for image and generic-file upload (attached to capture pane so click() never
    // bubbles into inputCardEl). Accepts any type; images route to the image pipeline (with EXIF/compression)
    // and non-image files route to the generic file pipeline.
    const fileInput = root.createEl('input', {
      cls: 'jp-capture-image-input',
      attr: {
        type: 'file',
        multiple: 'true',
      },
    });
    fileInput.hide();
    fileInput.addEventListener('cancel', () => {
      this.composerFilePickerPending = false;
    });
    fileInput.addEventListener('change', () => this.runAttachmentAction(async () => {
      this.composerFilePickerPending = false;
      const files = fileInput.files;
      if (!files || files.length === 0) return;
      const arr = Array.from(files);
      fileInput.value = '';
      const images = arr.filter(f => f.type.startsWith('image/'));
      const others = arr.filter(f => !f.type.startsWith('image/'));
      if (images.length > 0) await this.addImageFiles(images);
      if (others.length > 0) await this.addFiles(others);
    }));
    const recBar = this.inputCardEl.createDiv({ cls: 'jp-recording-bar' });
    recBar.hide();
    const recWaveRow = recBar.createDiv({ cls: 'jp-recording-wave-row' });
    const recCanvas = recWaveRow.createEl('canvas', { cls: 'jp-recording-waveform' });
    const recMeta = recWaveRow.createDiv({ cls: 'jp-recording-meta' });
    const recTime = recMeta.createSpan({ cls: 'jp-recording-time', text: '00:00' });
    const recStatus = recMeta.createSpan({ cls: 'jp-recording-status', text: t('capture.recording') });
    // Centered stop button shown beneath the waveform while recording.
    const recStopBtn = recBar.createEl('button', {
      cls: 'jp-recording-stop',
      attr: { 'aria-label': t('capture.stop') },
    });
    setIcon(recStopBtn, 'square');

    // Local to this composer so late permissions/saves cannot affect a reopened view.
    let recordingClosed = false;
    let mediaRecorder: MediaRecorder | null = null;
    let audioChunks: Blob[] = [];
    let recordingTimeout: number | null = null;
    let recordingClockTimer: number | null = null;
    let audioCtx: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;
    let rafId: number | null = null;
    let recordStartedAt = 0;
    // Realtime STT state
    let realtimeCapture: PcmCapture | null = null;
    let realtimeTimer: number | null = null;
    let segmentFrames: Float32Array[] = []; // current VAD segment being built
    let vadSilenceSamples = 0; // consecutive silent samples within the segment
    let vadSegmentSamples = 0; // total samples in the current segment
    let lastTranscript = ''; // trailing text from the previous segment → prompt context
    let realtimeBaseCursor = 0; // insertion point for streamed text
    let realtimeRegionStart = 0; // textarea index where the streamed region begins
    let realtimeActive = false; // whether live streaming is on for this session
    let pendingFlush: Promise<void> = Promise.resolve(); // serialize segment sends
    let vadFirstSegment = true; // until the first segment flushes, allow an early first-word cut
    // VAD tuning (sample-based so it adapts to any sample rate).
    const VAD_ENERGY_RMS = 0.012;      // below this RMS → considered silence (lowered so brief in-speech dips aren't misread as pauses)
    const VAD_SILENCE_CUT_SAMPLES = 0.45; // 450ms of silence ends a segment — long enough to ride through mid-sentence breaths
    const VAD_MAX_SEG_SAMPLES = 4.0;   // force-cut a segment at 4s (caps worst-case latency)
    const VAD_MIN_SEG_SAMPLES = 0.8;   // drop segments shorter than 0.8s
    const VAD_FIRST_FLUSH_SAMPLES = 2.4; // first segment flushes early — but not so early it splits the opening sentence

    const formatDuration = (ms: number) => {
      const total = Math.floor(ms / 1000);
      const m = String(Math.floor(total / 60)).padStart(2, '0');
      const s = String(total % 60).padStart(2, '0');
      return `${m}:${s}`;
    };

    const clearRecordingClock = () => {
      if (recordingClockTimer !== null) {
        window.clearInterval(recordingClockTimer);
        recordingClockTimer = null;
      }
    };

    const teardownAnalyser = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (realtimeTimer !== null) {
        window.clearInterval(realtimeTimer);
        realtimeTimer = null;
      }
      realtimeCapture?.dispose();
      realtimeCapture = null;
      if (audioCtx) {
        void audioCtx.close();
        audioCtx = null;
        analyser = null;
      }
      segmentFrames = [];
      vadSilenceSamples = 0;
      vadSegmentSamples = 0;
      lastTranscript = '';
    };

    // Pick the best supported recording mime, preferring m4a (mp4) and
    // gracefully degrading to webm. Chromium historically lacks audio/mp4
    // support, so探测 is mandatory rather than hard-coding.
    const pickRecordingMime = (): string => {
      const candidates = [
        'audio/mp4;codecs=mp4a.40.2',
        'audio/mp4',
        'audio/webm;codecs=opus',
        'audio/webm',
      ];
      for (const t of candidates) {
        try {
          if (MediaRecorder.isTypeSupported(t)) return t;
        } catch { /* keep probing */ }
      }
      return ''; // let the UA decide
    };

    const waveformSmoothing = new Float32Array(48);
    const drawWaveform = () => {
      if (!analyser || !recCanvas) {
        rafId = null;
        return;
      }
      const ctx2d = recCanvas.getContext('2d');
      if (!ctx2d) {
        rafId = null;
        return;
      }
      const buf = new Uint8Array(analyser.fftSize);
      analyser.getByteTimeDomainData(buf);
      const w = recCanvas.width;
      const h = recCanvas.height;
      ctx2d.clearRect(0, 0, w, h);

      const stroke = getComputedStyle(recBar)
        .getPropertyValue('--jp-recording-stroke')
        .trim() || '#7c3aed';
      ctx2d.fillStyle = stroke;

      // Symmetric capsule bars mirrored around the horizontal mid-line.
      const barCount = 48;
      const gap = Math.max(1, w * 0.012);
      const barW = (w - gap * (barCount - 1)) / barCount;
      const mid = h / 2;
      const maxHalf = mid * 0.98; // let bars nearly touch the edges
      const minHalf = Math.max(1, h * 0.05); // baseline so bars always read
      const samplesPerBar = buf.length / barCount;
      const r = barW / 2; // fully rounded → capsule
      // Per-bar smoothing state, created once and reused across frames.
      const smooth = waveformSmoothing;
      const gain = 2.4; // amplify raw mic level (typically 0.1–0.3)

      for (let i = 0; i < barCount; i++) {
        // Peak amplitude in this bar's slice of samples.
        let peak = 0;
        const start = Math.floor(i * samplesPerBar);
        const end = Math.floor((i + 1) * samplesPerBar);
        for (let j = start; j < end; j++) {
          const v = Math.abs(buf[j] - 128) / 128; // 0..1
          if (v > peak) peak = v;
        }
        // Non-linear expansion so quiet speech still moves the bars visibly:
        // gain → clamp → sqrt curve lifts the lower end.
        const expanded = Math.sqrt(Math.min(1, peak * gain));
        // Smooth toward the new value to avoid jitter (attack/release).
        const prev = smooth[i];
        const target = expanded > prev ? expanded : prev * 0.82 + expanded * 0.18;
        smooth[i] = target;
        const half = Math.max(minHalf, target * maxHalf);
        const x = i * (barW + gap);
        // Top + bottom mirrored capsules.
        if (typeof ctx2d.roundRect === 'function') {
          ctx2d.beginPath();
          ctx2d.roundRect(x, mid - half, barW, half, r);
          ctx2d.fill();
          ctx2d.beginPath();
          ctx2d.roundRect(x, mid, barW, half, r);
          ctx2d.fill();
        } else {
          ctx2d.fillRect(x, mid - half, barW, half);
          ctx2d.fillRect(x, mid, barW, half);
        }
      }

      rafId = window.requestAnimationFrame(drawWaveform);
    };

    const stopRecording = async () => {
      clearRecordingClock();
      if (!mediaRecorder || mediaRecorder.state === 'inactive') return;
      // Freeze the live UI immediately so the waveform/duration stop the
      // moment the user clicks stop — don't wait for onstop or network.
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (realtimeTimer !== null) {
        window.clearInterval(realtimeTimer);
        realtimeTimer = null;
      }
      mediaRecorder.stop();
      mediaRecorder.stream.getTracks().forEach(track => track.stop());
      if (recordingTimeout !== null) {
        window.clearTimeout(recordingTimeout);
        recordingTimeout = null;
      }
    };

    const sttConfigured = () => {
      const s = this.plugin.settings;
      return s.sttEndpoint.trim().length > 0 && s.sttApiKey.trim().length > 0;
    };

    const wantRealtime = () => sttConfigured() && this.plugin.settings.sttRealtime;

    // Append streamed text right after the streaming cursor, keeping the
    // caret at the end so the next chunk lands next to it.
    const appendStreamedText = (text: string) => {
      if (recordingClosed) return;
      const ta = this.textareaEl;
      const pos = realtimeBaseCursor;
      const before = ta.value.substring(0, pos);
      const after = ta.value.substring(pos);
      ta.value = before + text + after;
      realtimeBaseCursor = pos + text.length;
      ta.setSelectionRange(realtimeBaseCursor, realtimeBaseCursor);
      this.refreshSubmitState();
      this.autoResizeTextarea();
    };

    // Encode captured Float32 PCM frames into a standalone 16-bit PCM WAV
    // blob — independently decodable, so every chunk transcribes on its own.
    const encodeWav = (frames: Float32Array[], sampleRate: number): Blob => {
      const total = frames.reduce((n, f) => n + f.length, 0);
      if (total === 0) return new Blob([], { type: 'audio/wav' });
      const buffer = new ArrayBuffer(44 + total * 2);
      const view = new DataView(buffer);
      const writeStr = (off: number, s: string) => {
        for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
      };
      writeStr(0, 'RIFF');
      view.setUint32(4, 36 + total * 2, true);
      writeStr(8, 'WAVE');
      writeStr(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);          // PCM
      view.setUint16(22, 1, true);          // mono
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      writeStr(36, 'data');
      view.setUint32(40, total * 2, true);
      let off = 44;
      for (const frame of frames) {
        for (let i = 0; i < frame.length; i++) {
          let s = Math.max(-1, Math.min(1, frame[i]));
          view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
          off += 2;
        }
      }
      return new Blob([buffer], { type: 'audio/wav' });
    };

    // RMS energy of a PCM frame → drives voice-activity detection.
    const frameRms = (frame: Float32Array): number => {
      let sum = 0;
      for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
      return Math.sqrt(sum / frame.length);
    };

    // Transcribe one VAD segment with the previous segment's trailing text as
    // `prompt` context, then append the result. Serialized so segments are
    // sent in order even if transcription outpaces real time.
    const transcribeSegment = (frames: Float32Array[], sr: number) => {
      pendingFlush = pendingFlush.then(async () => {
        if (recordingClosed) return;
        const wav = encodeWav(frames, sr);
        if (wav.size < 4000) return; // too short → unstable transcript, skip
        try {
          // Feed the tail of the prior transcript as context so cross-segment
          // homophones / word-boundary carryover resolve correctly.
          const promptText = lastTranscript.slice(-64);
          const t = (await this.transcribeAudio(wav, promptText)).trim();
          if (t.length > 0) {
            appendStreamedText(t);
            lastTranscript = (lastTranscript + t).slice(-256);
          }
        } catch {
          // A failed segment shouldn't kill the live session — drop and continue.
        }
      });
    };

    // Flush whatever is currently accumulated in the segment buffer. Used both
    // by the max-length force-cut and by the final flush on stop.
    const flushCurrentSegment = () => {
      if (!audioCtx) return;
      if (segmentFrames.length === 0) return;
      const sr = audioCtx.sampleRate;
      const seg = segmentFrames;
      segmentFrames = [];
      vadSegmentSamples = 0;
      vadSilenceSamples = 0;
      if (seg.reduce((n, f) => n + f.length, 0) / sr < VAD_MIN_SEG_SAMPLES) return;
      vadFirstSegment = false;
      void transcribeSegment(seg, sr);
    };

    // Inspect an incoming PCM frame for voice activity; either accumulate it
    // into the current segment or cut at a silence boundary and transcribe.
    const ingestFrame = (frame: Float32Array) => {
      if (!audioCtx) return;
      const sr = audioCtx.sampleRate;
      segmentFrames.push(new Float32Array(frame));
      vadSegmentSamples += frame.length;

      const silent = frameRms(frame) < VAD_ENERGY_RMS;
      vadSilenceSamples = silent ? vadSilenceSamples + frame.length : 0;

      // Cut after a pause (natural phrase boundary) — best accuracy per send.
      if (vadSilenceSamples >= VAD_SILENCE_CUT_SAMPLES * sr
          && vadSegmentSamples >= VAD_MIN_SEG_SAMPLES * sr) {
        flushCurrentSegment();
        return;
      }
      // First segment flushes early (before any pause) so the user sees the
      // first words quickly instead of waiting for a silence boundary.
      if (vadFirstSegment && vadSegmentSamples >= VAD_FIRST_FLUSH_SAMPLES * sr) {
        flushCurrentSegment();
        return;
      }
      // Force-cut overly long segments so latency stays bounded.
      if (vadSegmentSamples >= VAD_MAX_SEG_SAMPLES * sr) {
        flushCurrentSegment();
      }
    };

    const insertAtCursor = (text: string) => {
      const textarea = this.textareaEl;
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const before = textarea.value.substring(0, start);
      const after = textarea.value.substring(end);
      const piece = text + ' ';
      textarea.value = before + piece + after;
      const newPos = start + piece.length;
      textarea.setSelectionRange(newPos, newPos);
      this.refreshSubmitState();
      this.autoResizeTextarea();
    };

    const startRecording = async () => {
      if (recordingClosed || this.isSubmitting || this.recordingBusy) return;
      if (this.pendingImages.length > 0) {
        notice(t('notice.imageAddedNoRecording'));
        return;
      }
      if (this.pendingFiles.length > 0) {
        notice(t('notice.fileAddedNoRecording'));
        return;
      }
      if (this.pendingAudio.length >= JournalCaptureView.MAX_PENDING_AUDIO) {
        notice(t('notice.maxOneRecording'));
        return;
      }
      this.recordingBusy = true;
      this.refreshSubmitState();
      let stream: MediaStream | null = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (recordingClosed) {
          stream.getTracks().forEach(track => track.stop());
          return;
        }
        audioChunks = [];
        const mime = pickRecordingMime();
        mediaRecorder = mime
          ? new MediaRecorder(stream, { mimeType: mime })
          : new MediaRecorder(stream);
        const outType = mime.startsWith('audio/mp4') ? 'audio/mp4' : 'audio/webm';

        mediaRecorder.ondataavailable = (e) => {
          if (e.data.size > 0) audioChunks.push(e.data);
        };

        mediaRecorder.onstop = async () => {
          // Flush the tail segment and snapshot the in-flight chain BEFORE
          // any await. We must insert the audio embed *after* every queued
          // segment's `appendStreamedText` has run, otherwise a slow final
          // segment would land AFTER the embed (re-ordering the text).
          //
          // We capture `pendingFlush` here and await it (no timeout race) so
          // the chain fully drains. The waveform is torn down immediately so
          // the UI doesn't appear stuck; only the final text append waits on
          // the network. A genuinely-hung segment is rare; if it happens the
          // user can reload the plugin and the text already on screen is kept.
          if (!recordingClosed && realtimeActive && audioCtx) {
            realtimeCapture?.flush();
            flushCurrentSegment();
          }
          const flushChain = pendingFlush;
          const duration = formatDuration(performance.now() - recordStartedAt);
          clearRecordingClock();
          teardownAnalyser();
          const audioBlob = new Blob(audioChunks, { type: outType });
          const wantSTT = sttConfigured();
          // Keep the recBar visible with a breathing effect while we finish
          // the final transcription. The stop button is hidden (recording
          // already stopped) and the icon group + NOTE button stay hidden
          // until the final text has landed (so the user sees the result
          // appear together with the action buttons coming back).
          if (!recordingClosed) {
            recStatus.setText(t('capture.transcribing'));
            recBar.addClass('is-transcribing');
            recBar.show();
          }
          try {
            const audioFile = await this.saveAudioToVault(audioBlob);
            // The file survives closing; detached controls and new composers stay untouched.
            if (recordingClosed) return;
            let text = '';
            // In realtime mode, keep the streamed draft as-is (faster, no
            // extra API call). In non-realtime mode, transcribe the full
            // recording now. Either way, the audio itself becomes a pending
            // attachment (like images) instead of an inline embed link —
            // only the transcript text lands in the textarea.
            if (!realtimeActive && wantSTT) {
              try {
                text = (await this.transcribeAudio(audioBlob)).trim();
              } catch (err) {
                notice(t('notice.transcribeFailed', { error: err instanceof Error ? err.message : String(err) }));
              }
            }
            // Drain any still-in-flight live segments before we touch the
            // text again, so the transcript is fully settled before we hand
            // control back to the user.
            await flushChain;
            if (recordingClosed) return;
            if (!realtimeActive && text.length > 0) {
              insertAtCursor(text);
            }
            this.addPendingAudio(audioFile, duration);
          } catch (err) {
            notice(t('notice.recordingSaveFailed', { error: err instanceof Error ? err.message : String(err) }));
          } finally {
            // RecBar fades out and the action bar (icon group + NOTE button)
            // comes back together — the user sees the result and the controls
            // to act on it arrive in the same beat.
            if (!recordingClosed) {
              recBar.removeClass('is-transcribing');
              recBar.removeClass('jp-bar-entering');
              recBar.hide();
              actions.removeClass('is-recording');
              this.recordingBusy = false;
              this.refreshSubmitState();
            }
          }
        };

        mediaRecorder.start();
        recordStartedAt = performance.now();
        recTime.setText('00:00');
        // Keep the clock and stop controls usable even when waveform setup fails.
        recordingClockTimer = window.setInterval(() => {
          recTime.setText(formatDuration(performance.now() - recordStartedAt));
        }, 1000);

        // Decide live-streaming for this session.
        realtimeActive = wantRealtime();
        recStatus.setText(realtimeActive ? t('capture.realtimeTranscribing') : t('capture.recording'));
        // Show before measuring the canvas; hidden elements have zero width.
        recBar.show();
        recBar.addClass('jp-bar-entering');
        // Trigger the focus-recording mode (icon group + submit collapse) at
        // the same time as the recBar reveal so the two animations overlap
        // and feel like a single transition rather than a sequence.
        actions.addClass('is-recording');

        recordingTimeout = window.setTimeout(() => {
          void stopRecording();
          notice(t('notice.recordingAutoStopped'));
        }, 5 * 60 * 1000);

        // Wire up the optional live waveform. Do NOT connect analyser to
        // destination — that would route mic back to speakers and cause feedback.
        try {
          const Ctor = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          audioCtx = new Ctor();
          const source = audioCtx.createMediaStreamSource(stream);
          analyser = audioCtx.createAnalyser();
          analyser.fftSize = 1024;
          source.connect(analyser);

          // Realtime capture: tap the same source via an AudioWorklet and
          // segment by voice activity (silence boundaries) for transcription.
          if (realtimeActive) {
            realtimeRegionStart = this.textareaEl.selectionStart;
            realtimeBaseCursor = realtimeRegionStart;
            lastTranscript = '';
            segmentFrames = [];
            vadSilenceSamples = 0;
            vadSegmentSamples = 0;
            vadFirstSegment = true;
            const capture = await createPcmCapture(audioCtx, source, ingestFrame);
            if (recordingClosed || mediaRecorder.state !== 'recording') {
              capture.dispose();
              return;
            }
            realtimeCapture = capture;
          }

          const dpr = window.devicePixelRatio || 1;
          recCanvas.width = Math.max(1, recCanvas.clientWidth) * dpr;
          recCanvas.height = Math.max(1, recCanvas.clientHeight) * dpr;
          rafId = window.requestAnimationFrame(drawWaveform);
        } catch (error) {
          if (recordingClosed || mediaRecorder.state !== 'recording') return;
          console.error('[Spark Memo] recording waveform setup failed', error);
          teardownAnalyser();
          realtimeActive = false;
          recStatus.setText(t('capture.recording'));
        }

      } catch (err) {
        // getUserMedia can succeed even when constructing/starting the recorder fails.
        stream?.getTracks().forEach(track => track.stop());
        clearRecordingClock();
        if (recordingClosed) return;
        this.recordingBusy = false;
        this.refreshSubmitState();
        notice(t('notice.micAccessFailed', { error: err instanceof Error ? err.message : String(err) }));
      }
    };

    // Stop synchronously on close; onstop still receives final data and saves the audio.
    this.closeRecordingFn = () => {
      recordingClosed = true;
      this.recordingBusy = false;
      void stopRecording();
      teardownAnalyser();
      if (recordingTimeout !== null) {
        window.clearTimeout(recordingTimeout);
        recordingTimeout = null;
      }
    };

    // Expose to beginRecording() so the URL handler can trigger recording.
    this.startRecordingFn = startRecording;

    const actions = this.inputCardEl.createDiv({ cls: 'jp-capture-actions' });

    // Left side: icon-button pill + pending-image thumbnails, grouped so
    // `justify-content: space-between` on `actions` only splits this group
    // from the submit button.
    const leftGroup = actions.createDiv({ cls: 'jp-capture-left-group' });

    // Single "+" button — opens a dropdown to upload an image/file or record
    // audio, instead of showing them as separate icon buttons.
    const buttonRow = leftGroup.createDiv({ cls: 'jp-capture-button-row' });

    const plusBtn = buttonRow.createEl('button', {
      cls: 'jp-capture-plus-btn',
      attr: { 'aria-label': t('capture.add') },
    });
    setIcon(plusBtn, 'plus');

    // "#" button — inserts a literal "#" at the cursor, same as pressing the
    // key, so Obsidian's own tag-suggestion popup can pick it up without the
    // user reaching for the keyboard.
    const tagBtn = buttonRow.createEl('button', {
      cls: 'jp-capture-tag-btn',
      text: '#',
      attr: { 'aria-label': t('capture.addTag') },
    });
    tagBtn.addEventListener('click', () => {
      const textarea = this.textareaEl;
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const before = textarea.value.substring(0, start);
      const after = textarea.value.substring(end);
      // Obsidian 只在 '#' 前是空白/行首时才把它当作标签触发。若光标在词中间，
      // 先补一个空格，避免 '#' 粘在前一个字符上失效。
      const needsSpace = before.length > 0 && !/\s$/.test(before);
      const insert = needsSpace ? ' #' : '#';
      this.focusComposer();
      textarea.value = before + insert + after;
      const newPos = start + insert.length;
      textarea.setSelectionRange(newPos, newPos);
      textarea.dispatchEvent(new Event('input'));
    });

    // "@" button — inserts a literal "@" at the cursor to trigger the
    // note-mention popup below, which inserts an Obsidian-recognized
    // `[[wikilink]]` to the chosen file.
    const mentionBtn = buttonRow.createEl('button', {
      cls: 'jp-capture-mention-btn',
      text: '@',
      attr: { 'aria-label': t('capture.addMention') },
    });
    mentionBtn.addEventListener('click', () => {
      const textarea = this.textareaEl;
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const before = textarea.value.substring(0, start);
      const after = textarea.value.substring(end);
      const needsSpace = before.length > 0 && !/\s$/.test(before);
      const insert = needsSpace ? ' @' : '@';
      this.focusComposer();
      textarea.value = before + insert + after;
      const newPos = start + insert.length;
      textarea.setSelectionRange(newPos, newPos);
      textarea.dispatchEvent(new Event('input'));
    });

    // Zen is desktop-only; mobile keeps its original toolbar without an empty slot.
    if (!Platform.isMobile) {
      this.zenBtn = buttonRow.createEl('button', {
        cls: 'jp-capture-zen-btn',
        attr: { type: 'button', 'aria-label': t('capture.enterZen'), 'aria-pressed': 'false' },
      });
      setIcon(this.zenBtn, 'maximize');
      this.zenBtn.addEventListener('click', () => this.toggleZenMode());
    }

    // "📍" button — grabs the current GPS coordinate via the browser
    // Geolocation API, reverse-geocodes it, and drops the result into
    // `pendingLocation` (same pill / same submit path as the EXIF flow).
    // Mobile only: on Obsidian desktop, `navigator.geolocation` silently
    // times out because Electron ships no Google Geolocation API key, so
    // exposing the button there is worse than useless.
    if (Platform.isMobile) {
      const geoBtn = buttonRow.createEl('button', {
        cls: 'jp-capture-geo-btn',
        attr: { 'aria-label': t('capture.addLocation') },
      });
      setIcon(geoBtn, 'map-pin');
      geoBtn.addEventListener('click', () => {
        void this.pickCurrentLocation(geoBtn);
      });
      this.geoBtnEl = geoBtn;
    }

    // Shared stop path: stop recording + restore the idle UI (icon group,
    // submit button) with a smooth transition. The actual text insert /
    // transcription runs async in onstop, independent of this UI restore.
    //
    // We deliberately keep `actions.is-recording` set here so the icon group
    // and NOTE button stay hidden until the final text has been written. The
    // recBar is switched to its "transcribing" state by onstop, and only
    // removed from .is-recording once the last segment has landed.
    const doStop = async () => {
      await stopRecording();
    };

    plusBtn.addEventListener('click', (evt: MouseEvent) => {
      if (typeof this.composerActionPointerTimer === 'number') {
        window.clearTimeout(this.composerActionPointerTimer);
        this.composerActionPointerTimer = null;
      }
      this.composerFilePickerPending = false;
      // Audio is the exclusive kind: once a recording is pending, images and
      // files are blocked, and vice versa. Images and files can freely
      // combine with each other. Per-kind caps still apply.
      const hasAudio = this.pendingAudio.length > 0;
      const totalImages = this.pendingImages.length + this.processingImages.length;
      const hasImages = totalImages > 0;
      const hasFiles = this.pendingFiles.length > 0;
      const imageMaxedOut = totalImages >= JournalCaptureView.MAX_PENDING_IMAGES;
      const fileMaxedOut = this.pendingFiles.length >= JournalCaptureView.MAX_PENDING_FILES;
      const audioMaxedOut = this.pendingAudio.length >= JournalCaptureView.MAX_PENDING_AUDIO;
      const uploadDisabled = hasAudio || (imageMaxedOut && fileMaxedOut);
      const micDisabled = hasImages || hasFiles || audioMaxedOut;

      const menu = new Menu();
      this.activePlusMenu = menu;
      menu.onHide(() => {
        if (this.activePlusMenu === menu) {
          this.activePlusMenu = null;
          this.scheduleComposerBlurCheck();
        }
      });
      menu.addItem(item => item
        .setTitle(t('capture.uploadImageOrFile'))
        .setIcon('paperclip')
        .setDisabled(uploadDisabled)
        .onClick(() => {
          if (uploadDisabled) return;
          if (this.composerFocused) this.composerFilePickerPending = true;
          fileInput.click();
        }));
      menu.addItem(item => item
        .setTitle(t('capture.recordAudio'))
        .setIcon('mic')
        .setDisabled(micDisabled)
        .onClick(async () => {
          if (micDisabled) return;
          if (!mediaRecorder || mediaRecorder.state === 'inactive') {
            await startRecording();
          } else {
            await doStop();
          }
        }));
      menu.showAtMouseEvent(evt);
    });

    // Stop button centered under the waveform.
    recStopBtn.addEventListener('click', () => void doStop());

    // Capture-time override pill — shown once the user opts into using an
    // image's capture time instead of "now". Removable, since the user may
    // change their mind before submit. Rendered in the top pill row above
    // the textarea so all pending-entry context lives in one place.
    this.captureTimePillEl = this.topPillRowEl.createDiv({ cls: 'jp-capture-time-pill jp-capture-time-pill--hidden' });

    // Location override pill — shown once a photo's EXIF GPS coordinate has
    // been detected (or the user tapped 📍 on mobile). Removable, same as
    // the capture-time pill.
    this.locationPillEl = this.topPillRowEl.createDiv({ cls: 'jp-capture-time-pill jp-location-pill--hidden' });

    // "Apply photo info?" hint pill — shown after the confirm modal was
    // declined/dismissed but the photo still carries detected time/location,
    // so an accidental dismiss (misclick while several photos were still
    // processing) doesn't lose the offer permanently.
    this.metadataHintPillEl = this.topPillRowEl.createDiv({ cls: 'jp-capture-time-pill jp-location-pill--hidden' });

    const submitGroup = actions.createDiv({ cls: 'jp-capture-submit-group' });
    if (!Platform.isMobile) {
      submitGroup.createEl('kbd', {
        cls: 'jp-capture-submit-shortcut',
        text: Platform.isMacOS ? '⌘ ↵' : 'Ctrl ↵',
        attr: { 'aria-hidden': 'true' },
      });
    }
    this.submitBtn = submitGroup.createEl('button', {
      cls: 'jp-capture-submit',
      attr: {
        'aria-label': t('capture.submit'),
        'aria-keyshortcuts': Platform.isMacOS || Platform.isIosApp ? 'Meta+Enter' : 'Control+Enter',
      },
    });
    setIcon(this.submitBtn, 'arrow-up');
    this.submitBtn.addEventListener('click', () => {
      void this.handleSubmit();
    });

    // The view scope handles the key before inherited Obsidian hotkeys.
    // A textarea-only fallback above also works when no host scope is active.
    this.scope = new Scope(this.app.scope);
    this.scope.register(['Mod'], 'Enter', (e) => {
      if (this.handleSubmitShortcut(e)) return false;
    });

    const formatBindings: ReadonlyArray<{ mods: Array<'Mod' | 'Shift'>; key: string; action: MarkdownFormatAction }> = [
      { mods: ['Mod'], key: 'b', action: 'bold' },
      { mods: ['Mod'], key: 'i', action: 'italic' },
      { mods: ['Mod'], key: 'e', action: 'code' },
      { mods: ['Mod'], key: 'k', action: 'link' },
      { mods: ['Mod', 'Shift'], key: 'x', action: 'strike' },
      { mods: ['Mod', 'Shift'], key: 'h', action: 'highlight' },
    ];
    for (const binding of formatBindings) {
      this.scope.register(binding.mods, binding.key, (e) => {
        if (this.handleFormatShortcut(e, binding.action)) return false;
      });
    }

    this.scope.register([], 'Escape', (e) => {
      if (this.handleZenEscape(e)) return false;
    });

    this.refreshSubmitState();
    this.renderCaptureTimePill();
    this.renderLocationPill();
    this.renderMetadataHintPill();
    this.renderEditingPill();
    this.renderFollowUpPill();
  }

  /** DOM callbacks are synchronous; failures remain visible instead of becoming unhandled rejections. */
  private runAttachmentAction(action: () => Promise<void>): void {
    void action().catch((error: unknown) => {
      console.error('[Spark Memo] attachment action failed', error);
      notice(t('notice.fileSaveFailed', { error: error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error' }));
    });
  }

  /**
   * Resolve the full vault path to save an attachment at.
   *
   * - No configured folder → defer entirely to Obsidian's
   *   `getAvailablePathForAttachment`: it reads the real "Files & links →
   *   Default location for new attachments" setting (`attachmentFolderPath`,
   *   NOT the new-file setting), honours the `.` (same folder as note) and
   *   `/` (vault root) special values, creates the parent dir, and de-dupes.
   * - Configured folder (or `/` for vault root) → de-dupe the base name
   *   against THAT folder and ensure it exists. `getAvailablePathForAttachment`
   *   can't be reused here: it de-dupes against the *attachment*-setting
   *   folder, so when the two differ the suffix would be wrong — it would
   *   skip a name that collides in our folder, or append one needlessly.
   *
   * Note: `FileManager.getNewFileParent` reads the *new-note* location
   * (`newFileLocation` / `newFileFolderPath`), a different setting from the
   * attachment folder — using it here was a bug that landed files in the
   * new-note folder instead of the attachment folder.
   */
  private async resolveAttachmentPath(configuredFolder: string, baseName: string): Promise<string> {
    const configured = configuredFolder.trim();
    if (configured.length === 0) {
      const todayNote = getDailyNote(createMoment(), getAllDailyNotes());
      const sourcePath = todayNote?.path ?? '';
      return this.app.fileManager.getAvailablePathForAttachment(baseName, sourcePath);
    }
    // User-configured folder (`/` → vault root). De-dupe against it directly.
    const folder = configured === '/' ? '' : normalizePath(configured);
    const prefix = folder ? `${folder}/` : '';
    let candidate = normalizePath(`${prefix}${baseName}`);
    if (this.app.vault.getAbstractFileByPath(candidate)) {
      const dot = baseName.lastIndexOf('.');
      const stem = dot === -1 ? baseName : baseName.slice(0, dot);
      const ext = dot === -1 ? '' : baseName.slice(dot);
      let n = 1;
      candidate = normalizePath(`${prefix}${stem} ${n}${ext}`);
      while (this.app.vault.getAbstractFileByPath(candidate)) {
        n++;
        candidate = normalizePath(`${prefix}${stem} ${n}${ext}`);
      }
    }
    await this.ensureAttachmentFolder(folder);
    return candidate;
  }

  /**
   * Create `folder` and any missing parents. `vault.createFolder` only
   * creates a single level, so a nested configured path like `Assets/Audio`
   * would fail if `Assets` doesn't exist yet. No-op for empty (vault root).
   */
  private async ensureAttachmentFolder(folder: string): Promise<void> {
    if (!folder) return;
    let current = '';
    for (const part of folder.split('/').filter(Boolean)) {
      current = current ? `${current}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(current)) {
        await this.app.vault.createFolder(current);
      }
    }
  }

  private async saveImageToVault(blob: Blob): Promise<TFile> {
    const ext = blob.type === 'image/png' ? 'png'
      : blob.type === 'image/gif' ? 'gif'
      : blob.type === 'image/webp' ? 'webp'
      : blob.type === 'image/jpeg' ? 'jpg' : 'png';
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const baseName = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.${ext}`;
    const filePath = await this.resolveAttachmentPath(this.plugin.settings.imageFolder, baseName);
    const buffer = await blob.arrayBuffer();
    return this.app.vault.createBinary(filePath, buffer);
  }

  private createImagePreviewUrl(file: File): string | null {
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
    try {
      return URL.createObjectURL(file);
    } catch {
      return null;
    }
  }

  private revokeImagePreviewUrl(url: string | null): void {
    if (!url || typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore revoke errors from synthetic or expired URLs.
    }
  }

  private removeProcessingImage(id: number): void {
    const idx = this.processingImages.findIndex(item => item.id === id);
    if (idx === -1) return;
    const [removed] = this.processingImages.splice(idx, 1);
    this.revokeImagePreviewUrl(removed.previewUrl);
  }

  private clearProcessingImages(): void {
    for (const item of this.processingImages ?? []) {
      this.revokeImagePreviewUrl(item.previewUrl);
    }
    this.processingImages = [];
  }

  /** Adds a saved image to the pending-attachments strip (not the text body). */
  private addPendingImage(file: TFile) {
    this.pendingImages.push(file);
    this.renderAttachmentList();
    this.refreshSubmitState();
  }

  /** Re-renders the attachment strip from `pendingImages`, `processingImages`, `pendingFiles` and `pendingAudio`. */
  private renderAttachmentList() {
    this.attachmentListEl.empty();
    const isEmpty = this.pendingImages.length === 0
      && this.processingImages.length === 0
      && this.pendingAudio.length === 0
      && this.pendingFiles.length === 0;
    this.attachmentListEl.toggleClass('jp-capture-attachments--empty', isEmpty);

    if (this.pendingImages.length > 0 || this.processingImages.length > 0) {
      // Plain horizontal row of thumbnails — the grid layout is for the
      // submitted timeline entry, not this pending preview.
      const grid = this.attachmentListEl.createDiv({ cls: 'jp-capture-image-grid' });
      const items: ImagePreviewItem[] = this.pendingImages.map(f => ({
        src: this.app.vault.getResourcePath(f),
        alt: f.name,
        path: f.path,
      }));
      this.pendingImages.forEach((file, idx) => {
        const src = items[idx].src;
        const thumb = grid.createDiv({ cls: 'jp-capture-attachment-thumb' });
        const imgWrap = thumb.createDiv({ cls: 'jp-capture-attachment-thumb-img' });
        const img = imgWrap.createEl('img', { attr: { src } });
        img.alt = file.name;
        imgWrap.addEventListener('click', () => {
          new ImagePreviewModal(this.app, items, idx).open();
        });
        const removeBtn = thumb.createEl('button', {
          cls: 'jp-capture-attachment-remove',
          attr: { 'aria-label': t('capture.removeImage') },
        });
        setIcon(removeBtn, 'x');
        removeBtn.addEventListener('click', () => this.runAttachmentAction(async () => {
          this.pendingImages = this.pendingImages.filter(f => f !== file);
          this.renderAttachmentList();
          this.refreshSubmitState();
          if (this.pendingImages.length === 0 && this.processingImages.length === 0) {
            this.pendingCaptureOverride = null;
            this.pendingMetadataHint = null;
            this.lastAppliedMetadata = null;
            this.renderCaptureTimePill();
            this.renderMetadataHintPill();
            if (this.pendingLocation?.source === 'exif') {
              this.pendingLocation = null;
              this.renderLocationPill();
            }
          }
          if (!this.existingEditAttachmentPaths.has(file.path)) {
            try {
              await this.app.fileManager.trashFile(file);
            } catch (err) {
              console.error('[Spark Memo] trash pending image failed', err);
            }
          }
        }));
      });
      for (const proc of this.processingImages) {
        const thumb = grid.createDiv({
          cls: 'jp-capture-attachment-thumb jp-capture-attachment-thumb--loading',
          attr: {
            role: 'status',
            'aria-label': t('capture.processingImage'),
          },
        });
        const imgWrap = thumb.createDiv({ cls: 'jp-capture-attachment-thumb-img' });
        if (proc.previewUrl) {
          const img = imgWrap.createEl('img', { attr: { src: proc.previewUrl, alt: '' } });
          img.setAttribute('aria-hidden', 'true');
        }
        const spinner = thumb.createSpan({
          cls: 'jp-capture-attachment-spinner',
          attr: { 'aria-hidden': 'true' },
        });
        setIcon(spinner, 'loader-2');
      }
    }

    for (const audio of this.pendingAudio) {
      const card = this.attachmentListEl.createDiv({ cls: 'jp-capture-attachment-audio' });
      const iconEl = card.createSpan({ cls: 'jp-capture-attachment-audio-icon' });
      setIcon(iconEl, 'mic');
      card.createSpan({ cls: 'jp-capture-attachment-audio-duration', text: audio.duration });
      const removeBtn = card.createEl('button', {
        cls: 'jp-capture-attachment-remove',
        attr: { 'aria-label': t('capture.removeAudio') },
      });
      setIcon(removeBtn, 'x');
      removeBtn.addEventListener('click', () => this.runAttachmentAction(async () => {
        this.pendingAudio = this.pendingAudio.filter(a => a !== audio);
        this.renderAttachmentList();
        this.refreshSubmitState();
        if (!this.existingEditAttachmentPaths.has(audio.file.path)) {
          try {
            await this.app.fileManager.trashFile(audio.file);
          } catch (err) {
            console.error('[Spark Memo] trash pending audio failed', err);
          }
        }
      }));
    }

    for (const file of this.pendingFiles) {
      const card = this.attachmentListEl.createDiv({ cls: 'jp-capture-attachment-file' });
      const iconEl = card.createSpan({ cls: 'jp-capture-attachment-file-icon' });
      setIcon(iconEl, fileIconName(file.extension));
      const meta = card.createDiv({ cls: 'jp-capture-attachment-file-meta' });
      meta.createSpan({ cls: 'jp-capture-attachment-file-name', text: file.name });
      meta.createSpan({
        cls: 'jp-capture-attachment-file-size',
        text: formatBytes(file.stat.size),
      });
      card.addEventListener('click', (evt) => {
        // Ignore clicks on the remove button — its own handler takes over.
        if ((evt.target as HTMLElement).closest('.jp-capture-attachment-remove')) return;
        this.openFileWithDefaultApp(file);
      });
      const removeBtn = card.createEl('button', {
        cls: 'jp-capture-attachment-remove',
        attr: { 'aria-label': t('capture.removeFile') },
      });
      setIcon(removeBtn, 'x');
      removeBtn.addEventListener('click', (evt) => this.runAttachmentAction(async () => {
        evt.stopPropagation();
        this.pendingFiles = this.pendingFiles.filter(f => f !== file);
        this.renderAttachmentList();
        this.refreshSubmitState();
        if (!this.existingEditAttachmentPaths.has(file.path)) {
          try {
            await this.app.fileManager.trashFile(file);
          } catch (err) {
            console.error('[Spark Memo] trash pending file failed', err);
          }
        }
      }));
    }
  }

  /**
   * Open an attachment with Obsidian's default handling — internal preview
   * (PDF/Markdown/etc.) when supported, otherwise the OS default app.
   * Matches how the standard `![[file.pdf]]` embed reacts to a click.
   */
  private openFileWithDefaultApp(file: TFile): void {
    // `openWithDefaultApp` is untyped on older Obsidian typings — cast
    // through unknown so this compiles without a `@ts-ignore`.
    const api = this.app as unknown as { openWithDefaultApp?: (path: string) => Promise<void> };
    if (typeof api.openWithDefaultApp === 'function') {
      void api.openWithDefaultApp(file.path);
      return;
    }
    void this.app.workspace.openLinkText(file.path, '', false);
  }

  private syncTopPillRow(): void {
    this.topPillRowEl.toggleClass('jp-capture-top-pill-row--empty',
      Array.from(this.topPillRowEl.children).every(child =>
        child.matches('.jp-capture-time-pill--hidden, .jp-location-pill--hidden')));
    this.syncComposerCompactState();
  }

  /**
   * Shows/hides the capture-time override pill next to the image/mic
   * buttons. Visible only while `pendingCaptureOverride` is set; clicking
   * its × reverts to recording with the current time.
   */
  private renderCaptureTimePill() {
    this.captureTimePillEl.empty();
    const override = this.pendingCaptureOverride;
    this.captureTimePillEl.toggleClass('jp-capture-time-pill--hidden', !override);
    this.syncTopPillRow();
    if (!override) return;

    const iconEl = this.captureTimePillEl.createSpan({ cls: 'jp-capture-time-pill-icon' });
    setIcon(iconEl, 'clock');
    const label = override.date.isSame(createMoment(), 'day')
      ? override.time
      : `${override.date.format('MM-DD')} ${override.time}`;
    this.captureTimePillEl.createSpan({ cls: 'jp-capture-time-pill-text', text: label });

    const clearBtn = this.captureTimePillEl.createEl('button', {
      cls: 'jp-capture-time-pill-clear',
      attr: { 'aria-label': t('capture.revertToNow') },
    });
    setIcon(clearBtn, 'x');
    clearBtn.addEventListener('click', () => {
      this.pendingCaptureOverride = null;
      this.renderCaptureTimePill();
      this.maybeRestoreMetadataHintAfterClear();
    });
  }

  /**
   * Shows/hides the location override pill next to the capture-time pill.
   * Visible only while `pendingLocation` is set; shows "locating…" while the
   * reverse-geocode request is still in flight. Clicking × removes it.
   */
  private renderLocationPill() {
    this.locationPillEl.empty();
    const loc = this.pendingLocation;
    this.locationPillEl.toggleClass('jp-location-pill--hidden', !loc);
    this.syncTopPillRow();
    // Keep the 📍 button in sync: disabled while a location is already
    // pending, so the user can't accidentally overwrite it — they have to
    // clear the existing pill first.
    if (this.geoBtnEl) {
      this.geoBtnEl.disabled = !!loc;
      this.geoBtnEl.toggleClass('is-disabled', !!loc);
    }
    if (!loc) return;

    const iconEl = this.locationPillEl.createSpan({ cls: 'jp-capture-time-pill-icon' });
    setIcon(iconEl, 'map-pin');
    const label = loc.name ?? `${loc.latitude.toFixed(4)}, ${loc.longitude.toFixed(4)}`;
    this.locationPillEl.createSpan({ cls: 'jp-capture-time-pill-text', text: label });

    // Reverse geocoding failed (network error, etc.) — show the raw
    // coordinate and let the user retry without having to remove/re-add
    // the photo.
    if (loc.name === null) {
      const retryBtn = this.locationPillEl.createEl('button', {
        cls: 'jp-capture-time-pill-clear',
        attr: { 'aria-label': t('location.retryGeocode') },
      });
      setIcon(retryBtn, 'refresh-cw');
      retryBtn.addEventListener('click', () => void this.retryLocationName());
    }

    const clearBtn = this.locationPillEl.createEl('button', {
      cls: 'jp-capture-time-pill-clear',
      attr: { 'aria-label': t('location.remove') },
    });
    setIcon(clearBtn, 'x');
    clearBtn.addEventListener('click', () => {
      this.pendingLocation = null;
      this.renderLocationPill();
      this.maybeRestoreMetadataHintAfterClear();
    });
  }

  /**
   * After clearing an applied capture-time or location pill, brings the
   * "apply photo info?" hint back if *both* pills are now gone and we still
   * remember what was applied — otherwise removing them would silently lose
   * the offer instead of letting the user bring it back. Applies whether
   * composing a new entry or editing an existing one.
   */
  private maybeRestoreMetadataHintAfterClear(): void {
    if (this.pendingCaptureOverride || this.pendingLocation) return;
    if (!this.lastAppliedMetadata) return;
    this.pendingMetadataHint = this.lastAppliedMetadata;
    this.lastAppliedMetadata = null;
    this.renderMetadataHintPill();
  }

  /**
   * Shows/hides the "apply photo info?" hint pill. Visible only while
   * `pendingMetadataHint` is set — i.e. the confirm modal was declined or
   * dismissed while metadata was actually detected. Clicking the label
   * re-opens the same confirm modal; clicking × dismisses the hint for
   * good (same as declining again).
   */
  private renderMetadataHintPill() {
    this.metadataHintPillEl.empty();
    const hint = this.pendingMetadataHint;
    this.metadataHintPillEl.toggleClass('jp-location-pill--hidden', !hint);
    this.syncTopPillRow();
    if (!hint) return;

    const iconEl = this.metadataHintPillEl.createSpan({ cls: 'jp-capture-time-pill-icon' });
    setIcon(iconEl, 'sparkles');
    const label = this.metadataHintPillEl.createSpan({
      cls: 'jp-capture-time-pill-text jp-metadata-hint-text',
      text: t('capture.metadataHintLabel'),
    });
    label.addEventListener('click', () => void this.reapplyMetadataHint());

    const clearBtn = this.metadataHintPillEl.createEl('button', {
      cls: 'jp-capture-time-pill-clear',
      attr: { 'aria-label': t('capture.metadataHintDismiss') },
    });
    setIcon(clearBtn, 'x');
    clearBtn.addEventListener('click', () => {
      this.pendingMetadataHint = null;
      this.lastAppliedMetadata = null;
      this.renderMetadataHintPill();
    });
  }

  /** Re-opens the confirm modal from a dismissed hint, using the metadata already detected — no re-reading the photo files. */
  private async reapplyMetadataHint(): Promise<void> {
    const hint = this.pendingMetadataHint;
    if (!hint) return;
    this.pendingMetadataHint = null;
    this.renderMetadataHintPill();
    await this.confirmAndApplyMetadata(hint.capturedAt, hint.diffMinutes, hint.gpsCoord);
  }

  /**
   * Grabs the device's current GPS coordinate and turns it into a pending
   * location pill, same shape as the EXIF-driven flow. Reverse geocoding
   * runs after the pill appears so the user isn't blocked on it — the pill
   * shows "locating…" until the name resolves (or a retry button on failure).
   */
  private async pickCurrentLocation(btn: HTMLButtonElement): Promise<void> {
    if (!('geolocation' in navigator)) {
      notice(t('notice.geolocationUnsupported'));
      return;
    }
    if (btn.hasClass('is-loading')) return;
    btn.addClass('is-loading');
    btn.disabled = true;
    this.syncComposerCompactState();
    try {
      const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: true,
          timeout: 10000,
          maximumAge: 30000,
        });
      });
      const latitude = pos.coords.latitude;
      const longitude = pos.coords.longitude;
      this.pendingLocation = { latitude, longitude, name: null, source: 'manual' };
      this.renderLocationPill();
      const name = await reverseGeocodeCity(latitude, longitude);
      if (
        this.pendingLocation &&
        this.pendingLocation.latitude === latitude &&
        this.pendingLocation.longitude === longitude
      ) {
        this.pendingLocation.name = name;
        this.renderLocationPill();
        if (name === null) notice(t('notice.geocodeFailedCoordOnly'));
      }
    } catch (err) {
      const msg = err instanceof GeolocationPositionError
        ? err.message || String(err.code)
        : err instanceof Error ? err.message : String(err);
      notice(t('notice.geolocationFailed', { error: msg }));
    } finally {
      btn.removeClass('is-loading');
      btn.disabled = !!this.pendingLocation;
      this.syncComposerCompactState();
    }
  }

  /** Re-runs reverse geocoding for the pending location's coordinate. */
  private async retryLocationName(): Promise<void> {
    const loc = this.pendingLocation;
    if (!loc) return;
    const name = await reverseGeocodeCity(loc.latitude, loc.longitude);
    // The pill may have been cleared, or replaced by a different photo's
    // coordinate, while this request was in flight.
    if (
      this.pendingLocation &&
      this.pendingLocation.latitude === loc.latitude &&
      this.pendingLocation.longitude === loc.longitude
    ) {
      this.pendingLocation.name = name;
      this.renderLocationPill();
      if (name === null) notice(t('notice.geocodeFailedCoordOnly'));
    }
  }

  /** Shows/hides the "editing" pill next to the location pill. */
  private renderEditingPill() {
    this.editingPillEl.empty();
    const editing = !!this.editingEntry;
    this.editingPillEl.toggleClass('jp-location-pill--hidden', !editing);
    this.syncTopPillRow();
    if (!editing) return;

    const iconEl = this.editingPillEl.createSpan({ cls: 'jp-capture-time-pill-icon' });
    setIcon(iconEl, 'pencil');
    this.editingPillEl.createSpan({ cls: 'jp-capture-time-pill-text', text: t('capture.editing') });

    const clearBtn = this.editingPillEl.createEl('button', {
      cls: 'jp-capture-time-pill-clear',
      attr: { 'aria-label': t('capture.cancelEdit') },
    });
    setIcon(clearBtn, 'x');
    clearBtn.addEventListener('click', () => { void this.requestCancelEdit(); });
  }

  /** Shows/hides the pending follow-up pill above the input box. */
  private renderFollowUpPill() {
    if (!this.followUpPillEl) return;
    this.followUpPillEl.empty();
    const pending = this.pendingFollowUp;
    this.followUpPillEl.toggleClass('jp-location-pill--hidden', !pending);
    this.syncTopPillRow();
    if (!pending) return;

    const iconEl = this.followUpPillEl.createSpan({ cls: 'jp-capture-time-pill-icon' });
    setIcon(iconEl, 'corner-down-right');
    this.followUpPillEl.createSpan({
      cls: 'jp-capture-time-pill-text',
      text: t('capture.followUpLabel', { preview: pending.preview }),
    });

    const clearBtn = this.followUpPillEl.createEl('button', {
      cls: 'jp-capture-time-pill-clear',
      attr: { 'aria-label': t('capture.cancelFollowUp') },
    });
    setIcon(clearBtn, 'x');
    clearBtn.addEventListener('click', () => {
      this.pendingFollowUp = null;
      this.renderFollowUpPill();
    });
  }

  /** Build a compact single-line preview for a follow-up pill. */
  private buildFollowUpPreview(date: Moment, text: string): string {
    const isCurrentYear = date.year() === createMoment().year();
    const dateLabel = date.format(isCurrentYear ? 'M/D' : 'YYYY/M/D');
    const cleanBody = extractLocationTag(extractThreadMetadata(text).cleanText).text
      .replace(/!\[\[[^\]]*\]\]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleanBody) return dateLabel;
    const snippet = cleanBody.length > 24 ? cleanBody.slice(0, 24) + '…' : cleanBody;
    return `${dateLabel} ${snippet}`;
  }

  /** Begin composing a follow-up by entering the unified Thread detail view. */
  private async startFollowUp(day: DaySection, entry: JournalEntry): Promise<void> {
    if (!day.filePath) {
      notice(t('notice.journalFileNotFound'));
      return;
    }
    if (this.recordingBusy) {
      notice(t('notice.stopRecordingFirst'));
      return;
    }
    if (this.editingEntry) {
      if (!(await this.confirmDiscardIfDirty())) return;
      this.cancelEdit();
    }

    await this.loadThreadIndex();
    const meta = extractThreadMetadata(entry.text);
    let existingThreadKey = this.threadIndex?.entryToThreadKey.get(
      makeThreadEntryKey(day.filePath, entry.lineIndex),
    ) ?? null;

    if (!existingThreadKey && meta.followUpTarget) {
      const target = meta.followUpTarget;
      const rootFile = this.app.metadataCache?.getFirstLinkpathDest?.(target.linkText, day.filePath) ?? null;
      const rootFilePath = rootFile?.path ?? target.linkText;
      const candidateKey = makeThreadKey(rootFilePath, target.blockId);
      if (this.threadIndex?.threads.has(candidateKey)) {
        existingThreadKey = candidateKey;
      }
    }

    if (existingThreadKey) {
      if (this.activeThreadKey === existingThreadKey) {
        this.focusComposer();
        this.syncComposerCompactState?.();
        this.inputCardEl?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
        return;
      }
      this.openThreadView(existingThreadKey, { focusComposer: true });
      return;
    }

    this.openDraftThreadView({
      filePath: day.filePath,
      dateKey: day.date.format('YYYY-MM-DD'),
      entry,
      meta,
    });
  }

  private scheduleDraftSave(): void {
    if (this.editingEntry || this.isInThreadView()) return;
    if (this.draftSaveTimer !== null) window.clearTimeout(this.draftSaveTimer);
    this.draftSaveTimer = window.setTimeout(() => {
      this.draftSaveTimer = null;
      if (!this.editingEntry && !this.isInThreadView()) this.writeSavedDraft(this.textareaEl.value);
    }, 300);
  }

  private writeSavedDraft(text: string): void {
    try {
      if (text.trim().length > 0) {
        window.localStorage.setItem(JournalCaptureView.DRAFT_STORAGE_KEY, text);
      } else {
        window.localStorage.removeItem(JournalCaptureView.DRAFT_STORAGE_KEY);
      }
    } catch {
      // Ignore storage quota or private-mode errors.
    }
  }

  private clearSavedDraft(): void {
    if (typeof this.draftSaveTimer === 'number') {
      window.clearTimeout(this.draftSaveTimer);
      this.draftSaveTimer = null;
    }
    try {
      window.localStorage.removeItem(JournalCaptureView.DRAFT_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }

  private restoreSavedDraft(): void {
    try {
      const saved = window.localStorage.getItem(JournalCaptureView.DRAFT_STORAGE_KEY);
      if (!saved || saved.trim().length === 0) return;
      this.textareaEl.value = saved;
      this.capturePlaceholder?.sync();
      this.autoResizeTextarea();
      this.refreshSubmitState();
    } catch {
      // Ignore storage errors.
    }
  }

  private getComposerSnapshot(): string {
    return JSON.stringify({
      text: this.textareaEl.value,
      images: this.pendingImages.map(f => f.path),
      audio: this.pendingAudio.map(a => a.file.path),
      files: this.pendingFiles.map(f => f.path),
      location: this.pendingLocation
        ? `${this.pendingLocation.latitude.toFixed(6)},${this.pendingLocation.longitude.toFixed(6)},${this.pendingLocation.name ?? ''}`
        : null,
    });
  }

  private hasUnsavedComposerContent(): boolean {
    if (this.editingEntry) {
      return this.editInitialSnapshot !== null && this.getComposerSnapshot() !== this.editInitialSnapshot;
    }
    return this.textareaEl.value.trim().length > 0
      || this.pendingImages.length > 0
      || this.processingImages.length > 0
      || this.pendingAudio.length > 0
      || this.pendingFiles.length > 0
      || this.pendingLocation !== null;
  }

  private confirmDiscardIfDirty(): Promise<boolean> {
    if (!this.hasUnsavedComposerContent()) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      new DiscardConfirmModal(this.app, resolve).open();
    });
  }

  /**
   * Loads an existing entry's text back into the input box for editing —
   * triggered from the entry's context menu "编辑" item. Submitting while in
   * this state rewrites the entry in place (see `handleSubmit`) instead of
   * appending a new one.
   *
   * Embedded images/audio and the location tag aren't dumped into the
   * textarea as raw `![[...]]`/`[name](geo:...)` text — they're pulled back
   * out into `pendingImages` / `pendingAudio` / `pendingLocation` so they
   * render as the same attachment previews / pills used when composing a
   * new entry. `handleSubmit` already rebuilds the raw body from those on
   * save, so this round-trips cleanly.
   */
  private focusComposer(options?: FocusOptions): void {
    if (this.composerHandle) {
      this.composerHandle.focus(options);
    } else {
      this.textareaEl?.focus(options);
    }
  }

  private async startEdit(day: DaySection, entry: JournalEntry): Promise<void> {
    if (
      this.editingEntry
      && this.editingEntry.day.filePath === day.filePath
      && this.editingEntry.entry.lineIndex === entry.lineIndex
    ) {
      if (this.currentTab !== 'capture') this.switchTab('capture');
      this.focusComposer();
      return;
    }
    if (!(await this.confirmDiscardIfDirty())) return;
    if (!this.editingEntry) this.clearSavedDraft();

    if (this.isInThreadView()) {
      this.clearThreadViewState({ discardStashed: true });
      if (this.currentTab !== 'capture') this.switchTab('capture');
      else {
        this.inputCardEl?.show();
        this.syncTimelineLayoutMode();
        this.updateOnThisDayBarVisibility();
      }
    } else if (this.currentTab !== 'capture') {
      this.switchTab('capture');
    }
    const threadMeta = extractThreadMetadata(entry.text);
    this.editingEntry = { day, entry, preservedThreadMeta: threadMeta };
    this.pendingFollowUp = null;
    this.renderFollowUpPill();
    this.existingEditAttachmentPaths.clear();
    this.editInitialSnapshot = null;
    this.composerSessionVersion += 1;
    this.clearProcessingImages();
    // The metadata hint pill is new-entry-only — an edit shouldn't offer to
    // apply a *different* photo batch's leftover time/location.
    this.pendingMetadataHint = null;
    this.lastAppliedMetadata = null;
    this.renderMetadataHintPill();
    // Leftover from a previous entry's photo-time confirmation shouldn't
    // silently carry into this edit.
    this.pendingCaptureOverride = null;
    this.renderCaptureTimePill();

    const { text: textWithoutLocation, location } = extractLocationTag(threadMeta.cleanText);
    const audioPaths = extractAudioEmbeds(textWithoutLocation);
    const imagePaths = extractImageEmbeds(textWithoutLocation);
    const filePaths = extractFileEmbeds(textWithoutLocation);

    this.textareaEl.value = stripAttachmentEmbeds(textWithoutLocation);
    this.pendingLocation = location
      ? { latitude: location.latitude, longitude: location.longitude, name: location.name, source: 'existing' }
      : null;

    const imageFiles = imagePaths
      .map(p => this.app.vault.getAbstractFileByPath(p))
      .filter((f): f is TFile => f instanceof TFile);
    this.pendingImages = imageFiles;
    imageFiles.forEach(f => this.existingEditAttachmentPaths.add(f.path));

    const fileAttachments = filePaths
      .map(p => this.app.vault.getAbstractFileByPath(p))
      .filter((f): f is TFile => f instanceof TFile);
    this.pendingFiles = fileAttachments;
    fileAttachments.forEach(f => this.existingEditAttachmentPaths.add(f.path));

    this.pendingAudio = [];
    const audioFile = audioPaths
      .map(p => this.app.vault.getAbstractFileByPath(p))
      .find((f): f is TFile => f instanceof TFile);
    if (audioFile) {
      const duration = await this.readAudioDuration(audioFile);
      // Bail if the edit was cancelled (or moved to a different entry)
      // while we were probing the audio file's duration.
      if (this.editingEntry?.entry !== entry) return;
      this.pendingAudio = [{ file: audioFile, duration }];
      this.existingEditAttachmentPaths.add(audioFile.path);
    }

    const missingCount = (audioPaths.length - (audioFile ? 1 : 0))
      + (imagePaths.length - imageFiles.length)
      + (filePaths.length - fileAttachments.length);
    if (missingCount > 0) {
      notice(t('notice.attachmentsMissing', { count: String(missingCount) }));
    }

    this.editInitialSnapshot = this.getComposerSnapshot();
    const end = this.textareaEl.value.length;
    this.focusComposer();
    this.textareaEl.setSelectionRange(end, end);
    this.composerHandle?.scrollToEnd();
    this.autoResizeTextarea();
    this.renderAttachmentList();
    this.renderLocationPill();
    this.renderEditingPill();
    this.refreshSubmitState();
    // Input card sits at the top of the scroller, timeline below it — scroll
    // up so the user lands on the input box, not down into old entries.
    this.timelineScrollEl.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /** Prompts before discarding unsaved edits, then cancels edit mode. */
  private async requestCancelEdit(): Promise<void> {
    if (!(await this.confirmDiscardIfDirty())) return;
    this.cancelEdit();
  }

  /** Discards the in-progress edit and clears the input box + attachments. */
  private cancelEdit(): void {
    this.editingEntry = null;
    this.existingEditAttachmentPaths.clear();
    this.editInitialSnapshot = null;
    this.composerSessionVersion += 1;
    this.clearProcessingImages();
    this.textareaEl.value = '';
    this.capturePlaceholder?.sync();
    this.pendingImages = [];
    this.pendingAudio = [];
    this.pendingFiles = [];
    this.pendingLocation = null;
    this.pendingMetadataHint = null;
    this.lastAppliedMetadata = null;
    this.autoResizeTextarea();
    this.renderAttachmentList();
    this.renderLocationPill();
    this.renderMetadataHintPill();
    this.renderEditingPill();
    this.refreshSubmitState();
  }

  /**
   * Renders a location pill next to an already-submitted entry's timestamp
   * — same visual style as the composer's pending-location pill. Clicking
   * it opens a menu offering "View nearby memos" (same place name drill-down)
   * and "Open in Maps" (`maps://`).
   *
   * If the name is still the "位置" placeholder (reverse geocoding failed
   * at submit time), also shows a "重试" button that re-geocodes and
   * rewrites the note's `[位置](geo:...)` tag in place on success.
   */
  private renderLocationChip(container: HTMLElement, day: DaySection, entry: JournalEntry, location: EntryLocation) {
    const chip = container.createEl('button', {
      cls: 'jp-capture-time-pill jp-location-chip',
      attr: { type: 'button', 'aria-label': location.name },
    });
    const iconEl = chip.createSpan({ cls: 'jp-capture-time-pill-icon' });
    setIcon(iconEl, 'map-pin');
    chip.createSpan({ cls: 'jp-capture-time-pill-text', text: location.name });
    chip.addEventListener('click', (evt: MouseEvent) => {
      evt.preventDefault();
      evt.stopPropagation();
      this.openLocationChipMenu(evt, chip, location);
    });

    if (location.name !== t('location.placeholder')) return;

    const retryBtn = container.createEl('button', {
      cls: 'jp-capture-time-pill-clear',
      attr: { 'aria-label': t('location.retryGeocode') },
    });
    setIcon(retryBtn, 'refresh-cw');
    retryBtn.addEventListener('click', (evt: MouseEvent) => {
      evt.stopPropagation();
      void this.retryTimelineLocationName(day, entry, location, retryBtn);
    });
  }

  private buildMapUrl(location: EntryLocation): string {
    return `maps://?ll=${location.latitude},${location.longitude}&q=${encodeURIComponent(location.name)}`;
  }

  private openLocationInMap(location: EntryLocation): void {
    const url = this.buildMapUrl(location);
    try {
      const win = this.containerEl?.ownerDocument?.defaultView ?? window;
      win.open(url, '_blank');
    } catch (err) {
      console.error('[Spark Memo] Failed to open location in maps', err);
      notice(t('notice.openFailed'));
    }
  }

  private openLocationChipMenu(evt: MouseEvent, chip: HTMLElement, location: EntryLocation): Menu {
    const menu = new Menu();
    menu.addItem(item =>
      item
        .setTitle(t('location.menuViewNearby'))
        .setIcon('map-pin')
        .onClick(() => {
          void this.openLocationAggregation(location.name);
        }),
    );
    menu.addItem(item =>
      item
        .setTitle(t('location.menuOpenInMap'))
        .setIcon('external-link')
        .onClick(() => {
          this.openLocationInMap(location);
        }),
    );
    if (evt && typeof evt.clientX === 'number' && typeof evt.clientY === 'number' && (evt.clientX !== 0 || evt.clientY !== 0)) {
      menu.showAtMouseEvent(evt);
    } else if (typeof chip.getBoundingClientRect === 'function') {
      const rect = chip.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.bottom }, chip.ownerDocument);
    } else {
      menu.showAtMouseEvent(evt);
    }
    return menu;
  }

  /**
   * Re-geocodes a submitted entry's location and, on success, rewrites its
   * `[位置](geo:lat,lon)` tag in place with the resolved name. `vault.modify`
   * triggers the plugin's own file-change handler, which re-renders the
   * affected day's section — so the pill updates without a manual refresh.
   */
  private async retryTimelineLocationName(
    day: DaySection,
    entry: JournalEntry,
    location: EntryLocation,
    retryBtn: HTMLButtonElement,
  ): Promise<void> {
    if (!day.filePath) return;
    const file = this.app.vault.getAbstractFileByPath(day.filePath);
    if (!(file instanceof TFile)) return;

    retryBtn.disabled = true;
    const name = await reverseGeocodeCity(location.latitude, location.longitude);
    if (!name) {
      retryBtn.disabled = false;
      notice(t('notice.geocodeFailedRetry'));
      return;
    }

    const content = await this.app.vault.read(file);
    const next = updateEntryLocationName(
      content,
      this.plugin.settings,
      entry.lineIndex,
      location.latitude,
      location.longitude,
      name,
    );
    if (next === content) {
      retryBtn.disabled = false;
      notice(t('notice.locationTagNotFound'));
      return;
    }
    await this.app.vault.modify(file, next);
  }

  /**
   * Saves the picked/pasted/dropped image(s), adds them to the pending
   * strip (capped at `MAX_PENDING_IMAGES`), and — if enabled — checks the
   * *first* selected image's capture time against now.
   */
  private async addImageFiles(files: File[]): Promise<void> {
    if (this.pendingAudio.length > 0) {
      notice(t('notice.audioAddedNoImage'));
      return;
    }
    const room = JournalCaptureView.MAX_PENDING_IMAGES - this.pendingImages.length - this.processingImages.length;
    if (room <= 0) {
      notice(t('notice.maxImages', { max: String(JournalCaptureView.MAX_PENDING_IMAGES) }));
      return;
    }
    const accepted = files.slice(0, room);
    if (files.length > accepted.length) {
      notice(t('notice.maxImagesIgnored', { max: String(JournalCaptureView.MAX_PENDING_IMAGES), ignored: String(files.length - accepted.length) }));
    }

    const batchVersion = this.composerSessionVersion;
    const batch = accepted.map(file => {
      const placeholder = {
        id: this.nextProcessingImageId++,
        name: file.name,
        previewUrl: this.createImagePreviewUrl(file),
      };
      this.processingImages.push(placeholder);
      return { file, placeholder };
    });
    this.renderAttachmentList();
    this.refreshSubmitState();

    // Yield once so the browser paints loading placeholders before decoding starts.
    await new Promise<void>(resolve => {
      window.setTimeout(resolve, 0);
    });

    let savedCount = 0;
    try {
      for (const { file, placeholder } of batch) {
        if (this.composerSessionVersion !== batchVersion) break;
        const blob = await this.maybeCompressImage(file);
        if (this.composerSessionVersion !== batchVersion) break;
        const saved = await this.saveImageToVault(blob);
        if (this.composerSessionVersion !== batchVersion) {
          try {
            await this.app.fileManager.trashFile(saved);
          } catch {
            // Ignore cleanup failure for discarded uploads.
          }
          break;
        }
        this.removeProcessingImage(placeholder.id);
        this.addPendingImage(saved);
        savedCount += 1;
      }
    } catch (err) {
      notice(t('notice.imageSaveFailed', { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      for (const { placeholder } of batch) {
        this.removeProcessingImage(placeholder.id);
      }
      if (this.attachmentListEl) {
        this.renderAttachmentList();
        this.refreshSubmitState();
      }
    }

    if (savedCount > 0 && this.composerSessionVersion === batchVersion) {
      // Capture-time/location check reads the *original* files —
      // compression can strip EXIF, but the original still carries it in
      // memory here.
      await this.maybeCheckImageMetadata(accepted);
    }
  }

  /**
   * Downscales/re-encodes an image before it's written to the vault, if
   * the "图片压缩" setting is on. GIFs are left untouched (canvas re-encoding
   * would flatten the animation to a single frame). Falls back to the
   * original file whenever compression isn't smaller or fails outright —
   * this is a size optimization, never something that should block a save.
   */
  private async maybeCompressImage(file: File): Promise<Blob> {
    const settings = this.plugin.settings;
    return compressImageFile(
      file,
      {
        enabled: settings.imageCompressionEnabled,
        quality: settings.imageCompressionQuality,
        maxSize: settings.imageCompressionMaxSize,
        preferJpeg: Platform.isIosApp,
      },
      {
        createCanvas: () => createEl('canvas'),
        decodeImage: blob => createImageBitmap(blob),
      },
    );
  }

  /**
   * Checks a freshly-added image batch for EXIF capture time and/or GPS
   * location, and — if either is found — asks the user once whether to use
   * it. Only asks once per pending-image batch (guarded by the two
   * `pending*` fields already being set); a "yes" applies whichever of the
   * two pieces of information was actually found:
   *   - time: anchors this entry to the *first* selected image's capture
   *     time (including its calendar date), but only when it differs from
   *     "now" by more than 5 minutes — otherwise there's nothing to ask
   *     about time.
   *   - location: taken from the first selected image's GPS (JPEG only),
   *     reverse-geocoded to a place name on a best-effort basis (a network
   *     failure just means the pill/tag falls back to raw coordinates).
   */
  private async maybeCheckImageMetadata(files: File[]): Promise<void> {
    if (!this.plugin.settings.imageTimeCheck) return;
    if (this.pendingCaptureOverride || this.pendingLocation) return;

    const firstFile = files[0];
    if (!firstFile) return;

    const { capturedAt: firstTime, gps: gpsCoord } = await readImageMetadata(firstFile);
    const diffMinutes = firstTime ? Math.abs(Date.now() - firstTime.getTime()) / 60000 : 0;
    const timeFound = firstTime !== null && diffMinutes > 5;

    if (!timeFound && !gpsCoord) return;

    await this.confirmAndApplyMetadata(timeFound ? firstTime : null, diffMinutes, gpsCoord);
  }

  /**
   * Shows the "use this photo's time/location?" modal for already-detected
   * metadata and, if accepted, applies whichever of the two was actually
   * offered. Split out from `maybeCheckImageMetadata` so the hint pill can
   * re-open the same modal without re-reading the photo files.
   *
   * The modal is opened immediately with the raw coordinate (reverse
   * geocoding is a real network round-trip to Nominatim, and used to be
   * awaited *before* the modal appeared — with several photos this delayed
   * the popup by 1-2s, long enough that the user had already clicked
   * elsewhere and landed an accidental click on it instead). The place name
   * is filled in afterwards, the same way "重试" already does.
   */
  private async confirmAndApplyMetadata(
    capturedAt: Date | null,
    diffMinutes: number,
    gpsCoord: { latitude: number; longitude: number } | null,
  ): Promise<void> {
    let modalRef: ImageMetadataConfirmModal | null = null;
    const resultPromise = new Promise<ImageMetadataConfirmResult>(resolve => {
      modalRef = new ImageMetadataConfirmModal(
        this.app,
        {
          capturedAt,
          diffMinutes,
          location: gpsCoord ? { name: null, latitude: gpsCoord.latitude, longitude: gpsCoord.longitude } : null,
        },
        resolve,
        gpsCoord !== null,
      );
      modalRef.open();
    });

    // Kept alongside the modal's own copy so that if the user accepts before
    // this resolves, we can still apply the name once it lands — the modal
    // resolves with whatever it had *at click time* and won't update after.
    const geocodePromise = gpsCoord ? reverseGeocodeCity(gpsCoord.latitude, gpsCoord.longitude) : null;
    if (geocodePromise !== null) void geocodePromise.then(name => modalRef?.setLocationName(name));

    const result = await resultPromise;

    if (!result.useImageInfo) {
      // Declined (or dismissed) — keep the offer around as a hint pill so
      // the user can re-open this same modal later without re-attaching the
      // photo. Applies while editing too: an uploaded photo's time/location
      // should be just as re-offerable there as when composing a new entry.
      this.pendingMetadataHint = { capturedAt, diffMinutes, gpsCoord };
      this.renderMetadataHintPill();
      return;
    }

    this.pendingMetadataHint = null;
    this.renderMetadataHintPill();
    this.lastAppliedMetadata = { capturedAt, diffMinutes, gpsCoord };

    if (capturedAt) {
      const capturedDate = createMoment(capturedAt);
      this.pendingCaptureOverride = { date: capturedDate, time: formatTimeHHMM(capturedAt) };
      this.renderCaptureTimePill();
    }
    if (gpsCoord) {
      // Use `result.location.name`, not any locally-resolved name — the user
      // may have hit "重试" in the modal and gotten a name after all.
      const finalName = result.location?.name ?? null;
      this.pendingLocation = { latitude: gpsCoord.latitude, longitude: gpsCoord.longitude, name: finalName, source: 'exif' };
      this.renderLocationPill();

      // The user may have clicked "使用图片信息" while the geocode lookup was
      // still in flight — the modal resolved with `name: null` at that
      // instant and won't tell us anything more. Piggyback on the same
      // in-flight request so the pill still fills in the place name once it
      // lands, instead of being stuck showing raw coordinates forever.
      if (finalName === null && geocodePromise !== null) {
        void geocodePromise.then(name => {
          if (
            this.pendingLocation &&
            this.pendingLocation.latitude === gpsCoord.latitude &&
            this.pendingLocation.longitude === gpsCoord.longitude &&
            this.pendingLocation.name === null
          ) {
            this.pendingLocation.name = name;
            this.renderLocationPill();
          }
        });
      }
    }
  }

  /**
   * Save picked/pasted/dropped generic files (non-image, non-audio) to the
   * vault and add them to the pending strip. Enforces `MAX_FILE_BYTES` per
   * file (images that exceed this are handled by the image pipeline, which
   * can compress under the limit).
   */
  private async addFiles(files: File[]): Promise<void> {
    if (this.pendingAudio.length > 0) {
      notice(t('notice.audioAddedNoFile'));
      return;
    }
    const room = JournalCaptureView.MAX_PENDING_FILES - this.pendingFiles.length;
    if (room <= 0) {
      notice(t('notice.maxFiles', { max: String(JournalCaptureView.MAX_PENDING_FILES) }));
      return;
    }
    const accepted = files.slice(0, room);
    if (files.length > accepted.length) {
      notice(t('notice.maxFilesIgnored', {
        max: String(JournalCaptureView.MAX_PENDING_FILES),
        ignored: String(files.length - accepted.length),
      }));
    }

    const sizeLimit = JournalCaptureView.MAX_FILE_BYTES;
    const oversized = accepted.filter(f => f.size > sizeLimit);
    const withinLimit = accepted.filter(f => f.size <= sizeLimit);

    if (oversized.length === 1) {
      notice(t('notice.fileTooLarge', {
        name: oversized[0].name,
        limit: formatBytes(sizeLimit),
      }));
    } else if (oversized.length > 1) {
      notice(t('notice.filesTooLarge', {
        count: String(oversized.length),
        limit: formatBytes(sizeLimit),
      }));
    }

    try {
      for (const file of withinLimit) {
        const saved = await this.saveFileToVault(file);
        this.pendingFiles.push(saved);
      }
      this.renderAttachmentList();
      this.refreshSubmitState();
    } catch (err) {
      notice(t('notice.fileSaveFailed', { error: err instanceof Error ? err.message : String(err) }));
    }
  }

  /**
   * Write a picked file into the vault under the configured attachment
   * folder. Preserves the original base name (de-duped by `resolveAttachmentPath`).
   */
  private async saveFileToVault(file: File): Promise<TFile> {
    const filePath = await this.resolveAttachmentPath(this.plugin.settings.imageFolder, file.name);
    const buffer = await file.arrayBuffer();
    return this.app.vault.createBinary(filePath, buffer);
  }

  private async saveAudioToVault(blob: Blob): Promise<TFile> {
    const ext = blob.type === 'audio/mp4' ? 'm4a' : 'webm';
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const baseName = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.${ext}`;
    const filePath = await this.resolveAttachmentPath(this.plugin.settings.recordingFolder, baseName);
    const buffer = await blob.arrayBuffer();
    return this.app.vault.createBinary(filePath, buffer);
  }

  /** Adds a saved recording to the pending-attachments strip (not the text body). */
  private addPendingAudio(file: TFile, duration: string) {
    this.pendingAudio.push({ file, duration });
    this.renderAttachmentList();
    this.refreshSubmitState();
  }

  /**
   * Reads an existing audio file's actual duration (formatted `mm:ss`) for
   * re-populating the attachment strip on "编辑" — unlike a fresh recording,
   * we don't have an elapsed-time timer to read the duration from.
   * Resolves `'--:--'` if the file can't be probed (e.g. unsupported codec).
   */
  private async readAudioDuration(file: TFile): Promise<string> {
    return new Promise(resolve => {
      const audio = new Audio(this.app.vault.getResourcePath(file));
      const finish = (seconds: number | null) => {
        audio.removeEventListener('loadedmetadata', onLoaded);
        audio.removeEventListener('error', onError);
        if (seconds === null || !isFinite(seconds)) {
          resolve('--:--');
          return;
        }
        const total = Math.floor(seconds);
        const m = String(Math.floor(total / 60)).padStart(2, '0');
        const s = String(total % 60).padStart(2, '0');
        resolve(`${m}:${s}`);
      };
      const onLoaded = () => finish(audio.duration);
      const onError = () => finish(null);
      audio.addEventListener('loadedmetadata', onLoaded);
      audio.addEventListener('error', onError);
    });
  }

  /**
   * Transcribe an audio blob via an OpenAI-compatible /audio/transcriptions
   * endpoint. Builds the multipart/form-data body by hand because Obsidian's
   * `requestUrl` has no multipart helper. Returns the plain-text transcript.
   */
  private async transcribeAudio(blob: Blob, prompt = ''): Promise<string> {
    const s = this.plugin.settings;
    const endpoint = s.sttEndpoint.trim();
    const apiKey = s.sttApiKey.trim();
    if (endpoint.length === 0 || apiKey.length === 0) return '';

    const boundary = '----JPBoundary' + Math.floor(Math.random() * 1e9).toString(16);
    const enc = new TextEncoder();
    const parts: Uint8Array[] = [];

    const field = (name: string, value: string) => {
      parts.push(
        enc.encode(
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        ),
      );
    };
    field('model', s.sttModel.trim() || 'whisper-1');
    field('response_format', 'json');
    const lang = s.sttLanguage.trim();
    if (lang.length > 0) field('language', lang);
    // Prior-segment context — improves cross-boundary word accuracy. Whisper
    // and SenseVoice both honour the `prompt` field as a style/context hint.
    const promptText = prompt.trim();
    if (promptText.length > 0) field('prompt', promptText);

    const fileBytes = new Uint8Array(await blob.arrayBuffer());
    // Derive filename from the blob's mime so the endpoint sees a sensible ext.
    const ext = blob.type.includes('mp4') ? 'm4a'
      : blob.type.includes('wav') ? 'wav' : 'webm';
    parts.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.${ext}"\r\nContent-Type: ${blob.type || 'audio/webm'}\r\n\r\n`,
      ),
    );
    parts.push(fileBytes);
    parts.push(enc.encode(`\r\n--${boundary}--\r\n`));

    const total = parts.reduce((sum, p) => sum + p.length, 0);
    const body = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      body.set(p, offset);
      offset += p.length;
    }

    const resp = await requestUrl({
      url: endpoint,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      body: body.buffer,
    });
    const json: unknown = resp.json;
    if (json === null || typeof json !== 'object' || !('text' in json)) return '';
    return typeof json.text === 'string' ? json.text : '';
  }

  private buildTimeline(root: HTMLElement) {
    this.timelineScrollEl = root.createDiv({ cls: 'jp-timeline-scroll' });
    this.timelineEl = this.timelineScrollEl.createDiv({ cls: 'jp-timeline' });
    // Ensure only one voice memo plays at a time within the timeline.
    this.timelineEl.addEventListener('play', (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLAudioElement)) return;
      const audios = this.timelineEl.querySelectorAll('audio');
      audios.forEach(audio => {
        if (audio !== target && !audio.paused) audio.pause();
      });
    }, true);
    this.sentinelEl = this.timelineScrollEl.createDiv({ cls: 'jp-timeline-sentinel' });
  }

  /** Build the prev/calendar/next controls, inline with the day header title. */
  private buildDayNavControls(parent: HTMLElement) {
    this.dayNavEl = parent.createDiv({ cls: 'jp-day-nav' });

    this.prevDayBtn = this.dayNavEl.createEl('button', {
      cls: 'jp-day-nav-btn',
      attr: { 'aria-label': t('capture.prevDay') },
    });
    setIcon(this.prevDayBtn, 'chevron-left');
    this.prevDayBtn.addEventListener('click', () => this.navigateDay(-1));

    this.calendarBtn = this.dayNavEl.createEl('button', {
      cls: 'jp-day-nav-btn jp-day-nav-calendar-btn',
      attr: { 'aria-label': t('capture.pickDate') },
    });
    setIcon(this.calendarBtn, 'calendar');
    this.calendarBtn.addEventListener('click', () => this.openCalendarPicker());

    this.nextDayBtn = this.dayNavEl.createEl('button', {
      cls: 'jp-day-nav-btn',
      attr: { 'aria-label': t('capture.nextDay') },
    });
    setIcon(this.nextDayBtn, 'chevron-right');
    this.nextDayBtn.addEventListener('click', () => this.navigateDay(1));
  }

  /** Move the capture timeline to the previous/next day (delta = ±1). No-op past today or the lookback floor. */
  private navigateDay(delta: number) {
    const today = createMoment().startOf('day');
    const next = this.currentDate.clone().add(delta, 'day');
    if (delta > 0 && next.isAfter(today, 'day')) return;
    if (delta < 0 && today.diff(next, 'days') > this.maxLookbackDays) return;
    this.markObservedToday(today);
    this.currentDate = next;
    void this.fullRebuild();
  }

  /** Enable/disable the prev/next buttons at the today / lookback boundaries, and mark the calendar button when on today. */
  private updateDayNavState() {
    if (!this.prevDayBtn) return; // no day header rendered yet (e.g. daily-notes plugin disabled)
    const today = createMoment().startOf('day');
    const isToday = this.currentDate.isSame(today, 'day');
    const atLookbackFloor = today.diff(this.currentDate, 'days') >= this.maxLookbackDays;

    this.nextDayBtn.disabled = isToday;
    this.nextDayBtn.toggleClass('is-disabled', isToday);
    this.prevDayBtn.disabled = atLookbackFloor;
    this.prevDayBtn.toggleClass('is-disabled', atLookbackFloor);
    this.calendarBtn.toggleClass('is-today', isToday);
  }

  /** Open the date-picker modal; jumps the capture timeline to the chosen day. */
  private openCalendarPicker() {
    new CalendarPickerModal(
      this.app,
      this.currentDate,
      monthStart => this.getMonthEntryDays(monthStart),
      date => {
        this.markObservedToday();
        this.currentDate = date.clone().startOf('day');
        void this.fullRebuild();
      },
    ).open();
  }

  /** Which days in `monthStart`'s month have a non-empty journal section — used to mark the calendar grid. */
  private async getMonthEntryDays(monthStart: Moment): Promise<Set<string>> {
    const result = new Set<string>();
    if (!appHasDailyNotesPluginLoaded()) return result;

    const daysInMonth = monthStart.daysInMonth();
    const allNotes = getAllDailyNotes();
    for (let d = 1; d <= daysInMonth; d++) {
      const date = monthStart.clone().date(d);
      try {
        const file = getDailyNote(date, allNotes);
        if (!file) continue;
        const content = await this.app.vault.cachedRead(file);
        const section = findSection(
          content,
          this.plugin.settings.targetHeading,
          this.plugin.settings.headingLevel,
        );
        if (section && content.slice(section.from, section.to).trim().length > 0) {
          result.add(date.format('YYYY-MM-DD'));
        }
      } catch (err) {
        console.error('[Spark Memo] calendar day probe failed', err);
      }
    }
    return result;
  }

  // ── Behaviour ───────────────────────────────────────────────────────────

  /** Like ProseMirror, cover IMEs that end composition before the confirming keydown. */
  private isInputMethodEvent(e: KeyboardEvent): boolean {
    const sinceEnd = e.timeStamp - this.compositionEndedAt;
    return e.isComposing || this.inputComposing || e.key === 'Process' || e.key === 'Unidentified'
      || ((e.key === 'Enter' || e.key === 'Escape') && sinceEnd >= 0 && sinceEnd < 500);
  }

  /** Consume only this composer's exact platform save chord, never a global key. */
  private handleSubmitShortcut(e: KeyboardEvent): boolean {
    const targetInComposer = e.target === this.textareaEl
      || (typeof Node !== 'undefined' && e.target instanceof Node && this.textareaEl.contains(e.target));
    if (!targetInComposer || this.currentTab !== 'capture'
      || e.key !== 'Enter' || e.shiftKey || e.altKey
      || this.isInputMethodEvent(e)) return false;
    const apple = Platform.isMacOS || Platform.isIosApp;
    if (apple ? (!e.metaKey || e.ctrlKey) : (!e.ctrlKey || e.metaKey)) return false;
    if (e.defaultPrevented) return true;
    e.preventDefault();
    e.stopPropagation();
    // Ignore auto-repeat; handleSubmit itself protects in-flight writes.
    if (!e.repeat) void this.handleSubmit();
    return true;
  }

  /** Intercept composer formatting chords without hijacking Obsidian hotkeys outside the composer. */
  private handleFormatShortcut(e: KeyboardEvent, forcedAction?: MarkdownFormatAction): boolean {
    const target = e.target;
    const targetInComposer = target === this.textareaEl
      || (Boolean(target) && typeof (target as Node).nodeType === 'number' && this.textareaEl.contains(target as Node));
    if (!targetInComposer || this.currentTab !== 'capture' || e.altKey || this.isInputMethodEvent(e)) {
      return false;
    }
    const apple = Platform.isMacOS || Platform.isIosApp;
    if (apple ? (!e.metaKey || e.ctrlKey) : (!e.ctrlKey || e.metaKey)) return false;

    let action = forcedAction;
    if (!action) {
      const key = e.key.toLowerCase();
      if (!e.shiftKey) {
        if (key === 'b') action = 'bold';
        else if (key === 'i') action = 'italic';
        else if (key === 'e') action = 'code';
        else if (key === 'k') action = 'link';
      } else {
        if (key === 'x') action = 'strike';
        else if (key === 'h') action = 'highlight';
      }
    }
    if (!action) return false;
    if (e.defaultPrevented) return true;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) {
      this.composerHandle?.applyFormat?.(action);
    }
    return true;
  }

  private setupCardHoverTracking(root: HTMLElement): void {
    this.cardHoverRoot = root;
    this.setCardHovered(false);
    if (Platform.isMobile) return;
    this.registerDomEvent(this.inputCardEl, 'pointerenter', (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      this.clearCardHoverReconcile();
      this.setCardHovered(true);
    });
    this.registerDomEvent(this.inputCardEl, 'pointerleave', (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      if (
        this.cardHovered
        && e.relatedTarget === null
        && this.inputComposing
        && this.isPointInsideInputCard(e.clientX, e.clientY)
      ) {
        this.cardHoverSuppressedLeave = true;
        this.watchPointerOutsideCard();
        return;
      }
      this.setCardHovered(false);
    });
    const doc = root.ownerDocument;
    const win = doc?.defaultView ?? window;
    this.registerDomEvent(win, 'blur', () => this.setCardHovered(false));
    if (doc && typeof doc.addEventListener === 'function') {
      this.registerDomEvent(doc, 'visibilitychange', () => {
        if (doc.visibilityState === 'hidden') this.setCardHovered(false);
      });
    }
  }

  private onCardCompositionStart(): void {
    if (this.cardHoverReconcileTimer !== null) {
      window.clearTimeout(this.cardHoverReconcileTimer);
      this.cardHoverReconcileTimer = null;
    }
    if (
      !Platform.isMobile
      && !this.cardHovered
      && typeof this.inputCardEl?.matches === 'function'
      && this.inputCardEl.matches(':hover')
    ) {
      this.setCardHovered(true);
    }
  }

  private onCardCompositionEnd(): void {
    this.scheduleCardHoverReconcile();
  }

  private setCardHovered(hovered: boolean): void {
    this.cardHovered = hovered;
    this.cardHoverRoot?.toggleClass('jp-capture-card-hovered', hovered);
    if (!hovered) this.clearCardHoverReconcile();
  }

  private clearCardHoverReconcile(): void {
    this.cardHoverSuppressedLeave = false;
    if (this.cardHoverReconcileTimer !== null) {
      window.clearTimeout(this.cardHoverReconcileTimer);
      this.cardHoverReconcileTimer = null;
    }
    this.cardHoverOutsidePointerCleanup?.();
    this.cardHoverOutsidePointerCleanup = null;
  }

  private isPointInsideInputCard(x: number, y: number): boolean {
    const rect = this.inputCardEl?.getBoundingClientRect?.();
    return !!rect
      && rect.width > 0
      && rect.height > 0
      && x >= rect.left
      && x <= rect.right
      && y >= rect.top
      && y <= rect.bottom;
  }

  private watchPointerOutsideCard(): void {
    if (this.cardHoverOutsidePointerCleanup) return;
    const doc = this.inputCardEl?.ownerDocument;
    if (!doc || typeof doc.addEventListener !== 'function') return;
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerType === 'touch') return;
      const target = ev.target;
      const inside = target !== null
        && typeof this.inputCardEl?.contains === 'function'
        && this.inputCardEl.contains(target as Node);
      if (inside) {
        this.clearCardHoverReconcile();
        this.setCardHovered(true);
      } else {
        this.setCardHovered(false);
      }
    };
    doc.addEventListener('pointermove', onMove, { passive: true, capture: true });
    this.cardHoverOutsidePointerCleanup = () => {
      if (typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('pointermove', onMove, { capture: true });
      }
    };
  }

  private scheduleCardHoverReconcile(): void {
    if (!this.cardHoverSuppressedLeave || !this.cardHovered) return;
    if (this.cardHoverReconcileTimer !== null) {
      window.clearTimeout(this.cardHoverReconcileTimer);
    }
    this.cardHoverReconcileTimer = window.setTimeout(() => {
      this.cardHoverReconcileTimer = null;
      if (!this.cardHoverSuppressedLeave || this.inputComposing) return;
      const stillHovered = typeof this.inputCardEl?.matches === 'function'
        && this.inputCardEl.matches(':hover');
      if (stillHovered) this.clearCardHoverReconcile();
      else this.setCardHovered(false);
    }, 150);
  }

  /** An additional exit, not a panel-close action; CSS scopes background hover to Zen. */
  private buildZenExitButton(root: HTMLElement) {
    if (Platform.isMobile) return;
    this.zenCloseBtn = root.createEl('button', {
      cls: 'jp-zen-close-btn',
      attr: { type: 'button', 'aria-label': t('capture.exitZen') },
    });
    setIcon(this.zenCloseBtn, 'x');
    this.zenCloseBtn.addEventListener('click', () => {
      if (this.zenMode) this.toggleZenMode();
    });
  }

  /** Separate from the interactive Locations tab; never clears its timeline or navigation state. */
  private setupZenBackdrop(root: HTMLElement) {
    if (Platform.isMobile) return;
    this.zenBackdrop = new ZenBackdrop(root);
    this.zenBackdrop.setActive(this.zenMode);
    if (this.zenMode) void this.refreshZenBackdrop();
  }

  private invalidateZenBackdrop() {
    if (Platform.isMobile) return;
    this.zenLocations = null;
    this.zenMapRevision++;
    if (!this.zenMode || this.zenClosed) return;
    if (this.zenRefreshTimer !== null) window.clearTimeout(this.zenRefreshTimer);
    this.zenRefreshTimer = window.setTimeout(() => {
      this.zenRefreshTimer = null;
      void this.refreshZenBackdrop();
    }, 200);
  }

  private async collectZenLocations(revision: number): Promise<ZenLocation[]> {
    if (this.locationIndex) return Array.from(this.locationIndex.values()).flatMap(group => group.entries.map(e => e.location));
    const locations: ZenLocation[] = [];
    if (!appHasDailyNotesPluginLoaded()) return locations;
    for (const file of Object.values<TFile>(getAllDailyNotes())) {
      if (this.zenClosed || revision !== this.zenMapRevision) break;
      if (!(file instanceof TFile)) continue;
      let content: string;
      try { content = await this.app.vault.cachedRead(file); } catch { continue; }
      const section = findSection(content, this.plugin.settings.targetHeading, this.plugin.settings.headingLevel);
      if (!section) continue;
      for (const entry of parseJournalEntries(content.slice(section.from, section.to), this.plugin.settings.timestampPattern)) {
        const { location } = extractLocationTag(entry.text);
        if (location) locations.push(location);
      }
    }
    return locations;
  }

  private refreshZenBackdrop(): Promise<void> {
    if (Platform.isMobile || this.zenClosed || !this.zenMode || !this.zenBackdrop) return Promise.resolve();
    if (this.zenLocations) { this.zenBackdrop.setLocations(this.zenLocations); return Promise.resolve(); }
    if (this.zenLocationLoad !== null) return this.zenLocationLoad;
    const revision = this.zenMapRevision;
    this.zenLocationLoad = this.collectZenLocations(revision).then(locations => {
      if (this.zenClosed || revision !== this.zenMapRevision) return;
      this.zenLocations = locations;
      this.zenBackdrop?.setLocations(locations);
    }).catch(err => {
      // Keep the basemap on read failures; never alter notes or the Locations tab's error UI.
      console.warn('[Spark Memo] Zen background locations unavailable', err);
    }).finally(() => {
      this.zenLocationLoad = null;
      if (!this.zenClosed && revision !== this.zenMapRevision) void this.refreshZenBackdrop();
    });
    return this.zenLocationLoad;
  }

  /** Presentation only: preserve the live composer, its draft and attachments through motion. */
  private applyZenMode(enabled: boolean, animate = false) {
    enabled = enabled && !Platform.isMobile;
    const root = this.containerEl.children[1] as HTMLElement;
    const update = () => {
      this.zenMode = enabled;
      root.toggleClass('jp-capture-zen', enabled);
      if (this.zenBtn) {
        this.zenBtn.setAttribute('aria-label', t(enabled ? 'capture.exitZen' : 'capture.enterZen'));
        this.zenBtn.setAttribute('aria-pressed', String(enabled));
        setIcon(this.zenBtn, enabled ? 'minimize' : 'maximize');
      }
      if (enabled) this.pendingHighlight = null;
      this.zenBackdrop?.setActive(enabled);
      this.syncComposerCompactState();
    };
    if (animate) this.zenTransition = runZenTransition(root, this.inputCardEl,
      [this.tabBarEl, this.timelineScrollEl].filter(Boolean), enabled, update, this.zenTransition);
    else { this.zenTransition?.(); this.zenTransition = null; update(); }
    if (enabled) void this.refreshZenBackdrop();
  }

  private toggleZenMode() {
    if (Platform.isMobile || this.isInThreadView()) return;
    this.plugin.settings.captureZenMode = !this.zenMode;
    this.applyZenMode(this.plugin.settings.captureZenMode, true);
    this.focusComposer({ preventScroll: true });
    this.zenSaveQueue = this.zenSaveQueue.then(() => this.plugin.saveSettings()).catch(err => {
      console.error('[Spark Memo] save Zen mode failed', err);
      notice(t('capture.zenSaveFailed'));
    });
  }

  /** Scoped to this panel: IME, suggestions and modal scopes retain Escape priority. */
  private handleZenEscape(e: KeyboardEvent): boolean {
    if (Platform.isMobile || !this.zenMode || this.currentTab !== 'capture' || e.key !== 'Escape'
      || e.defaultPrevented || this.isInputMethodEvent(e)
      || e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey
      || !(this.containerEl.children[1] as HTMLElement).contains(e.target as Node)) return false;
    e.preventDefault();
    e.stopPropagation();
    if (this.mentionSuggestRange) this.closeMentionSuggest();
    else if (this.tagSuggestRange) this.closeTagSuggest();
    else if (this.editingEntry) void this.requestCancelEdit();
    else this.toggleZenMode();
    return true;
  }

  private focusZenComposer() {
    // Do not steal focus if the user left the composer while a write was pending.
    if (this.zenMode && this.currentTab === 'capture'
      && this.inputCardEl.contains(this.textareaEl.ownerDocument.activeElement)) this.focusComposer();
  }

  private collapseComposerAfterSubmit(): void {
    if (this.zenMode) {
      this.focusZenComposer();
      return;
    }
    if (typeof this.composerBlurTimer === 'number') {
      window.clearTimeout(this.composerBlurTimer);
      this.composerBlurTimer = null;
    }
    if (typeof this.composerActionPointerTimer === 'number') {
      window.clearTimeout(this.composerActionPointerTimer);
      this.composerActionPointerTimer = null;
    }
    this.composerFilePickerPending = false;
    this.composerFocused = false;
    this.closeTagSuggest();
    this.closeMentionSuggest();
    const active = this.inputCardEl?.ownerDocument?.activeElement ?? null;
    const activeEl = this.getEventTargetElement(active);
    if (activeEl && this.inputCardEl.contains(activeEl) && 'blur' in active && typeof active.blur === 'function') {
      (active as { blur: () => void }).blur();
    }
  }

  private syncTimelineLayoutMode(): void {
    if (!this.timelineEl) return;
    this.timelineEl.addClass('jp-timeline--feed');
    const isCaptureHome = this.currentTab === 'capture' && !this.isInThreadView();
    this.timelineEl.toggleClass('jp-timeline--capture', isCaptureHome);
  }

  private getEventTargetElement(target: EventTarget | null): Element | null {
    if (!target || typeof target !== 'object') return null;
    if ('closest' in target && typeof target.closest === 'function') {
      return target as Element;
    }
    if ('parentElement' in target) {
      const parent = (target as { parentElement: unknown }).parentElement;
      if (parent && typeof parent === 'object' && 'closest' in parent && typeof parent.closest === 'function') {
        return parent as Element;
      }
    }
    return null;
  }

  private scheduleComposerBlurCheck(): void {
    if (typeof this.composerBlurTimer === 'number') {
      window.clearTimeout(this.composerBlurTimer);
    }
    this.composerBlurTimer = window.setTimeout(() => {
      this.composerBlurTimer = null;
      if (
        this.activePlusMenu !== null ||
        this.composerFilePickerPending ||
        typeof this.composerActionPointerTimer === 'number'
      ) {
        return;
      }
      const active = this.inputCardEl?.ownerDocument?.activeElement ?? null;
      const stillInside = active !== null && this.inputCardEl.contains(active);
      if (this.composerFocused && !stillInside) {
        this.composerFocused = false;
        this.syncComposerCompactState();
      }
    }, 0);
  }

  private setupComposerCompactListeners(): void {
    this.registerDomEvent(this.inputCardEl, 'click', (e: MouseEvent) => {
      if (!this.inputCardEl.hasClass('jp-capture-card--compact')) return;
      const targetEl = this.getEventTargetElement(e.target);
      if (targetEl?.closest('button, input, a, [role="button"]')) return;
      this.focusComposer();
    });
    this.registerDomEvent(this.inputCardEl, 'mousedown', (e: MouseEvent) => {
      const targetEl = this.getEventTargetElement(e.target);
      if (targetEl?.closest('button')) {
        e.preventDefault();
      }
    });
    this.registerDomEvent(this.inputCardEl, 'pointerdown', (e: PointerEvent) => {
      const targetEl = this.getEventTargetElement(e.target);
      if (!targetEl?.closest('button')) return;
      if (typeof this.composerActionPointerTimer === 'number') {
        window.clearTimeout(this.composerActionPointerTimer);
      }
      this.composerActionPointerTimer = window.setTimeout(() => {
        this.composerActionPointerTimer = null;
        this.scheduleComposerBlurCheck();
      }, 400);
    });
    this.registerDomEvent(this.inputCardEl, 'focusin', (e: FocusEvent) => {
      if (typeof this.composerBlurTimer === 'number') {
        window.clearTimeout(this.composerBlurTimer);
        this.composerBlurTimer = null;
      }
      const targetEl = this.getEventTargetElement(e.target);
      const inActions = Boolean(targetEl?.closest('.jp-capture-actions'));
      if (!inActions) {
        this.composerFilePickerPending = false;
      }
      if (!this.composerFocused) {
        if (inActions) return;
        this.composerFocused = true;
        this.syncComposerCompactState();
      }
    });
    this.registerDomEvent(this.inputCardEl, 'focusout', () => {
      this.scheduleComposerBlurCheck();
    });
    const doc = this.inputCardEl?.ownerDocument;
    if (doc && typeof doc.addEventListener === 'function') {
      this.registerDomEvent(doc, 'pointerdown', (e: PointerEvent) => {
        if (!this.composerFocused || this.activePlusMenu !== null) return;
        const targetEl = this.getEventTargetElement(e.target);
        if (targetEl && this.inputCardEl.contains(targetEl)) return;
        if (this.composerFilePickerPending) {
          this.composerFilePickerPending = false;
          this.scheduleComposerBlurCheck();
        }
      });
    }
  }

  private syncComposerCompactState(): void {
    if (!this.inputCardEl || !this.textareaEl) return;
    const hasContent =
      this.textareaEl.value.trim().length > 0 ||
      this.pendingImages.length > 0 ||
      this.processingImages.length > 0 ||
      this.pendingAudio.length > 0 ||
      this.pendingFiles.length > 0 ||
      this.pendingLocation !== null ||
      this.pendingCaptureOverride !== null ||
      (this.pendingFollowUp !== null && !this.isInThreadView()) ||
      this.editingEntry !== null ||
      this.geoBtnEl?.hasClass('is-loading') === true ||
      this.recordingBusy ||
      this.isSubmitting ||
      this.zenMode;
    const compact = !this.composerFocused && !hasContent;
    this.inputCardEl.toggleClass('jp-capture-card--compact', compact);
  }

  private refreshSubmitState() {
    this.capturePlaceholder?.sync();
    const hasContent = this.textareaEl.value.trim().length > 0
      || this.pendingImages.length > 0
      || this.processingImages.length > 0
      || this.pendingAudio.length > 0
      || this.pendingFiles.length > 0;
    const disabled = !hasContent || this.isSubmitting || this.recordingBusy || this.processingImages.length > 0;
    if (this.submitBtn.disabled !== disabled) {
      this.submitBtn.toggleClass('jp-capture-submit--disabled', disabled);
      this.submitBtn.disabled = disabled;
    }
    this.syncComposerCompactState();
  }

  private autoResizeTextarea(allowShrink = true) {
    if (this.textareaEl.isCodeMirror || this.usesNativeFieldSizing) return;
    const len = this.textareaEl.value.length;
    const prevLen = this.lastTextareaLength;
    this.lastTextareaLength = len;
    if (len === 0) {
      if (this.lastTextareaHeight !== 0) {
        this.textareaEl.setCssStyles({ height: '' });
        this.lastTextareaHeight = 0;
      }
      return;
    }
    if ((allowShrink || len < prevLen) && this.lastTextareaHeight > 0) {
      this.textareaEl.setCssStyles({ height: 'auto' });
    }
    const next = Math.min(this.textareaEl.scrollHeight, 240);
    if (next !== this.lastTextareaHeight) {
      this.textareaEl.setCssStyles({ height: `${next}px` });
      this.lastTextareaHeight = next;
    }
  }

  // ── Tag ("#") suggestion popup ──────────────────────────────────────────

  /**
   * Every tag used anywhere in the vault (frontmatter + inline), most-used first.
   * `mtime` = max file-modification time across all files carrying the tag, used as
   * a "last touched" fallback when the tag browser's precise per-entry index isn't
   * built yet or the tag only appears in frontmatter / non-daily notes.
   * Cached until metadata changes.
   */
  private getVaultTags(): { tag: string; count: number; mtime: number }[] {
    if (this.tagCache) return this.tagCache;
    const counts = new Map<string, number>();
    const mtimes = new Map<string, number>();
    for (const file of this.app.vault.getMarkdownFiles()) {
      const cache = this.app.metadataCache.getFileCache(file);
      if (!cache) continue;
      const tags = getAllTags(cache);
      if (!tags) continue;
      const mtime = file.stat.mtime;
      for (const tag of tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
        const prev = mtimes.get(tag) ?? 0;
        if (mtime > prev) mtimes.set(tag, mtime);
      }
    }
    const list = Array.from(counts.entries())
      .map(([tag, count]) => ({ tag, count, mtime: mtimes.get(tag) ?? 0 }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
    this.tagCache = list;
    return list;
  }

  /** Looks at the caret position and shows/hides/refreshes the tag popup accordingly. */
  private updateTagSuggestions() {
    const value = this.textareaEl.value;
    const caret = this.textareaEl.selectionStart;
    if (caret !== this.textareaEl.selectionEnd) {
      this.closeTagSuggest();
      return;
    }
    if (this.textareaEl.isPosTouchingLockedTagPill?.(caret)) {
      this.closeTagSuggest();
      return;
    }
    if (isPosInFencedCode(value, caret)) {
      this.closeTagSuggest();
      return;
    }
    // Walk back from the caret to the nearest "#" that starts the current
    // word — bail if we hit whitespace/newline first (not currently in a tag).
    let start = caret;
    // Accept both half-width '#' and full-width '＃' (U+FF03) — iOS/iPadOS
    // Chinese keyboards insert the full-width form when in Chinese mode.
    while (start > 0 && !/\s/.test(value[start - 1]) && value[start - 1] !== '#' && value[start - 1] !== '＃') start--;
    if (start === 0 || (value[start - 1] !== '#' && value[start - 1] !== '＃')) {
      this.closeTagSuggest();
      return;
    }
    start--; // include the '#' / '＃'
    if (start > 0 && (value[start - 1] === '#' || value[start - 1] === '＃')) {
      this.closeTagSuggest();
      return;
    }
    const query = value.slice(start + 1, caret);
    // Obsidian tag syntax: any-script letters/numbers plus -/_// (nested
    // tags), no spaces or punctuation — and never purely numeric (Obsidian
    // doesn't recognize e.g. "#2026" as a tag at all).
    if (/[^\p{L}\p{N}_\-/]/u.test(query) || /^\p{N}+$/u.test(query)) {
      this.closeTagSuggest();
      return;
    }

    const all = this.getVaultTags();
    const q = query.toLowerCase();
    let matches: string[];
    if (q.length === 0) {
      // Prioritize tags by actual recent usage recorded when memos are
      // submitted or edited (so backfilled EXIF photo dates don't bury
      // tags the user just typed). Any remaining slots fall back to the
      // existing timeline-recency / usage-frequency order.
      const agg = this.tagAggIndex;
      if (agg && agg.size > 0) {
        const fallbackTags = [...agg.entries()]
          .map(([tag, data]) => ({ tag, count: data.count, lastTs: data.lastTs }))
          .sort((a, b) => b.lastTs - a.lastTs || b.count - a.count || a.tag.localeCompare(b.tag))
          .map(t => t.tag);
        const validTags = new Set<string>(agg.keys());
        for (const item of all) validTags.add(item.tag);
        matches = rankEmptyQueryTagSuggestions(
          this.plugin.settings.recentTags ?? [],
          fallbackTags,
          validTags,
          8,
        );
      } else {
        // Index not built yet (first open, or a vault write just invalidated
        // it) — kick off the scan, trust recorded recentTags while metadata
        // catches up, and fall back to frequency order for remaining slots.
        void this.loadTagIndex();
        const fallbackTags = all
          .slice()
          .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
          .map(t => t.tag);
        matches = rankEmptyQueryTagSuggestions(
          this.plugin.settings.recentTags ?? [],
          fallbackTags,
          null,
          8,
        );
      }
    } else {
      // Rank so that, for nested tags, matching the leaf segment (e.g. typing
      // "child" for "#parent/child") or the tag's own prefix outranks a
      // plain substring match buried in an unrelated parent segment.
      matches = all
        .map(t => {
          const body = t.tag.slice(1).toLowerCase();
          const segments = body.split('/');
          let score: number;
          if (body === q) score = 0;
          else if (body.startsWith(q)) score = 1;
          else if (segments.some(seg => seg.startsWith(q))) score = 2;
          else if (body.includes(q)) score = 3;
          else score = -1;
          return { tag: t.tag, count: t.count, score };
        })
        .filter(t => t.score >= 0)
        .sort((a, b) => a.score - b.score || b.count - a.count)
        .slice(0, 8)
        .map(t => t.tag);
    }

    if (matches.length === 0) {
      this.closeTagSuggest();
      return;
    }

    this.tagSuggestRange = { start, end: caret };
    this.tagSuggestMatches = matches;
    this.tagSuggestIndex = 0;
    this.renderTagSuggestList();
    this.positionTagSuggest(start);
  }

  private rememberUsedTags(usedTags: readonly string[]) {
    if (usedTags.length === 0) return;
    const prev = this.plugin.settings.recentTags ?? [];
    const next = recordRecentTags(prev, usedTags);
    if (next.length === prev.length && next.every((tag, idx) => tag === prev[idx])) return;
    this.plugin.settings.recentTags = next;
    this.recentTagsSaveQueue = this.recentTagsSaveQueue
      .then(() => this.plugin.persistSettingsData?.())
      .catch(err => {
        console.error('[Spark Memo] save recent tags failed', err);
      });
  }

  private syncRewrittenRecentTags(mapTag: (tag: string) => string | null) {
    const prev = this.plugin.settings.recentTags ?? [];
    if (prev.length === 0) return;
    const next = rewriteRecentTags(prev, mapTag);
    if (next.length === prev.length && next.every((tag, idx) => tag === prev[idx])) return;
    this.plugin.settings.recentTags = next;
    this.recentTagsSaveQueue = this.recentTagsSaveQueue
      .then(() => this.plugin.persistSettingsData?.())
      .catch(err => {
        console.error('[Spark Memo] sync rewritten recent tags failed', err);
      });
  }

  private renderTagSuggestList() {
    this.tagSuggestEl.empty();
    this.tagSuggestMatches.forEach((tag, i) => {
      const item = this.tagSuggestEl.createDiv({
        cls: 'jp-tag-suggest-item' + (i === this.tagSuggestIndex ? ' jp-tag-suggest-item--active' : ''),
      });
      // Dim the parent segment(s) so the matched/leaf segment stands out for nested tags.
      const segments = tag.slice(1).split('/');
      item.createSpan({ text: '#' });
      if (segments.length > 1) {
        item.createSpan({ cls: 'jp-tag-suggest-item-parent', text: `${segments.slice(0, -1).join('/')}/` });
      }
      item.createSpan({ cls: 'jp-tag-suggest-item-leaf', text: segments[segments.length - 1] });
      // mousedown (not click) fires before the textarea's blur handler runs.
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        this.selectTagSuggestion(tag);
      });
    });
    this.tagSuggestEl.toggleClass('jp-tag-suggest--hidden', false);
    this.scrollSuggestItemIntoView(this.tagSuggestEl);
  }

  /** Scrolls only the suggest popup vertically so the active item stays visible without scrolling outer containers. */
  private scrollSuggestItemIntoView(popupEl: HTMLElement) {
    const active = popupEl.querySelector<HTMLElement>('.jp-tag-suggest-item--active');
    if (!active || typeof active.offsetTop !== 'number' || !popupEl.clientHeight) return;
    const style = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(popupEl)
      : null;
    const padTop = style ? parseFloat(style.paddingTop) || 0 : 0;
    const padBottom = style ? parseFloat(style.paddingBottom) || 0 : 0;
    const itemTop = active.offsetTop;
    const itemBottom = itemTop + active.offsetHeight;
    if (itemTop - padTop < popupEl.scrollTop) {
      popupEl.scrollTop = Math.max(0, itemTop - padTop);
    } else if (itemBottom + padBottom > popupEl.scrollTop + popupEl.clientHeight) {
      popupEl.scrollTop = itemBottom + padBottom - popupEl.clientHeight;
    }
  }

  /** Positions the popup near the line containing `charIndex`, flipping upward when viewport space below is tight. */
  private positionSuggestPopup(popupEl: HTMLElement, charIndex: number) {
    const ta = this.textareaEl;
    if (ta.getCoordsAtPos) {
      const coords = ta.getCoordsAtPos(charIndex);
      const wrapperEl = this.inputWrapperEl || ta.parentElement;
      if (coords && wrapperEl) {
        const wrapperRect = wrapperEl.getBoundingClientRect();
        // Reset horizontal offset before measuring so a stale left near the right edge cannot skew popup width.
        popupEl.setCssStyles({ left: '0px' });
        const popupWidth = Math.min(popupEl.offsetWidth || 260, wrapperRect.width);
        const popupHeight = popupEl.offsetHeight || 160;
        const rootEl = typeof wrapperEl.closest === 'function'
          ? wrapperEl.closest('.jp-capture-root')
          : null;
        const rootRect = rootEl?.getBoundingClientRect?.() ?? this.containerEl?.getBoundingClientRect?.();
        const boundsTop = rootRect && rootRect.height > 0 ? Math.max(0, rootRect.top) : 0;
        const boundsBottom = rootRect && rootRect.height > 0
          ? Math.min(window.innerHeight, rootRect.bottom)
          : window.innerHeight;
        const spaceBelow = boundsBottom - coords.bottom;
        const spaceAbove = coords.top - boundsTop;
        const top = spaceBelow < popupHeight + 12 && spaceAbove > spaceBelow
          ? coords.top - wrapperRect.top - popupHeight - 4
          : coords.bottom - wrapperRect.top + 2;
        const maxLeft = Math.max(0, wrapperRect.width - popupWidth);
        const left = Math.max(0, Math.min(coords.left - wrapperRect.left, maxLeft));
        popupEl.setCssStyles({ left: `${left}px`, top: `${top}px` });
        return;
      }
    }
    const mirror = createDiv();
    const style = window.getComputedStyle(ta);
    const props: string[] = [
      'boxSizing', 'width', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
      'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
      'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'tabSize',
    ];
    const copied: Record<string, string> = {};
    for (const prop of props) {
      copied[prop] = style.getPropertyValue(
        prop.replace(/[A-Z]/g, m => '-' + m.toLowerCase()),
      );
    }
    mirror.addClass('jp-caret-mirror');
    mirror.setCssStyles(copied);
    mirror.textContent = ta.value.slice(0, charIndex);
    const marker = createSpan();
    marker.textContent = '​';
    mirror.appendChild(marker);
    const mirrorHost = ta.parentElement ?? activeDocument.body;
    mirrorHost.appendChild(mirror);
    const markerTop = marker.offsetTop;
    const lineHeight = parseFloat(style.lineHeight) || marker.offsetHeight;
    mirrorHost.removeChild(mirror);

    const belowTop = ta.offsetTop + markerTop + lineHeight - ta.scrollTop;
    const popupHeight = popupEl.offsetHeight || 160;
    const taRect = ta.getBoundingClientRect();
    const caretBottomViewport = taRect.top + markerTop + lineHeight - ta.scrollTop;
    const spaceBelow = window.innerHeight - caretBottomViewport;
    const spaceAbove = taRect.top + markerTop - ta.scrollTop;
    const top = spaceBelow < popupHeight + 12 && spaceAbove > spaceBelow
      ? ta.offsetTop + markerTop - ta.scrollTop - popupHeight - 4
      : belowTop;

    popupEl.style.left = `${ta.offsetLeft}px`;
    popupEl.style.top = `${top}px`;
  }

  /** Positions the popup just below the line containing `charIndex`, using a hidden mirror div to measure caret pixel position. */
  private positionTagSuggest(charIndex: number) {
    this.positionSuggestPopup(this.tagSuggestEl, charIndex);
  }

  private closeTagSuggest() {
    if (!this.tagSuggestRange) return;
    this.tagSuggestRange = null;
    this.tagSuggestMatches = [];
    this.tagSuggestEl.toggleClass('jp-tag-suggest--hidden', true);
    this.tagSuggestEl.empty();
  }

  private selectTagSuggestion(tag: string) {
    const range = this.tagSuggestRange;
    if (!range) return;
    const value = this.textareaEl.value;
    const inserted = `${tag} `;
    this.textareaEl.value = value.slice(0, range.start) + inserted + value.slice(range.end);
    const newPos = range.start + inserted.length;
    this.closeTagSuggest();
    this.focusComposer();
    this.textareaEl.setSelectionRange(newPos, newPos);
    this.refreshSubmitState();
    this.autoResizeTextarea();
  }

  private handleTagSuggestKeydown(e: KeyboardEvent) {
    if (!this.tagSuggestRange || this.tagSuggestMatches.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.tagSuggestIndex = (this.tagSuggestIndex + 1) % this.tagSuggestMatches.length;
      this.renderTagSuggestList();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.tagSuggestIndex = (this.tagSuggestIndex - 1 + this.tagSuggestMatches.length) % this.tagSuggestMatches.length;
      this.renderTagSuggestList();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      this.selectTagSuggestion(this.tagSuggestMatches[this.tagSuggestIndex]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      this.closeTagSuggest();
    }
  }

  // ── Note mention ("@") suggestion popup ─────────────────────────────────

  /** Mentionable vault files, most recently modified first. Cached until vault/metadata changes. */
  private getVaultFiles(): TFile[] {
    const includeRemix = isKodaEnabled(this.app);
    if (this.mentionCache && this.mentionCacheIncludeRemix === includeRemix) {
      return this.mentionCache;
    }
    const source = typeof this.app.vault.getFiles === 'function'
      ? this.app.vault.getFiles().filter(file => isMentionableVaultFile(file, { includeRemix }))
      : this.app.vault.getMarkdownFiles();
    const list = source.slice().sort((a, b) => b.stat.mtime - a.stat.mtime);
    this.mentionCache = list;
    this.mentionCacheIncludeRemix = includeRemix;
    return list;
  }

  /** Looks at the caret position and shows/hides/refreshes the mention popup accordingly. */
  private updateMentionSuggestions() {
    const value = this.textareaEl.value;
    const caret = this.textareaEl.selectionStart;
    if (caret !== this.textareaEl.selectionEnd) {
      this.closeMentionSuggest();
      return;
    }
    // Walk back from the caret to the nearest "@" on the current line — file
    // names may contain spaces, so (unlike tags) we don't stop at whitespace,
    // only at a newline or once we've scanned an unreasonably long span.
    let start = caret;
    // Accept both half-width '@' and full-width '＠' (U+FF20) — iOS/iPadOS
    // Chinese keyboards insert the full-width form when in Chinese mode.
    while (start > 0 && caret - start < 100 && value[start - 1] !== '@' && value[start - 1] !== '＠' && value[start - 1] !== '\n') start--;
    if (start === 0 || (value[start - 1] !== '@' && value[start - 1] !== '＠')) {
      this.closeMentionSuggest();
      return;
    }
    // Require the "@" to be at the start of a word (preceded by whitespace or
    // the start of the text) so we don't trigger inside things like emails.
    if (start > 1 && !/\s/.test(value[start - 2])) {
      this.closeMentionSuggest();
      return;
    }
    start--; // include the '@'
    const query = value.slice(start + 1, caret);
    if (query.includes('\n')) {
      this.closeMentionSuggest();
      return;
    }

    const all = this.getVaultFiles();
    const q = query.toLowerCase();
    // Notes currently open in a tab are almost always what the user is
    // reaching for — surface them first. Computed fresh each keystroke since
    // tab state changes independently of vault mtime.
    const includeRemix = isKodaEnabled(this.app);
    const openPaths = new Set<string>();
    const collectLeaf = (leaf: import('obsidian').WorkspaceLeaf) => {
      const view = leaf?.view;
      const file = view instanceof MarkdownView
        ? view.file
        : (view as { file?: TFile | null } | undefined)?.file;
      if (file?.path && isMentionableVaultFile(file, { includeRemix })) {
        openPaths.add(file.path);
      }
    };
    if (typeof this.app.workspace.iterateAllLeaves === 'function') {
      this.app.workspace.iterateAllLeaves(collectLeaf);
    } else {
      this.app.workspace.getLeavesOfType('markdown').forEach(collectLeaf);
    }
    const byOpenThenRecency = (a: TFile, b: TFile) => {
      const ao = openPaths.has(a.path) ? 1 : 0;
      const bo = openPaths.has(b.path) ? 1 : 0;
      if (ao !== bo) return bo - ao;
      return b.stat.mtime - a.stat.mtime;
    };
    // With no query, lean on the recency ordering from getVaultFiles() as-is,
    // but lift open tabs to the top. Once the user starts typing, prefer
    // name-prefix matches over mid-name matches and type/path matches last.
    let matches: TFile[];
    if (q.length === 0) {
      matches = all.slice().sort(byOpenThenRecency);
    } else {
      const startsWith: TFile[] = [];
      const contains: TFile[] = [];
      const typeMatches: TFile[] = [];
      for (const f of all) {
        const name = f.basename.toLowerCase();
        const ext = (f.extension ?? '').toLowerCase();
        const fullName = (f.name ?? f.path ?? '').toLowerCase();
        if (name.startsWith(q)) startsWith.push(f);
        else if (name.includes(q)) contains.push(f);
        else if (ext.includes(q) || fullName.includes(q)) typeMatches.push(f);
      }
      startsWith.sort(byOpenThenRecency);
      contains.sort(byOpenThenRecency);
      typeMatches.sort(byOpenThenRecency);
      matches = startsWith.concat(contains, typeMatches);
    }
    matches = matches.slice(0, 8);

    if (matches.length === 0) {
      this.closeMentionSuggest();
      return;
    }

    this.mentionSuggestRange = { start, end: caret };
    this.mentionSuggestMatches = matches;
    this.mentionSuggestIndex = 0;
    this.renderMentionSuggestList();
    this.positionMentionSuggest(start);
  }

  private renderMentionSuggestList() {
    this.mentionSuggestEl.empty();
    this.mentionSuggestMatches.forEach((file, i) => {
      const item = this.mentionSuggestEl.createDiv({
        cls: 'jp-tag-suggest-item jp-mention-suggest-item' + (i === this.mentionSuggestIndex ? ' jp-tag-suggest-item--active' : ''),
      });
      const iconEl = item.createSpan({
        cls: 'jp-mention-suggest-icon',
        attr: { 'aria-hidden': 'true' },
      });
      setIcon(iconEl, pickReferencePillIcon(file));
      item.createSpan({
        cls: 'jp-mention-suggest-label',
        text: file.basename,
      });
      const badge = getMentionFileBadge(file);
      if (badge) {
        item.createSpan({
          cls: 'jp-mention-suggest-badge',
          text: badge,
        });
      }
      // mousedown (not click) fires before the textarea's blur handler runs.
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        this.selectMentionSuggestion(file);
      });
    });
    this.mentionSuggestEl.toggleClass('jp-tag-suggest--hidden', false);
    this.scrollSuggestItemIntoView(this.mentionSuggestEl);
  }

  /** Positions the popup just below the line containing `charIndex` — reuses the tag popup's mirror-div measurement approach. */
  private positionMentionSuggest(charIndex: number) {
    this.positionSuggestPopup(this.mentionSuggestEl, charIndex);
  }

  private closeMentionSuggest() {
    if (!this.mentionSuggestRange) return;
    this.mentionSuggestRange = null;
    this.mentionSuggestMatches = [];
    this.mentionSuggestEl.toggleClass('jp-tag-suggest--hidden', true);
    this.mentionSuggestEl.empty();
  }

  /** Inserts an Obsidian-recognized `[[wikilink]]` (shortest unique linktext) for the chosen file. */
  private selectMentionSuggestion(file: TFile) {
    const range = this.mentionSuggestRange;
    if (!range) return;
    const ext = (file.extension ?? '').toLowerCase();
    const fallbackLinktext = ext && ext !== 'md'
      ? (file.path || file.name || `${file.basename}.${ext}`)
      : file.basename;
    const linktext = this.app.metadataCache?.fileToLinktext
      ? this.app.metadataCache.fileToLinktext(file, '', true)
      : fallbackLinktext;
    const value = this.textareaEl.value;
    const inserted = `[[${linktext}]] `;
    this.textareaEl.value = value.slice(0, range.start) + inserted + value.slice(range.end);
    const newPos = range.start + inserted.length;
    this.closeMentionSuggest();
    this.focusComposer();
    this.textareaEl.setSelectionRange(newPos, newPos);
    this.refreshSubmitState();
    this.autoResizeTextarea();
  }

  private handleMentionSuggestKeydown(e: KeyboardEvent) {
    if (!this.mentionSuggestRange || this.mentionSuggestMatches.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.mentionSuggestIndex = (this.mentionSuggestIndex + 1) % this.mentionSuggestMatches.length;
      this.renderMentionSuggestList();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.mentionSuggestIndex = (this.mentionSuggestIndex - 1 + this.mentionSuggestMatches.length) % this.mentionSuggestMatches.length;
      this.renderMentionSuggestList();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      this.selectMentionSuggestion(this.mentionSuggestMatches[this.mentionSuggestIndex]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      this.closeMentionSuggest();
    }
  }

  private scheduleFullRebuild() {
    // Skip while on search tab or inside a thread detail view
    if (this.currentTab === 'search' || this.isInThreadView()) return;
    if (this.rerenderTimer !== null) return;
    this.rerenderTimer = window.setTimeout(() => {
      this.rerenderTimer = null;
      void this.fullRebuild();
    }, 80);
  }

  private scheduleDayRefresh(day: DaySection) {
    // Light debounce per modify burst — Obsidian fires modify multiple times
    // for a single edit. 80ms is enough to coalesce.
    window.setTimeout(() => {
      void this.refreshDay(day);
    }, 80);
  }

  private markObservedToday(today?: Moment): void {
    const resolved = today ?? safeTodayMoment();
    if (resolved) this.observedToday = resolved.clone();
  }

  private setupDateRolloverWatcher(): void {
    const doc = this.containerEl?.ownerDocument;
    if (doc) {
      this.registerDomEvent(doc, 'visibilitychange', () => {
        if (doc.visibilityState === 'visible') this.syncForCurrentDay();
      });
    }
    const win = doc?.defaultView;
    if (win) {
      this.registerDomEvent(win, 'focus', () => {
        this.syncForCurrentDay();
      });
    }
    if (this.app?.workspace?.on) {
      this.registerEvent(
        this.app.workspace.on('active-leaf-change', () => {
          this.syncForCurrentDay();
        }),
      );
      this.registerEvent(
        this.app.workspace.on('layout-change', () => {
          this.syncForCurrentDay();
        }),
      );
    }
    this.scheduleDateRolloverCheck();
  }

  private scheduleDateRolloverCheck(): void {
    if (this.dateRolloverTimer !== null) {
      window.clearTimeout(this.dateRolloverTimer);
      this.dateRolloverTimer = null;
    }
    if (this.dateRolloverClosed) return;
    const delay = computeNextRolloverDelay();
    this.dateRolloverTimer = window.setTimeout(() => {
      this.dateRolloverTimer = null;
      if (this.dateRolloverClosed) return;
      this.syncForCurrentDay();
      this.scheduleDateRolloverCheck();
    }, delay);
  }

  private reconcileCurrentDay(today?: Moment): {
    rolledOver: boolean;
    yearChanged: boolean;
    dateChanged: boolean;
  } {
    const resolvedToday = today ?? safeTodayMoment();
    if (!resolvedToday) {
      return { rolledOver: false, yearChanged: false, dateChanged: false };
    }
    if (!this.observedToday) {
      this.observedToday = resolvedToday.clone();
      return { rolledOver: false, yearChanged: false, dateChanged: false };
    }
    if (resolvedToday.isSame(this.observedToday, 'day')) {
      return { rolledOver: false, yearChanged: false, dateChanged: false };
    }

    const prevToday = this.observedToday;
    const hasValidCurrent = this.currentDate && typeof this.currentDate.isSame === 'function';
    const wasViewingToday = !hasValidCurrent || this.currentDate.isSame(prevToday, 'day');
    const isFutureRelativeToNewToday = hasValidCurrent && this.currentDate.isAfter(resolvedToday, 'day');
    this.observedToday = resolvedToday.clone();

    let dateChanged = false;
    if (wasViewingToday || isFutureRelativeToNewToday) {
      this.currentDate = resolvedToday.clone();
      dateChanged = true;
    }

    return {
      rolledOver: true,
      yearChanged: resolvedToday.year() !== prevToday.year(),
      dateChanged,
    };
  }

  /** Advance the view past midnight or sleep/wake rollover when following today, or refresh relative headers. */
  public syncForCurrentDay(now?: Moment): boolean {
    if (this.dateRolloverClosed || this.editingEntry) return false;
    const today = now ? now.clone().startOf('day') : safeTodayMoment();
    if (!today) return false;
    const { rolledOver, yearChanged, dateChanged } = this.reconcileCurrentDay(today);
    if (!rolledOver) return false;

    if (this.pendingCaptureOverride) {
      this.renderCaptureTimePill();
    }
    if (yearChanged && this.statsYearLabelEl) {
      this.statsYearLabelEl.setText(t('stats.yearLabel', { year: String(today.year()) }));
    }

    if (this.currentTab === 'capture') {
      if (this.rerenderTimer !== null) {
        window.clearTimeout(this.rerenderTimer);
        this.rerenderTimer = null;
      }
      void this.fullRebuild({ preserveScroll: !dateChanged });
    } else if (this.currentTab === 'stats') {
      if (this.allTimeStats && !this.statsLoading) {
        this.renderStatsContent();
      }
    }
    void this.refreshOnThisDayEntry();

    return true;
  }

  // ── Full rebuild ────────────────────────────────────────────────────────

  private async fullRebuild(options?: { preserveScroll?: boolean }): Promise<void> {
    if (!this.editingEntry && this.observedToday) {
      this.reconcileCurrentDay();
    }
    const version = (this.rebuildVersion = (this.rebuildVersion ?? 0) + 1);
    const prevScroll = options?.preserveScroll && this.timelineScrollEl ? this.timelineScrollEl.scrollTop : 0;

    this.disposeDays();
    this.timelineEl.empty();
    this.resetTimelineSentinel();

    // No-plugin guard
    if (!appHasDailyNotesPluginLoaded()) {
      this.renderTopLevelMessage(t('notice.dailyNotesRequired'));
      this.exhausted = true;
      this.updateDayNavState();
      return;
    }

    // Single-day mode: no backward infinite-scroll in the capture pane.
    this.exhausted = true;
    this.loadingMore = false;

    const day = await this.buildDaySection(this.currentDate, /* allowEmpty */ true);
    if (version !== this.rebuildVersion) {
      day?.scope.unload();
      return;
    }
    if (day) {
      this.timelineEl.appendChild(day.el);
      this.days.push(day);
    }

    this.updateDayNavState();
    this.refreshConflictBanner();

    // Land on the top of the day (its date header) rather than wherever the
    // previous day happened to leave the scroll position.
    if (this.timelineScrollEl) this.timelineScrollEl.scrollTop = options?.preserveScroll ? prevScroll : 0;
  }

  // ── On-this-day home entry pill ────────────────────────────────────────

  private buildOnThisDayBar(): void {
    this.onThisDayBarEl = createDiv({
      cls: 'jp-on-this-day-bar jp-on-this-day-bar--hidden',
    });

    const pillBtn = this.onThisDayBarEl.createEl('button', {
      cls: 'jp-on-this-day-pill',
      attr: { type: 'button' },
    });

    const iconEl = pillBtn.createSpan({ cls: 'jp-on-this-day-pill-icon' });
    setIcon(iconEl, 'history');

    this.onThisDayPillTextEl = pillBtn.createSpan({ cls: 'jp-on-this-day-pill-text' });

    const chevronEl = pillBtn.createSpan({ cls: 'jp-on-this-day-pill-chevron' });
    setIcon(chevronEl, 'chevron-right');

    pillBtn.addEventListener('click', () => {
      this.openOnThisDayFromCapture();
    });
  }

  private isPotentialOnThisDayFile(file: TFile): boolean {
    if (this.onThisDayPaths?.has(file.path)) return true;
    const today = safeTodayMoment();
    if (!today) return false;
    const fileDate = getDateFromFile(file, 'day');
    if (!fileDate || !fileDate.isValid()) return false;
    return (
      fileDate.year() < today.year() &&
      fileDate.month() === today.month() &&
      fileDate.date() === today.date()
    );
  }

  private scheduleOnThisDayRefresh(): void {
    if (typeof this.onThisDayRefreshTimer === 'number') {
      window.clearTimeout(this.onThisDayRefreshTimer);
    }
    this.onThisDayRefreshTimer = window.setTimeout(() => {
      this.onThisDayRefreshTimer = null;
      void this.refreshOnThisDayEntry();
    }, 300);
  }

  private updateOnThisDayBarVisibility(): void {
    if (!this.onThisDayBarEl) return;
    const shouldShow =
      this.currentTab === 'capture' &&
      !this.isInThreadView() &&
      this.onThisDayCount > 0;
    this.onThisDayBarEl.toggleClass('jp-on-this-day-bar--hidden', !shouldShow);
    if (this.onThisDayCount > 0 && this.onThisDayPillTextEl) {
      this.onThisDayPillTextEl.setText(
        t('capture.onThisDayPill', { count: String(this.onThisDayCount) }),
      );
    }
  }

  private async refreshOnThisDayEntry(): Promise<void> {
    if (!this.onThisDayBarEl) return;
    const version = (this.onThisDayRefreshVersion = (this.onThisDayRefreshVersion ?? 0) + 1);

    if (!appHasDailyNotesPluginLoaded()) {
      this.onThisDayCount = 0;
      this.onThisDayPaths?.clear();
      this.updateOnThisDayBarVisibility();
      return;
    }

    const today = safeTodayMoment();
    if (!today) {
      this.onThisDayCount = 0;
      this.onThisDayPaths?.clear();
      this.updateOnThisDayBarVisibility();
      return;
    }
    const candidates = this.collectPastDailyNotes(today);
    const onThisDayCandidates = selectOnThisDayItems(candidates, today, item => item.date);

    let totalCount = 0;
    const paths = new Set<string>();
    for (const item of onThisDayCandidates) {
      if (this.onThisDayRefreshVersion !== version) return;
      try {
        const entries = await this.readEntriesFromFile(item.file);
        if (this.onThisDayRefreshVersion !== version) return;
        if (entries.length > 0) {
          totalCount += entries.length;
          paths.add(item.file.path);
        }
      } catch (err) {
        console.error('[Spark Memo] on-this-day home entry read failed', err);
      }
    }

    if (this.onThisDayRefreshVersion !== version) return;
    this.onThisDayCount = totalCount;
    this.onThisDayPaths = paths;
    this.updateOnThisDayBarVisibility();
  }

  private openOnThisDayFromCapture(): void {
    // Drop focus before switching so mobile does not keep or open the soft keyboard.
    const active = this.containerEl?.ownerDocument?.activeElement ?? document.activeElement;
    if (active && active.instanceOf(HTMLElement)) {
      active.blur();
    }
    this.searchQuery = '';
    if (this.searchInputEl) {
      this.searchInputEl.value = '';
    }
    this.updateSearchActionBtn();
    this.switchTab('search', { rerollRandom: false });
    if (this.timelineScrollEl) {
      this.timelineScrollEl.scrollTop = 0;
    }
  }

  // ── Conflict copy banner & safe merge ──────────────────────────────────

  private buildConflictBanner(root: HTMLElement): void {
    this.conflictBannerEl = root.createDiv({
      cls: 'jp-conflict-banner jp-conflict-banner--hidden',
    });

    const infoEl = this.conflictBannerEl.createDiv({ cls: 'jp-conflict-banner-info' });
    const iconEl = infoEl.createSpan({ cls: 'jp-conflict-banner-icon' });
    setIcon(iconEl, 'alert-triangle');
    this.conflictBannerTextEl = infoEl.createSpan({ cls: 'jp-conflict-banner-text' });

    const actionsEl = this.conflictBannerEl.createDiv({ cls: 'jp-conflict-banner-actions' });
    this.conflictOpenBtn = actionsEl.createEl('button', {
      cls: 'jp-conflict-banner-btn',
      text: t('conflict.openAction'),
      attr: { type: 'button' },
    });
    this.conflictOpenBtn.addEventListener('click', () => {
      void this.openFirstConflictFile();
    });

    this.conflictMergeBtn = actionsEl.createEl('button', {
      cls: 'jp-conflict-banner-btn jp-conflict-banner-btn--primary',
      text: t('conflict.mergeAction'),
      attr: { type: 'button' },
    });
    this.conflictMergeBtn.addEventListener('click', () => {
      void this.mergePendingConflicts();
    });
  }

  private scheduleConflictScan(): void {
    if (this.conflictScanTimer !== null) {
      window.clearTimeout(this.conflictScanTimer);
    }
    this.conflictScanTimer = window.setTimeout(() => {
      this.conflictScanTimer = null;
      this.refreshConflictBanner();
    }, 300);
  }

  private findDailyNoteConflicts(): Array<{ conflictFile: TFile; primaryFile: TFile }> {
    if (!appHasDailyNotesPluginLoaded()) return [];
    const allNotes = getAllDailyNotes();
    const primaryByFolderAndName = new Map<string, TFile>();
    for (const file of Object.values(allNotes)) {
      if (!(file instanceof TFile)) continue;
      const folder = file.parent?.path ?? '';
      primaryByFolderAndName.set(`${folder}\0${file.basename}`, file);
    }
    if (primaryByFolderAndName.size === 0) return [];

    const matches: Array<{ conflictFile: TFile; primaryFile: TFile }> = [];
    for (const file of this.app.vault.getMarkdownFiles()) {
      const primaryBasename = extractPrimaryBasenameFromConflict(file.basename);
      if (!primaryBasename) continue;
      const folder = file.parent?.path ?? '';
      const primaryFile = primaryByFolderAndName.get(`${folder}\0${primaryBasename}`);
      if (!primaryFile || primaryFile.path === file.path) continue;
      matches.push({ conflictFile: file, primaryFile });
    }

    matches.sort((a, b) => b.conflictFile.basename.localeCompare(a.conflictFile.basename));
    return matches;
  }

  private refreshConflictBanner(): void {
    if (!this.conflictBannerEl) return;
    this.pendingConflicts = this.findDailyNoteConflicts();
    const count = this.pendingConflicts.length;
    if (count === 0) {
      this.conflictBannerEl.addClass('jp-conflict-banner--hidden');
      return;
    }

    this.conflictBannerEl.removeClass('jp-conflict-banner--hidden');
    if (count === 1) {
      this.conflictBannerTextEl.setText(
        t('conflict.bannerSingle', { name: this.pendingConflicts[0].conflictFile.name }),
      );
    } else {
      this.conflictBannerTextEl.setText(
        t('conflict.bannerMultiple', { count: String(count) }),
      );
    }
    this.conflictMergeBtn.disabled = this.isMergingConflicts;
    this.conflictMergeBtn.setText(
      this.isMergingConflicts ? t('conflict.merging') : t('conflict.mergeAction'),
    );
  }

  private async openFirstConflictFile(): Promise<void> {
    const first = this.pendingConflicts[0];
    if (!first) return;
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(first.conflictFile);
  }

  private async mergePendingConflicts(): Promise<void> {
    if (this.isMergingConflicts) return;
    const targets = this.findDailyNoteConflicts();
    if (targets.length === 0) {
      this.refreshConflictBanner();
      return;
    }

    this.isMergingConflicts = true;
    this.refreshConflictBanner();

    let mergedFiles = 0;
    let totalAdded = 0;
    let skippedManual = 0;

    try {
      for (const { conflictFile, primaryFile } of targets) {
        const primaryContent = await this.app.vault.read(primaryFile);
        const conflictContent = await this.app.vault.read(conflictFile);
        const plan = planConflictMerge(
          primaryContent,
          conflictContent,
          this.plugin.settings,
        );

        if (!plan.canAutoMerge) {
          skippedManual++;
          continue;
        }

        if (plan.changed) {
          await this.app.vault.modify(primaryFile, plan.mergedContent);
        }
        await this.app.fileManager.trashFile(conflictFile);
        mergedFiles++;
        totalAdded += plan.addedCount;
      }

      if (mergedFiles > 0) {
        if (totalAdded > 0) {
          notice(
            t('conflict.mergedNotice', {
              files: String(mergedFiles),
              added: String(totalAdded),
            }),
          );
        } else {
          notice(t('conflict.cleanedEmptyNotice', { files: String(mergedFiles) }));
        }
      }
      if (skippedManual > 0) {
        notice(t('conflict.manualReviewNotice', { count: String(skippedManual) }));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      notice(t('conflict.mergeFailedNotice', { error: msg }));
    } finally {
      this.isMergingConflicts = false;
      this.refreshConflictBanner();
      if (mergedFiles > 0) {
        this.scheduleFullRebuild();
      }
    }
  }

  /**
   * Probe `probeWindow` calendar days backwards looking for non-empty
   * journal sections, append any matches to the timeline. Updates
   * `nextProbeDate` and may flip `exhausted`.
   */
  private async loadMore(): Promise<void> {
    if (this.currentTab === 'location') return;
    if (this.searchActive) {
      await this.loadMoreSearchResults();
      return;
    }
    if (this.loadingMore || this.exhausted) return;
    this.loadingMore = true;

    try {
      let probed = 0;
      const today = createMoment().startOf('day');

      while (probed < this.probeWindow) {
        // Floor on lookback window
        if (today.diff(this.nextProbeDate, 'days') > this.maxLookbackDays) {
          this.exhausted = true;
          break;
        }

        const date = this.nextProbeDate.clone();
        this.nextProbeDate = this.nextProbeDate.clone().subtract(1, 'day');
        probed++;

        const day = await this.buildDaySection(date, /* allowEmpty */ false);
        if (day) {
          this.timelineEl.appendChild(day.el);
          this.days.push(day);
        }
      }

      if (this.exhausted) {
        this.markEndOfTimeline();
      }
    } finally {
      this.loadingMore = false;
    }
  }

  /**
   * Build a day section element + scope for the given date.
   * Returns null when the day has no content and `allowEmpty` is false.
   */
  private async buildDaySection(
    date: Moment,
    allowEmpty: boolean,
  ): Promise<DaySection | null> {
    let file: TFile | null = null;
    try {
      file = getDailyNote(date, getAllDailyNotes());
    } catch (err) {
      console.error('[Spark Memo] daily note resolve failed', err);
    }

    let entries: JournalEntry[] = [];
    if (file) {
      try {
        const content = await this.app.vault.cachedRead(file);
        const section = findSection(
          content,
          this.plugin.settings.targetHeading,
          this.plugin.settings.headingLevel,
        );
        if (section) {
          const text = content.slice(section.from, section.to);
          entries = parseJournalEntries(text, this.plugin.settings.timestampPattern);
        }
      } catch (err) {
        console.error('[Spark Memo] read failed', err);
      }
    }

    if (entries.length === 0 && !allowEmpty) {
      return null;
    }

    const day: DaySection = {
      date: date.clone(),
      el: createDiv({ cls: 'jp-timeline-day' }),
      scope: new Component(),
      filePath: file?.path ?? null,
    };
    day.scope.load();

    this.renderDayContent(day, entries);
    return day;
  }

  /** Refresh just one day's section in place (used on vault.modify). */
  private async refreshDay(day: DaySection): Promise<void> {
    if (day.reviewKind) {
      let entries: JournalEntry[] = [];
      let file: TFile | null = null;
      try {
        file = getDailyNote(day.date, getAllDailyNotes());
        if (file) {
          entries = await this.readEntriesFromFile(file);
        }
      } catch (err) {
        console.error('[Spark Memo] review day refresh failed', err);
      }

      const idx = this.days.indexOf(day);
      if (idx === -1) return;

      if (day.reviewKind === 'random-memo') {
        const matched = this.lastRandomMemo ? findMatchingEntry(entries, this.lastRandomMemo.entry) : null;
        if (!matched) {
          day.scope.unload();
          day.el.remove();
          this.days.splice(idx, 1);
          void this.rerollRandomMemo();
          return;
        }
        day.scope.unload();
        day.scope = new Component();
        day.scope.load();
        day.filePath = file?.path ?? day.filePath;
        if (file) {
          this.lastRandomMemo = {
            filePath: file.path,
            date: day.date.clone().startOf('day'),
            entry: matched,
          };
        }
        day.el.empty();
        this.renderRandomMemoContent(day, matched);
        return;
      }

      if (entries.length === 0) {
        day.scope.unload();
        day.el.remove();
        this.days.splice(idx, 1);
        if (this.days.length === 0) {
          this.showingSearchRewind = false;
          this.renderTopLevelMessage(t('search.noRandomMemo'));
        }
        return;
      }

      day.scope.unload();
      day.scope = new Component();
      day.scope.load();
      day.filePath = file?.path ?? day.filePath;
      day.el.empty();
      this.renderOnThisDayContent(day, entries);
      return;
    }

    let entries: JournalEntry[] = [];
    let file: TFile | null = null;
    try {
      file = getDailyNote(day.date, getAllDailyNotes());
      if (file) {
        const content = await this.app.vault.cachedRead(file);
        const section = findSection(
          content,
          this.plugin.settings.targetHeading,
          this.plugin.settings.headingLevel,
        );
        if (section) {
          const text = content.slice(section.from, section.to);
          entries = parseJournalEntries(text, this.plugin.settings.timestampPattern);
        }
      }
    } catch (err) {
      console.error('[Spark Memo] day refresh failed', err);
    }

    // Reset the day's lifecycle scope and DOM
    day.scope.unload();
    day.scope = new Component();
    day.scope.load();
    day.filePath = file?.path ?? day.filePath;
    day.el.empty();

    this.renderDayContent(day, entries);
  }

  /** Render the date header + entry rows for one day into `day.el`. */
  private renderDayContent(day: DaySection, entries: JournalEntry[]) {
    // Date header — first row of the day
    const headerLabel = this.formatDateHeader(day.date, entries.length);
    const headerRow = day.el.createDiv({
      cls: 'jp-timeline-entry jp-timeline-entry--header',
    });
    headerRow.createDiv({ cls: 'jp-timeline-dot jp-timeline-dot--header' });
    const headerCard = headerRow.createDiv({ cls: 'jp-timeline-header-card' });
    const headerText = headerCard.createDiv({ cls: 'jp-timeline-header-text' });
    headerText.createDiv({ cls: 'jp-timeline-header-title', text: headerLabel.title });
    headerText.createDiv({ cls: 'jp-timeline-header-sub', text: headerLabel.subtitle });
    this.buildDayNavControls(headerCard);
    this.updateDayNavState();

    const today = safeTodayMoment();
    if (
      this.currentTab === 'capture' &&
      !this.isInThreadView() &&
      this.onThisDayBarEl &&
      today &&
      day.date.isSame(today, 'day')
    ) {
      day.el.appendChild(this.onThisDayBarEl);
      this.updateOnThisDayBarVisibility();
    }

    if (entries.length === 0) {
      // The input box always writes to today, so the "写点什么吧" nudge only
      // makes sense when today's own section is the one being viewed.
      const isToday = day.date.isSame(createMoment().startOf('day'), 'day');
      day.el.createDiv({
        cls: 'jp-capture-empty',
        text: isToday ? t('capture.emptyDayNudge') : t('capture.emptyDayNoNudge'),
      });
      return;
    }

    // Sort entries within the day
    const latestTs = entries.reduce<string>(
      (acc, e) => (e.timestamp > acc ? e.timestamp : acc),
      '',
    );
    const sorted = [...entries].sort((a, b) => {
      if (a.timestamp === b.timestamp) {
        return b.lineIndex - a.lineIndex;
      }
      return a.timestamp < b.timestamp ? 1 : -1;
    });

    const sourcePath = day.filePath ?? '';
    const dayKey = day.date.format('YYYY-MM-DD');
    const highlight = this.pendingHighlight;
    let highlightTargetRow: HTMLElement | null = null;
    // Only the *latest-lineIndex* match wins when timestamps collide — an
    // append lands at the largest lineIndex, and `sorted` puts that row
    // first among ties (see the tie-break above).
    let highlightMatched = false;
    for (const entry of sorted) {
      const row = day.el.createDiv({ cls: 'jp-timeline-entry' });

      if (
        !highlightMatched &&
        highlight &&
        highlight.dateKey === dayKey &&
        highlight.timestamp === entry.timestamp
      ) {
        row.addClass('jp-timeline-entry--just-added');
        highlightTargetRow = row;
        highlightMatched = true;
        // Restart the flash animation if this row is being re-rendered
        // (e.g. a `create`-event rebuild fires right after ours) — otherwise
        // the second render lands with the class already applied and the
        // animation looks stuck at its final frame.
        // eslint-disable-next-line @typescript-eslint/no-unused-expressions -- read offsetWidth to force a reflow so the CSS animation restarts
        row.offsetWidth;
      }

      const dot = row.createDiv({ cls: 'jp-timeline-dot' });
      // "Latest" highlight only applies on today's section (otherwise every
      // historical day would have its own filled dot, which is noisy).
      if (
        day.date.isSame(createMoment().startOf('day'), 'day') &&
        entry.timestamp === latestTs
      ) {
        dot.addClass('jp-timeline-dot--latest');
      }

      // Header: timestamp pill anchored to the dot via a short connector line.
      const head = row.createDiv({ cls: 'jp-timeline-entry-head' });
      head.createSpan({ cls: 'jp-timestamp', text: entry.timestamp });
      const { bodyText, location, threadMeta } = this.prepareEntryDisplay(entry);
      if (location) this.renderLocationChip(head, day, entry, location);
      this.attachThreadChipSlot(head, day, entry, threadMeta);

      // Body bubble: chat-style rounded card holding the rendered markdown.
      const bubble = row.createDiv({ cls: 'jp-timeline-bubble' });
      void this.renderEntryBody(bodyText, bubble, sourcePath, day.scope)
        .then(() => {
          this.applyImageGrid(bubble);
          this.attachImagePreviews(bubble);
          this.renderFileEmbedCards(bubble);
          this.attachTagClickHandlers(bubble);
        });

      this.registerEntryMenu(day, entry, row, head, bubble);
    }

    if (highlightTargetRow) {
      const target = highlightTargetRow;
      // rAF lets layout settle before scroll — otherwise scrollIntoView can
      // race the markdown render inside the bubble and land off-position.
      // We also defer clearing `pendingHighlight` so a debounced rebuild
      // (e.g. the vault 'create' event's own scheduleFullRebuild) that fires
      // right after our own rebuild can still find + highlight + scroll to
      // the row instead of wiping the state on first paint.
      window.requestAnimationFrame(() => {
        // Top-aligned on purpose: `block: 'center'` pushed the start of a memo
        // taller than the viewport off-screen, leaving only its tail visible.
        // scrollIntoView isn't used here because the day header is sticky at
        // top: 0 and would cover the row's first lines; its height varies by
        // platform and font size, so it's measured at scroll time rather than
        // hardcoded as a scroll-margin.
        const scroller = this.timelineScrollEl;
        if (!scroller || this.zenMode) return;
        const header = target.parentElement?.querySelector<HTMLElement>(
          '.jp-timeline-entry--header',
        );
        const headerH = header ? header.getBoundingClientRect().height : 0;
        const top =
          target.getBoundingClientRect().top -
          scroller.getBoundingClientRect().top +
          scroller.scrollTop -
          headerH -
          8;
        scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
      });
      if (this.highlightClearTimer !== null) {
        window.clearTimeout(this.highlightClearTimer);
      }
      this.highlightClearTimer = window.setTimeout(() => {
        this.pendingHighlight = null;
        this.highlightClearTimer = null;
      }, 1500);
    }
  }

  // ── Location aggregation (location tab) ─────────────────────────────────

  /**
   * Full scan of every daily note, grouping entries by their location tag's
   * city name. Cached in `locationIndex` until any md file changes (see the
   * vault 'modify'/'create'/'delete' listeners in onOpen, which null it out).
   */
  private async loadLocationIndex(): Promise<void> {
    if (this.locationIndex) return;
    if (this.locationLoadPromise !== null) return this.locationLoadPromise;
    this.locationLoading = true;
    this.renderTopLevelMessage(t('location.scanning'));

    this.locationLoadPromise = (async () => {
      try {
        if (!appHasDailyNotesPluginLoaded()) {
          this.renderTopLevelMessage(t('notice.dailyNotesRequired'));
          return;
        }

        const all = getAllDailyNotes();
        const index = new Map<string, { count: number; lastTs: number; entries: Array<LocatedEntry> }>();

        for (const file of Object.values(all)) {
          if (!(file instanceof TFile)) continue;
          const date = getDateFromFile(file, 'day');
          if (!date) continue;
          const day = date.clone().startOf('day');

          let content: string;
          try {
            content = await this.app.vault.cachedRead(file);
          } catch {
            continue;
          }
          const section = findSection(content, this.plugin.settings.targetHeading, this.plugin.settings.headingLevel);
          if (!section) continue;
          const text = content.slice(section.from, section.to);
          const entries = parseJournalEntries(text, this.plugin.settings.timestampPattern);

          for (const entry of entries) {
            const { location } = extractLocationTag(entry.text);
            if (!location) continue;

            const [hh, mm] = entry.timestamp.split(':').map(Number);
            const ts = day
              .clone()
              .add(hh || 0, 'hours')
              .add(mm || 0, 'minutes')
              .valueOf();

            let data = index.get(location.name);
            if (!data) {
              data = { count: 0, lastTs: 0, entries: [] };
              index.set(location.name, data);
            }
            data.count++;
            if (ts > data.lastTs) data.lastTs = ts;
            data.entries.push({ file, date: day, entry, location, ts });
          }
        }

        this.locationIndex = index;
      } catch (err) {
        console.error('[Spark Memo] location index build failed', err);
        this.renderTopLevelMessage(t('location.scanFailed'));
      } finally {
        this.locationLoading = false;
        this.locationLoadPromise = null;
      }
    })();

    return this.locationLoadPromise;
  }

  /** Render the top-level "all locations" list, sorted by most-recently-visited first. */
  private renderLocationList() {
    this.disposeDays();
    this.timelineEl.empty();

    if (!this.locationIndex || this.locationIndex.size === 0) {
      this.locationTitleEl.setText('');
      this.renderTopLevelMessage(this.pickRandomLocationEmptyPlaceholder());
      return;
    }

    this.locationTitleEl.setText(t('location.allCount', { count: String(this.locationIndex.size) }));

    const cities = [...this.locationIndex.entries()].sort((a, b) => b[1].lastTs - a[1].lastTs);
    const listEl = this.timelineEl.createDiv({ cls: 'jp-location-list' });
    for (const [city, data] of cities) {
      const item = listEl.createDiv({ cls: 'jp-location-item' });
      const iconEl = item.createSpan({ cls: 'jp-location-item-icon' });
      setIcon(iconEl, 'map-pin');
      item.createDiv({ cls: 'jp-location-item-name', text: city });
      item.createDiv({ cls: 'jp-location-item-count', text: `${data.count}` });
      item.addEventListener('click', () => this.selectLocationCity(city));
    }

    this.exhausted = true;
  }

  /** Drill into a single city from the list view. */
  private selectLocationCity(city: string) {
    const data = this.locationIndex?.get(city);
    if (!data) return;
    this.locationListScrollTop = this.timelineScrollEl.scrollTop;
    this.selectedLocationCity = city;
    this.locationDrillSource = 'list';
    this.renderEntryList(data.entries, city, t('location.cityNotFound', { city }));
    this.timelineScrollEl.scrollTop = 0;
  }

  /** Jump from a memo's location chip straight into the matching place-name list. */
  private async openLocationAggregation(city: string): Promise<void> {
    if (this.recordingBusy) {
      notice(t('notice.stopRecordingFirst'));
      return;
    }
    if (this.zenMode) return;

    if (this.currentTab === 'location' && !this.isInThreadView()) {
      if (this.locationDrilled && this.selectedLocationCity === city) {
        if (this.timelineScrollEl) this.timelineScrollEl.scrollTop = 0;
        return;
      }
      this.teardownMap();
      this.locationDrilled = true;
      this.selectedLocationCity = city;
      this.locationBackBtn.classList.remove('is-hidden');
      this.locationViewToggleEl.hide();
      this.locationTitleEl.setText(city);
      await this.loadLocationIndex();
      if (this.currentTab !== 'location' || this.selectedLocationCity !== city || this.isInThreadView()) return;
      const data = this.locationIndex?.get(city);
      this.renderEntryList(data?.entries ?? [], city, t('location.cityNotFound', { city }));
      if (this.timelineScrollEl) this.timelineScrollEl.scrollTop = 0;
      return;
    }

    const originTab: 'capture' | 'search' | 'tag' =
      this.currentTab === 'search' || this.currentTab === 'tag' ? this.currentTab : 'capture';
    const returnState = {
      tab: originTab,
      scrollTop: this.timelineScrollEl?.scrollTop ?? 0,
      selectedTag: originTab === 'tag' ? this.selectedTag : null,
      threadKey: this.activeThreadKey,
      threadReturnState: this.threadReturnState,
    };

    this.switchTab('location');
    // Set drilled state synchronously so switchTab's async loadLocationIndex().then()
    // sees locationDrilled === true and skips painting the top-level map underneath.
    this.locationReturnState = returnState;
    this.locationDrillSource = 'list';
    this.locationDrilled = true;
    this.selectedLocationCity = city;
    this.locationBackBtn.classList.remove('is-hidden');
    this.locationViewToggleEl.hide();
    this.locationTitleEl.setText(city);

    await this.loadLocationIndex();
    if (this.currentTab !== 'location' || this.selectedLocationCity !== city || this.isInThreadView()) return;
    const data = this.locationIndex?.get(city);
    this.renderEntryList(data?.entries ?? [], city, t('location.cityNotFound', { city }));
    if (this.timelineScrollEl) this.timelineScrollEl.scrollTop = 0;
  }

  /** Drill into one map cluster. Titled by count only — the map shows no place names. */
  private selectMapCluster(entries: LocatedEntry[]) {
    if (entries.length === 0) return;
    this.selectedLocationCity = '';
    this.locationDrillSource = 'map';
    this.teardownMap();
    this.renderEntryList(entries, t('location.memoCount', { count: String(entries.length) }), '');
  }

  /**
   * Shared drill-down renderer for both entry points (a city in the list, a
   * cluster on the map): day-grouped timeline entries, newest first.
   */
  private renderEntryList(entries: LocatedEntry[], title: string, emptyMsg: string) {
    this.locationDrilled = true;
    this.locationBackBtn.classList.remove('is-hidden');
    this.locationViewToggleEl.hide();
    this.locationTitleEl.setText(title);

    this.disposeDays();
    this.timelineEl.empty();

    const byDate = new Map<string, { date: Moment; file: TFile; entries: JournalEntry[] }>();
    for (const e of entries) {
      const key = e.date.format('YYYY-MM-DD');
      let bucket = byDate.get(key);
      if (!bucket) {
        bucket = { date: e.date, file: e.file, entries: [] };
        byDate.set(key, bucket);
      }
      bucket.entries.push(e.entry);
    }
    const sortedDays = [...byDate.values()].sort((a, b) => (a.date.isBefore(b.date) ? 1 : -1));

    if (sortedDays.length === 0) {
      this.renderTopLevelMessage(emptyMsg);
      return;
    }

    for (const d of sortedDays) {
      const day: DaySection = {
        date: d.date,
        el: createDiv({ cls: 'jp-timeline-day' }),
        scope: new Component(),
        filePath: d.file.path,
      };
      day.scope.load();
      this.renderLocationDayContent(day, d.entries);
      this.timelineEl.appendChild(day.el);
      this.days.push(day);
    }

    this.exhausted = true;
    this.markEndOfTimeline();
  }

  /** Return from a drill-down to whichever view it was opened from. */
  private backFromLocationDrill() {
    this.locationDrilled = false;
    this.selectedLocationCity = null;
    this.locationBackBtn.classList.add('is-hidden');
    this.locationViewToggleEl.show();

    if (this.locationReturnState) {
      const state = this.locationReturnState;
      this.locationReturnState = null;
      this.locationBarEl?.hide();
      this.currentTab = state.tab;
      this.captureTabBtn?.toggleClass('is-active', state.tab === 'capture');
      this.searchTabBtn?.toggleClass('is-active', state.tab === 'search');
      this.statsTabBtn?.toggleClass('is-active', false);
      this.locationTabBtn?.toggleClass('is-active', false);
      this.tagAggTabBtn?.toggleClass('is-active', state.tab === 'tag');

      if (state.threadKey) {
        this.openThreadView(state.threadKey);
        this.threadReturnState = state.threadReturnState;
        const restoreScroll = () => {
          if (this.timelineScrollEl && this.activeThreadKey === state.threadKey) {
            this.timelineScrollEl.scrollTop = state.scrollTop;
          }
        };
        if (this.threadIndex) {
          restoreScroll();
        } else {
          void this.loadThreadIndex().then(restoreScroll);
        }
        return;
      }

      if (state.tab === 'search') {
        this.capturePaneEl?.show();
        this.statsPaneEl?.hide();
        this.inputCardEl?.hide();
        this.searchBarEl?.show();
        this.tagAggBarEl?.hide();
        this.searchActive = true;
        if (this.searchInputEl) this.searchInputEl.value = this.searchQuery;
        this.updateSearchActionBtn?.();
        const done =
          this.searchQuery.length > 0
            ? this.runSearch(this.searchQuery)
            : this.showSearchRewind({ rerollRandom: false });
        void done.then(() => {
          if (this.timelineScrollEl && this.currentTab === 'search') {
            this.timelineScrollEl.scrollTop = state.scrollTop;
          }
        });
        return;
      }

      if (state.tab === 'tag') {
        this.capturePaneEl?.show();
        this.statsPaneEl?.hide();
        this.inputCardEl?.hide();
        this.searchBarEl?.hide();
        this.tagAggBarEl?.show();
        if (state.selectedTag) {
          const tag = state.selectedTag;
          void this.loadTagIndex().then(() => {
            if (this.currentTab !== 'tag' || this.isInThreadView()) return;
            this.selectTag(tag);
            if (this.timelineScrollEl) this.timelineScrollEl.scrollTop = state.scrollTop;
          });
        } else {
          void this.ensureTagIndexAndRenderList().then(() => {
            if (this.timelineScrollEl && this.currentTab === 'tag') {
              this.timelineScrollEl.scrollTop = state.scrollTop;
            }
          });
        }
        return;
      }

      this.capturePaneEl?.show();
      this.statsPaneEl?.hide();
      this.inputCardEl?.show();
      this.searchBarEl?.hide();
      this.tagAggBarEl?.hide();
      void this.fullRebuild().then(() => {
        if (this.timelineScrollEl && this.currentTab === 'capture') {
          this.timelineScrollEl.scrollTop = state.scrollTop;
        }
      });
      return;
    }

    if (this.locationDrillSource === 'map') {
      this.renderLocationMap();
    } else {
      this.locationTitleEl.setText(t('location.all'));
      this.renderLocationList();
      this.timelineScrollEl.scrollTop = this.locationListScrollTop;
    }
  }

  /** Switch between the two top-level location views. */
  private setLocationViewMode(mode: 'list' | 'map') {
    if (this.locationViewMode === mode && this.selectedLocationCity === null) return;
    this.locationViewMode = mode;
    this.locationDrilled = false;
    this.selectedLocationCity = null;
    this.locationReturnState = null;
    this.locationBackBtn.classList.add('is-hidden');
    this.locationViewToggleEl.show();
    this.locationListBtn.toggleClass('is-active', mode === 'list');
    this.locationMapBtn.toggleClass('is-active', mode === 'map');
    if (mode === 'map') this.renderLocationMap();
    else {
      this.teardownMap();
      this.locationTitleEl.setText(t('location.all'));
      this.renderLocationList();
    }
  }

  /** Stop watching the map container for resizes and drop any pending re-render. */
  private teardownMap() {
    this.mapCleanup?.();
    this.mapCleanup = null;
    this.mapResizeObserver?.disconnect();
    this.mapResizeObserver = null;
    if (this.mapResizeTimer !== null) {
      window.clearTimeout(this.mapResizeTimer);
      this.mapResizeTimer = null;
    }
    this.timelineScrollEl?.removeClass('jp-timeline-scroll--map');
    this.sentinelEl.show();
  }

  /**
   * Render every geo-tagged memo onto the bundled offline basemap.
   *
   * The map fills the pane's remaining height and derives its scale from that
   * height alone, so it always shows the full latitude band at the largest size
   * the window allows. Horizontally it scrolls and wraps: three copies of the
   * world sit side by side and `scrollLeft` is silently rewound by one world
   * width whenever it drifts out of the middle copy.
   */
  private renderLocationMap() {
    this.teardownMap();
    this.disposeDays();
    this.timelineEl.empty();
    this.exhausted = true;

    const all: LocatedEntry[] = [];
    if (this.locationIndex) for (const d of this.locationIndex.values()) all.push(...d.entries);

    this.locationTitleEl.setText(t('location.memoCount', { count: String(all.length) }));
    if (all.length === 0) {
      this.renderTopLevelMessage(t('location.mapEmpty'));
      return;
    }

    const stage = this.timelineEl.createDiv({ cls: 'jp-map-stage' });
    const wrap = stage.createDiv({ cls: 'jp-map-wrap' });
    const controls = stage.createDiv({ cls: 'jp-map-controls' });
    const zoomInBtn = controls.createEl('button', {
      cls: 'jp-map-ctrl-btn',
      attr: { type: 'button', 'aria-label': t('location.zoomIn') },
    });
    setIcon(zoomInBtn, 'plus');
    const zoomOutBtn = controls.createEl('button', {
      cls: 'jp-map-ctrl-btn',
      attr: { type: 'button', 'aria-label': t('location.zoomOut') },
    });
    setIcon(zoomOutBtn, 'minus');
    const resetBtn = controls.createEl('button', {
      cls: 'jp-map-ctrl-btn jp-map-ctrl-reset',
      attr: { type: 'button', 'aria-label': t('location.resetZoom') },
    });
    setIcon(resetBtn, 'rotate-ccw');

    // The infinite-scroll sentinel sits below .jp-timeline with 12px vertical
    // margins on each side. In the map view we don't paginate, so that 25px of
    // dead height is pure overflow — it makes the timeline scroll allow a small
    // vertical drift even though the map itself fits exactly. Hide it here and
    // restore in teardownMap().
    this.sentinelEl.hide();
    this.timelineScrollEl?.addClass('jp-timeline-scroll--map');
    let baseHeight = this.measureMapHeight(stage);
    let worldPx = 0;
    let mapH = baseHeight;
    const ignoredPlaceholders = new Set<string>([t('location.placeholder'), '位置', 'Location', '場所']);
    const sites = buildSites(all, (e) => e.location);

    // Keep the SVG and basemap geometry mounted for the entire lifetime of the
    // map view so touch streams never lose their target element mid-gesture, and
    // panning/pinching doesn't re-parse the world coastline paths.
    const mapId = ++this.mapRenderSeq;
    const landId = `jp-map-land-${mapId}`;
    const lakesId = `jp-map-lakes-${mapId}`;
    const svg = wrap.createSvg('svg', { cls: 'jp-map-svg' });
    svg.setAttribute('viewBox', `${-WORLD_W} ${VIEW_TOP} ${WORLD_W * 3} ${VIEW_H}`);

    const defs = svg.createSvg('defs');
    defs.createSvg('path', { attr: { id: landId, d: LAND_PATH } });
    defs.createSvg('path', { attr: { id: lakesId, d: LAKES_PATH } });

    const basemapGroup = svg.createSvg('g', { cls: 'jp-map-basemap' });
    for (const dx of [-WORLD_W, 0, WORLD_W]) {
      const use = basemapGroup.createSvg('use', { cls: 'jp-map-land' });
      use.setAttribute('href', `#${landId}`);
      use.setAttribute('x', String(dx));
    }

    const lakesGroup = svg.createSvg('g', { cls: 'jp-map-lakes-layer' });
    lakesGroup.classList.add('is-hidden');
    for (const dx of [-WORLD_W, 0, WORLD_W]) {
      const lakesUse = lakesGroup.createSvg('use', { cls: 'jp-map-lakes' });
      lakesUse.setAttribute('href', `#${lakesId}`);
      lakesUse.setAttribute('x', String(dx));
    }

    const markersGroup = svg.createSvg('g', { cls: 'jp-map-markers' });

    const syncControlState = (zoom: number = this.mapZoom) => {
      zoomInBtn.disabled = zoom >= MAP_MAX_ZOOM - 0.01;
      zoomOutBtn.disabled = zoom <= MAP_MIN_ZOOM + 0.01;
      resetBtn.toggleClass('is-hidden', zoom <= MAP_MIN_ZOOM + 0.01);
      wrap.toggleClass('is-zoomed', zoom > MAP_MIN_ZOOM + 0.01);
    };

    const applyRewind = () => {
      if (worldPx <= 0) return;
      if (wrap.scrollLeft < worldPx * 0.5) wrap.scrollLeft += worldPx;
      else if (wrap.scrollLeft > worldPx * 1.5) wrap.scrollLeft -= worldPx;
      this.mapScrollLeft = wrap.scrollLeft;
      this.mapScrollTop = wrap.scrollTop;
    };

    const draw = (anchor?: { ax: number; ay: number; normX: number; normY: number }) => {
      baseHeight = this.measureMapHeight(stage);
      wrap.style.height = `${baseHeight}px`;
      const paneW = wrap.clientWidth || 320;
      const zoom = Math.min(MAP_MAX_ZOOM, Math.max(MAP_MIN_ZOOM, this.mapZoom));
      this.mapZoom = zoom;
      mapH = Math.round(baseHeight * zoom);
      worldPx = mapH * WORLD_ASPECT;
      const unitPerPx = WORLD_W / worldPx;
      const showDetail = zoom >= MAP_DETAIL_ZOOM;

      const clusters = clusterSites(sites, CLUSTER_RADIUS_PX * unitPerPx);
      const labelMap = showDetail
        ? pickClusterLabels(clusters, unitPerPx, c => pickClusterLabelName(c.items, e => e.location.name, ignoredPlaceholders))
        : null;

      svg.setAttribute('width', String(Math.round(worldPx * 3)));
      svg.setAttribute('height', String(mapH));
      svg.setCssStyles({ transform: '' });
      lakesGroup.classList.toggle('is-hidden', !showDetail);

      markersGroup.replaceChildren();

      // Markers are real elements in all three copies so each stays clickable.
      // Drawn smallest-first so a dense cluster's number is never covered by a
      // neighbouring dot where the two overlap.
      const fontPx = 11 * unitPerPx;
      const placeFontPx = 10 * unitPerPx;
      const ordered = [...clusters].sort((a, b) => a.count - b.count);
      for (const dx of [-WORLD_W, 0, WORLD_W]) {
        for (const c of ordered) {
          const g = markersGroup.createSvg('g', { cls: 'jp-map-marker' });
          g.setAttribute('transform', `translate(${(c.x + dx).toFixed(1)} ${c.y.toFixed(1)})`);

          const rest = dotRadius(c.count) * unitPerPx;
          const grown = hoverRadius(c.count) * unitPerPx;
          const circle = g.createSvg('circle', { cls: 'jp-map-dot' });
          circle.setAttribute('r', rest.toFixed(1));

          // The count is only revealed on hover, so resting dots convey scale by
          // size alone and can sit much closer together.
          const label = g.createSvg('text', { cls: 'jp-map-count' });
          label.textContent = String(c.count);
          label.setAttribute('font-size', fontPx.toFixed(1));
          label.setAttribute('text-anchor', 'middle');
          label.setAttribute('dy', (fontPx * 0.35).toFixed(1));

          const placeName = labelMap?.get(c);
          if (placeName) {
            const placeEl = g.createSvg('text', { cls: 'jp-map-place-label' });
            placeEl.textContent = placeName;
            placeEl.setAttribute('font-size', placeFontPx.toFixed(1));
            placeEl.setAttribute('text-anchor', 'middle');
            placeEl.setAttribute('y', (rest + placeFontPx * 1.15).toFixed(1));
          }

          g.addEventListener('mouseenter', () => {
            circle.setAttribute('r', grown.toFixed(1));
            g.addClass('is-hovered');
            // Move to the end of the paint order so the grown dot is never buried.
            // Guarded: re-appending an element already last would bounce the
            // pointer events it is reacting to.
            if (g.nextSibling) g.parentElement?.appendChild(g);
          });
          g.addEventListener('mouseleave', () => {
            circle.setAttribute('r', rest.toFixed(1));
            g.removeClass('is-hovered');
          });
          g.addEventListener('click', () => this.selectMapCluster(c.items));
        }
      }

      if (anchor) {
        wrap.scrollLeft = worldPx + anchor.normX * worldPx - anchor.ax;
        wrap.scrollTop = Math.max(0, Math.min(mapH - baseHeight, anchor.normY * mapH - anchor.ay));
      } else if (this.mapScrollLeft !== null) {
        wrap.scrollLeft = this.mapScrollLeft;
        wrap.scrollTop = Math.max(0, Math.min(mapH - baseHeight, this.mapScrollTop));
      } else {
        const lon = pickCenterLon(clusters);
        wrap.scrollLeft = worldPx + ((lon + 180) / 360) * worldPx - paneW / 2;
        wrap.scrollTop = 0;
      }
      this.mapScrollLeft = wrap.scrollLeft;
      this.mapScrollTop = wrap.scrollTop;
      syncControlState(zoom);
    };

    const setZoomAt = (nextZoom: number, clientX?: number, clientY?: number) => {
      const clamped = Math.min(MAP_MAX_ZOOM, Math.max(MAP_MIN_ZOOM, nextZoom));
      if (Math.abs(clamped - this.mapZoom) < 0.01) return;
      const rect = wrap.getBoundingClientRect();
      const ax = clientX !== undefined ? clientX - rect.left : rect.width / 2;
      const ay = clientY !== undefined ? clientY - rect.top : rect.height / 2;
      const rawNormX = worldPx > 0 ? (wrap.scrollLeft + ax) / worldPx : 0.5;
      const normX = ((rawNormX % 1) + 1) % 1;
      const normY = mapH > 0 ? Math.max(0, Math.min(1, (wrap.scrollTop + ay) / mapH)) : 0.5;
      this.mapZoom = clamped;
      draw({ ax, ay, normX, normY });
    };

    draw();

    const MAP_EDGE_SWIPE_GUARD_PX = 28;
    let wheelRaf: number | null = null;
    let pinchRaf: number | null = null;
    let momentumRaf: number | null = null;
    let pinchSession: MapPinchSession | null = null;
    let touchActive = false;
    let touchMoved = false;
    let edgeSwipePassThrough = false;
    let suppressTouchClickUntil = 0;
    let activeTouchIds: [number, number] | null = null;
    let panTouchId: number | null = null;
    let panStartX = 0;
    let panStartY = 0;
    let panLastX = 0;
    let panLastY = 0;
    let panLastTime = 0;
    let panVx = 0;
    let panVy = 0;
    let pinchFallbackTouchId: number | null = null;
    let pinchFallbackLastX = 0;
    let pinchFallbackLastY = 0;

    const stopMomentum = () => {
      if (momentumRaf !== null) {
        window.cancelAnimationFrame(momentumRaf);
        momentumRaf = null;
      }
    };

    const startMomentum = () => {
      stopMomentum();
      const now = performance.now();
      if (now - panLastTime > 80) return;
      let vx = panVx;
      let vy = panVy;
      if (Math.hypot(vx, vy) <= 0.15) return;
      let prevTime = now;
      const step = (ts: number) => {
        const dt = Math.min(32, Math.max(1, ts - prevTime));
        prevTime = ts;
        const maxTop = Math.max(0, mapH - baseHeight);
        wrap.scrollLeft -= vx * dt;
        wrap.scrollTop = Math.max(0, Math.min(maxTop, wrap.scrollTop - vy * dt));
        applyRewind();
        const decay = Math.pow(0.95, dt / 16.67);
        vx *= decay;
        vy *= decay;
        if (Math.hypot(vx, vy) > 0.03) {
          momentumRaf = window.requestAnimationFrame(step);
        } else {
          momentumRaf = null;
        }
      };
      momentumRaf = window.requestAnimationFrame(step);
    };

    const applyPinchPreview = () => {
      if (!pinchSession) return;
      const { zoom, scale, tx, ty } = pinchSession.current;
      svg.setCssStyles({ transform: `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${scale.toFixed(4)})` });
      lakesGroup.classList.toggle('is-hidden', zoom < MAP_DETAIL_ZOOM);
      syncControlState(zoom);
    };

    const schedulePinchPreview = () => {
      if (pinchRaf !== null) return;
      pinchRaf = window.requestAnimationFrame(() => {
        pinchRaf = null;
        applyPinchPreview();
      });
    };

    const commitPinch = () => {
      if (pinchRaf !== null) {
        window.cancelAnimationFrame(pinchRaf);
        pinchRaf = null;
      }
      if (!pinchSession) return;
      const committed = commitPinchSession(pinchSession);
      pinchSession = null;
      activeTouchIds = null;
      pinchFallbackTouchId = null;
      svg.setCssStyles({ transform: '' });
      this.mapZoom = committed.zoom;
      draw({
        ax: committed.ax,
        ay: committed.ay,
        normX: committed.normX,
        normY: committed.normY,
      });
    };

    const getTouchPair = (touches: TouchList): [Touch, Touch] | null => {
      if (touches.length < 2) return null;
      if (activeTouchIds) {
        let first: Touch | null = null;
        let second: Touch | null = null;
        for (let i = 0; i < touches.length; i++) {
          const touch = touches[i];
          if (touch.identifier === activeTouchIds[0]) first = touch;
          else if (touch.identifier === activeTouchIds[1]) second = touch;
        }
        if (first && second) return [first, second];
      }
      return [touches[0], touches[1]];
    };

    const getPairMetrics = (pair: [Touch, Touch]) => {
      const rect = wrap.getBoundingClientRect();
      const midX = (pair[0].clientX + pair[1].clientX) / 2 - rect.left;
      const midY = (pair[0].clientY + pair[1].clientY) / 2 - rect.top;
      const dist = Math.hypot(pair[1].clientX - pair[0].clientX, pair[1].clientY - pair[0].clientY);
      return { midX, midY, dist };
    };

    const findTouchById = (touches: TouchList, id: number | null): Touch | null => {
      if (id === null) return null;
      for (let i = 0; i < touches.length; i++) {
        if (touches[i].identifier === id) return touches[i];
      }
      return null;
    };

    zoomInBtn.addEventListener('click', () => {
      stopMomentum();
      if (pinchSession) commitPinch();
      setZoomAt(this.mapZoom * 1.5);
    });
    zoomOutBtn.addEventListener('click', () => {
      stopMomentum();
      if (pinchSession) commitPinch();
      setZoomAt(this.mapZoom / 1.5);
    });
    resetBtn.addEventListener('click', () => {
      stopMomentum();
      if (pinchRaf !== null) {
        window.cancelAnimationFrame(pinchRaf);
        pinchRaf = null;
      }
      pinchSession = null;
      activeTouchIds = null;
      pinchFallbackTouchId = null;
      svg.setCssStyles({ transform: '' });
      this.mapZoom = MAP_MIN_ZOOM;
      this.mapScrollLeft = null;
      this.mapScrollTop = 0;
      draw();
    });

    // Bound once, not per redraw, so resizes don't stack duplicate listeners.
    wrap.addEventListener(
      'scroll',
      () => {
        if (pinchSession) return;
        applyRewind();
      },
      { passive: true },
    );

    // Desktop mouse drag-to-pan (2D when zoomed) + wheel/trackpad pinch zoom,
    // plus mobile single-finger pan (with momentum) & two-finger pinch zoom.
    let mapDragging = false;
    let mapDragged = false;
    let mapDragStartX = 0;
    let mapDragStartY = 0;
    let mapDragStartScrollLeft = 0;
    let mapDragStartScrollTop = 0;
    wrap.addEventListener('mousedown', (ev: MouseEvent) => {
      if (ev.button !== 0) return;
      stopMomentum();
      mapDragging = true;
      mapDragged = false;
      mapDragStartX = ev.clientX;
      mapDragStartY = ev.clientY;
      mapDragStartScrollLeft = wrap.scrollLeft;
      mapDragStartScrollTop = wrap.scrollTop;
      wrap.addClass('is-dragging');
    });
    const onMapMouseMove = (ev: MouseEvent) => {
      if (!mapDragging) return;
      const dx = ev.clientX - mapDragStartX;
      const dy = ev.clientY - mapDragStartY;
      if (Math.abs(dx) + Math.abs(dy) > 4) mapDragged = true;
      wrap.scrollLeft = mapDragStartScrollLeft - dx;
      wrap.scrollTop = mapDragStartScrollTop - dy;
    };
    const onMapMouseUp = () => {
      if (!mapDragging) return;
      mapDragging = false;
      wrap.removeClass('is-dragging');
    };
    wrap.addEventListener('mousemove', onMapMouseMove);
    wrap.addEventListener('mouseup', onMapMouseUp);
    wrap.addEventListener('mouseleave', onMapMouseUp);
    wrap.addEventListener('click', (ev: MouseEvent) => {
      if (mapDragged || Date.now() < suppressTouchClickUntil) {
        ev.preventDefault();
        ev.stopPropagation();
        mapDragged = false;
      }
    }, true);

    let pendingWheelFactor = 1;
    let pendingWheelX = 0;
    let pendingWheelY = 0;
    wrap.addEventListener('wheel', (ev: WheelEvent) => {
      stopMomentum();
      // Pinch on trackpad (ctrlKey) or vertical mouse wheel zooms around cursor.
      // Horizontal trackpad/wheel gestures continue panning naturally.
      if (ev.ctrlKey || Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) {
        ev.preventDefault();
        const factor = Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0025));
        pendingWheelFactor *= factor;
        pendingWheelX = ev.clientX;
        pendingWheelY = ev.clientY;
        if (wheelRaf === null) {
          wheelRaf = window.requestAnimationFrame(() => {
            wheelRaf = null;
            const f = pendingWheelFactor;
            pendingWheelFactor = 1;
            setZoomAt(this.mapZoom * f, pendingWheelX, pendingWheelY);
          });
        }
      }
    }, { passive: false });

    wrap.addEventListener('touchstart', (ev: TouchEvent) => {
      if (ev.touches.length === 1 && !pinchSession) {
        const touch = ev.touches[0];
        if (Platform.isMobile && touch.clientX <= MAP_EDGE_SWIPE_GUARD_PX) {
          // Let left-edge swipes bubble to Obsidian / Better Workspace so the sidebar drawer can open.
          edgeSwipePassThrough = true;
          touchActive = false;
          touchMoved = false;
          panTouchId = null;
          suppressTouchClickUntil = 0;
          stopMomentum();
          return;
        }
      }

      edgeSwipePassThrough = false;
      ev.stopPropagation();
      stopMomentum();
      touchActive = true;
      if (ev.touches.length >= 2) {
        ev.preventDefault();
        touchMoved = true;
        panTouchId = null;
        pinchFallbackTouchId = null;
        const pair = [ev.touches[0], ev.touches[1]] as [Touch, Touch];
        activeTouchIds = [pair[0].identifier, pair[1].identifier];
        if (pinchSession) {
          const { midX, midY, dist } = getPairMetrics(pair);
          pinchSession = rebasePinchSession(pinchSession, midX, midY, dist);
        } else {
          applyRewind();
          const { midX, midY, dist } = getPairMetrics(pair);
          pinchSession = beginPinchSession({
            layoutZoom: this.mapZoom,
            worldPx,
            mapH,
            baseHeight,
            paneW: wrap.clientWidth || 320,
            startScrollLeft: wrap.scrollLeft,
            startScrollTop: wrap.scrollTop,
            midX,
            midY,
            dist,
          });
        }
        return;
      }

      if (ev.touches.length === 1) {
        suppressTouchClickUntil = 0;
        const touch = ev.touches[0];
        if (pinchSession) {
          pinchFallbackTouchId = touch.identifier;
          pinchFallbackLastX = touch.clientX;
          pinchFallbackLastY = touch.clientY;
          touchMoved = true;
          return;
        }
        touchMoved = false;
        panTouchId = touch.identifier;
        panStartX = touch.clientX;
        panStartY = touch.clientY;
        panLastX = touch.clientX;
        panLastY = touch.clientY;
        panLastTime = performance.now();
        panVx = 0;
        panVy = 0;
      }
    }, { passive: false });

    wrap.addEventListener('touchmove', (ev: TouchEvent) => {
      if (edgeSwipePassThrough && ev.touches.length === 1) return;
      edgeSwipePassThrough = false;
      ev.stopPropagation();
      if (pinchSession && ev.touches.length >= 2) {
        ev.preventDefault();
        const pair = getTouchPair(ev.touches);
        if (!pair) return;
        const trackingChanged =
          !activeTouchIds ||
          pair[0].identifier !== activeTouchIds[0] ||
          pair[1].identifier !== activeTouchIds[1];
        const { midX, midY, dist } = getPairMetrics(pair);
        if (trackingChanged) {
          activeTouchIds = [pair[0].identifier, pair[1].identifier];
          pinchSession = rebasePinchSession(pinchSession, midX, midY, dist);
          return;
        }
        pinchSession = updatePinchZoom(pinchSession, midX, midY, dist);
        schedulePinchPreview();
        return;
      }

      if (pinchSession && ev.touches.length === 1) {
        ev.preventDefault();
        const touch = ev.touches[0];
        if (pinchFallbackTouchId !== touch.identifier) {
          pinchFallbackTouchId = touch.identifier;
          pinchFallbackLastX = touch.clientX;
          pinchFallbackLastY = touch.clientY;
          return;
        }
        const dx = touch.clientX - pinchFallbackLastX;
        const dy = touch.clientY - pinchFallbackLastY;
        pinchFallbackLastX = touch.clientX;
        pinchFallbackLastY = touch.clientY;
        pinchSession = panPinchSession(pinchSession, dx, dy);
        schedulePinchPreview();
        return;
      }

      if (ev.touches.length === 1) {
        const touch = findTouchById(ev.touches, panTouchId) ?? ev.touches[0];
        if (panTouchId !== touch.identifier) {
          panTouchId = touch.identifier;
          panStartX = touch.clientX;
          panStartY = touch.clientY;
          panLastX = touch.clientX;
          panLastY = touch.clientY;
          panLastTime = performance.now();
          panVx = 0;
          panVy = 0;
          return;
        }
        const totalDx = touch.clientX - panStartX;
        const totalDy = touch.clientY - panStartY;
        if (!touchMoved && Math.hypot(totalDx, totalDy) > 6) {
          touchMoved = true;
        }
        if (touchMoved) {
          ev.preventDefault();
          const now = performance.now();
          const dt = now - panLastTime;
          const stepDx = touch.clientX - panLastX;
          const stepDy = touch.clientY - panLastY;
          if (dt > 0) {
            const instVx = stepDx / dt;
            const instVy = stepDy / dt;
            panVx = panVx * 0.4 + instVx * 0.6;
            panVy = panVy * 0.4 + instVy * 0.6;
          }
          panLastX = touch.clientX;
          panLastY = touch.clientY;
          panLastTime = now;
          const maxTop = Math.max(0, mapH - baseHeight);
          wrap.scrollLeft -= stepDx;
          wrap.scrollTop = Math.max(0, Math.min(maxTop, wrap.scrollTop - stepDy));
          applyRewind();
        }
      }
    }, { passive: false });

    wrap.addEventListener('touchend', (ev: TouchEvent) => {
      if (edgeSwipePassThrough) {
        if (ev.touches.length === 0) edgeSwipePassThrough = false;
        return;
      }
      ev.stopPropagation();
      if (pinchSession) {
        if (ev.touches.length >= 2) {
          const pair = getTouchPair(ev.touches);
          if (pair) {
            const trackingChanged =
              !activeTouchIds ||
              pair[0].identifier !== activeTouchIds[0] ||
              pair[1].identifier !== activeTouchIds[1];
            if (trackingChanged) {
              activeTouchIds = [pair[0].identifier, pair[1].identifier];
              const { midX, midY, dist } = getPairMetrics(pair);
              pinchSession = rebasePinchSession(pinchSession, midX, midY, dist);
            }
          }
          return;
        }
        if (ev.touches.length === 1) {
          activeTouchIds = null;
          const touch = ev.touches[0];
          pinchFallbackTouchId = touch.identifier;
          pinchFallbackLastX = touch.clientX;
          pinchFallbackLastY = touch.clientY;
          return;
        }
        touchActive = false;
        commitPinch();
        suppressTouchClickUntil = Date.now() + 400;
        touchMoved = false;
        panTouchId = null;
        return;
      }

      if (ev.touches.length === 0) {
        touchActive = false;
        panTouchId = null;
        if (touchMoved) {
          suppressTouchClickUntil = Date.now() + 400;
          touchMoved = false;
          startMomentum();
        }
      }
    }, { passive: true });

    wrap.addEventListener('touchcancel', (ev: TouchEvent) => {
      if (edgeSwipePassThrough) {
        edgeSwipePassThrough = false;
        return;
      }
      ev.stopPropagation();
      stopMomentum();
      const wasPinching = pinchSession !== null;
      const wasMoved = touchMoved;
      touchActive = false;
      touchMoved = false;
      panTouchId = null;
      if (wasPinching) {
        commitPinch();
        suppressTouchClickUntil = Date.now() + 400;
      } else if (wasMoved) {
        suppressTouchClickUntil = Date.now() + 400;
      }
    }, { passive: true });

    // Prevent iOS WebView's proprietary multi-touch zoom gestures from stealing pinch.
    const blockGesture = (ev: Event) => {
      ev.preventDefault();
      ev.stopPropagation();
    };
    wrap.addEventListener('gesturestart', blockGesture, { passive: false });
    wrap.addEventListener('gesturechange', blockGesture, { passive: false });

    this.mapCleanup = () => {
      stopMomentum();
      if (wheelRaf !== null) {
        window.cancelAnimationFrame(wheelRaf);
        wheelRaf = null;
      }
      if (pinchRaf !== null) {
        window.cancelAnimationFrame(pinchRaf);
        pinchRaf = null;
      }
      edgeSwipePassThrough = false;
      pinchSession = null;
      activeTouchIds = null;
      pinchFallbackTouchId = null;
      svg.setCssStyles({ transform: '' });
    };

    // Scale follows the pane height, so clustering has to be recomputed on resize.
    let lastH = Math.round(baseHeight);
    this.mapResizeObserver = new ResizeObserver(() => {
      if (this.mapResizeTimer !== null) window.clearTimeout(this.mapResizeTimer);
      this.mapResizeTimer = window.setTimeout(() => {
        this.mapResizeTimer = null;
        if (touchActive || pinchSession !== null) return;
        // Obsidian hides a sidebar leaf rather than unmounting it, so switching
        // away fires a resize with every measurement collapsed to zero. Redrawing
        // on that would rebuild the map at the floor height, and switching back
        // would visibly grow it again. Skip while hidden; the sizes still match
        // on return, so no redraw happens at all.
        if (!wrap.isShown() || wrap.clientWidth === 0) return;
        const h = Math.round(this.measureMapHeight(stage));
        if (Math.abs(h - lastH) < 8) return;
        lastH = h;
        this.mapScrollLeft = null;
        this.mapScrollTop = 0;
        draw();
      }, 150);
    });
    this.mapResizeObserver.observe(this.containerEl);
  }

  /** Remaining height between the top of the map and the bottom of the scroll pane. */
  private measureMapHeight(wrap: HTMLElement): number {
    // The map sits inside .jp-timeline-scroll — measure against that directly
    // so paddings and gaps above don't matter. Floor to defeat sub-pixel
    // rounding that would otherwise let the map overshoot by a hair.
    const scroll = wrap.closest<HTMLElement>('.jp-timeline-scroll');
    if (!scroll) return 400;
    return Math.max(240, Math.floor(scroll.clientHeight));
  }

  /** Render one day's entries for a selected city — same shape as search results, no keyword highlight. */
  private renderLocationDayContent(day: DaySection, entries: JournalEntry[]) {
    const headerLabel = this.formatDateHeader(day.date, entries.length);
    const headerRow = day.el.createDiv({ cls: 'jp-timeline-entry jp-timeline-entry--header' });
    headerRow.createDiv({ cls: 'jp-timeline-dot jp-timeline-dot--header' });
    const headerCard = headerRow.createDiv({ cls: 'jp-timeline-header-card' });
    const headerText = headerCard.createDiv({ cls: 'jp-timeline-header-text' });
    headerText.createDiv({ cls: 'jp-timeline-header-title', text: headerLabel.title });
    headerText.createDiv({ cls: 'jp-timeline-header-sub', text: t('capture.memoCount', { count: String(entries.length) }) });
    this.addOpenNoteBtn(headerCard, day);

    const sourcePath = day.filePath ?? '';
    const sorted = [...entries].sort((a, b) =>
      a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : b.lineIndex - a.lineIndex,
    );

    for (const entry of sorted) {
      const row = day.el.createDiv({ cls: 'jp-timeline-entry' });
      row.createDiv({ cls: 'jp-timeline-dot' });

      const head = row.createDiv({ cls: 'jp-timeline-entry-head' });
      const tsEl = head.createSpan({
        cls: 'jp-timestamp jp-location-jump',
        text: entry.timestamp,
        attr: { 'aria-label': t('capture.jumpToSource') },
      });
      tsEl.addEventListener('click', () => void this.openEntryAtLine(sourcePath, entry));
      const { bodyText, location, threadMeta } = this.prepareEntryDisplay(entry);
      if (location) this.renderLocationChip(head, day, entry, location);
      this.attachThreadChipSlot(head, day, entry, threadMeta);

      const bubble = row.createDiv({ cls: 'jp-timeline-bubble jp-search-bubble' });
      void this.renderEntryBody(bodyText, bubble, sourcePath, day.scope).then(() => {
        this.applyImageGrid(bubble);
        this.attachImagePreviews(bubble);
        this.renderFileEmbedCards(bubble);
        this.attachTagClickHandlers(bubble);
      });

      this.registerEntryMenu(day, entry, row, head, bubble);
    }
  }

  // ── Tag aggregation (tag tab) ────────────────────────────────────────────

  /**
   * Full scan of every daily note, grouping entries by the `#tag`s found in
   * their body text. Cached in `tagAggIndex` until any md file changes (see
   * the vault 'modify'/'create'/'delete' listeners in onOpen, which null it
   * out) — mirrors `loadLocationIndex` but keys on tag name instead of city.
   */
  /** Kicks off the scan on first call; concurrent/later callers await the same in-flight promise. */
  private loadTagIndex(): Promise<void> {
    if (this.tagAggIndex) return Promise.resolve();
    if (this.tagAggLoadPromise !== null) return this.tagAggLoadPromise;
    this.tagAggLoadPromise = this.buildTagIndex().finally(() => {
      this.tagAggLoadPromise = null;
    });
    return this.tagAggLoadPromise;
  }

  /**
   * Status text for the tag scan. Only paints when the user is actually looking
   * at the tag list — otherwise a background scan would append "scanning…" to
   * whatever list is on screen (a tag's detail view, the search results, …).
   */
  private renderTagStatusMessage(msg: string) {
    if (this.currentTab !== 'tag' || this.selectedTag !== null) return;
    this.disposeDays();
    this.timelineEl.empty();
    this.renderTopLevelMessage(msg);
  }

  private async buildTagIndex(): Promise<void> {
    this.tagAggLoading = true;
    this.renderTagStatusMessage(t('tag.scanning'));

    try {
      if (!appHasDailyNotesPluginLoaded()) {
        this.renderTagStatusMessage(t('notice.dailyNotesRequired'));
        return;
      }

      const all = getAllDailyNotes();
      const index = new Map<
        string,
        { count: number; lastTs: number; entries: Array<{ file: TFile; date: Moment; entry: JournalEntry }> }
      >();

      for (const file of Object.values(all)) {
        if (!(file instanceof TFile)) continue;
        const date = getDateFromFile(file, 'day');
        if (!date) continue;
        const day = date.clone().startOf('day');

        let content: string;
        try {
          content = await this.app.vault.cachedRead(file);
        } catch {
          continue;
        }
        const section = findSection(content, this.plugin.settings.targetHeading, this.plugin.settings.headingLevel);
        if (!section) continue;
        const text = content.slice(section.from, section.to);
        const entries = parseJournalEntries(text, this.plugin.settings.timestampPattern);

        for (const entry of entries) {
          const tags = extractEntryTags(entry.text);
          if (tags.length === 0) continue;

          const [hh, mm] = entry.timestamp.split(':').map(Number);
          const ts = day
            .clone()
            .add(hh || 0, 'hours')
            .add(mm || 0, 'minutes')
            .valueOf();

          for (const tag of tags) {
            let data = index.get(tag);
            if (!data) {
              data = { count: 0, lastTs: 0, entries: [] };
              index.set(tag, data);
            }
            data.count++;
            if (ts > data.lastTs) data.lastTs = ts;
            data.entries.push({ file, date: day, entry });
          }
        }
      }

      this.tagAggIndex = index;
    } catch (err) {
      console.error('[Spark Memo] tag index build failed', err);
      this.renderTagStatusMessage(t('tag.scanFailed'));
    } finally {
      this.tagAggLoading = false;
    }
  }

  /** Group the flat `tagAggIndex` into a `/`-nested tree, e.g. "#parent/child" hangs under "#parent". */
  private buildTagTree(): Map<string, TagTreeNode> {
    const roots = new Map<string, TagTreeNode>();
    if (!this.tagAggIndex) return roots;

    for (const [tag, data] of this.tagAggIndex) {
      const segments = tag.slice(1).split('/').filter(s => s.length > 0);
      if (segments.length === 0) continue;
      let siblings = roots;
      let path = '';
      let node: TagTreeNode | null = null;
      for (const segment of segments) {
        path += (path ? '/' : '#') + segment;
        let next = siblings.get(segment);
        if (!next) {
          next = { name: segment, fullPath: path, own: null, children: new Map(), totalCount: 0, lastTs: 0 };
          siblings.set(segment, next);
        }
        node = next;
        siblings = next.children;
      }
      if (node) node.own = data;
    }

    const computeTotals = (node: TagTreeNode): void => {
      let count = node.own?.count ?? 0;
      let lastTs = node.own?.lastTs ?? 0;
      for (const child of node.children.values()) {
        computeTotals(child);
        count += child.totalCount;
        lastTs = Math.max(lastTs, child.lastTs);
      }
      node.totalCount = count;
      node.lastTs = lastTs;
    };
    for (const root of roots.values()) computeTotals(root);

    return roots;
  }

  /** Render the top-level "all tags" list, sorted by most-recently-used first. */
  private renderTagList() {
    this.disposeDays();
    this.timelineEl.empty();

    if (!this.tagAggIndex || this.tagAggIndex.size === 0) {
      this.tagAggTitleEl.setText('');
      this.renderTopLevelMessage(t('tag.empty'));
      return;
    }

    if (this.tagSearchQuery.length > 0) {
      this.renderTagSearchResults();
      return;
    }

    this.tagAggTitleEl.setText(t('tag.allCount', { count: String(this.tagAggIndex.size) }));

    const tree = this.buildTagTree();
    const roots = [...tree.values()].sort((a, b) => b.lastTs - a.lastTs);
    const listEl = this.timelineEl.createDiv({ cls: 'jp-tag-list' });
    for (const node of roots) {
      this.renderTagNode(node, listEl, 0);
    }

    this.exhausted = true;
  }

  private openTagSearch() {
    this.tagAggTitleEl.hide();
    this.tagSearchInputEl.show();
    this.tagSearchInputEl.focus();
  }

  private closeTagSearch() {
    this.tagSearchInputEl.value = '';
    this.tagSearchInputEl.hide();
    this.tagAggTitleEl.show();
    if (this.tagSearchQuery.length > 0) {
      this.tagSearchQuery = '';
      if (this.selectedTag === null) this.renderTagList();
    }
  }

  /**
   * Flat, full-path result list for the tag filter. Deliberately not the tree:
   * a match three levels deep reads better as "#read/scifi" on one row than as
   * an auto-expanded branch the user then has to trace back up.
   */
  private renderTagSearchResults() {
    if (!this.tagAggIndex) return;

    const q = this.tagSearchQuery.toLowerCase();
    const matches = [...this.tagAggIndex.entries()]
      .filter(([tag]) => tag.toLowerCase().includes(q))
      .map(([tag, data]) => ({ tag, count: data.count, lastTs: data.lastTs, pos: tag.toLowerCase().indexOf(q) }))
      // Earlier match position first (a name starting with the query beats one
      // matching mid-word), then the busier tag, then most recently used.
      .sort((a, b) => a.pos - b.pos || b.count - a.count || b.lastTs - a.lastTs);

    if (matches.length === 0) {
      this.renderTopLevelMessage(t('tag.searchNoMatch', { query: this.tagSearchQuery }));
      this.exhausted = true;
      return;
    }

    const listEl = this.timelineEl.createDiv({ cls: 'jp-tag-list' });
    for (const m of matches) {
      const item = listEl.createDiv({ cls: 'jp-location-item jp-tag-item' });
      item.createSpan({ cls: 'jp-tag-item-chevron jp-tag-item-chevron--spacer' });
      const iconEl = item.createSpan({ cls: 'jp-location-item-icon' });
      setIcon(iconEl, 'tag');
      item.createDiv({ cls: 'jp-location-item-name', text: m.tag });
      item.createDiv({ cls: 'jp-location-item-count', text: `${m.count}` });

      item.addEventListener('click', () => this.selectTag(m.tag));

      if (!Platform.isMobile) {
        item.addEventListener('contextmenu', (e) => {
          const node = this.findTagNode(m.tag);
          if (!node) return;
          e.preventDefault();
          this.openTagMenu(e, node);
        });
      }
    }

    this.exhausted = true;
  }

  /** Locate a tag-tree node by its full path (e.g. "#parent/child"), or null if it isn't in the tree. */
  private findTagNode(fullPath: string): TagTreeNode | null {
    const segments = fullPath.slice(1).split('/').filter(s => s.length > 0);
    let siblings = this.buildTagTree();
    let node: TagTreeNode | null = null;
    for (const segment of segments) {
      const next = siblings.get(segment);
      if (!next) return null;
      node = next;
      siblings = next.children;
    }
    return node;
  }

  /** Render one tag-tree node (and, if expanded, its children) as a row. */
  private renderTagNode(node: TagTreeNode, container: HTMLElement, depth: number) {
    const hasChildren = node.children.size > 0;
    const isExpanded = this.expandedTagPaths.has(node.fullPath);

    const item = container.createDiv({
      cls: 'jp-location-item jp-tag-item' + (hasChildren ? ' jp-tag-item--parent' : ''),
    });
    item.style.marginLeft = `${depth * 18}px`;

    const chevronEl = item.createSpan({ cls: 'jp-tag-item-chevron' + (hasChildren ? '' : ' jp-tag-item-chevron--spacer') });
    if (hasChildren) {
      setIcon(chevronEl, isExpanded ? 'chevron-down' : 'chevron-right');
      chevronEl.addEventListener('click', (e) => {
        e.stopPropagation();
        this.toggleTagExpand(node.fullPath);
      });
    }

    const iconEl = item.createSpan({ cls: 'jp-location-item-icon' });
    setIcon(iconEl, 'tag');
    item.createDiv({ cls: 'jp-location-item-name', text: depth === 0 ? `#${node.name}` : node.name });
    item.createDiv({ cls: 'jp-location-item-count', text: `${node.totalCount}` });

    item.addEventListener('click', () => {
      if (node.own) this.selectTag(node.fullPath);
      else if (hasChildren) this.toggleTagExpand(node.fullPath);
    });

    // Management (rename/move/merge/delete) lives on right-click rather than
    // an always-reserved row button — desktop-only, same as the timeline's
    // entry context menu (there's no touch equivalent for a hover affordance).
    if (!Platform.isMobile) {
      item.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        this.openTagMenu(e, node);
      });
    }

    if (hasChildren && isExpanded) {
      const children = [...node.children.values()].sort((a, b) => b.lastTs - a.lastTs);
      for (const child of children) {
        this.renderTagNode(child, container, depth + 1);
      }
    }
  }

  private toggleTagExpand(path: string) {
    if (this.expandedTagPaths.has(path)) this.expandedTagPaths.delete(path);
    else this.expandedTagPaths.add(path);
    void this.ensureTagIndexAndRenderList().then(() => {
      if (this.currentTab === 'tag' && this.selectedTag === null) {
        this.timelineScrollEl.scrollTop = this.tagListScrollTop;
      }
    });
  }

  /**
   * `tagAggIndex` can go stale between renders — the vault's own `modify`
   * listener nulls it out on any daily-note write, including ones this view
   * itself just made (rename/move/merge/delete). `loadTagIndex` is a no-op
   * when the index is already warm, so this is cheap on the common path.
   */
  private async ensureTagIndexAndRenderList(): Promise<void> {
    await this.loadTagIndex();
    if (this.currentTab === 'tag' && this.selectedTag === null) {
      this.renderTagList();
    }
  }

  /** Every tag-tree node's full path (own-tagged or pure category nodes alike), for move/merge target pickers. */
  private collectAllTagPaths(): string[] {
    const paths: string[] = [];
    const walk = (nodes: Map<string, TagTreeNode>) => {
      for (const node of nodes.values()) {
        paths.push(node.fullPath);
        walk(node.children);
      }
    };
    walk(this.buildTagTree());
    return paths.sort();
  }

  /** "重命名 / 移到子标签下 / 合并到另一个标签 / 删除" — the tag row's hover menu. */
  private openTagMenu(evt: MouseEvent, node: TagTreeNode) {
    const menu = new Menu();

    menu.addItem(item =>
      item
        .setTitle(t('tag.manage.rename'))
        .setIcon('pencil')
        .onClick(() => {
          new TagRenameModal(this.app, node.name, (newName) => {
            void this.handleRenameTag(node, newName);
          }).open();
        }),
    );

    menu.addItem(item =>
      item
        .setTitle(t('tag.manage.moveUnder'))
        .setIcon('corner-right-down')
        .onClick(() => {
          void this.openTagTargetPicker(node, 'move');
        }),
    );

    menu.addItem(item =>
      item
        .setTitle(t('tag.manage.mergeInto'))
        .setIcon('git-merge')
        .onClick(() => {
          void this.openTagTargetPicker(node, 'merge');
        }),
    );

    menu.addSeparator();

    menu.addItem(item =>
      item
        .setTitle(t('tag.manage.delete'))
        .setIcon('trash-2')
        .onClick(() => {
          new TagDeleteConfirmModal(this.app, {
            tag: node.fullPath,
            hasChildren: node.children.size > 0,
            ownCount: node.own?.count ?? 0,
            totalCount: node.totalCount,
            onConfirm: (includeChildren) => {
              void this.runTagRewrite(
                this.tagDeleteMapper(node.fullPath, includeChildren),
                includeChildren ? 'tag.manage.deleteDoneWithChildren' : 'tag.manage.deleteDone',
              );
            },
          }).open();
        }),
    );

    menu.showAtMouseEvent(evt);
  }

  /** Opens a fuzzy picker of candidate tags for "move under" / "merge into" — excludes the node itself and its own descendants (would create a cycle). */
  private async openTagTargetPicker(node: TagTreeNode, mode: 'move' | 'merge'): Promise<void> {
    // `tagAggIndex` may have gone stale since this row was rendered (see
    // `ensureTagIndexAndRenderList`) — reload before reading it here too,
    // otherwise the candidate list can silently come back empty.
    await this.loadTagIndex();
    const candidates = this.collectAllTagPaths().filter(
      p => p !== node.fullPath && !p.startsWith(`${node.fullPath}/`),
    );
    if (mode === 'merge' && candidates.length === 0) {
      notice(t('tag.manage.noOtherTags'));
      return;
    }
    const topLevelOption = mode === 'move' ? t('tag.manage.topLevelOption') : null;
    const items = topLevelOption ? [topLevelOption, ...candidates] : candidates;

    new TagPickerModal(this.app, items, mode, (choice) => {
      if (mode === 'move') {
        const newFull = choice === topLevelOption ? `#${node.name}` : `${choice}/${node.name}`;
        void this.handleRenameTagPath(node.fullPath, newFull, 'tag.manage.moveDone');
      } else {
        void this.handleRenameTagPath(node.fullPath, choice, 'tag.manage.mergeDone');
      }
    }).open();
  }

  /** Renames just this node's own segment, keeping its current parent (use "move" to change parent). */
  private async handleRenameTag(node: TagTreeNode, newName: string): Promise<void> {
    const trimmed = newName.trim();
    if (!trimmed || trimmed === node.name) return;
    if (/[\s#/]/.test(trimmed)) {
      notice(t('tag.manage.invalidName'));
      return;
    }
    const idx = node.fullPath.lastIndexOf('/');
    const parentPrefix = idx === -1 ? '' : node.fullPath.slice(0, idx);
    const newFull = parentPrefix ? `${parentPrefix}/${trimmed}` : `#${trimmed}`;
    await this.handleRenameTagPath(node.fullPath, newFull, 'tag.manage.renameDone');
  }

  /** Shared rewrite for rename / move / merge — all three are "replace this tag (and its subtree) with a new full path". */
  private async handleRenameTagPath(oldFull: string, newFull: string, successKey: string): Promise<void> {
    if (newFull === oldFull) return;
    await this.runTagRewrite(this.tagRenamePrefixMapper(oldFull, newFull), successKey);
  }

  private tagRenamePrefixMapper(oldFull: string, newFull: string): (tag: string) => string | null {
    return (tag: string) => {
      if (tag === oldFull) return newFull;
      if (tag.startsWith(`${oldFull}/`)) return newFull + tag.slice(oldFull.length);
      return tag;
    };
  }

  private tagDeleteMapper(oldFull: string, includeChildren: boolean): (tag: string) => string | null {
    return (tag: string) => {
      if (tag === oldFull) return null;
      if (includeChildren && tag.startsWith(`${oldFull}/`)) return null;
      return tag;
    };
  }

  /** Batch-rewrites tags across every daily note's Memo section, refreshes the tag index/cache, and reports the result. */
  private async runTagRewrite(mapTag: (tag: string) => string | null, successKey: string): Promise<void> {
    try {
      const { filesChanged, entriesChanged } = await this.applyTagRewrite(mapTag);
      if (entriesChanged === 0) {
        notice(t('tag.manage.noChanges'));
        return;
      }
      this.syncRewrittenRecentTags(mapTag);
      this.tagAggIndex = null;
      this.tagCache = null;
      await this.ensureTagIndexAndRenderList();
      notice(t(successKey, { count: String(entriesChanged), files: String(filesChanged) }));
    } catch (err) {
      console.error('[Spark Memo] tag rewrite failed', err);
      notice(t('tag.manage.failed', { error: err instanceof Error ? err.message : String(err) }));
    }
  }

  /** Reads every daily note, rewrites tag tokens in its Memo section via `mapTag`, and writes back only the files that actually changed. */
  private async applyTagRewrite(mapTag: (tag: string) => string | null): Promise<{ filesChanged: number; entriesChanged: number }> {
    const all = getAllDailyNotes();
    let filesChanged = 0;
    let entriesChanged = 0;
    for (const file of Object.values(all)) {
      if (!(file instanceof TFile)) continue;
      let content: string;
      try {
        content = await this.app.vault.read(file);
      } catch {
        continue;
      }
      const { content: next, changedCount } = rewriteTagsInSection(content, this.plugin.settings, mapTag);
      if (changedCount === 0) continue;
      await this.app.vault.modify(file, next);
      filesChanged++;
      entriesChanged += changedCount;
    }
    return { filesChanged, entriesChanged };
  }

  /** Drill into a single tag: render its memos (including descendant subtags) as day-grouped timeline entries, newest first. */
  private selectTag(tag: string) {
    if (!this.tagAggIndex) return;
    const prefix = `${tag}/`;
    const matchedEntries: Array<{ file: TFile; date: Moment; entry: JournalEntry }> = [];
    const seen = new Set<string>();
    for (const [key, data] of this.tagAggIndex) {
      if (key !== tag && !key.startsWith(prefix)) continue;
      for (const item of data.entries) {
        const dedupKey = `${item.file.path}\0${item.entry.lineIndex}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        matchedEntries.push(item);
      }
    }
    if (matchedEntries.length === 0) return;

    if (this.selectedTag === null) {
      this.tagListScrollTop = this.timelineScrollEl.scrollTop;
    }
    this.selectedTag = tag;
    this.tagAggBackBtn.classList.remove('is-hidden');
    // The filter applies to the tag list, not to one tag's memos — park it
    // (query kept, so going back restores the same result list).
    this.tagSearchBtn.classList.add('is-hidden');
    this.tagSearchInputEl.hide();
    this.tagAggTitleEl.show();
    this.tagAggTitleEl.empty();
    this.tagAggTitleEl.createSpan({ text: tag });
    this.tagAggTitleEl.createSpan({ cls: 'jp-location-item-count', text: `${matchedEntries.length}` });

    this.disposeDays();
    this.timelineEl.empty();

    const byDate = new Map<string, { date: Moment; file: TFile; entries: JournalEntry[] }>();
    for (const e of matchedEntries) {
      const key = e.date.format('YYYY-MM-DD');
      let bucket = byDate.get(key);
      if (!bucket) {
        bucket = { date: e.date, file: e.file, entries: [] };
        byDate.set(key, bucket);
      }
      bucket.entries.push(e.entry);
    }
    for (const bucket of byDate.values()) {
      bucket.entries.sort((a, b) => a.lineIndex - b.lineIndex);
    }
    const sortedDays = [...byDate.values()].sort((a, b) => (a.date.isBefore(b.date) ? 1 : -1));

    if (sortedDays.length === 0) {
      this.renderTopLevelMessage(t('tag.tagNotFound', { tag }));
      return;
    }

    for (const d of sortedDays) {
      const day: DaySection = {
        date: d.date,
        el: createDiv({ cls: 'jp-timeline-day' }),
        scope: new Component(),
        filePath: d.file.path,
      };
      day.scope.load();
      this.renderTagDayContent(day, d.entries);
      this.timelineEl.appendChild(day.el);
      this.days.push(day);
    }

    this.exhausted = true;
    this.markEndOfTimeline();
    this.timelineScrollEl.scrollTop = 0;
  }

  /** Return from a tag's memo list back to the "all tags" list. */
  private backToTagList() {
    // Came in by clicking a #tag inside a memo — go back where the user was.
    if (this.tagReturnTab) {
      const target = this.tagReturnTab;
      this.tagReturnTab = null;
      this.selectedTag = null;
      this.switchTab(target);
      // switchTab keeps the search query but not its result list, so re-run it.
      if (target === 'search' && this.searchQuery.length > 0) void this.runSearch(this.searchQuery);
      return;
    }
    this.selectedTag = null;
    this.tagAggBackBtn.classList.add('is-hidden');
    this.tagAggTitleEl.setText(t('tag.all'));
    this.tagSearchBtn.classList.remove('is-hidden');
    if (this.tagSearchQuery.length > 0) {
      this.tagAggTitleEl.hide();
      this.tagSearchInputEl.show();
    }
    // The vault 'modify'/'create'/'delete' listeners null out `tagAggIndex` on any
    // md write, which can happen while the user sits in a tag's detail view. Going
    // through `ensureTagIndexAndRenderList` rebuilds it instead of rendering an
    // empty tag list. No-op cost when the index is still warm.
    void this.ensureTagIndexAndRenderList().then(() => {
      if (this.currentTab === 'tag' && this.selectedTag === null) {
        this.timelineScrollEl.scrollTop = this.tagListScrollTop;
      }
    });
  }

  /** Render one day's entries for a selected tag — same shape as the location tab's day renderer. */
  private renderTagDayContent(day: DaySection, entries: JournalEntry[]) {
    const headerLabel = this.formatDateHeader(day.date, entries.length);
    const headerRow = day.el.createDiv({ cls: 'jp-timeline-entry jp-timeline-entry--header' });
    headerRow.createDiv({ cls: 'jp-timeline-dot jp-timeline-dot--header' });
    const headerCard = headerRow.createDiv({ cls: 'jp-timeline-header-card' });
    const headerText = headerCard.createDiv({ cls: 'jp-timeline-header-text' });
    headerText.createDiv({ cls: 'jp-timeline-header-title', text: headerLabel.title });
    headerText.createDiv({ cls: 'jp-timeline-header-sub', text: t('capture.memoCount', { count: String(entries.length) }) });
    this.addOpenNoteBtn(headerCard, day);

    const sourcePath = day.filePath ?? '';
    const sorted = [...entries].sort((a, b) =>
      a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : b.lineIndex - a.lineIndex,
    );

    for (const entry of sorted) {
      const row = day.el.createDiv({ cls: 'jp-timeline-entry' });
      row.createDiv({ cls: 'jp-timeline-dot' });

      const head = row.createDiv({ cls: 'jp-timeline-entry-head' });
      const tsEl = head.createSpan({
        cls: 'jp-timestamp jp-location-jump',
        text: entry.timestamp,
        attr: { 'aria-label': t('capture.jumpToSource') },
      });
      tsEl.addEventListener('click', () => void this.openEntryAtLine(sourcePath, entry));
      const { bodyText, location, threadMeta } = this.prepareEntryDisplay(entry);
      if (location) this.renderLocationChip(head, day, entry, location);
      this.attachThreadChipSlot(head, day, entry, threadMeta);

      const bubble = row.createDiv({ cls: 'jp-timeline-bubble jp-search-bubble' });
      void this.renderEntryBody(bodyText, bubble, sourcePath, day.scope).then(() => {
        this.applyImageGrid(bubble);
        this.attachImagePreviews(bubble);
        this.renderFileEmbedCards(bubble);
        this.attachTagClickHandlers(bubble);
      });

      this.registerEntryMenu(day, entry, row, head, bubble);
    }
  }

  /** Open `filePath` and place the cursor on `entry`'s source line. */
  private async openEntryAtLine(filePath: string, entry: JournalEntry): Promise<void> {
    try {
      const file = this.app.vault.getAbstractFileByPath(filePath);
      if (!(file instanceof TFile)) {
        notice(t('notice.journalFileNotFound'));
        return;
      }
      const content = await this.app.vault.cachedRead(file);
      const section = findSection(content, this.plugin.settings.targetHeading, this.plugin.settings.headingLevel);
      if (!section) {
        notice(t('notice.journalSectionNotFound'));
        return;
      }
      const lineOffset = content.slice(0, section.from).split('\n').length - 1;
      const targetLine = lineOffset + entry.lineIndex;

      const leaf = this.app.workspace.getLeaf(false);
      await leaf.openFile(file);
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (view) {
        view.editor.setCursor({ line: targetLine, ch: 0 });
        view.editor.scrollIntoView({ from: { line: targetLine, ch: 0 }, to: { line: targetLine, ch: 0 } }, true);
      }
    } catch (err) {
      console.error('[Spark Memo] open entry failed', err);
      notice(t('notice.openFailed'));
    }
  }

  /** Build a human-readable date label. */
  private formatDateHeader(d: Moment, count: number): { title: string; subtitle: string } {
    const weekdayNames = [
      t('capture.weekday.sun'), t('capture.weekday.mon'), t('capture.weekday.tue'),
      t('capture.weekday.wed'), t('capture.weekday.thu'), t('capture.weekday.fri'), t('capture.weekday.sat'),
    ];
    const weekdayLabel = weekdayNames[d.day()];
    const isCurrentYear = d.year() === createMoment().year();
    const dateLabel = d.format(isCurrentYear ? 'M/D' : 'YYYY/M/D') + ` · ${weekdayLabel}`;
    const today = createMoment().startOf('day');
    const diff = d.diff(today, 'days');
    let relative = '';
    if (diff === 0) relative = t('capture.relativeToday');
    else if (diff === -1) relative = t('capture.relativeYesterday');
    const title = dateLabel + relative;
    const subtitle = count === 0 ? t('capture.noMemoYet') : t('capture.memoCount', { count: String(count) });
    return { title, subtitle };
  }

  private renderTopLevelMessage(msg: string) {
    this.timelineEl.createDiv({ cls: 'jp-capture-empty', text: msg });
  }

  private markEndOfTimeline() {
    // Switch the existing sentinel element into the static end marker without replacing it,
    // so IntersectionObserver keeps watching the same node across subsequent searches.
    if (!this.sentinelEl) return;
    this.sentinelEl.classList.remove('jp-timeline-sentinel');
    this.sentinelEl.classList.add('jp-timeline-end');
  }

  private resetTimelineSentinel() {
    if (!this.sentinelEl) return;
    this.sentinelEl.classList.remove('jp-timeline-end');
    this.sentinelEl.classList.add('jp-timeline-sentinel');
  }

  private setupIntersectionObserver() {
    if (this.intersectionObs) this.intersectionObs.disconnect();
    const root = this.timelineScrollEl;
    this.intersectionObs = new IntersectionObserver(
      entries => {
        for (const e of entries) {
          if (e.isIntersecting && !this.exhausted && !this.loadingMore) {
            void this.loadMore();
          }
        }
      },
      { root, rootMargin: '200px 0px 200px 0px', threshold: 0 },
    );
    this.intersectionObs.observe(this.sentinelEl);
  }

  /** Tear down all loaded day sections (Component scopes + DOM). */
  private disposeDays() {
    for (const d of this.days) d.scope.unload();
    this.days = [];
  }

  // ── Search rewind: On this day + Random memo ────────────────────────────

  /** Search bar clear button visibility: shown when the input has text, hidden when empty. */
  private updateSearchActionBtn(): void {
    if (!this.searchClearBtn) return;
    const hasInput = this.searchInputEl.value.length > 0;
    if (hasInput) this.searchClearBtn.classList.remove('is-hidden');
    else this.searchClearBtn.classList.add('is-hidden');
  }

  /** Clear the query and return the search tab to the rewind view, restoring the cached random memo when possible. */
  private clearSearchQuery(): void {
    if (this.searchDebounceTimer !== null) {
      window.clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = null;
    }
    if (this.conflictScanTimer !== null) {
      window.clearTimeout(this.conflictScanTimer);
      this.conflictScanTimer = null;
    }
    this.searchComposing = false;
    this.searchInputEl.value = '';
    this.searchQuery = '';
    this.updateSearchActionBtn();
    if (!Platform.isMobile) {
      this.searchInputEl.focus();
    }
    void this.showSearchRewind({ rerollRandom: false });
  }

  private async readEntriesFromFile(file: TFile): Promise<JournalEntry[]> {
    const content = await this.app.vault.cachedRead(file);
    const section = findSection(
      content,
      this.plugin.settings.targetHeading,
      this.plugin.settings.headingLevel,
    );
    if (!section) return [];
    const text = content.slice(section.from, section.to);
    const entries = parseJournalEntries(text, this.plugin.settings.timestampPattern);
    return entries.length > 0 ? entries : this.parseLooseEntries(text);
  }

  private collectPastDailyNotes(today: Moment): Array<{ file: TFile; date: Moment }> {
    const allNotes = getAllDailyNotes();
    const candidates: Array<{ file: TFile; date: Moment }> = [];
    for (const file of Object.values(allNotes)) {
      if (!(file instanceof TFile)) continue;
      const d = getDateFromFile(file, 'day');
      if (!d || !d.isBefore(today, 'day')) continue;
      candidates.push({ file, date: d.clone().startOf('day') });
    }
    return candidates;
  }

  private async pickFirstNonEmptyDay(
    queue: Array<{ file: TFile; date: Moment }>,
    version: number,
  ): Promise<{ file: TFile; date: Moment; entries: JournalEntry[] } | null> {
    for (const item of queue) {
      if (!this.searchActive || this.currentTab !== 'search' || this.searchVersion !== version) {
        return null;
      }
      try {
        const entries = await this.readEntriesFromFile(item.file);
        if (!this.searchActive || this.currentTab !== 'search' || this.searchVersion !== version) {
          return null;
        }
        if (entries.length > 0) {
          return { file: item.file, date: item.date, entries };
        }
      } catch (err) {
        console.error('[Spark Memo] random memo read failed', err);
      }
    }
    return null;
  }

  private createOnThisDaySection(
    date: Moment,
    filePath: string,
    entries: JournalEntry[],
  ): DaySection {
    const day: DaySection = {
      date: date.clone().startOf('day'),
      el: createDiv({ cls: 'jp-timeline-day' }),
      scope: new Component(),
      filePath,
      reviewKind: 'on-this-day',
    };
    day.scope.load();
    this.renderOnThisDayContent(day, entries);
    return day;
  }

  private createRandomMemoSection(
    date: Moment,
    filePath: string,
    entry: JournalEntry,
  ): DaySection {
    const day: DaySection = {
      date: date.clone().startOf('day'),
      el: createDiv({ cls: 'jp-timeline-day' }),
      scope: new Component(),
      filePath,
      reviewKind: 'random-memo',
    };
    day.scope.load();
    this.renderRandomMemoContent(day, entry);
    return day;
  }

  /** Show stacked "On this day" (full days, newest year first) + "Random Memo" (single entry) in the Search empty state. */
  private async showSearchRewind(options: { rerollRandom: boolean }): Promise<void> {
    if (this.searchDebounceTimer !== null) {
      window.clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = null;
    }
    if (this.conflictScanTimer !== null) {
      window.clearTimeout(this.conflictScanTimer);
      this.conflictScanTimer = null;
    }
    const version = ++this.searchVersion;
    this.searchComposing = false;
    this.searchQuery = '';
    this.searchInputEl.value = '';
    this.updateSearchActionBtn();
    this.exhausted = true;
    this.searchFileQueue = [];
    this.searchCursor = 0;
    this.showingSearchRewind = false;
    if (this.timelineScrollEl) this.timelineScrollEl.scrollTop = 0;

    if (!appHasDailyNotesPluginLoaded()) {
      this.lastRandomMemo = null;
      this.disposeDays();
      this.timelineEl.empty();
      this.renderTopLevelMessage(t('notice.dailyNotesRequired'));
      return;
    }

    const today = createMoment().startOf('day');
    const candidates = this.collectPastDailyNotes(today);
    if (candidates.length === 0) {
      this.lastRandomMemo = null;
      this.disposeDays();
      this.timelineEl.empty();
      this.renderTopLevelMessage(t('search.noPastEntries'));
      return;
    }

    const onThisDayCandidates = selectOnThisDayItems(candidates, today, item => item.date);
    const onThisDayResults: Array<{ file: TFile; date: Moment; entries: JournalEntry[] }> = [];
    for (const item of onThisDayCandidates) {
      if (!this.searchActive || this.currentTab !== 'search' || this.searchVersion !== version) return;
      try {
        const entries = await this.readEntriesFromFile(item.file);
        if (!this.searchActive || this.currentTab !== 'search' || this.searchVersion !== version) return;
        if (entries.length > 0) {
          onThisDayResults.push({ file: item.file, date: item.date, entries });
        }
      } catch (err) {
        console.error('[Spark Memo] on-this-day read failed', err);
      }
    }

    const onThisDayPaths = new Set(onThisDayResults.map(r => r.file.path));
    const prevRandom = this.lastRandomMemo;
    let randomResult: { file: TFile; date: Moment; entry: JournalEntry } | null = null;

    if (!options.rerollRandom && prevRandom && !onThisDayPaths.has(prevRandom.filePath)) {
      const abstractFile = this.app.vault.getAbstractFileByPath(prevRandom.filePath);
      if (abstractFile instanceof TFile) {
        try {
          const entries = await this.readEntriesFromFile(abstractFile);
          if (!this.searchActive || this.currentTab !== 'search' || this.searchVersion !== version) return;
          const matched = findMatchingEntry(entries, prevRandom.entry);
          if (matched) {
            randomResult = {
              file: abstractFile,
              date: prevRandom.date.clone().startOf('day'),
              entry: matched,
            };
            this.lastRandomMemo = {
              filePath: abstractFile.path,
              date: prevRandom.date.clone().startOf('day'),
              entry: matched,
            };
          }
        } catch (err) {
          console.error('[Spark Memo] restore random memo failed', err);
          if (!this.searchActive || this.currentTab !== 'search' || this.searchVersion !== version) return;
        }
      }
      if (!randomResult) {
        this.lastRandomMemo = null;
      }
    }

    if (!randomResult) {
      const queue = buildRandomDayQueue(candidates, today, {
        excludedKeys: onThisDayPaths,
        recentKeys: this.recentRandomDayPaths,
        currentKey: prevRandom?.filePath ?? null,
        getDate: item => item.date,
        getKey: item => item.file.path,
      });
      const pickedDay = await this.pickFirstNonEmptyDay(queue, version);
      if (!this.searchActive || this.currentTab !== 'search' || this.searchVersion !== version) return;
      const avoidEntry =
        prevRandom && pickedDay && prevRandom.filePath === pickedDay.file.path
          ? prevRandom.entry
          : null;
      const entry = pickedDay ? pickRandomEntry(pickedDay.entries, avoidEntry) : null;
      if (pickedDay && entry) {
        randomResult = { file: pickedDay.file, date: pickedDay.date, entry };
        this.lastRandomMemo = {
          filePath: pickedDay.file.path,
          date: pickedDay.date.clone().startOf('day'),
          entry,
        };
        this.recentRandomDayPaths = recordRecentRandomKey(
          this.recentRandomDayPaths,
          pickedDay.file.path,
        );
      } else {
        this.lastRandomMemo = null;
      }
    }

    if (onThisDayResults.length === 0 && !randomResult) {
      this.lastRandomMemo = null;
      this.disposeDays();
      this.timelineEl.empty();
      this.renderTopLevelMessage(t('search.noRandomMemo'));
      return;
    }

    this.disposeDays();
    this.timelineEl.empty();
    for (const item of onThisDayResults) {
      const day = this.createOnThisDaySection(item.date, item.file.path, item.entries);
      this.timelineEl.appendChild(day.el);
      this.days.push(day);
    }
    if (randomResult) {
      const day = this.createRandomMemoSection(
        randomResult.date,
        randomResult.file.path,
        randomResult.entry,
      );
      this.timelineEl.appendChild(day.el);
      this.days.push(day);
    }
    this.showingSearchRewind = true;
    if (this.timelineScrollEl) this.timelineScrollEl.scrollTop = 0;
  }

  /** Replace only the single "Random Memo" section below "On this day" without re-scanning anniversary sections. */
  private async rerollRandomMemo(): Promise<void> {
    if (!this.searchActive || this.currentTab !== 'search') return;
    if (this.searchDebounceTimer !== null) {
      window.clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = null;
    }
    if (this.conflictScanTimer !== null) {
      window.clearTimeout(this.conflictScanTimer);
      this.conflictScanTimer = null;
    }
    const version = ++this.searchVersion;

    if (!appHasDailyNotesPluginLoaded()) {
      this.lastRandomMemo = null;
      this.showingSearchRewind = false;
      this.disposeDays();
      this.timelineEl.empty();
      this.renderTopLevelMessage(t('notice.dailyNotesRequired'));
      return;
    }

    const today = createMoment().startOf('day');
    const candidates = this.collectPastDailyNotes(today);
    const onThisDayPaths = new Set(
      this.days
        .filter((d): d is DaySection & { filePath: string } => d.reviewKind === 'on-this-day' && !!d.filePath)
        .map(d => d.filePath),
    );
    const hasOnThisDay = onThisDayPaths.size > 0;
    const prevRandom = this.lastRandomMemo;
    const queue = buildRandomDayQueue(candidates, today, {
      excludedKeys: onThisDayPaths,
      recentKeys: this.recentRandomDayPaths,
      currentKey: prevRandom?.filePath ?? null,
      getDate: item => item.date,
      getKey: item => item.file.path,
    });

    const pickedDay = await this.pickFirstNonEmptyDay(queue, version);
    if (!this.searchActive || this.currentTab !== 'search' || this.searchVersion !== version) return;

    const prevIdx = this.days.findIndex(d => d.reviewKind === 'random-memo');
    if (prevIdx !== -1) {
      const prev = this.days[prevIdx];
      prev.scope.unload();
      prev.el.remove();
      this.days.splice(prevIdx, 1);
    }

    const avoidEntry =
      prevRandom && pickedDay && prevRandom.filePath === pickedDay.file.path
        ? prevRandom.entry
        : null;
    const entry = pickedDay ? pickRandomEntry(pickedDay.entries, avoidEntry) : null;
    if (!pickedDay || !entry) {
      this.lastRandomMemo = null;
      if (!hasOnThisDay && this.days.length === 0) {
        this.showingSearchRewind = false;
        this.timelineEl.empty();
        this.renderTopLevelMessage(t('search.noRandomMemo'));
      }
      return;
    }

    this.lastRandomMemo = {
      filePath: pickedDay.file.path,
      date: pickedDay.date.clone().startOf('day'),
      entry,
    };
    this.recentRandomDayPaths = recordRecentRandomKey(this.recentRandomDayPaths, pickedDay.file.path);

    const newDay = this.createRandomMemoSection(pickedDay.date, pickedDay.file.path, entry);
    this.timelineEl.appendChild(newDay.el);
    this.days.push(newDay);
    this.showingSearchRewind = true;
    if (this.timelineScrollEl) {
      this.timelineScrollEl.scrollTop = hasOnThisDay ? Math.max(0, newDay.el.offsetTop) : 0;
    }
  }

  /** Render an "On this day" section with all entries sorted chronologically. */
  private renderOnThisDayContent(day: DaySection, entries: JournalEntry[]): void {
    const headerRow = day.el.createDiv({ cls: 'jp-timeline-entry jp-timeline-entry--header' });
    const headerIcon = headerRow.createDiv({
      cls: 'jp-timeline-dot jp-timeline-dot--header jp-timeline-dot--anniversary',
      attr: { 'aria-hidden': 'true' },
    });
    setIcon(headerIcon, 'history');

    const headerCard = headerRow.createDiv({ cls: 'jp-timeline-header-card' });
    const headerText = headerCard.createDiv({ cls: 'jp-timeline-header-text' });
    const headerLabel = this.formatDateHeader(day.date, entries.length);
    const yearsAgo = Math.max(1, createMoment().year() - day.date.year());
    const titleText =
      yearsAgo === 1
        ? t('search.onThisDayLastYear')
        : t('search.onThisDayYearsAgo', { years: String(yearsAgo) });
    headerText.createDiv({ cls: 'jp-timeline-header-title', text: titleText });
    headerText.createDiv({
      cls: 'jp-timeline-header-sub',
      text: `${headerLabel.title} · ${headerLabel.subtitle}`,
    });
    this.addOpenNoteBtn(headerCard, day);

    const sourcePath = day.filePath ?? '';
    const sorted = sortEntriesChronologically(entries);
    for (const entry of sorted) {
      const row = day.el.createDiv({ cls: 'jp-timeline-entry' });
      row.createDiv({ cls: 'jp-timeline-dot' });
      const head = row.createDiv({ cls: 'jp-timeline-entry-head' });
      head.createSpan({ cls: 'jp-timestamp', text: entry.timestamp });
      const { bodyText, location, threadMeta } = this.prepareEntryDisplay(entry);
      if (location) this.renderLocationChip(head, day, entry, location);
      this.attachThreadChipSlot(head, day, entry, threadMeta);
      const bubble = row.createDiv({ cls: 'jp-timeline-bubble' });
      void this.renderEntryBody(bodyText, bubble, sourcePath, day.scope).then(() => {
        this.applyImageGrid(bubble);
        this.attachImagePreviews(bubble);
        this.renderFileEmbedCards(bubble);
        this.attachTagClickHandlers(bubble);
      });

      this.registerEntryMenu(day, entry, row, head, bubble);
    }
  }

  /** Render a single randomly-picked entry without an inline reroll button. */
  private renderRandomMemoContent(day: DaySection, entry: JournalEntry): void {
    const headerRow = day.el.createDiv({ cls: 'jp-timeline-entry jp-timeline-entry--header' });
    const randomIcon = headerRow.createDiv({
      cls: 'jp-timeline-dot jp-timeline-dot--header jp-timeline-dot--random',
      attr: { 'aria-hidden': 'true' },
    });
    setIcon(randomIcon, 'dice');
    const headerCard = headerRow.createDiv({ cls: 'jp-timeline-header-card' });
    const headerText = headerCard.createDiv({ cls: 'jp-timeline-header-text' });
    headerText.createDiv({ cls: 'jp-timeline-header-title', text: t('search.randomMemoLabel') });
    this.addOpenNoteBtn(headerCard, day);

    const sourcePath = day.filePath ?? '';
    const row = day.el.createDiv({ cls: 'jp-timeline-entry' });
    row.createDiv({ cls: 'jp-timeline-dot' });
    const head = row.createDiv({ cls: 'jp-timeline-entry-head' });
    const isCurrentYear = day.date.year() === createMoment().year();
    const dateTimeLabel = `${day.date.format(isCurrentYear ? 'M/D' : 'YYYY/M/D')} ${entry.timestamp}`;
    head.createSpan({ cls: 'jp-timestamp', text: dateTimeLabel });
    const { bodyText, location, threadMeta } = this.prepareEntryDisplay(entry);
    if (location) this.renderLocationChip(head, day, entry, location);
    this.attachThreadChipSlot(head, day, entry, threadMeta);
    const bubble = row.createDiv({ cls: 'jp-timeline-bubble' });
    void this.renderEntryBody(bodyText, bubble, sourcePath, day.scope).then(() => {
      this.applyImageGrid(bubble);
      this.attachImagePreviews(bubble);
      this.renderFileEmbedCards(bubble);
      this.attachTagClickHandlers(bubble);
    });

    this.registerEntryMenu(day, entry, row, head, bubble);
  }

  /**
   * Loose parser: treat every top-level list item as an entry timestamped 00:00.
   * Used when the section has no standard `- HH:MM ...` format.
   */
  private parseLooseEntries(sectionText: string): Array<{ timestamp: string; text: string; lineIndex: number }> {
    const result: Array<{ timestamp: string; text: string; lineIndex: number }> = [];
    const lines = sectionText.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^[-*+]\s+(.+)$/);
      if (!m) continue;
      let text = m[1].trim();
      // Collect continuation lines (indented, plus interior blank lines)
      let j = i + 1;
      while (j < lines.length && isContinuationLine(lines, j)) {
        text += '\n' + (lines[j].trim().length === 0 ? '' : lines[j].replace(/^\s{0,2}/, ''));
        j++;
      }
      result.push({ timestamp: '00:00', text, lineIndex: i });
    }
    return result;
  }

  // ── Stats pane ──────────────────────────────────────────────────────────

  /** Build the static scaffold of the stats pane (toolbar + body). */
  private buildStatsPane() {
    // Toolbar with title
    this.statsToolbarEl = this.statsPaneEl.createDiv({ cls: 'jp-stats-toolbar' });

    // Keep the existing spacer and toolbar height so the year and cards do not move.
    const settingsSlot = this.statsToolbarEl.createDiv({ cls: 'jp-stats-toolbar-spacer' });
    const settingsBtn = settingsSlot.createEl('button', {
      cls: 'jp-timeline-header-btn jp-stats-settings-btn',
      attr: { type: 'button', 'aria-label': t('stats.openSettings') },
    });
    setIcon(settingsBtn, 'settings');
    settingsBtn.addEventListener('click', () => {
      // Same internal settings navigation used by RSS Dashboard; no note/view switch.
      const appWithSettings = this.app as unknown as {
        setting?: { open?: () => void; openTabById?: (id: string) => void };
      };
      appWithSettings.setting?.open?.();
      appWithSettings.setting?.openTabById?.(this.plugin.manifest.id);
    });

    this.statsYearLabelEl = this.statsToolbarEl.createDiv({
      cls: 'jp-stats-year-label',
      text: t('stats.yearLabel', { year: String(createMoment().year()) }),
    });

    // Body container
    this.statsBodyEl = this.statsPaneEl.createDiv({ cls: 'jp-stats-body' });
  }

  /**
   * Debounced rebuild of `tagAggIndex` after a vault write invalidated it.
   * Keeps the `#` autocomplete ranking by real memo recency instead of
   * silently degrading to frequency order after every memo you save.
   */
  private scheduleTagIndexRefresh() {
    if (this.tagIndexRefreshTimer !== null) {
      window.clearTimeout(this.tagIndexRefreshTimer);
    }
    this.tagIndexRefreshTimer = window.setTimeout(() => {
      this.tagIndexRefreshTimer = null;
      void this.loadTagIndex();
    }, 1500);
  }

  // ── Follow-up threads ───────────────────────────────────────────────────

  private prepareEntryDisplay(entry: JournalEntry): {
    bodyText: string;
    location: EntryLocation | null;
    threadMeta: EntryThreadMeta;
  } {
    const threadMeta = extractThreadMetadata(entry.text);
    const { text: bodyText, location } = extractLocationTag(threadMeta.cleanText);
    return { bodyText, location, threadMeta };
  }

  private scheduleThreadIndexRefresh(): void {
    if (typeof this.threadRefreshTimer === 'number') {
      window.clearTimeout(this.threadRefreshTimer);
    }
    this.threadRefreshTimer = window.setTimeout(() => {
      this.threadRefreshTimer = null;
      void this.loadThreadIndex();
    }, 300);
  }

  private loadThreadIndex(): Promise<void> {
    if (this.threadIndex) return Promise.resolve();
    if (this.threadLoadPromise !== null) return this.threadLoadPromise;
    this.threadLoadPromise = this.buildThreadIndexFromVault().finally(() => {
      this.threadLoadPromise = null;
    });
    return this.threadLoadPromise;
  }

  private async buildThreadIndexFromVault(): Promise<void> {
    if (!appHasDailyNotesPluginLoaded()) return;
    try {
      const allNotes = getAllDailyNotes();
      const scannedDays: Array<{ filePath: string; basename: string; dateKey: string; entries: JournalEntry[] }> = [];
      for (const file of Object.values(allNotes)) {
        if (!(file instanceof TFile)) continue;
        const date = getDateFromFile(file, 'day');
        if (!date) continue;
        try {
          const entries = await this.readEntriesFromFile(file);
          if (entries.length === 0) continue;
          scannedDays.push({
            filePath: file.path,
            basename: file.basename,
            dateKey: date.format('YYYY-MM-DD'),
            entries,
          });
        } catch (err) {
          console.error('[Spark Memo] thread scan read failed', err);
        }
      }

      this.threadIndex = buildThreadIndex(scannedDays, (linkText, sourceFilePath) => {
        const dest = this.app.metadataCache?.getFirstLinkpathDest?.(linkText, sourceFilePath);
        if (dest?.path) return dest.path;
        const normalized = linkText.replace(/\.md$/i, '');
        const match = scannedDays.find(
          d =>
            d.filePath === linkText ||
            d.filePath === `${normalized}.md` ||
            d.basename === normalized,
        );
        return match?.filePath ?? null;
      });
      this.hydrateThreadChips();
      if (this.isInThreadView()) {
        this.renderActiveThread();
      }
    } catch (err) {
      console.error('[Spark Memo] build thread index failed', err);
    }
  }

  private attachThreadChipSlot(
    head: HTMLElement,
    day: DaySection,
    entry: JournalEntry,
    meta: EntryThreadMeta,
  ): void {
    if (!day.filePath || !this.mountedEntryHeads) return;
    const slot = { head, filePath: day.filePath, entry, meta };
    this.mountedEntryHeads.add(slot);
    day.scope.register(() => {
      this.mountedEntryHeads?.delete(slot);
    });
    if (this.threadIndex) {
      this.renderThreadChipIntoHead(slot);
    }
  }

  private hydrateThreadChips(): void {
    if (!this.mountedEntryHeads || !this.threadIndex) return;
    for (const slot of this.mountedEntryHeads) {
      this.renderThreadChipIntoHead(slot);
    }
  }

  private renderThreadChipIntoHead(slot: {
    head: HTMLElement;
    filePath: string;
    entry: JournalEntry;
    meta: EntryThreadMeta;
  }): void {
    slot.head.querySelector('.jp-thread-chip')?.remove();
    if (!this.threadIndex) return;
    const threadKey = this.threadIndex.entryToThreadKey.get(
      makeThreadEntryKey(slot.filePath, slot.entry.lineIndex),
    );
    if (!threadKey) return;
    const group = this.threadIndex.threads.get(threadKey);
    if (!group || (group.items.length < 2 && group.followUps.length === 0)) return;

    const countLabel = String(group.items.length);
    const chip = slot.head.createEl('button', {
      cls: 'jp-capture-time-pill jp-thread-chip',
      attr: {
        type: 'button',
        'aria-label': t('thread.openThread', { count: countLabel }),
      },
    });
    const iconEl = chip.createSpan({ cls: 'jp-capture-time-pill-icon' });
    setIcon(iconEl, 'waypoints');
    chip.createSpan({ cls: 'jp-capture-time-pill-text', text: countLabel });
    chip.addEventListener('click', (evt: MouseEvent) => {
      evt.stopPropagation();
      this.openThreadView(threadKey);
    });
  }

  private isInThreadView(): boolean {
    return this.activeThreadKey !== null || Boolean(this.draftThreadSource);
  }

  private restoreInputCardHome(): void {
    if (!this.inputCardEl || !this.capturePaneEl) return;
    this.inputCardEl.removeClass('jp-capture-card--in-thread');
    if (this.inputCardEl.parentElement !== this.capturePaneEl) {
      const capturePane = this.capturePaneEl as HTMLElement & {
        insertBefore?: (node: Node, child: Node | null) => Node;
        firstChild?: Node | null;
      };
      if (typeof capturePane.insertBefore === 'function' && capturePane.firstChild) {
        capturePane.insertBefore(this.inputCardEl, capturePane.firstChild);
      } else {
        this.inputCardEl.remove?.();
        this.capturePaneEl.appendChild(this.inputCardEl);
      }
    }
  }

  private stashHomeComposerIfNeeded(): void {
    if (this.stashedHomeComposer || !this.textareaEl) return;
    this.stashedHomeComposer = {
      text: this.textareaEl.value,
      images: [...(this.pendingImages ?? [])],
      audio: [...(this.pendingAudio ?? [])],
      files: [...(this.pendingFiles ?? [])],
      location: this.pendingLocation ?? null,
      captureOverride: this.pendingCaptureOverride ?? null,
      metadataHint: this.pendingMetadataHint ?? null,
      lastAppliedMetadata: this.lastAppliedMetadata ?? null,
      followUp: this.pendingFollowUp ?? null,
    };
    this.composerSessionVersion = (this.composerSessionVersion ?? 0) + 1;
    this.clearProcessingImages?.();
    this.textareaEl.value = '';
    this.pendingImages = [];
    this.pendingAudio = [];
    this.pendingFiles = [];
    this.pendingLocation = null;
    this.pendingCaptureOverride = null;
    this.pendingMetadataHint = null;
    this.lastAppliedMetadata = null;
    this.renderAttachmentList?.();
    this.renderCaptureTimePill?.();
    this.renderLocationPill?.();
    this.renderMetadataHintPill?.();
    this.autoResizeTextarea?.();
    this.refreshSubmitState?.();
  }

  private restoreHomeComposer(opts?: { discardStashed?: boolean }): void {
    this.restoreInputCardHome();
    this.zenBtn?.show();
    if (opts?.discardStashed) {
      this.stashedHomeComposer = null;
      this.pendingFollowUp = null;
      this.renderFollowUpPill?.();
      this.capturePlaceholder?.sync();
      this.syncComposerCompactState?.();
      return;
    }
    if (this.stashedHomeComposer && this.textareaEl) {
      const stashed = this.stashedHomeComposer;
      this.stashedHomeComposer = null;
      this.composerSessionVersion = (this.composerSessionVersion ?? 0) + 1;
      this.clearProcessingImages?.();
      this.textareaEl.value = stashed.text;
      this.pendingImages = stashed.images;
      this.pendingAudio = stashed.audio;
      this.pendingFiles = stashed.files;
      this.pendingLocation = stashed.location;
      this.pendingCaptureOverride = stashed.captureOverride;
      this.pendingMetadataHint = stashed.metadataHint;
      this.lastAppliedMetadata = stashed.lastAppliedMetadata;
      this.pendingFollowUp = stashed.followUp;
      this.renderAttachmentList?.();
      this.renderCaptureTimePill?.();
      this.renderLocationPill?.();
      this.renderMetadataHintPill?.();
      this.renderFollowUpPill?.();
      this.autoResizeTextarea?.();
      this.refreshSubmitState?.();
    } else {
      this.pendingFollowUp = null;
      this.renderFollowUpPill?.();
    }
    this.capturePlaceholder?.sync();
    this.syncComposerCompactState?.();
  }

  private clearThreadViewState(opts?: { discardStashed?: boolean }): void {
    this.activeThreadKey = null;
    this.draftThreadSource = null;
    this.threadReturnState = null;
    this.pendingThreadHighlight = null;
    this.pendingThreadFocusComposer = false;
    this.threadBarEl?.hide();
    this.restoreHomeComposer(opts);
  }

  private enterThreadChrome(): void {
    this.updateOnThisDayBarVisibility();
    this.syncTimelineLayoutMode();
    this.searchActive = false;
    this.showingSearchRewind = false;
    this.setCardHovered(false);
    this.capturePaneEl?.show();
    this.statsPaneEl?.hide();
    this.searchBarEl?.hide();
    this.locationBarEl?.hide();
    this.tagAggBarEl?.hide();
    this.threadBarEl?.show();
  }

  private openThreadView(threadKey: string, opts?: { focusComposer?: boolean }): void {
    if (this.recordingBusy) {
      notice(t('notice.stopRecordingFirst'));
      return;
    }
    if (!this.isInThreadView()) {
      this.threadReturnState = {
        tab: this.currentTab,
        scrollTop: this.timelineScrollEl?.scrollTop ?? 0,
        selectedTag: this.selectedTag,
        selectedLocationCity: this.selectedLocationCity,
        locationDrilled: this.locationDrilled,
      };
      this.stashHomeComposerIfNeeded();
    }
    this.activeThreadKey = threadKey;
    this.draftThreadSource = null;
    this.pendingThreadHighlight = null;
    this.pendingThreadFocusComposer = opts?.focusComposer === true;
    this.enterThreadChrome();

    if (this.threadIndex) {
      this.renderActiveThread();
    } else {
      void this.loadThreadIndex().then(() => {
        if (this.activeThreadKey === threadKey) this.renderActiveThread();
      });
    }
  }

  private openDraftThreadView(source: NonNullable<JournalCaptureView['draftThreadSource']>): void {
    if (this.recordingBusy) {
      notice(t('notice.stopRecordingFirst'));
      return;
    }
    if (!this.isInThreadView()) {
      this.threadReturnState = {
        tab: this.currentTab,
        scrollTop: this.timelineScrollEl?.scrollTop ?? 0,
        selectedTag: this.selectedTag,
        selectedLocationCity: this.selectedLocationCity,
        locationDrilled: this.locationDrilled,
      };
      this.stashHomeComposerIfNeeded();
    }
    this.activeThreadKey = null;
    this.draftThreadSource = source;
    this.pendingThreadHighlight = null;
    this.pendingThreadFocusComposer = true;
    this.enterThreadChrome();
    this.renderActiveThread();
  }

  private buildDraftFollowUpMeta(
    source: NonNullable<JournalCaptureView['draftThreadSource']>,
  ): NonNullable<JournalCaptureView['pendingFollowUp']> {
    const file = this.app.vault.getAbstractFileByPath(source.filePath);
    const rootLinkText = file instanceof TFile
      ? (this.app.metadataCache?.fileToLinktext?.(file, '', true) || file.basename)
      : source.filePath.replace(/\.md$/i, '');
    const rootDate = createMoment(source.dateKey).startOf('day');
    return {
      rootFilePath: source.filePath,
      rootLinkText,
      rootDate,
      existingBlockId: source.meta.blockId,
      sourceLineIndex: source.entry.lineIndex,
      sourceTimestamp: source.entry.timestamp,
      sourceText: source.entry.text,
      preview: this.buildFollowUpPreview(rootDate, source.entry.text),
    };
  }

  private resolveThreadFollowUpMeta(group: ThreadGroup): NonNullable<JournalCaptureView['pendingFollowUp']> {
    const rootAbstract = group.rootFilePath
      ? this.app.vault.getAbstractFileByPath(group.rootFilePath)
      : null;
    let rootLinkText = '';
    if (rootAbstract instanceof TFile) {
      rootLinkText = this.app.metadataCache?.fileToLinktext?.(rootAbstract, '', true) || rootAbstract.basename;
    } else {
      rootLinkText = group.followUps[0]?.meta.followUpTarget?.linkText
        ?? group.rootFilePath.replace(/\.md$/i, '');
    }
    const previewRecord = group.root ?? group.items[0];
    const rootDate = createMoment(previewRecord.dateKey).startOf('day');
    return {
      rootFilePath: group.rootFilePath,
      rootLinkText,
      rootDate,
      existingBlockId: group.rootBlockId,
      sourceLineIndex: previewRecord.lineIndex,
      sourceTimestamp: previewRecord.timestamp,
      sourceText: previewRecord.entry.text,
      preview: this.buildFollowUpPreview(rootDate, previewRecord.entry.text),
    };
  }

  private openThreadLinkExistingModal(group: ThreadGroup | null): void {
    if (this.recordingBusy) {
      notice(t('notice.stopRecordingFirst'));
      return;
    }
    new ThreadLinkExistingModal(this.app, {
      loadCandidates: () => this.collectThreadLinkCandidates(),
      onSelect: candidate => this.linkExistingEntryToThread(group, candidate),
    }).open();
  }

  private async collectThreadLinkCandidates(): Promise<ThreadLinkCandidate[]> {
    await this.loadThreadIndex();
    if (!appHasDailyNotesPluginLoaded()) return [];

    const allNotes = getAllDailyNotes();
    const datedFiles: Array<{ file: TFile; date: Moment }> = [];
    for (const file of Object.values(allNotes)) {
      if (!(file instanceof TFile)) continue;
      const date = getDateFromFile(file, 'day');
      if (date) datedFiles.push({ file, date: date.clone().startOf('day') });
    }
    datedFiles.sort((a, b) => (a.date.isBefore(b.date) ? 1 : -1));

    const currentYear = createMoment().year();
    const candidates: ThreadLinkCandidate[] = [];
    for (const { file, date } of datedFiles) {
      let entries: JournalEntry[] = [];
      try {
        entries = await this.readEntriesFromFile(file);
      } catch (err) {
        console.error('[Spark Memo] thread link candidate read failed', err);
        continue;
      }
      const dateKey = date.format('YYYY-MM-DD');
      const dateShort = date.format(date.year() === currentYear ? 'M/D' : 'YYYY/M/D');
      const sortedEntries = [...entries].sort((a, b) => {
        if (a.timestamp === b.timestamp) return b.lineIndex - a.lineIndex;
        return a.timestamp < b.timestamp ? 1 : -1;
      });
      for (const entry of sortedEntries) {
        const { bodyText, location, threadMeta } = this.prepareEntryDisplay(entry);
        const isDraftRoot = Boolean(
          this.draftThreadSource
          && file.path === this.draftThreadSource.filePath
          && entry.lineIndex === this.draftThreadSource.entry.lineIndex,
        );
        const isAlreadyLinked = isDraftRoot || isEntryAlreadyLinkedInThread(
          this.threadIndex,
          file.path,
          entry.lineIndex,
          threadMeta,
        );
        const cleanPreview = bodyText
          .replace(/!\[\[[^\]]*\]\]/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        const previewText = cleanPreview || t('thread.mediaOnlyPreview');
        const searchHaystack = [
          dateKey,
          dateShort,
          entry.timestamp,
          bodyText,
          location?.name ?? '',
        ].join(' ').toLowerCase();
        candidates.push({
          file,
          filePath: file.path,
          date,
          dateKey,
          timestamp: entry.timestamp,
          entry,
          previewText,
          locationName: location?.name ?? null,
          searchHaystack,
          isAlreadyLinked,
        });
      }
    }
    return candidates;
  }

  private async linkExistingEntryToThread(
    group: ThreadGroup | null,
    candidate: ThreadLinkCandidate,
  ): Promise<boolean> {
    if (!group) {
      const draft = this.draftThreadSource;
      if (!draft) return false;
      if (candidate.filePath === draft.filePath && candidate.entry.lineIndex === draft.entry.lineIndex) {
        notice(t('notice.threadAlreadyLinked'));
        return false;
      }

      try {
        // Validate candidate before writing a block ID to the draft root.
        const preContent = await this.app.vault.read(candidate.file);
        const preSection = findSection(
          preContent,
          this.plugin.settings.targetHeading,
          this.plugin.settings.headingLevel,
        );
        if (!preSection) {
          notice(t('notice.threadLinkTargetMissing'));
          return false;
        }
        const preParsed = parseJournalEntries(
          preContent.slice(preSection.from, preSection.to),
          this.plugin.settings.timestampPattern,
        );
        const preMatched = findMatchingEntry(preParsed, {
          timestamp: candidate.entry.timestamp,
          text: candidate.entry.text,
          lineIndex: candidate.entry.lineIndex,
        });
        if (!preMatched) {
          notice(t('notice.threadLinkTargetMissing'));
          return false;
        }
        const preMeta = extractThreadMetadata(preMatched.text);
        if (
          preMeta.followUpTarget !== null
          || isEntryAlreadyLinkedInThread(this.threadIndex, candidate.filePath, preMatched.lineIndex, preMeta)
        ) {
          notice(t('notice.threadAlreadyLinked'));
          return false;
        }

        const rootAbstract = this.app.vault.getAbstractFileByPath(draft.filePath);
        if (!(rootAbstract instanceof TFile)) {
          notice(t('notice.followUpSourceMissing'));
          return false;
        }
        const rootContent = await this.app.vault.read(rootAbstract);
        const rootSection = findSection(
          rootContent,
          this.plugin.settings.targetHeading,
          this.plugin.settings.headingLevel,
        );
        if (!rootSection) {
          notice(t('notice.followUpSourceMissing'));
          return false;
        }
        const rootParsed = parseJournalEntries(
          rootContent.slice(rootSection.from, rootSection.to),
          this.plugin.settings.timestampPattern,
        );
        const matchedRoot = findMatchingEntry(rootParsed, {
          timestamp: draft.entry.timestamp,
          text: draft.entry.text,
          lineIndex: draft.entry.lineIndex,
        });
        if (!matchedRoot) {
          notice(t('notice.followUpSourceMissing'));
          return false;
        }
        const ensured = ensureEntryBlockIdInSection(rootContent, this.plugin.settings, matchedRoot.lineIndex);
        if (!ensured.blockId) {
          notice(t('notice.followUpSourceMissing'));
          return false;
        }
        if (ensured.changed) {
          await this.app.vault.modify(rootAbstract, ensured.content);
        }

        const rootLinkText = this.app.metadataCache?.fileToLinktext?.(rootAbstract, '', true) || rootAbstract.basename;

        // Re-read candidate file so same-day links include the block ID just written to root.
        const latestCandidateContent = await this.app.vault.read(candidate.file);
        const latestSection = findSection(
          latestCandidateContent,
          this.plugin.settings.targetHeading,
          this.plugin.settings.headingLevel,
        );
        if (!latestSection) {
          notice(t('notice.threadLinkTargetMissing'));
          return false;
        }
        const latestParsed = parseJournalEntries(
          latestCandidateContent.slice(latestSection.from, latestSection.to),
          this.plugin.settings.timestampPattern,
        );
        const matchedCandidate = findMatchingEntry(latestParsed, {
          timestamp: candidate.entry.timestamp,
          text: candidate.entry.text,
          lineIndex: candidate.entry.lineIndex,
        });
        if (!matchedCandidate) {
          notice(t('notice.threadLinkTargetMissing'));
          return false;
        }
        const attached = attachFollowUpToEntryInSection(
          latestCandidateContent,
          this.plugin.settings,
          matchedCandidate.lineIndex,
          { linkText: rootLinkText, blockId: ensured.blockId },
        );
        if (!attached.changed) {
          notice(t(attached.reason === 'already-linked' ? 'notice.threadAlreadyLinked' : 'notice.threadLinkTargetMissing'));
          return false;
        }

        await this.app.vault.modify(candidate.file, attached.content);
        this.activeThreadKey = makeThreadKey(rootAbstract.path, ensured.blockId);
        this.draftThreadSource = null;
        this.pendingThreadHighlight = { dateKey: candidate.dateKey, timestamp: candidate.timestamp };
        this.threadIndex = null;
        await this.loadThreadIndex();
        notice(t('notice.threadLinked'));
        return true;
      } catch (err) {
        console.error('[Spark Memo] link existing entry to draft failed', err);
        notice(t('notice.threadLinkFailed', { error: err instanceof Error ? err.message : String(err) }));
        return false;
      }
    }

    if (group.root && candidate.filePath === group.rootFilePath && candidate.entry.lineIndex === group.root.lineIndex) {
      notice(t('notice.threadAlreadyLinked'));
      return false;
    }

    const followUpMeta = this.resolveThreadFollowUpMeta(group);
    try {
      const content = await this.app.vault.read(candidate.file);
      const section = findSection(
        content,
        this.plugin.settings.targetHeading,
        this.plugin.settings.headingLevel,
      );
      if (!section) {
        notice(t('notice.threadLinkTargetMissing'));
        return false;
      }
      const parsed = parseJournalEntries(
        content.slice(section.from, section.to),
        this.plugin.settings.timestampPattern,
      );
      const matched = findMatchingEntry(parsed, {
        timestamp: candidate.entry.timestamp,
        text: candidate.entry.text,
        lineIndex: candidate.entry.lineIndex,
      });
      if (!matched) {
        notice(t('notice.threadLinkTargetMissing'));
        return false;
      }
      const currentMeta = extractThreadMetadata(matched.text);
      if (
        currentMeta.followUpTarget !== null
        || isEntryAlreadyLinkedInThread(this.threadIndex, candidate.filePath, matched.lineIndex, currentMeta)
      ) {
        notice(t('notice.threadAlreadyLinked'));
        return false;
      }

      const attached = attachFollowUpToEntryInSection(
        content,
        this.plugin.settings,
        matched.lineIndex,
        { linkText: followUpMeta.rootLinkText, blockId: group.rootBlockId },
      );
      if (!attached.changed) {
        notice(t(attached.reason === 'already-linked' ? 'notice.threadAlreadyLinked' : 'notice.threadLinkTargetMissing'));
        return false;
      }

      await this.app.vault.modify(candidate.file, attached.content);
      this.pendingThreadHighlight = { dateKey: candidate.dateKey, timestamp: candidate.timestamp };
      this.threadIndex = null;
      await this.loadThreadIndex();
      notice(t('notice.threadLinked'));
      return true;
    } catch (err) {
      console.error('[Spark Memo] link existing entry failed', err);
      notice(t('notice.threadLinkFailed', { error: err instanceof Error ? err.message : String(err) }));
      return false;
    }
  }

  private renderActiveThread(): void {
    if (!this.isInThreadView()) return;
    // Always move the real composer back home before emptying timelineEl.
    this.restoreInputCardHome();

    const group = this.activeThreadKey !== null
      ? (this.threadIndex?.threads.get(this.activeThreadKey) ?? null)
      : null;
    const draft = this.draftThreadSource;
    const items = group
      ? group.items
      : draft
        ? [{
            filePath: draft.filePath,
            dateKey: draft.dateKey,
            timestamp: draft.entry.timestamp,
            lineIndex: draft.entry.lineIndex,
            entry: draft.entry,
            meta: draft.meta,
            isRoot: true,
          }]
        : [];
    const followUpMeta = group
      ? this.resolveThreadFollowUpMeta(group)
      : draft
        ? this.buildDraftFollowUpMeta(draft)
        : null;

    this.threadTitleEl.empty();
    this.threadTitleEl.createSpan({ text: t('thread.title') });
    this.threadTitleEl.createSpan({
      cls: 'jp-location-item-count',
      text: `${items.length}`,
    });

    this.disposeDays();
    this.timelineEl.empty();
    this.exhausted = true;
    this.markEndOfTimeline();

    if (items.length === 0) {
      this.inputCardEl?.hide();
      this.renderTopLevelMessage(t('thread.empty'));
      return;
    }

    const threadEl = createDiv({ cls: 'jp-timeline-day jp-thread-timeline' });
    const threadScope = new Component();
    threadScope.load();
    const wrapperDay: DaySection = {
      date: createMoment(items[0].dateKey).startOf('day'),
      el: threadEl,
      scope: threadScope,
      filePath: null,
    };

    const currentYear = createMoment().year();
    const highlight = this.pendingThreadHighlight;
    let highlightTargetRow: HTMLElement | null = null;
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      const itemDate = createMoment(item.dateKey).startOf('day');
      const itemDay: DaySection = {
        date: itemDate,
        el: threadEl,
        scope: threadScope,
        filePath: item.filePath,
      };
      const row = threadEl.createDiv({ cls: 'jp-timeline-entry' });
      if (highlight && highlight.dateKey === item.dateKey && highlight.timestamp === item.timestamp) {
        highlightTargetRow = row;
      }
      const dot = row.createDiv({ cls: 'jp-timeline-dot' });
      if (idx === 0) {
        dot.addClass('jp-timeline-dot--latest');
      }

      const head = row.createDiv({ cls: 'jp-timeline-entry-head' });
      const dateLabel = itemDate.format(itemDate.year() === currentYear ? 'M/D' : 'YYYY/M/D');
      head.createSpan({ cls: 'jp-timestamp', text: `${dateLabel} ${item.timestamp}` });

      const { bodyText, location } = this.prepareEntryDisplay(item.entry);
      if (location) this.renderLocationChip(head, itemDay, item.entry, location);

      const jumpBtn = head.createEl('button', {
        cls: 'jp-timeline-open-btn jp-thread-jump-btn',
        attr: { type: 'button', 'aria-label': t('capture.jumpToDay') },
      });
      setIcon(jumpBtn, 'crosshair');
      jumpBtn.addEventListener('click', (evt: MouseEvent) => {
        evt.stopPropagation();
        this.markObservedToday();
        this.currentDate = itemDate.clone();
        this.switchTab('capture');
      });

      const bubble = row.createDiv({ cls: 'jp-timeline-bubble' });
      void this.renderEntryBody(bodyText, bubble, item.filePath, threadScope).then(() => {
        this.applyImageGrid(bubble);
        this.attachImagePreviews(bubble);
        this.renderFileEmbedCards(bubble);
        this.attachTagClickHandlers(bubble);
      });

      this.registerEntryMenu(itemDay, item.entry, row, head, bubble);
    }

    this.pendingFollowUp = followUpMeta;
    this.renderFollowUpPill?.();
    if (this.inputCardEl) {
      const composerSlot = threadEl.createDiv({ cls: 'jp-thread-composer-slot' });
      this.inputCardEl.addClass('jp-capture-card--in-thread');
      this.inputCardEl.show();
      composerSlot.appendChild(this.inputCardEl);
      this.zenBtn?.hide();
      this.syncComposerCompactState?.();
    }

    const footer = threadEl.createDiv({ cls: 'jp-thread-footer-actions' });
    const linkExistingBtn = footer.createEl('button', {
      cls: 'jp-thread-footer-btn',
      attr: { type: 'button' },
    });
    setIcon(linkExistingBtn.createSpan({ cls: 'jp-thread-footer-btn-icon' }), 'link');
    linkExistingBtn.createSpan({ text: t('thread.linkExisting') });
    linkExistingBtn.addEventListener('click', () => {
      this.openThreadLinkExistingModal(group);
    });

    this.timelineEl.appendChild(threadEl);
    this.days.push(wrapperDay);
    this.capturePlaceholder?.sync();
    if (this.pendingThreadFocusComposer) {
      this.pendingThreadFocusComposer = false;
      this.focusComposer();
      this.syncComposerCompactState?.();
      this.inputCardEl?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    } else if (highlightTargetRow) {
      const target = highlightTargetRow;
      target.addClass('jp-timeline-entry--just-added');
      this.pendingThreadHighlight = null;
      target.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    } else if (this.timelineScrollEl) {
      this.timelineScrollEl.scrollTop = 0;
    }
  }

  private async closeThreadView(): Promise<void> {
    if (this.textareaEl && this.hasUnsavedComposerContent()) {
      if (!(await this.confirmDiscardIfDirty())) return;
    }
    const state = this.threadReturnState;
    this.clearThreadViewState();

    const targetTab = state?.tab ?? this.currentTab;
    this.currentTab = targetTab;
    this.updateOnThisDayBarVisibility();
    this.syncTimelineLayoutMode();
    this.captureTabBtn?.toggleClass('is-active', targetTab === 'capture');
    this.searchTabBtn?.toggleClass('is-active', targetTab === 'search');
    this.statsTabBtn?.toggleClass('is-active', targetTab === 'stats');
    this.locationTabBtn?.toggleClass('is-active', targetTab === 'location');
    this.tagAggTabBtn?.toggleClass('is-active', targetTab === 'tag');

    if (targetTab === 'search') {
      this.capturePaneEl?.show();
      this.statsPaneEl?.hide();
      this.inputCardEl?.hide();
      this.searchBarEl?.show();
      this.locationBarEl?.hide();
      this.tagAggBarEl?.hide();
      this.searchActive = true;
      const done =
        this.searchQuery.length > 0
          ? this.runSearch(this.searchQuery)
          : this.showSearchRewind({ rerollRandom: false });
      void done.then(() => {
        if (this.timelineScrollEl && state) this.timelineScrollEl.scrollTop = state.scrollTop;
      });
      return;
    }

    if (targetTab === 'location') {
      this.capturePaneEl?.show();
      this.statsPaneEl?.hide();
      this.inputCardEl?.hide();
      this.searchBarEl?.hide();
      this.locationBarEl?.show();
      this.tagAggBarEl?.hide();
      void this.loadLocationIndex().then(() => {
        if (this.currentTab !== 'location' || this.isInThreadView()) return;
        if (state?.selectedLocationCity) {
          this.selectLocationCity(state.selectedLocationCity);
        } else if (state?.locationDrilled) {
          this.backFromLocationDrill();
        } else if (this.locationViewMode === 'map') {
          this.renderLocationMap();
        } else {
          this.renderLocationList();
        }
        if (this.timelineScrollEl && state) this.timelineScrollEl.scrollTop = state.scrollTop;
      });
      return;
    }

    if (targetTab === 'tag') {
      this.capturePaneEl?.show();
      this.statsPaneEl?.hide();
      this.inputCardEl?.hide();
      this.searchBarEl?.hide();
      this.locationBarEl?.hide();
      this.tagAggBarEl?.show();
      if (state?.selectedTag) {
        const tag = state.selectedTag;
        void this.loadTagIndex().then(() => {
          if (this.currentTab !== 'tag' || this.isInThreadView()) return;
          this.selectTag(tag);
          if (this.timelineScrollEl) this.timelineScrollEl.scrollTop = state.scrollTop;
        });
      } else {
        void this.ensureTagIndexAndRenderList().then(() => {
          if (this.timelineScrollEl && state) this.timelineScrollEl.scrollTop = state.scrollTop;
        });
      }
      return;
    }

    if (targetTab === 'stats') {
      this.capturePaneEl?.hide();
      this.statsPaneEl?.show();
      this.inputCardEl?.show();
      this.searchBarEl?.hide();
      this.locationBarEl?.hide();
      this.tagAggBarEl?.hide();
      return;
    }

    this.capturePaneEl?.show();
    this.statsPaneEl?.hide();
    this.inputCardEl?.show();
    this.capturePlaceholder?.sync();
    this.searchBarEl?.hide();
    this.locationBarEl?.hide();
    this.tagAggBarEl?.hide();
    void this.fullRebuild().then(() => {
      if (this.timelineScrollEl && state) this.timelineScrollEl.scrollTop = state.scrollTop;
    });
  }

  /** Debounced reload, used in response to vault mutations. */
  private scheduleStatsRefresh() {
    // Only refresh if the user has at least opened the tab once. Otherwise
    // every memo save would do hidden work the user never sees.
    if (this.statsPaneEl.childElementCount === 0) return;
    if (this.statsRefreshTimer !== null) {
      window.clearTimeout(this.statsRefreshTimer);
    }
    this.statsRefreshTimer = window.setTimeout(() => {
      this.statsRefreshTimer = null;
      void this.loadAllStats();
    }, 300);
  }

  /**
   * Marks the year a daily-note file belongs to as needing a rescan on the
   * next `loadAllStats` pass. A no-op once a full rescan (`dirtyYears ===
   * null`) is already pending — no point tracking individual years then.
   */
  private markStatsDirtyForFile(file: TFile): void {
    if (this.dirtyYears === null) return;
    const d = getDateFromFile(file, 'day');
    if (d) this.dirtyYears.add(d.year());
  }

  /**
   * Load + render stats across every year of journal history in the vault.
   *
   * Only years listed in `dirtyYears` are actually re-read from disk; every
   * other year reuses its cached `YearStats` / city set from the previous
   * pass. `dirtyYears === null` forces a full rescan (first load, or after a
   * rename we can't attribute to one year).
   */
  private async loadAllStats(): Promise<void> {
    if (this.statsLoading) return;
    this.statsLoading = true;

    const prevScrollTop = this.statsBodyEl?.scrollTop ?? 0;
    const silentRefresh = this.allYearStats.size > 0;
    if (!silentRefresh) {
      this.renderStatsLoading();
    }

    try {
      if (!appHasDailyNotesPluginLoaded()) {
        this.renderStatsError(t('notice.dailyNotesRequired'));
        return;
      }

      const yearsToScan = this.dirtyYears;

      const all = getAllDailyNotes();
      const yearMap = new Map<number, Array<{ key: string; sectionText: string }>>();
      const yearCitiesUpdate = new Map<number, Set<string>>();

      for (const file of Object.values(all)) {
        if (!(file instanceof TFile)) continue;
        const d = getDateFromFile(file, 'day');
        if (!d) continue;
        const year = d.year();
        // Cheap to determine (no disk read) — only years actually touched
        // since the last pass get the expensive cachedRead below.
        if (yearsToScan !== null && !yearsToScan.has(year)) continue;
        const key = d.format('YYYY-MM-DD');

        let sectionText = '';
        try {
          const content = await this.app.vault.cachedRead(file);
          const section = findSection(
            content,
            this.plugin.settings.targetHeading,
            this.plugin.settings.headingLevel,
          );
          if (section) {
            sectionText = content.slice(section.from, section.to);
          }
        } catch (err) {
          console.error('[Spark Memo] stats read failed', file.path, err);
        }

        const dayInputs = yearMap.get(year) ?? [];
        dayInputs.push({ key, sectionText });
        yearMap.set(year, dayInputs);

        const citySet = yearCitiesUpdate.get(year) ?? new Set<string>();
        for (const m of sectionText.matchAll(LOCATION_TAG_RE_GLOBAL)) citySet.add(m[1]);
        yearCitiesUpdate.set(year, citySet);
      }

      // Years we actually rescanned this pass — full rescan means every year
      // present in the vault; otherwise just the previously-dirty ones.
      const rescannedYears = yearsToScan === null ? [...yearMap.keys()] : [...yearsToScan];
      for (const year of rescannedYears) {
        const dayInputs = yearMap.get(year);
        if (!dayInputs || dayInputs.length === 0) {
          // Last daily note for this year is gone — drop it from the cache
          // rather than leaving stale (or zeroed) stats behind.
          this.allYearStats.delete(year);
          this.yearCities.delete(year);
          continue;
        }
        const ys = computeYearStats(year, dayInputs, this.plugin.settings.timestampPattern);
        this.allYearStats.set(year, ys);
        this.yearCities.set(year, yearCitiesUpdate.get(year) ?? new Set());
      }
      this.dirtyYears = new Set();

      // Merge distinct cities across every cached year.
      const allCities = new Set<string>();
      for (const set of this.yearCities.values()) {
        for (const name of set) allCities.add(name);
      }
      this.statsLocationCount = allCities.size;

      // Compute all-time stats
      this.allTimeStats = computeAllTimeStats([...this.allYearStats.values()]);

      this.renderStatsContent();
      if (silentRefresh && this.statsBodyEl) {
        this.statsBodyEl.scrollTop = prevScrollTop;
      }
    } catch (err) {
      console.error('[Spark Memo] stats load failed', err);
      this.renderStatsError(t('stats.loadFailed', { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      this.statsLoading = false;
    }
  }

  /**
   * Scan every daily note in `year` and return per-day raw journal-section text.
   *
   * The stats layer works off raw section text (not parsed entries) so we
   * can count plain-paragraph memos from older journals that never used the
   * `- HH:MM ...` convention. Days whose section is empty (or whose file
   * has no `## Journal` heading at all) still appear in the result with an
   * empty string, so the heatmap can render them as level-0.
   */
  private renderStatsLoading() {
    this.statsBodyEl.empty();
    const loading = this.statsBodyEl.createDiv({ cls: 'jp-stats-loading' });
    loading.createDiv({ cls: 'jp-stats-spinner' });
    loading.createDiv({
      text: t('stats.loadingData'),
      cls: 'jp-stats-loading-text',
    });
  }

  private renderStatsError(msg: string) {
    this.statsBodyEl.empty();
    this.statsBodyEl.createDiv({ cls: 'jp-stats-empty', text: msg });
  }

  private renderStatsContent() {
    this.statsBodyEl.empty();
    const allTime = this.allTimeStats;
    if (!allTime) return;

    // ── All-time hero ────────────────────────────────────────────────────
    const hero = this.statsBodyEl.createDiv({ cls: 'jp-stats-hero' });
    const top = hero.createDiv({ cls: 'jp-stats-hero-top' });

    const numLine = top.createDiv({ cls: 'jp-stats-hero-number' });
    const formatted = formatWordCount(allTime.totalWords, currentLocale());
    const largeNumberUnit = LANGUAGE_PROFILES[currentLocale()].largeNumberUnit;
    if (largeNumberUnit && formatted.endsWith(` ${largeNumberUnit}`)) {
      const [num, unit] = formatted.split(' ');
      numLine.createSpan({ cls: 'jp-stats-hero-num', text: num });
      numLine.createSpan({ cls: 'jp-stats-hero-unit', text: unit });
    } else {
      numLine.createSpan({ cls: 'jp-stats-hero-num', text: formatted });
      numLine.createSpan({ cls: 'jp-stats-hero-unit', text: t('stats.unit.words') });
    }

    const sub = top.createDiv({ cls: 'jp-stats-hero-sub' });
    const firstYear = allTime.yearsWithData[0];
    const lastYear = allTime.yearsWithData[allTime.yearsWithData.length - 1];
    const yearsStr = allTime.yearsWithData.length === 0
      ? t('stats.noData')
      : firstYear === lastYear
        ? t('stats.allRecordsSingleYear', { year: String(firstYear) })
        : t('stats.allRecordsYearRange', { first: String(firstYear), last: String(lastYear) });
    sub.createSpan({ text: yearsStr });

    const grid = hero.createDiv({ cls: 'jp-stats-hero-kpis' });
    this.makeStatsKPI(grid, 'file-text', `${allTime.writingDays}`, t('stats.unit.days'), t('stats.writingDays'));
    this.makeStatsKPI(grid, 'pencil', `${allTime.totalEntries}`, t('stats.unit.entries'), t('stats.totalEntries'));
    this.makeStatsKPI(grid, 'flame', `${allTime.longestStreak}`, t('stats.unit.days'), t('stats.longestStreak'));
    this.makeStatsKPI(grid, 'map-pin', `${this.statsLocationCount}`, t('stats.unit.places'), t('stats.visitedLocations'));

    // ── Per-year heatmaps ─────────────────────────────────────────────────
    // `allYearStats` includes any year with at least one daily-note *file*
    // (even one whose journal section is empty — e.g. an auto-created blank
    // note). Only years with actual writing belong here, so filter down to
    // `yearsWithData` — the same "has content" check `computeAllTimeStats`
    // already applied.
    const yearsWithData = new Set(allTime.yearsWithData);
    const years = [...this.allYearStats.keys()]
      .filter(year => yearsWithData.has(year))
      .sort((a, b) => b - a);
    for (const year of years) {
      const ys = this.allYearStats.get(year);
      this.renderStatsHeatmapSection(year, ys);
    }
  }

  private makeStatsKPI(
    parent: HTMLElement,
    icon: string,
    value: string,
    unit: string,
    label: string,
  ) {
    const card = parent.createDiv({ cls: 'jp-stats-kpi-card' });
    const iconEl = card.createDiv({ cls: 'jp-stats-kpi-icon' });
    setIcon(iconEl, icon);
    const row = card.createDiv({ cls: 'jp-stats-kpi-row' });
    row.createSpan({ cls: 'jp-stats-kpi-value', text: value });
    if (unit) row.createSpan({ cls: 'jp-stats-kpi-unit', text: unit });
    card.createDiv({ cls: 'jp-stats-kpi-label', text: label });
  }

  private renderStatsHeatmapSection(year: number, stats: YearStats) {
    const section = this.statsBodyEl.createDiv({ cls: 'jp-stats-heatmap-section' });

    const header = section.createDiv({ cls: 'jp-stats-heatmap-header' });
    header.createDiv({ cls: 'jp-stats-heatmap-title', text: t('stats.yearLabel', { year: String(year) }) });

    this.renderStatsHeatmap(
      section.createDiv({ cls: 'jp-stats-heatmap-wrap' }),
      stats,
    );

    // Legend
    const legend = section.createDiv({ cls: 'jp-stats-legend' });
    legend.createSpan({ cls: 'jp-stats-legend-label', text: t('stats.legendLess') });
    for (let l = 0; l <= 4; l++) {
      legend.createDiv({ cls: `jp-stats-cell level-${l}` });
    }
    legend.createSpan({ cls: 'jp-stats-legend-label', text: t('stats.legendMore') });

    // Footer summary
    const footer = section.createDiv({ cls: 'jp-stats-footer' });
    const locale = currentLocale();
    footer.setText(
      t('stats.footerSummary', {
        days: String(stats.writingDays),
        words: stats.totalWords.toLocaleString(LANGUAGE_PROFILES[locale].numberLocale, {
          useGrouping: locale !== 'zh' && locale !== 'zh-TW',
        }),
        entries: String(stats.totalEntries),
      }) + (stats.totalAudios > 0 ? t('stats.footerAudioSuffix', { count: String(stats.totalAudios) }) : ''),
    );
  }

  private renderStatsHeatmap(parent: HTMLElement, stats: YearStats) {
    const year = stats.year;
    const today = createMoment().startOf('day');

    // All days of the year (date + per-day counts).
    const allDays: { date: Moment; entryCount: number; wordCount: number }[] = [];
    const start = createMoment({ year, month: 0, day: 1 }).startOf('day');
    const end = createMoment({ year, month: 11, day: 31 }).startOf('day');
    for (let d = start.clone(); d.isSameOrBefore(end); d.add(1, 'day')) {
      const ds = stats.dailyMap.get(d.format('YYYY-MM-DD'));
      allDays.push({
        date: d.clone(),
        entryCount: ds?.entryCount ?? 0,
        wordCount: ds?.wordCount ?? 0,
      });
    }

    // Pad to a Monday-start grid. Sunday (0) becomes index 6, Monday (1)
    // becomes 0, etc. Matches the "一/三/五" weekday labels.
    const firstDow = allDays[0].date.day();
    const startPad = firstDow === 0 ? 6 : firstDow - 1;
    const paddedDays: (typeof allDays[number] | null)[] = [
      ...new Array<null>(startPad).fill(null),
      ...allDays,
    ];
    const totalWeeks = Math.ceil(paddedDays.length / 7);

    // First week each month appears in (for the month-label row).
    const monthWeek: Record<number, number> = {};
    for (let w = 0; w < totalWeeks; w++) {
      for (let dow = 0; dow < 7; dow++) {
        const item = paddedDays[w * 7 + dow];
        if (!item) continue;
        const mo = item.date.month();
        if (!(mo in monthWeek)) monthWeek[mo] = w;
      }
    }

    const inner = parent.createDiv({ cls: 'jp-stats-heatmap-inner' });

    // Weekday labels column
    const labelsCol = inner.createDiv({ cls: 'jp-stats-daylabels' });
    const dayLabels: Record<number, string> = { 0: t('stats.weekdayMon'), 2: t('stats.weekdayWed'), 4: t('stats.weekdayFri') };
    for (let i = 0; i < 7; i++) {
      labelsCol.createDiv({ cls: 'jp-stats-daylabel', text: dayLabels[i] ?? '' });
    }

    const rightCol = inner.createDiv({ cls: 'jp-stats-heatmap-right' });

    // Month-label row
    const monthRow = rightCol.createDiv({ cls: 'jp-stats-monthrow' });
    for (let w = 0; w < totalWeeks; w++) {
      const entry = Object.entries(monthWeek).find(([, wk]) => wk === w);
      const monthLabel = entry
        ? createMoment().locale(LANGUAGE_PROFILES[currentLocale()].momentLocale)
          .month(Number(entry[0])).format(LANGUAGE_PROFILES[currentLocale()].heatmapMonthFormat)
        : '';
      monthRow.createDiv({ cls: 'jp-stats-monthlabel', text: monthLabel });
    }

    // Cell grid
    const grid = rightCol.createDiv({ cls: 'jp-stats-grid' });

    for (let w = 0; w < totalWeeks; w++) {
      const col = grid.createDiv({ cls: 'jp-stats-col' });
      for (let dow = 0; dow < 7; dow++) {
        const item = paddedDays[w * 7 + dow];
        if (!item) {
          col.createDiv({ cls: 'jp-stats-cell is-empty' });
          continue;
        }
        const { date, entryCount, wordCount } = item;
        const level = getHeatmapLevel(entryCount);
        const isToday = date.isSame(today, 'day');
        const isFuture = date.isAfter(today, 'day');
        const classes =
          `jp-stats-cell level-${level}` +
          (isToday ? ' is-today' : '') +
          (isFuture ? ' is-future' : '');
        const cell = col.createDiv({ cls: classes });

        const label = date.clone().locale(LANGUAGE_PROFILES[currentLocale()].momentLocale).format(t('stats.cellDateFormat'));
        if (entryCount > 0) {
          cell.setAttr('title', t('stats.cellTitleWithData', { date: label, entries: String(entryCount), words: String(wordCount) }));
        } else {
          cell.setAttr('title', isFuture ? label : t('stats.cellTitleNoData', { date: label }));
        }

        if (!isFuture) {
          cell.addEventListener('click', () => {
            this.markObservedToday();
            this.currentDate = date.clone().startOf('day');
            if (this.currentTab === 'capture') {
              void this.fullRebuild();
            } else {
              this.switchTab('capture');
            }
          });
        }
      }
    }
  }

  /** Add a locate button to the right side of a day header card, jumping to that day in the capture timeline. */
  private addOpenNoteBtn(headerCard: HTMLElement, day: DaySection) {
    if (!day.filePath) return;
    const btn = headerCard.createEl('button', {
      cls: 'jp-timeline-open-btn',
      attr: { 'aria-label': t('capture.jumpToDay') },
    });
    setIcon(btn, 'crosshair');
    btn.addEventListener('click', () => {
      this.markObservedToday();
      this.currentDate = day.date.clone().startOf('day');
      if (this.currentTab === 'capture') {
        void this.fullRebuild();
      } else {
        this.switchTab('capture');
      }
    });
  }

  // ── Mobile toolbar auto-hide ────────────────────────────────────────────

  /**
   * On mobile, hide Obsidian's bottom toolbar (`.mobile-toolbar`) when the
   * user scrolls down (looking at older entries) and reveal it when they
   * scroll up. Restores the toolbar on view close so we never leave it in
   * a hidden state when the user navigates away.
   */
  private setupMobileToolbarAutoHide() {
    if (!Platform.isMobile) return;
    const scroller = this.timelineScrollEl;
    if (!scroller) return;

    this.scrollEl = scroller;
    this.lastScrollTop = scroller.scrollTop;

    this.onScrollBound = () => {
      const top = scroller.scrollTop;
      const delta = top - this.lastScrollTop;

      if (Math.abs(delta) < this.scrollDeltaThreshold) return;

      // Always show near the top — feels less abrupt when the user lands
      // back on today's entries.
      if (top <= 8) {
        this.setToolbarHidden(false);
      } else if (delta > 0) {
        // Scrolling down → hide
        this.setToolbarHidden(true);
      } else {
        // Scrolling up → show
        this.setToolbarHidden(false);
      }

      this.lastScrollTop = top;
    };

    scroller.addEventListener('scroll', this.onScrollBound, { passive: true });
  }

  private teardownMobileToolbarAutoHide() {
    if (this.scrollEl && this.onScrollBound) {
      this.scrollEl.removeEventListener('scroll', this.onScrollBound);
    }
    this.scrollEl = null;
    this.onScrollBound = null;
    // Always restore on close — never leave the user without their toolbar.
    this.setToolbarHidden(false);
  }

  private setToolbarHidden(hidden: boolean) {
    activeDocument.body.toggleClass('jp-hide-mobile-toolbar', hidden);
  }

  // ── Entry context menu (copy / edit / delete) ────────────────────────────

  private registerEntryMenu(
    day: DaySection, entry: JournalEntry, row: HTMLElement, head: HTMLElement, bubble: HTMLElement,
  ): void {
    const className = 'jp-entry-menu-target';
    const canOpen = () => this.memoTextSelection?.bubble !== bubble;
    const open = (event: MouseEvent) => {
      this.memoTextSelection?.clear();
      return this.openEntryMenu(event, day, entry, bubble);
    };
    if (Platform.isMobile) {
      day.scope.register(() => {
        if (this.memoTextSelection?.bubble === bubble) this.memoTextSelection.clear();
      });
    }
    if (Platform.isIosApp && Platform.isPhone) {
      // Obsidian's own long-press event is the path verified on iPhone.
      row.classList.add('jp-entry-native-menu');
      let activeMenu: Menu | undefined;
      const openNativeMenu = (event: MouseEvent) => {
        if (!canOpen()) return;
        event.preventDefault();
        const menu = open(event);
        activeMenu = menu;
        bubble.classList.add(className);
        // Keep Obsidian in charge of touch handling and menu dismissal.
        menu.onHide(() => {
          if (activeMenu !== menu) return;
          activeMenu = undefined;
          bubble.classList.remove(className);
        });
      };
      head.addEventListener('contextmenu', openNativeMenu);
      bubble.addEventListener('contextmenu', openNativeMenu);
      day.scope.register(() => {
        head.removeEventListener('contextmenu', openNativeMenu);
        bubble.removeEventListener('contextmenu', openNativeMenu);
        row.classList.remove('jp-entry-native-menu');
        bubble.classList.remove(className);
        activeMenu?.hide();
        activeMenu = undefined;
      });
      return;
    }
    day.scope.register(bindMobileMenu(row, {
      mobile: Platform.isMobile, className, highlight: bubble, open, canOpen,
    }));
  }

  private selectMemoText(bubble: HTMLElement): void {
    const doc = bubble.ownerDocument;
    const selection = doc.getSelection();
    if (!bubble.isConnected || !selection) return;
    this.memoTextSelection?.clear();

    const inBubble = () => bubble.contains(selection.anchorNode) && bubble.contains(selection.focusNode);
    const clear = () => {
      doc.removeEventListener('selectionchange', onSelectionChange);
      bubble.classList.remove('jp-entry-selecting-text');
      this.memoTextSelection = undefined;
      if (inBubble()) selection.removeAllRanges();
    };
    const onSelectionChange = () => {
      if (selection.isCollapsed || !inBubble()) clear();
    };

    bubble.classList.add('jp-entry-selecting-text');
    const range = doc.createRange();
    range.selectNodeContents(bubble);
    selection.removeAllRanges();
    selection.addRange(range);
    this.memoTextSelection = { bubble, clear };
    doc.addEventListener('selectionchange', onSelectionChange);
  }

  /**
   * Build and show the right-click / long-press context menu for one entry.
   * Items shown:
   *   - 复制                — copies the raw markdown body to clipboard
   *   - 选择文本            — selects the rendered body on mobile
   *   - 编辑                — loads the entry's text back into the input box
   *   - 删除 memo           — deletes only the entry line(s) from the daily note
   *   - 仅删除录音文件       — keeps the memo text, trashes audio + strips ![[..]]
   *
   * The audio-related item is only added when the entry actually
   * embeds at least one audio attachment (`![[*.m4a]]` etc.).
   */
  private openEntryMenu(evt: MouseEvent, day: DaySection, entry: JournalEntry, bubble: HTMLElement) {
    const menu = new Menu();
    const audioPaths = extractAudioEmbeds(entry.text);

    menu.addItem(item =>
      item
        .setTitle(t('capture.menuCopy'))
        .setIcon('copy')
        .onClick(() => {
          void this.copyEntry(entry);
        }),
    );

    if (Platform.isMobile && bubble.textContent?.trim()) {
      menu.addItem(item =>
        item
          .setTitle(t('capture.menuSelectText'))
          .setIcon('text-select')
          .onClick(() => this.selectMemoText(bubble)),
      );
    }

    menu.addItem(item =>
      item
        .setTitle(t('capture.menuEdit'))
        .setIcon('pencil')
        .onClick(() => {
          void this.startEdit(day, entry);
        }),
    );

    if (day.filePath) {
      menu.addItem(item =>
        item
          .setTitle(t('capture.menuFollowUp'))
          .setIcon('corner-down-right')
          .onClick(() => {
            void this.startFollowUp(day, entry);
          }),
      );
    }

    menu.addItem(item =>
      item
        .setTitle(t('shareCard.menuAction'))
        .setIcon('share-2')
        .onClick(() => {
          new ShareCardModal(this.app, {
            date: day.date,
            timestamp: entry.timestamp,
            text: entry.text,
            sourcePath: day.filePath ?? '',
            accentColor: this.plugin.settings.timestampColor,
          }).open();
        }),
    );

    if (day.filePath) {
      const targetPath = day.filePath;
      menu.addItem(item =>
        item
          .setTitle(t('capture.jumpToSource'))
          .setIcon('external-link')
          .onClick(() => {
            void this.openEntryAtLine(targetPath, entry);
          }),
      );
    }

    // Only when the personal hook is on and Koda is installed/enabled on desktop or mobile.
    if (
      this.plugin.settings.sendToMyClaudianEnabled &&
      isMyClaudianAvailable(this.app)
    ) {
      menu.addItem(item =>
        item
          .setTitle(t('capture.menuSendToMyClaudian'))
          .setIcon('message-circle')
          .onClick(() => {
            void openMemoInMyClaudian(this.app, {
              timestamp: entry.timestamp,
              date: day.date.format('YYYY-MM-DD'),
              text: entry.text,
              notePath: day.filePath,
            });
          }),
      );
    }

    menu.addSeparator();

    menu.addItem(item =>
      item
        .setTitle(t('capture.menuDeleteMemo'))
        .setIcon('trash-2')
        .onClick(() => {
          const mode: DeleteMode = audioPaths.length > 0 ? 'memo+audio' : 'memo';
          this.confirmAndDelete(day, entry, mode, audioPaths);
        }),
    );

    if (audioPaths.length > 0) {
      menu.addItem(item =>
        item
          .setTitle(
            audioPaths.length === 1
              ? t('capture.menuDeleteAudioOnlySingle')
              : t('capture.menuDeleteAudioOnlyMulti', { count: String(audioPaths.length) }),
          )
          .setIcon('mic-off')
          .onClick(() => {
            this.confirmAndDelete(day, entry, 'audio-only', audioPaths);
          }),
      );
    }

    menu.showAtMouseEvent(evt);
    return menu;
  }

  /** Copy the raw markdown body of the entry (without `- HH:MM` prefix or hidden thread markers). */
  private async copyEntry(entry: JournalEntry): Promise<void> {
    try {
      await navigator.clipboard.writeText(extractThreadMetadata(entry.text).cleanText);
      notice(t('notice.copied'));
    } catch (err) {
      console.error('[Spark Memo] copy failed', err);
      notice(t('notice.copyFailed', { error: err instanceof Error ? err.message : String(err) }));
    }
  }

  /**
   * Show a confirmation modal listing what will be deleted, then execute
   * the deletion on confirm.
   *
   * Audio files are moved to Obsidian's configured trash via
   * `fileManager.trashFile` so they remain recoverable regardless of which
   * mode is picked.
   */
  private confirmAndDelete(
    day: DaySection,
    entry: JournalEntry,
    mode: DeleteMode,
    audioPaths: string[],
  ) {
    const run = () => {
      void this.executeDelete(day, entry, mode, audioPaths);
    };

    new DeleteConfirmModal(this.app, {
      title:
        mode === 'memo'
          ? t('capture.menuDeleteMemo')
          : mode === 'memo+audio'
            ? t('capture.deleteMemoAndAudioTitle')
            : t('capture.deleteAudioOnlyTitle'),
      preview: this.buildEntryPreview(entry),
      timestamp: entry.timestamp,
      audioPaths: mode === 'memo' ? [] : audioPaths,
      mode,
      onConfirm: run,
    }).open();
  }

  /** Compact preview text for the confirm modal (≤ 80 chars, single line). */
  private buildEntryPreview(entry: JournalEntry): string {
    const raw = extractThreadMetadata(entry.text).cleanText.replace(/\s+/g, ' ').trim();
    return raw.length > 80 ? raw.slice(0, 80) + '…' : raw;
  }

  /**
   * Perform the actual deletion. Rewrites the daily note via
   * `vault.modify`, then (when relevant) trashes audio files. Audio
   * failures are logged but don't roll back the text deletion — they're
   * independent pieces of state and the user explicitly opted into both.
   *
   * Modes:
   *   - 'memo'       : drop entry head + continuation lines
   *   - 'memo+audio' : same as above, plus trash audio files
   *   - 'audio-only' : keep memo text but strip ![[...]] audio embeds,
   *                    plus trash audio files
   */
  private async executeDelete(
    day: DaySection,
    entry: JournalEntry,
    mode: DeleteMode,
    audioPaths: string[],
  ): Promise<void> {
    if (!day.filePath) {
      notice(t('notice.journalFileNotFound'));
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(day.filePath);
    if (!(file instanceof TFile)) {
      notice(t('notice.journalFileNotFound'));
      return;
    }

    try {
      const content = await this.app.vault.read(file);
      const next =
        mode === 'audio-only'
          ? removeAudioEmbedsFromEntry(content, this.plugin.settings, entry.lineIndex)
          : deleteEntryFromSection(content, this.plugin.settings, entry.lineIndex);
      if (next === content) {
        // No-op means our lineIndex no longer matches a head line — the file
        // changed under us. Refresh and bail rather than mangling content.
        notice(t('notice.journalChangedRetry'));
        await this.refreshDay(day);
        return;
      }
      await this.app.vault.modify(file, next);
      if (
        mode !== 'audio-only'
        && this.editingEntry
        && this.editingEntry.day.filePath === day.filePath
        && this.editingEntry.entry.lineIndex === entry.lineIndex
      ) {
        this.cancelEdit();
      }
    } catch (err) {
      console.error('[Spark Memo] delete entry failed', err);
      notice(t('notice.deleteFailed', { error: err instanceof Error ? err.message : String(err) }));
      return;
    }

    // Trash embedded audio files when the mode calls for it.
    const trashAudio = mode === 'memo+audio' || mode === 'audio-only';
    let trashed = 0;
    let missing = 0;
    if (trashAudio) {
      for (const path of audioPaths) {
        const af = this.app.vault.getAbstractFileByPath(path);
        if (!(af instanceof TFile)) {
          missing++;
          continue;
        }
        try {
          await this.app.fileManager.trashFile(af);
          trashed++;
        } catch (err) {
          console.error(`[Spark Memo] trash audio failed: ${path}`, err);
        }
      }
    }

    // Only surface a toast when audio cleanup did not fully succeed; normal
    // deletions already reflect immediately in the timeline.
    if (mode === 'memo+audio' && trashed < audioPaths.length) {
      if (missing === audioPaths.length) {
        notice(t('notice.memoDeletedAudioMissing'));
      } else {
        notice(t('notice.memoDeletedAudioPartial', { trashed: String(trashed), total: String(audioPaths.length) }));
      }
    } else if (mode === 'audio-only' && trashed < audioPaths.length) {
      if (missing === audioPaths.length) {
        notice(t('notice.audioLinkRemovedMissing'));
      } else {
        notice(t('notice.audioLinkRemovedPartial', { trashed: String(trashed), total: String(audioPaths.length) }));
      }
    }
  }

  // ── Submit / write path ─────────────────────────────────────────────────

  private async handleSubmit(): Promise<void> {
    if (this.isSubmitting || this.recordingBusy || this.inputComposing || this.processingImages.length > 0) return;
    const text = this.textareaEl.value;
    if (
      text.trim().length === 0
      && this.pendingImages.length === 0
      && this.pendingAudio.length === 0
      && this.pendingFiles.length === 0
    ) return;

    const locationTag = this.pendingLocation
      ? ` [${this.pendingLocation.name ?? t('location.placeholder')}](geo:${this.pendingLocation.latitude.toFixed(6)},${this.pendingLocation.longitude.toFixed(6)})`
      : '';
    const bodyText = locationTag ? `${text}${locationTag}` : text;

    const embeds = [
      ...this.pendingImages.map(file => `![[${file.path}]]`),
      ...this.pendingFiles.map(file => `![[${file.path}]]`),
      ...this.pendingAudio.map(a => `![[${a.file.path}]]`),
    ].join(' ');
    const raw = embeds
      ? (bodyText.trim().length > 0 ? `${bodyText}\n${embeds}` : embeds)
      : bodyText;

    if (!appHasDailyNotesPluginLoaded()) {
      notice(t('notice.dailyNotesRequired'));
      return;
    }

    this.isSubmitting = true;
    this.capturePlaceholder?.sync();
    this.submitBtn.disabled = true;
    this.submitBtn.addClass('jp-capture-submit--disabled');
    this.submitBtn.addClass('jp-capture-submit--loading');
    setIcon(this.submitBtn, 'loader-2');

    try {
      if (this.editingEntry) {
        const previousTags = new Set(extractEntryTags(this.editingEntry.entry?.text ?? ''));
        const ok = await this.updateEditedEntry(raw, this.editingEntry);
        if (!ok) return;

        const addedTags = extractEntryTags(text).filter(tag => !previousTags.has(tag));
        this.rememberUsedTags(addedTags);

        this.editingEntry = null;
        this.existingEditAttachmentPaths.clear();
        this.editInitialSnapshot = null;
        this.composerSessionVersion += 1;
        this.clearProcessingImages();
        this.textareaEl.value = '';
        this.capturePlaceholder?.sync();
        this.pendingImages = [];
        this.pendingAudio = [];
        this.pendingFiles = [];
        this.pendingCaptureOverride = null;
        this.pendingLocation = null;
        this.pendingMetadataHint = null;
        this.lastAppliedMetadata = null;
        this.renderAttachmentList();
        this.renderCaptureTimePill();
        this.renderLocationPill();
        this.renderMetadataHintPill();
        this.renderEditingPill();
        this.autoResizeTextarea();
        this.collapseComposerAfterSubmit();
        return;
      }

      const targetDate = this.pendingCaptureOverride?.date;
      const stamp = this.pendingCaptureOverride?.time ?? generateTimestamp();
      let payload = raw;
      const pendingFollowUp = this.pendingFollowUp;
      const submittedInThread = this.isInThreadView();
      let resolvedTargetBlockId: string | null = pendingFollowUp?.existingBlockId ?? null;

      if (pendingFollowUp) {
        let targetBlockId = pendingFollowUp.existingBlockId;
        let targetLinkText = pendingFollowUp.rootLinkText;
        const rootAbstract = pendingFollowUp.rootFilePath
          ? this.app.vault.getAbstractFileByPath(pendingFollowUp.rootFilePath)
          : null;

        if (!targetBlockId) {
          if (!(rootAbstract instanceof TFile)) {
            notice(t('notice.followUpSourceMissing'));
            return;
          }
          const sourceContent = await this.app.vault.read(rootAbstract);
          let resolvedLine = pendingFollowUp.sourceLineIndex;
          const section = findSection(
            sourceContent,
            this.plugin.settings.targetHeading,
            this.plugin.settings.headingLevel,
          );
          if (!section) {
            notice(t('notice.followUpSourceMissing'));
            return;
          }
          const sectionText = sourceContent.slice(section.from, section.to);
          const parsed = parseJournalEntries(sectionText, this.plugin.settings.timestampPattern);
          const matched = findMatchingEntry(parsed, {
            timestamp: pendingFollowUp.sourceTimestamp,
            text: pendingFollowUp.sourceText,
            lineIndex: pendingFollowUp.sourceLineIndex,
          });
          if (!matched) {
            notice(t('notice.followUpSourceMissing'));
            return;
          }
          resolvedLine = matched.lineIndex;
          const ensured = ensureEntryBlockIdInSection(sourceContent, this.plugin.settings, resolvedLine);
          if (!ensured.blockId) {
            notice(t('notice.followUpSourceMissing'));
            return;
          }
          if (ensured.changed) {
            await this.app.vault.modify(rootAbstract, ensured.content);
          }
          targetBlockId = ensured.blockId;
        }
        resolvedTargetBlockId = targetBlockId;

        if (rootAbstract instanceof TFile) {
          const computed = this.app.metadataCache?.fileToLinktext?.(rootAbstract, '', true);
          if (computed) targetLinkText = computed;
          else targetLinkText = rootAbstract.basename;
        }

        payload = appendThreadMetadataToText(raw, {
          followUpTarget: { linkText: targetLinkText, blockId: targetBlockId },
        });
      }

      const ok = await this.plugin.writeJournalEntry(
        payload,
        stamp,
        undefined,
        targetDate,
      );
      if (!ok) return;

      this.rememberUsedTags(extractEntryTags(text));

      const writtenDay = (targetDate ?? createMoment()).clone().startOf('day');
      // Flag the new entry so the next renderDayContent pass scrolls to it
      // and paints a brief highlight — done for today's entries and
      // backdated ones alike.
      this.pendingHighlight = (this.zenMode || submittedInThread) ? null : {
        dateKey: writtenDay.format('YYYY-MM-DD'),
        timestamp: stamp,
      };

      this.textareaEl.value = '';
      if (!submittedInThread) this.clearSavedDraft();
      this.capturePlaceholder?.sync();
      this.composerSessionVersion += 1;
      this.clearProcessingImages();
      this.pendingImages = [];
      this.pendingAudio = [];
      this.pendingFiles = [];
      this.pendingCaptureOverride = null;
      this.pendingLocation = null;
      this.pendingMetadataHint = null;
      this.lastAppliedMetadata = null;
      if (pendingFollowUp) {
        this.pendingFollowUp = null;
        this.renderFollowUpPill();
      }
      this.renderAttachmentList();
      this.renderCaptureTimePill();
      this.renderLocationPill();
      this.renderMetadataHintPill();
      this.autoResizeTextarea();

      if (submittedInThread) {
        if (this.draftThreadSource !== null && pendingFollowUp && resolvedTargetBlockId) {
          this.activeThreadKey = makeThreadKey(pendingFollowUp.rootFilePath, resolvedTargetBlockId);
          this.draftThreadSource = null;
        }
        this.collapseComposerAfterSubmit();
        this.pendingThreadHighlight = {
          dateKey: writtenDay.format('YYYY-MM-DD'),
          timestamp: stamp,
        };
        this.threadIndex = null;
        await this.loadThreadIndex();
        if (!writtenDay.isSame(createMoment(), 'day')) {
          notice(t('notice.recordedToDate', { date: writtenDay.format('YYYY-MM-DD') }));
        }
        return;
      }

      if (pendingFollowUp) {
        this.threadIndex = null;
        void this.loadThreadIndex();
      }

      // vault.modify will catch-up an already-loaded day's section
      // automatically. But the capture pane only mounts one day at a time
      // (`currentDate`), so a backdated write into a different day won't
      // appear until we switch the view to that day and rebuild.
      const loadedDay = this.days.find(d => d.date.isSame(writtenDay, 'day'));
      if (!loadedDay) {
        this.markObservedToday();
        this.currentDate = writtenDay.clone();
        await this.fullRebuild();
      }

      // Scrolling + brief highlight of the new row happens inside
      // renderDayContent as it renders the entry matching `pendingHighlight`.
      // Normal same-day captures rely on that visual feedback; Zen mode hides
      // the timeline and backdated entries write to another day, so both keep
      // a toast confirmation.
      this.collapseComposerAfterSubmit();
      if (writtenDay.isSame(createMoment(), 'day')) {
        if (this.zenMode) {
          notice(t('notice.recorded'));
        }
      } else {
        notice(t('notice.recordedToDate', { date: writtenDay.format('YYYY-MM-DD') }));
      }
    } catch (err) {
      console.error('[Spark Memo] submit failed', err);
      notice(t('notice.writeFailed', { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      this.isSubmitting = false;
      this.submitBtn.removeClass('jp-capture-submit--loading');
      setIcon(this.submitBtn, 'arrow-up');
      this.refreshSubmitState();
    }
  }

  /**
   * Rewrites the entry currently being edited (see `startEdit`) in place,
   * preserving its original timestamp — unless the user applied a photo's
   * EXIF capture time via `pendingCaptureOverride` while editing, in which
   * case that time replaces it (only when the photo's date matches the day
   * this entry already lives in; editing can't move an entry to a different
   * day's note). Returns false (with a Notice already shown) on failure or
   * if the underlying file changed under us since the menu was opened.
   */
  private async updateEditedEntry(
    raw: string,
    editing: { day: DaySection; entry: JournalEntry; preservedThreadMeta?: EntryThreadMeta },
  ): Promise<boolean> {
    const { day, entry, preservedThreadMeta } = editing;
    if (!day.filePath) {
      notice(t('notice.journalFileNotFound'));
      return false;
    }
    const file = this.app.vault.getAbstractFileByPath(day.filePath);
    if (!(file instanceof TFile)) {
      notice(t('notice.journalFileNotFound'));
      return false;
    }

    const override = this.pendingCaptureOverride;
    const newTimestamp = override && override.date.isSame(day.date, 'day')
      ? override.time
      : undefined;

    const finalText = preservedThreadMeta && (preservedThreadMeta.followUpTarget || preservedThreadMeta.blockId)
      ? appendThreadMetadataToText(raw, {
          followUpTarget: preservedThreadMeta.followUpTarget,
          blockId: preservedThreadMeta.blockId,
        })
      : raw;

    try {
      const content = await this.app.vault.read(file);
      const next = replaceEntryTextInSection(
        content,
        this.plugin.settings,
        entry.lineIndex,
        entry.timestamp,
        finalText,
        newTimestamp,
      );
      if (next === content) {
        notice(t('notice.journalChangedRetry'));
        await this.refreshDay(day);
        return false;
      }
      await this.app.vault.modify(file, next);
      return true;
    } catch (err) {
      console.error('[Spark Memo] update entry failed', err);
      notice(t('notice.updateFailed', { error: err instanceof Error ? err.message : String(err) }));
      return false;
    }
  }
}

/** Human-readable file size, e.g. 512 → "512 B", 2_400_000 → "2.4 MB". */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Pick a Lucide icon name that roughly matches a file's extension. Kept
 * small and forgiving — anything unrecognized falls back to a generic
 * "file" icon so we never fail to render a card.
 */
function fileIconName(ext: string): string {
  const e = ext.toLowerCase();
  if (['pdf'].includes(e)) return 'file-text';
  if (['doc', 'docx', 'rtf', 'odt', 'pages'].includes(e)) return 'file-text';
  if (['xls', 'xlsx', 'csv', 'numbers'].includes(e)) return 'file-spreadsheet';
  if (['ppt', 'pptx', 'key'].includes(e)) return 'file-presentation';
  if (['mp4', 'mov', 'avi', 'mkv', 'webm'].includes(e)) return 'file-video';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(e)) return 'file-archive';
  if (['epub', 'mobi', 'azw', 'azw3'].includes(e)) return 'book-open';
  if (['json', 'xml', 'yaml', 'yml', 'toml', 'txt', 'log'].includes(e)) return 'file-code';
  return 'file';
}

// ── Location tag helpers ────────────────────────────────────────────────────

/** A `[城市名](geo:lat,lon)` tag extracted out of an entry's stored text. */
interface EntryLocation {
  name: string;
  latitude: number;
  longitude: number;
}

const LOCATION_TAG_RE = /\s*\[([^\]]*)\]\(geo:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\)/;
/** Global variant of {@link LOCATION_TAG_RE}, used to tally distinct cities across a section. */
const LOCATION_TAG_RE_GLOBAL = /\[([^\]]*)\]\(geo:-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?\)/g;

/**
 * Pulls the trailing `[城市名](geo:lat,lon)` tag (written by `handleSubmit`)
 * out of an entry's raw text, so it can be rendered as its own pill next to
 * the timestamp instead of as an inline Markdown link inside the body.
 */
function extractLocationTag(text: string): { text: string; location: EntryLocation | null } {
  const m = LOCATION_TAG_RE.exec(text);
  if (!m) return { text, location: null };
  const location: EntryLocation = { name: m[1], latitude: Number(m[2]), longitude: Number(m[3]) };
  return { text: text.slice(0, m.index) + text.slice(m.index + m[0].length), location };
}

// ── Hashtag helpers (tag-aggregation tab) ───────────────────────────────────

/**
 * `#tag` occurrences inside an entry's body — any-script letters/numbers plus
 * -/_// (nested tags), matching Obsidian's own tag syntax (see the compose-box
 * tag-suggest popup, which validates against the same rules). Purely numeric
 * matches (e.g. "#2026") are excluded since Obsidian doesn't recognize those
 * as tags either.
 */
/** Distinct `#tag` names (deduped, `#`-prefixed) found in an entry's text. */
function extractEntryTags(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.matchAll(TAG_TOKEN_RE)) {
    const raw = m[2];
    if (/^\p{N}+$/u.test(raw)) continue;
    seen.add(`#${raw}`);
  }
  return [...seen];
}


// ── Image capture-time helpers ──────────────────────────────────────────────

/**
 * Best-effort "when was this photo taken": EXIF DateTimeOriginal for JPEGs,
 * falling back to the file's last-modified time (meaningful for drag/dropped
 * or file-picker-selected files; a pasted screenshot's lastModified is
 * essentially "now", so it won't spuriously trigger the mismatch prompt).
 */
async function readImageMetadata(file: File): Promise<{ capturedAt: Date | null; gps: ExifGpsCoordinate | null }> {
  const fallback = file.lastModified ? new Date(file.lastModified) : null;
  if (file.type === 'image/jpeg' || file.type === 'image/jpg') {
    try {
      const header = typeof file.slice === 'function' ? file.slice(0, EXIF_HEADER_MAX_BYTES) : file;
      const buffer = await header.arrayBuffer();
      const { capturedAt, gps } = readExifMetadata(buffer);
      return { capturedAt: capturedAt ?? fallback, gps };
    } catch {
      return { capturedAt: fallback, gps: null };
    }
  }
  return { capturedAt: fallback, gps: null };
}

/**
 * Asks whether to use whichever of {capture time, GPS location} was found
 * on the picked photo(s). Resolves `true` only on an explicit "使用图片
 * 信息" click — dismissing (Esc / click-outside / "不使用") resolves
 * `false` and leaves both "now" and "no location" untouched.
 */
interface ImageMetadataLocation {
  /** `null` while reverse geocoding hasn't produced a name yet, or has failed. */
  name: string | null;
  latitude: number;
  longitude: number;
}

interface ImageMetadataConfirmResult {
  useImageInfo: boolean;
  /** The location as last left in the modal — reflects any successful "重试" click. */
  location: ImageMetadataLocation | null;
}

interface ImageMetadataConfirmOptions {
  /** `null` when no capture time was found, or it didn't differ from "now" by more than 5 minutes. */
  capturedAt: Date | null;
  diffMinutes: number;
  /** `null` when no GPS coordinate was found on any picked photo. `name` starts `null` — filled in later via `setLocationName`. */
  location: ImageMetadataLocation | null;
}

class ImageMetadataConfirmModal extends Modal {
  private opts: ImageMetadataConfirmOptions;
  private resolve: (result: ImageMetadataConfirmResult) => void;
  private decided = false;
  /** Mutable copy of `opts.location` — "重试" (or the initial background geocode) updates `.name` in place. */
  private location: ImageMetadataLocation | null;
  private locationLi: HTMLElement | null = null;
  /** True while a name lookup is in flight — either the initial background geocode or a manual "重试". Suppresses the "查找失败" wording and disables the retry button. */
  private retrying: boolean;

  constructor(
    app: import('obsidian').App,
    opts: ImageMetadataConfirmOptions,
    resolve: (result: ImageMetadataConfirmResult) => void,
    resolvingLocationName = false,
  ) {
    super(app);
    this.modalEl.addClass('jp-no-tooltip');
    this.opts = opts;
    this.resolve = resolve;
    this.location = opts.location;
    this.retrying = resolvingLocationName;
  }

  /**
   * Fills in the place name once the background reverse-geocode (kicked off
   * alongside opening this modal, so the modal itself isn't delayed by the
   * network round-trip) resolves. No-op if the modal was already decided,
   * or a manual "重试" has since taken over.
   */
  setLocationName(name: string | null): void {
    if (this.decided || !this.location || !this.retrying) return;
    this.retrying = false;
    this.location.name = name;
    this.renderLocationLine();
  }

  private decide(useImageInfo: boolean): void {
    if (this.decided) return;
    this.decided = true;
    this.resolve({ useImageInfo, location: this.location });
    this.close();
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    const { capturedAt, location } = this.opts;
    const hasBoth = capturedAt !== null && location !== null;
    titleEl.setText(
      hasBoth ? t('capture.metadataModalTitleBoth')
        : capturedAt !== null ? t('capture.metadataModalTitleTimeOnly')
          : t('capture.metadataModalTitleLocationOnly'),
    );
    titleEl.addClass('jp-modal-title-flush');
    contentEl.addClass('jp-image-time-confirm');

    contentEl.createEl('p', {
      cls: 'jp-image-time-confirm-question',
      text: t('capture.metadataModalQuestion'),
    });

    const list = contentEl.createEl('ul', { cls: 'jp-image-metadata-confirm-list' });
    if (capturedAt !== null) {
      const capturedDate = createMoment(capturedAt);
      const label = capturedDate.isSame(createMoment(), 'day')
        ? t('capture.metadataModalTimeLabel', { time: formatTimeHHMM(capturedAt) })
        : t('capture.metadataModalTimeLabelOtherDay', { datetime: capturedDate.format('YYYY-MM-DD HH:mm') });
      list.createEl('li', { text: label });
    }
    if (this.location !== null) {
      this.locationLi = list.createEl('li', { cls: 'jp-image-metadata-confirm-location' });
      this.renderLocationLine();
    }

    const actions = contentEl.createDiv({ cls: 'jp-image-time-confirm-actions' });
    const useNowBtn = actions.createEl('button', {
      cls: 'jp-image-time-confirm-cancel',
      text: t('capture.metadataModalDecline'),
    });
    useNowBtn.addEventListener('click', () => this.decide(false));

    const useImageBtn = actions.createEl('button', {
      cls: 'mod-cta jp-image-time-confirm-confirm',
      text: t('capture.metadataModalAccept'),
    });
    useImageBtn.addEventListener('click', () => this.decide(true));

    window.setTimeout(() => useNowBtn.focus(), 0);
  }

  /** Re-renders the location `<li>` — text plus, on failure, a "重试" button. */
  private renderLocationLine(): void {
    const loc = this.location;
    if (!this.locationLi || !loc) return;
    this.locationLi.empty();

    const label = loc.name ?? (this.retrying
      ? t('capture.coordLocating')
      : t('capture.coordGeocodeFailed', { lat: loc.latitude.toFixed(4), lon: loc.longitude.toFixed(4) }));
    this.locationLi.createSpan({ text: t('capture.metadataModalLocationLabel', { label }) });

    // Only offer "重试" once a lookup has actually failed — while one is in
    // flight (the initial background geocode, or a manual retry), the label
    // above already says so; a second "获取中…" on the button was redundant.
    if (loc.name === null && !this.retrying) {
      const retryBtn = this.locationLi.createEl('button', {
        cls: 'jp-image-metadata-retry-btn',
        text: t('capture.retry'),
      });
      retryBtn.addEventListener('click', () => void this.retryLocationName());
    }
  }

  private async retryLocationName(): Promise<void> {
    if (this.retrying || !this.location) return;
    this.retrying = true;
    this.renderLocationLine();
    const name = await reverseGeocodeCity(this.location.latitude, this.location.longitude);
    this.retrying = false;
    if (this.location) this.location.name = name;
    this.renderLocationLine();
  }

  onClose(): void {
    this.contentEl.empty();
    this.decide(false); // dismissed → keep the default "now" timestamp and no location
  }
}

// ── Delete confirmation modal ──────────────────────────────────────────────

interface DeleteConfirmOptions {
  title: string;
  /** Single-line preview of the entry body. */
  preview: string;
  /** HH:MM timestamp of the entry being deleted. */
  timestamp: string;
  /** Audio file paths that will be trashed (empty = text-only delete). */
  audioPaths: string[];
  /** Which delete mode the user picked — affects copy in the dialog body. */
  mode: DeleteMode;
  onConfirm: () => void;
}

/**
 * Small confirm dialog shown before any timeline entry is deleted. Two
 * affordances:
 *   - Body preview + audio file list (so the user sees what they're about
 *     to lose before clicking 删除)
 *   - Esc / 取消 / clicking outside all dismiss
 *
 * Audio files are trashed via `fileManager.trashFile` (Obsidian-respecting
 * recycle bin), not permanently removed — the modal copy reflects that.
 */
class DeleteConfirmModal extends Modal {
  private opts: DeleteConfirmOptions;

  constructor(app: import('obsidian').App, opts: DeleteConfirmOptions) {
    super(app);
    this.modalEl.addClass('jp-no-tooltip');
    this.opts = opts;
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    titleEl.setText(this.opts.title);
    titleEl.addClass('jp-modal-title-flush');

    contentEl.addClass('jp-delete-confirm');

    contentEl.createEl('p', {
      cls: 'jp-delete-confirm-question',
      text:
        this.opts.mode === 'audio-only'
          ? t('capture.deleteConfirmAudioOnlyQuestion')
          : t('capture.deleteConfirmQuestion'),
    });

    // Preview card — timestamp + body preview
    const preview = contentEl.createDiv({ cls: 'jp-delete-confirm-preview' });
    preview.createSpan({
      cls: 'jp-timestamp',
      text: this.opts.timestamp,
    });
    preview.createSpan({
      cls: 'jp-delete-confirm-preview-text',
      text: this.opts.preview.length > 0 ? this.opts.preview : t('capture.emptyMemoPlaceholder'),
    });

    // Audio file list (only when audio is being trashed)
    if (this.opts.audioPaths.length > 0) {
      const audioBlock = contentEl.createDiv({ cls: 'jp-delete-confirm-audio' });
      audioBlock.createDiv({
        cls: 'jp-delete-confirm-audio-label',
        text:
          this.opts.mode === 'audio-only'
            ? t('capture.deleteConfirmAudioListLabelOnly')
            : t('capture.deleteConfirmAudioListLabelWith'),
      });
      const list = audioBlock.createEl('ul', { cls: 'jp-delete-confirm-audio-list' });
      for (const path of this.opts.audioPaths) {
        list.createEl('li', { text: path });
      }
    }

    // Action buttons
    const actions = contentEl.createDiv({ cls: 'jp-delete-confirm-actions' });
    const cancelBtn = actions.createEl('button', {
      cls: 'jp-delete-confirm-cancel',
      text: t('capture.cancel'),
    });
    cancelBtn.addEventListener('click', () => this.close());

    const confirmBtn = actions.createEl('button', {
      cls: 'mod-warning jp-delete-confirm-confirm',
      text: t('capture.deleteAction'),
    });
    confirmBtn.addEventListener('click', () => {
      this.close();
      this.opts.onConfirm();
    });
    // Initial focus on cancel — safer default for a destructive dialog.
    window.setTimeout(() => cancelBtn.focus(), 0);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Confirmation dialog shown before discarding unsaved draft text or in-progress edits. */
class DiscardConfirmModal extends Modal {
  private resolved = false;
  private onResolve: (confirmed: boolean) => void;

  constructor(app: import('obsidian').App, onResolve: (confirmed: boolean) => void) {
    super(app);
    this.modalEl.addClass('jp-no-tooltip');
    this.onResolve = onResolve;
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    titleEl.setText(t('capture.discardDraftTitle'));
    titleEl.addClass('jp-modal-title-flush');
    contentEl.addClass('jp-delete-confirm-modal');

    contentEl.createEl('p', { text: t('capture.discardDraftMessage') });

    const actions = contentEl.createDiv({ cls: 'jp-delete-confirm-actions' });
    const cancelBtn = actions.createEl('button', {
      cls: 'jp-delete-confirm-cancel',
      text: t('capture.cancel'),
    });
    cancelBtn.addEventListener('click', () => {
      this.finish(false);
    });

    const confirmBtn = actions.createEl('button', {
      cls: 'mod-warning jp-delete-confirm-confirm',
      text: t('capture.discardDraftConfirm'),
    });
    confirmBtn.addEventListener('click', () => {
      this.finish(true);
    });
    window.setTimeout(() => cancelBtn.focus(), 0);
  }

  private finish(confirmed: boolean): void {
    if (this.resolved) return;
    this.resolved = true;
    this.close();
    this.onResolve(confirmed);
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.resolved) {
      this.resolved = true;
      this.onResolve(false);
    }
  }
}

// ── Tag management modals (rename / move / merge / delete) ──────────────

/** Small text-input prompt for renaming a tag's own segment name. */
class TagRenameModal extends Modal {
  private currentName: string;
  private onSubmit: (newName: string) => void;

  constructor(app: import('obsidian').App, currentName: string, onSubmit: (newName: string) => void) {
    super(app);
    this.modalEl.addClass('jp-no-tooltip');
    this.currentName = currentName;
    this.onSubmit = onSubmit;
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    titleEl.setText(t('tag.manage.renameTitle'));
    titleEl.addClass('jp-modal-title-flush');

    contentEl.addClass('jp-tag-rename-modal');

    const inputEl = contentEl.createEl('input', {
      type: 'text',
      cls: 'jp-tag-rename-input',
      value: this.currentName,
    });
    inputEl.select();

    const submit = () => {
      const value = inputEl.value;
      this.close();
      this.onSubmit(value);
    };

    inputEl.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        submit();
      }
    });

    const actions = contentEl.createDiv({ cls: 'jp-delete-confirm-actions' });
    const cancelBtn = actions.createEl('button', {
      cls: 'jp-delete-confirm-cancel',
      text: t('capture.cancel'),
    });
    cancelBtn.addEventListener('click', () => this.close());

    const confirmBtn = actions.createEl('button', {
      cls: 'mod-cta jp-delete-confirm-confirm',
      text: t('tag.manage.renameAction'),
    });
    confirmBtn.addEventListener('click', submit);

    window.setTimeout(() => inputEl.focus(), 0);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Fuzzy-suggest modal for picking a "move under" parent or "merge into" target tag. */
class TagPickerModal extends FuzzySuggestModal<string> {
  private items: string[];

  constructor(app: import('obsidian').App, items: string[], mode: 'move' | 'merge', private onChoose: (item: string) => void) {
    super(app);
    this.modalEl.addClass('jp-no-tooltip');
    this.items = items;
    this.setPlaceholder(mode === 'move' ? t('tag.manage.movePlaceholder') : t('tag.manage.mergePlaceholder'));
  }

  getItems(): string[] {
    return this.items;
  }

  getItemText(item: string): string {
    return item;
  }

  onChooseItem(item: string): void {
    this.onChoose(item);
  }
}

/** Confirms a tag delete, offering to also drop its child tags when the node has any. */
class TagDeleteConfirmModal extends Modal {
  private opts: {
    tag: string;
    hasChildren: boolean;
    ownCount: number;
    totalCount: number;
    onConfirm: (includeChildren: boolean) => void;
  };

  constructor(app: import('obsidian').App, opts: TagDeleteConfirmModal['opts']) {
    super(app);
    this.modalEl.addClass('jp-no-tooltip');
    this.opts = opts;
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    titleEl.setText(t('tag.manage.deleteTitle'));
    titleEl.addClass('jp-modal-title-flush');

    contentEl.addClass('jp-delete-confirm');

    contentEl.createEl('p', {
      cls: 'jp-delete-confirm-question',
      text: t('tag.manage.deleteQuestion', { tag: this.opts.tag, count: String(this.opts.ownCount) }),
    });

    let includeChildren = false;
    if (this.opts.hasChildren) {
      const label = contentEl.createEl('label', { cls: 'jp-tag-delete-children-option' });
      const checkbox = label.createEl('input', { type: 'checkbox' });
      checkbox.addEventListener('change', () => {
        includeChildren = checkbox.checked;
      });
      label.createSpan({ text: t('tag.manage.deleteIncludeChildren', { count: String(this.opts.totalCount - this.opts.ownCount) }) });
    }

    const actions = contentEl.createDiv({ cls: 'jp-delete-confirm-actions' });
    const cancelBtn = actions.createEl('button', {
      cls: 'jp-delete-confirm-cancel',
      text: t('capture.cancel'),
    });
    cancelBtn.addEventListener('click', () => this.close());

    const confirmBtn = actions.createEl('button', {
      cls: 'mod-warning jp-delete-confirm-confirm',
      text: t('capture.deleteAction'),
    });
    confirmBtn.addEventListener('click', () => {
      this.close();
      this.opts.onConfirm(includeChildren);
    });
    window.setTimeout(() => cancelBtn.focus(), 0);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

// ── Calendar picker modal ────────────────────────────────────────────────

/**
 * Month-grid date picker for the capture timeline's day nav. Shows a dot
 * under any day that has journal content, highlights today, and disables
 * days in the future. Picking a day calls `onPick` and closes.
 */
class CalendarPickerModal extends Modal {
  private viewMonth: Moment;

  constructor(
    app: import('obsidian').App,
    private selected: Moment,
    private getMonthEntryDays: (monthStart: Moment) => Promise<Set<string>>,
    private onPick: (date: Moment) => void,
  ) {
    super(app);
    this.modalEl.addClass('jp-no-tooltip');
    this.viewMonth = selected.clone().startOf('month');
  }

  onOpen(): void {
    this.modalEl.addClass('jp-calendar-modal');
    void this.renderMonth();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private async renderMonth(): Promise<void> {
    const { contentEl } = this;
    const requestedMonth = this.viewMonth;
    contentEl.empty();

    const header = contentEl.createDiv({ cls: 'jp-cal-header' });
    const prevBtn = header.createEl('button', { cls: 'jp-cal-nav-btn', attr: { 'aria-label': t('capture.calPrevMonth') } });
    setIcon(prevBtn, 'chevron-left');
    prevBtn.addEventListener('click', () => {
      this.viewMonth = this.viewMonth.clone().subtract(1, 'month');
      void this.renderMonth();
    });

    header.createDiv({
      cls: 'jp-cal-title',
      text: this.viewMonth.clone().locale(LANGUAGE_PROFILES[currentLocale()].momentLocale)
        .format(LANGUAGE_PROFILES[currentLocale()].calendarMonthFormat),
    });

    const nextBtn = header.createEl('button', { cls: 'jp-cal-nav-btn', attr: { 'aria-label': t('capture.calNextMonth') } });
    setIcon(nextBtn, 'chevron-right');
    nextBtn.addEventListener('click', () => {
      this.viewMonth = this.viewMonth.clone().add(1, 'month');
      void this.renderMonth();
    });

    const weekRow = contentEl.createDiv({ cls: 'jp-cal-weekdays' });
    const weekdayShort = LANGUAGE_PROFILES[currentLocale()].calendarWeekdays;
    for (const w of weekdayShort) {
      weekRow.createDiv({ cls: 'jp-cal-weekday', text: w });
    }

    const grid = contentEl.createDiv({ cls: 'jp-cal-grid' });
    grid.createDiv({ cls: 'jp-cal-loading', text: t('capture.calLoading') });

    const entryDays = await this.getMonthEntryDays(this.viewMonth);
    // A newer render may have started (user flipped months again) — bail.
    if (this.viewMonth !== requestedMonth) return;
    grid.empty();

    const today = createMoment().startOf('day');
    const firstDow = this.viewMonth.clone().startOf('month').day();
    for (let i = 0; i < firstDow; i++) {
      grid.createDiv({ cls: 'jp-cal-cell is-empty' });
    }

    const daysInMonth = this.viewMonth.daysInMonth();
    for (let d = 1; d <= daysInMonth; d++) {
      const date = this.viewMonth.clone().date(d);
      const isFuture = date.isAfter(today, 'day');
      const cell = grid.createDiv({ cls: 'jp-cal-cell' });
      if (date.isSame(today, 'day')) cell.addClass('is-today');
      if (date.isSame(this.selected, 'day')) cell.addClass('is-selected');
      if (isFuture) cell.addClass('is-future');

      if (entryDays.has(date.format('YYYY-MM-DD'))) cell.addClass('has-entries');
      cell.createSpan({ cls: 'jp-cal-cell-num', text: String(d) });

      if (!isFuture) {
        cell.addEventListener('click', () => {
          this.onPick(date);
          this.close();
        });
      }
    }

    if (!today.isSame(this.selected, 'day') || !today.isSame(this.viewMonth, 'month')) {
      const footer = contentEl.createDiv({ cls: 'jp-cal-footer' });
      const todayBtn = footer.createEl('button', { cls: 'jp-cal-today-btn', text: t('capture.backToToday') });
      todayBtn.addEventListener('click', () => {
        this.onPick(today);
        this.close();
      });
    }
  }
}

// ── Image preview modal ──────────────────────────────────────────────────

/** One entry in the preview carousel. */
interface ImagePreviewItem { src: string; alt: string; path?: string; }

/** Horizontal distance a swipe must cover before it switches photos. */
const SWIPE_THRESHOLD_PX = 60;

/** Full-size, chrome-free preview of a pending image thumbnail. */
class ImagePreviewModal extends Modal {
  private scale = 1;
  private tx = 0;
  private ty = 0;
  private img!: HTMLImageElement;
  private counterEl: HTMLElement | null = null;
  private dragging = false;
  private swiping = false;
  private swipeStartX = 0;
  private swipeStartY = 0;
  private swipeAxis: 'none' | 'x' | 'y' = 'none';
  private dragStartX = 0;
  private dragStartY = 0;
  private txStart = 0;
  private tyStart = 0;
  private moved = false;
  private activePointers = new Map<number, { x: number; y: number }>();
  private pinching = false;
  private pinchStartDist = 0;
  private items: ImagePreviewItem[];
  private index: number;
  private longPressTimer: number | null = null;
  private longPressStartX = 0;
  private longPressStartY = 0;
  private longPressFired = false;
  private suppressClickUntil = 0;
  private menuOpen = false;
  private dismissMobileMenu: (() => void) | null = null;
  private keyHandler = (ev: KeyboardEvent) => this.onKeyDown(ev);
  private blurHandler = () => this.cancelLongPress();

  constructor(
    app: import('obsidian').App,
    itemsOrSrc: ImagePreviewItem[] | string,
    startIndexOrAlt: number | string = 0,
  ) {
    super(app);
    this.modalEl.addClass('jp-no-tooltip');
    // Backwards-compatible: single string + alt still works.
    if (typeof itemsOrSrc === 'string') {
      this.items = [{ src: itemsOrSrc, alt: typeof startIndexOrAlt === 'string' ? startIndexOrAlt : '' }];
      this.index = 0;
    } else {
      this.items = itemsOrSrc;
      const i = typeof startIndexOrAlt === 'number' ? startIndexOrAlt : 0;
      this.index = Math.max(0, Math.min(i, this.items.length - 1));
    }
  }

  onOpen(): void {
    this.modalEl.addClass('jp-image-preview-modal');
    const current = this.items[this.index];
    const img = this.contentEl.createEl('img', {
      cls: 'jp-image-preview-img',
      attr: { src: current.src, alt: current.alt },
    });
    this.img = img;
    this.applyTransform();

    if (this.items.length > 1) {
      this.counterEl = this.contentEl.createDiv({ cls: 'jp-image-preview-counter' });
      this.updateCounter();
    }

    activeDocument.addEventListener('keydown', this.keyHandler);
    window.addEventListener('blur', this.blurHandler);

    // Click on the backdrop (anywhere outside the image itself) closes.
    this.contentEl.addEventListener('click', (ev) => {
      if (ev.target === img) return;
      this.close();
    });

    // Trackpad pinch on macOS is delivered as wheel + ctrlKey; deltaY < 0 means
    // fingers apart (zoom in). Fall back to plain wheel for mouse wheel zoom.
    img.addEventListener(
      'wheel',
      (ev: WheelEvent) => {
        ev.preventDefault();
        const factor = Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.015 : 0.003));
        this.zoomAt(ev.clientX, ev.clientY, factor);
      },
      { passive: false },
    );

    // Drag to pan when zoomed; pinch to zoom with two fingers; swipe left/right when not zoomed.
    img.addEventListener('pointerdown', (ev: PointerEvent) => {
      this.cancelLongPress();
      this.suppressClickUntil = 0;
      if (this.menuOpen) return;
      this.longPressFired = false;
      this.activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (this.activePointers.size === 2) {
        const pts = [...this.activePointers.values()];
        this.pinching = true;
        this.dragging = false;
        this.swiping = false;
        this.moved = true;
        this.pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        img.setPointerCapture(ev.pointerId);
        return;
      }
      if (this.activePointers.size > 2) return;
      this.moved = false;
      if (Platform.isMobile && ev.pointerType !== 'mouse') {
        this.longPressStartX = ev.clientX;
        this.longPressStartY = ev.clientY;
        this.longPressTimer = window.setTimeout(() => {
          this.longPressTimer = null;
          if (
            this.activePointers.size !== 1 ||
            this.pinching ||
            this.moved ||
            this.menuOpen ||
            !this.img.isConnected
          ) {
            return;
          }
          this.longPressFired = true;
          this.moved = true;
          this.dragging = false;
          this.swiping = false;
          this.openPreviewMenu(this.longPressStartX, this.longPressStartY);
        }, 500);
      }
      if (this.scale > 1) {
        this.dragging = true;
        this.dragStartX = ev.clientX;
        this.dragStartY = ev.clientY;
        this.txStart = this.tx;
        this.tyStart = this.ty;
        img.setPointerCapture(ev.pointerId);
        return;
      }
      if (this.items.length <= 1) return;
      this.swiping = true;
      this.swipeAxis = 'none';
      this.swipeStartX = ev.clientX;
      this.swipeStartY = ev.clientY;
      img.setPointerCapture(ev.pointerId);
    });
    img.addEventListener('pointermove', (ev: PointerEvent) => {
      if (this.longPressFired) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        return;
      }
      if (this.activePointers.has(ev.pointerId)) {
        this.activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      }
      if (
        this.longPressTimer !== null &&
        Math.hypot(ev.clientX - this.longPressStartX, ev.clientY - this.longPressStartY) > 10
      ) {
        this.cancelLongPress();
      }
      if (this.pinching && this.activePointers.size >= 2) {
        const pts = [...this.activePointers.values()];
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        if (this.pinchStartDist > 0 && dist > 0) {
          const midX = (pts[0].x + pts[1].x) / 2;
          const midY = (pts[0].y + pts[1].y) / 2;
          this.zoomAt(midX, midY, dist / this.pinchStartDist);
          this.pinchStartDist = dist;
        }
        return;
      }
      if (this.dragging) {
        const dx = ev.clientX - this.dragStartX;
        const dy = ev.clientY - this.dragStartY;
        if (Math.abs(dx) + Math.abs(dy) > 3) this.moved = true;
        this.tx = this.txStart + dx;
        this.ty = this.tyStart + dy;
        this.clampTranslation();
        this.applyTransform();
        return;
      }
      if (!this.swiping) return;
      const dx = ev.clientX - this.swipeStartX;
      const dy = ev.clientY - this.swipeStartY;
      // Lock the axis once the finger has clearly committed to a direction.
      if (this.swipeAxis === 'none' && Math.abs(dx) + Math.abs(dy) > 10) {
        this.swipeAxis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      }
      if (this.swipeAxis !== 'x') return;
      this.moved = true;
      // Follow the finger, with resistance at the first/last photo.
      const atEdge = (dx > 0 && this.index === 0) || (dx < 0 && this.index === this.items.length - 1);
      this.tx = atEdge ? dx * 0.25 : dx;
      this.applyTransform();
    });
    const endDrag = (ev: PointerEvent) => {
      this.cancelLongPress();
      this.activePointers.delete(ev.pointerId);
      if (this.longPressFired) {
        this.suppressClickUntil = Date.now() + 400;
        if (img.hasPointerCapture?.(ev.pointerId)) img.releasePointerCapture(ev.pointerId);
        ev.preventDefault();
        ev.stopImmediatePropagation();
        if (this.activePointers.size === 0) this.longPressFired = false;
        return;
      }
      if (this.pinching) {
        if (img.hasPointerCapture?.(ev.pointerId)) img.releasePointerCapture(ev.pointerId);
        if (this.activePointers.size < 2) {
          this.pinching = false;
          this.pinchStartDist = 0;
        }
        return;
      }
      if (this.dragging) {
        this.dragging = false;
        if (img.hasPointerCapture?.(ev.pointerId)) img.releasePointerCapture(ev.pointerId);
        return;
      }
      if (!this.swiping) return;
      this.swiping = false;
      if (img.hasPointerCapture?.(ev.pointerId)) img.releasePointerCapture(ev.pointerId);
      const dx = ev.clientX - this.swipeStartX;
      if (this.swipeAxis === 'x' && Math.abs(dx) > SWIPE_THRESHOLD_PX) this.step(dx > 0 ? -1 : 1);
      this.swipeAxis = 'none';
      // Snap back whether or not the swipe committed.
      this.tx = 0;
      this.ty = 0;
      this.applyTransform();
    };
    img.addEventListener('pointerup', endDrag);
    img.addEventListener('pointercancel', endDrag);

    // Double-click resets zoom. Single click (no drag, no zoom) closes.
    img.addEventListener('dblclick', (ev) => {
      ev.preventDefault();
      this.scale = 1;
      this.tx = 0;
      this.ty = 0;
      this.applyTransform();
    });
    img.addEventListener('click', (ev) => {
      if (this.suppressClickUntil > 0) {
        const withinWindow = Date.now() < this.suppressClickUntil;
        this.suppressClickUntil = 0;
        if (withinWindow) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          return;
        }
      }
      if (this.menuOpen) return;
      if (this.moved) {
        this.moved = false;
        return;
      }
      if (this.scale === 1) this.close();
    });

    // Right-click / long-press on the image → copy / save / share.
    img.addEventListener('contextmenu', (ev: MouseEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.cancelLongPress();
      if (!this.menuOpen) this.openPreviewMenu(ev.clientX, ev.clientY);
    });
  }

  private cancelLongPress(): void {
    if (this.longPressTimer === null) return;
    window.clearTimeout(this.longPressTimer);
    this.longPressTimer = null;
  }

  private openPreviewMenu(x: number, y: number): void {
    const menu = new Menu();
    if (Platform.isMobile) {
      let preloaded: {
        blob: Blob;
        file: File | null;
        shareName: string;
        mime: string;
      } | null = null;
      const preloadPromise = (async (): Promise<{
        blob: Blob;
        file: File | null;
        shareName: string;
        mime: string;
      } | null> => {
        try {
          const res = await this.prepareShareableImage();
          preloaded = res;
          return res;
        } catch {
          return null;
        }
      })();

      menu.addItem(i => i
        .setTitle(t('preview.copyImage'))
        .setIcon('copy')
        .onClick(() => void this.copyCurrentImage(
          preloaded?.mime === 'image/png' ? preloaded.blob : undefined,
        )));
      menu.addItem(i => i
        .setTitle(t('shareCard.shareImage'))
        .setIcon('share')
        .onClick(() => void this.shareOrSaveCurrentImage(preloaded, preloadPromise)));
      if (this.items[this.index].path) {
        menu.addItem(i => i
          .setTitle(t('preview.copyImageLink'))
          .setIcon('link')
          .onClick(() => void this.copyCurrentImageLink()));
      }
      this.menuOpen = true;
      this.dismissMobileMenu = guardMobileMenu(
        menu,
        this.img,
        'jp-image-preview-menu-target',
        () => {
          this.menuOpen = false;
          this.dismissMobileMenu = null;
        },
      );
      menu.showAtPosition({ x, y });
      return;
    }

    menu.addItem(i => i
      .setTitle(t('preview.saveImage'))
      .setIcon('download')
      .onClick(() => void this.saveCurrentImage()));
    menu.addItem(i => i
      .setTitle(t('preview.copyImage'))
      .setIcon('copy')
      .onClick(() => void this.copyCurrentImage()));
    // Only images that live in the vault can be referenced by a wikilink.
    if (this.items[this.index].path) {
      menu.addItem(i => i
        .setTitle(t('preview.copyImageLink'))
        .setIcon('link')
        .onClick(() => void this.copyCurrentImageLink()));
    }
    menu.showAtPosition({ x, y });
  }

  /** Fetch the currently displayed image as a Blob. */
  private async currentBlob(): Promise<Blob> {
    return readPreviewImage(this.app.vault, this.items[this.index]);
  }

  /** Best-effort file name for the current image (falls back to `image.png`). */
  private currentFileName(): string {
    const src = this.items[this.index].src;
    try {
      const path = decodeURIComponent(new URL(src, 'file:///').pathname);
      const base = path.split('/').pop() ?? '';
      if (base && /\.[a-z0-9]+$/i.test(base)) return base;
    } catch { /* not a parseable URL — fall through */ }
    const alt = this.items[this.index].alt;
    if (alt && /\.[a-z0-9]+$/i.test(alt)) return alt;
    return 'image.png';
  }

  /** Download the current image through the browser's save flow. */
  private async saveCurrentImage(): Promise<void> {
    try {
      const blob = await this.currentBlob();
      const url = URL.createObjectURL(blob);
      const a = createEl('a');
      a.href = url;
      a.download = this.currentFileName();
      activeDocument.body.appendChild(a);
      a.click();
      a.remove();
      // Give the download a tick to start before revoking.
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      notice(t('notice.imageSaveFailed', { error: e instanceof Error ? e.message : String(e) }));
    }
  }

  /**
   * Prepare a Photos-compatible image file for iOS Web Share. PNG/JPEG/GIF
   * keep their original bytes; WebP/SVG/AVIF and unknown formats convert to PNG.
   */
  private async prepareShareableImage(): Promise<{
    blob: Blob;
    file: File | null;
    shareName: string;
    mime: string;
  }> {
    const blob = await this.currentBlob();
    const trimmed = this.currentFileName().trim() || 'image.png';
    const replaceExt = (name: string, ext: string): string => (
      /\.[a-z0-9]+$/i.test(name) ? name.replace(/\.[a-z0-9]+$/i, `.${ext}`) : `${name}.${ext}`
    );
    const type = (blob.type || '').toLowerCase().split(';')[0].trim();

    let needsPngConvert = true;
    let mime = 'image/png';
    let shareName = replaceExt(trimmed, 'png');
    if (type === 'image/jpeg' || (!type && /\.jpe?g$/i.test(trimmed))) {
      needsPngConvert = false;
      mime = 'image/jpeg';
      shareName = /\.jpe?g$/i.test(trimmed) ? trimmed : replaceExt(trimmed, 'jpg');
    } else if (type === 'image/png' || (!type && /\.png$/i.test(trimmed))) {
      needsPngConvert = false;
      mime = 'image/png';
      shareName = /\.png$/i.test(trimmed) ? trimmed : replaceExt(trimmed, 'png');
    } else if (type === 'image/gif' || (!type && /\.gif$/i.test(trimmed))) {
      needsPngConvert = false;
      mime = 'image/gif';
      shareName = /\.gif$/i.test(trimmed) ? trimmed : replaceExt(trimmed, 'gif');
    }

    const outBlob = needsPngConvert
      ? await this.toPng(blob)
      : new Blob([await blob.arrayBuffer()], { type: mime });
    const file = typeof File === 'function'
      ? new File([outBlob], shareName, { type: mime })
      : null;
    return { blob: outBlob, file, shareName, mime };
  }

  private async shareBlobViaCapacitorCache(
    blob: Blob,
    fileName: string,
  ): Promise<boolean> {
    interface CapFs {
      mkdir?: (opts: { directory: string; path: string; recursive?: boolean }) => Promise<unknown>;
      writeFile: (opts: { directory: string; path: string; data: string }) => Promise<unknown>;
      appendFile?: (opts: { directory: string; path: string; data: string }) => Promise<unknown>;
      open: (opts: { share?: boolean; directory: string; path: string }) => Promise<unknown>;
    }
    interface CapHost {
      Capacitor?: {
        getPlatform?: () => string;
        isNativePlatform?: () => boolean;
        Plugins?: { Filesystem?: CapFs };
        registerPlugin?: (name: string) => CapFs;
      };
    }
    const cap = (window as unknown as CapHost).Capacitor;
    if (!cap) return false;
    if (typeof cap.getPlatform === 'function' && cap.getPlatform() === 'web') return false;
    if (typeof cap.isNativePlatform === 'function' && !cap.isNativePlatform()) return false;
    const fs = cap.Plugins?.Filesystem
      ?? (typeof cap.registerPlugin === 'function' ? cap.registerPlugin('Filesystem') : undefined);
    if (!fs || typeof fs.writeFile !== 'function' || typeof fs.open !== 'function') return false;

    const dir = 'sparkmemo-image-share';
    const safeName = (fileName || '')
      .replace(/[/\\:?*"<>|\r\n]/g, '_')
      .replace(/^\.+/, '')
      .trim() || 'image.png';
    const path = `${dir}/${safeName}`;
    const toBase64 = (bytes: Uint8Array): string => {
      const sliceSize = 0x8000;
      let binary = '';
      for (let i = 0; i < bytes.byteLength; i += sliceSize) {
        const chunk = bytes.subarray(i, Math.min(i + sliceSize, bytes.byteLength));
        let part = '';
        for (let j = 0; j < chunk.length; j += 1) {
          part += String.fromCharCode(chunk[j]);
        }
        binary += part;
      }
      return btoa(binary);
    };

    if (typeof fs.mkdir === 'function') {
      await fs.mkdir({ directory: 'CACHE', path: dir, recursive: true }).catch(() => undefined);
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const singleLimit = 4 * 1024 * 1024;
    const chunkBytes = 983040;
    if (bytes.byteLength <= singleLimit || typeof fs.appendFile !== 'function') {
      await fs.writeFile({ directory: 'CACHE', path, data: toBase64(bytes) });
    } else {
      await fs.writeFile({ directory: 'CACHE', path, data: '' });
      for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
        const end = Math.min(offset + chunkBytes, bytes.byteLength);
        await fs.appendFile({
          directory: 'CACHE',
          path,
          data: toBase64(bytes.subarray(offset, end)),
        });
      }
    }
    await fs.open({ share: true, directory: 'CACHE', path });
    return true;
  }

  /**
   * Share or save the current image on mobile:
   * 1. Local Photos-compatible vault files use Obsidian's native share sheet;
   * 2. WebP/SVG/non-vault images convert to PNG, write to Capacitor cache, and open native share;
   * 3. Fallback to Web Share API (if available) or desktop download.
   */
  private async shareOrSaveCurrentImage(
    preloaded?: { blob: Blob; file: File | null; shareName: string; mime: string } | null,
    preloadPromise?: Promise<{ blob: Blob; file: File | null; shareName: string; mime: string } | null>,
  ): Promise<void> {
    try {
      const vaultPath = this.items[this.index].path;
      if (vaultPath && /\.(png|jpe?g|heic|heif|gif)$/i.test(vaultPath)) {
        const shareOrOpenFile = (
          this.app as import('obsidian').App & {
            shareOrOpenFile?: (path: string) => Promise<void>;
          }
        ).shareOrOpenFile;
        if (typeof shareOrOpenFile === 'function') {
          await shareOrOpenFile.call(this.app, vaultPath);
          return;
        }
      }

      const prepared = preloaded
        ?? (preloadPromise !== undefined ? await preloadPromise : null)
        ?? await this.prepareShareableImage();

      if (await this.shareBlobViaCapacitorCache(prepared.blob, prepared.shareName)) {
        return;
      }

      const nav = navigator as Navigator & {
        canShare?: (data: ShareData) => boolean;
      };
      const canShareFile = (file: File): boolean => (
        typeof nav.share === 'function' &&
        (!nav.canShare || nav.canShare({ files: [file] }))
      );
      if (prepared.file && canShareFile(prepared.file)) {
        try {
          await nav.share({ files: [prepared.file], title: prepared.shareName });
          return;
        } catch (e) {
          if (e instanceof Error && e.name === 'AbortError') return;
        }
      }

      if (Platform.isMobile) {
        notice(t('shareCard.shareFailed', { error: t('preview.errorCanvasUnavailable') }));
        return;
      }
      await this.saveCurrentImage();
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') return;
      notice(t('shareCard.shareFailed', { error: e instanceof Error ? e.message : String(e) }));
    }
  }

  /**
   * Copy the current image to the clipboard. The clipboard only reliably
   * accepts PNG, so anything else (WebP/JPEG) is re-encoded via canvas first.
   * Pass the pending Promise into ClipboardItem to preserve iOS user activation.
   */
  private async copyCurrentImage(preloadedPng?: Blob): Promise<void> {
    try {
      const pngPromise = preloadedPng
        ? Promise.resolve(preloadedPng)
        : this.currentBlob().then(blob => (
          blob.type === 'image/png' ? blob : this.toPng(blob)
        ));
      let item: ClipboardItem;
      try {
        item = new ClipboardItem({ 'image/png': pngPromise });
      } catch {
        item = new ClipboardItem({ 'image/png': await pngPromise });
      }
      await navigator.clipboard.write([item]);
      notice(t('notice.imageCopied'));
    } catch (e) {
      notice(t('notice.imageCopyFailed', { error: e instanceof Error ? e.message : String(e) }));
    }
  }

  /**
   * Copy an embed wikilink (`![[path/to/image.png]]`) for the current image so
   * it can be referenced from another note without duplicating the file.
   */
  private async copyCurrentImageLink(): Promise<void> {
    try {
      const path = this.items[this.index].path;
      if (!path) throw new Error(t('preview.errorNoVaultPath'));
      await navigator.clipboard.writeText(`![[${path}]]`);
      notice(t('notice.imageLinkCopied'));
    } catch (e) {
      notice(t('notice.imageLinkCopyFailed', { error: e instanceof Error ? e.message : String(e) }));
    }
  }

  /** Re-encode an arbitrary image blob to PNG via an offscreen canvas. */
  private async toPng(blob: Blob): Promise<Blob> {
    const url = URL.createObjectURL(blob);
    try {
      const bitmap = await new Promise<HTMLImageElement>((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => reject(new Error(t('preview.errorDecodeFailed')));
        im.src = url;
      });
      const canvas = createEl('canvas');
      canvas.width = bitmap.naturalWidth;
      canvas.height = bitmap.naturalHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error(t('preview.errorCanvasUnavailable'));
      ctx.drawImage(bitmap, 0, 0);
      return await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(b => (b ? resolve(b) : reject(new Error(t('preview.errorEncodeFailed')))), 'image/png');
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  private zoomAt(clientX: number, clientY: number, factor: number): void {
    const prev = this.scale;
    const next = Math.min(8, Math.max(1, prev * factor));
    if (next === prev) return;
    // Keep the point under the cursor stationary while scaling.
    const rect = this.img.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const ratio = next / prev;
    this.tx = clientX - ratio * (clientX - cx) - cx + this.tx * ratio;
    this.ty = clientY - ratio * (clientY - cy) - cy + this.ty * ratio;
    this.scale = next;
    if (next === 1) {
      this.tx = 0;
      this.ty = 0;
    } else {
      this.clampTranslation();
    }
    this.applyTransform();
  }

  private clampTranslation(): void {
    const viewW = window.innerWidth || 0;
    const viewH = window.innerHeight || 0;
    const scaledW = this.img.offsetWidth * this.scale;
    const scaledH = this.img.offsetHeight * this.scale;
    const maxX = Math.max(0, (scaledW - viewW) / 2);
    const maxY = Math.max(0, (scaledH - viewH) / 2);
    this.tx = Math.min(maxX, Math.max(-maxX, this.tx));
    this.ty = Math.min(maxY, Math.max(-maxY, this.ty));
  }

  private applyTransform(): void {
    this.img.style.transform = `translate(${this.tx}px, ${this.ty}px) scale(${this.scale})`;
    this.img.style.cursor = this.scale > 1 ? (this.dragging ? 'grabbing' : 'grab') : 'zoom-out';
  }

  private step(delta: number): void {
    if (this.items.length <= 1) return;
    const next = this.index + delta;
    if (next < 0 || next >= this.items.length) return;
    this.index = next;
    const item = this.items[this.index];
    this.img.setAttribute('src', item.src);
    this.img.setAttribute('alt', item.alt);
    // Reset zoom/pan when switching photos.
    this.scale = 1;
    this.tx = 0;
    this.ty = 0;
    this.applyTransform();
    this.updateCounter();
  }

  private updateCounter(): void {
    if (this.counterEl) this.counterEl.setText(`${this.index + 1} / ${this.items.length}`);
  }

  private onKeyDown(ev: KeyboardEvent): void {
    if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      this.step(-1);
    } else if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      this.step(1);
    }
  }

  onClose(): void {
    this.cancelLongPress();
    this.dismissMobileMenu?.();
    this.dismissMobileMenu = null;
    this.menuOpen = false;
    this.suppressClickUntil = 0;
    activeDocument.removeEventListener('keydown', this.keyHandler);
    window.removeEventListener('blur', this.blurHandler);
    this.contentEl.empty();
  }
}

interface ThreadLinkCandidate {
  file: TFile;
  filePath: string;
  date: Moment;
  dateKey: string;
  timestamp: string;
  entry: JournalEntry;
  previewText: string;
  locationName: string | null;
  searchHaystack: string;
  isAlreadyLinked: boolean;
}

class ThreadLinkExistingModal extends Modal {
  private candidates: ThreadLinkCandidate[] = [];
  private closed = false;
  private busy = false;
  private debounceTimer: number | null = null;
  private listEl: HTMLElement | null = null;
  private inputEl: HTMLInputElement | null = null;
  private clearBtn: HTMLButtonElement | null = null;

  constructor(
    app: import('obsidian').App,
    private opts: {
      loadCandidates: () => Promise<ThreadLinkCandidate[]>;
      onSelect: (candidate: ThreadLinkCandidate) => Promise<boolean>;
    },
  ) {
    super(app);
    this.modalEl.addClass('jp-no-tooltip', 'jp-thread-link-modal');
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    this.closed = false;
    titleEl.setText(t('thread.linkModalTitle'));
    titleEl.addClass('jp-modal-title-flush');
    contentEl.addClass('jp-thread-link-content');

    const searchWrap = contentEl.createDiv({ cls: 'jp-thread-link-search-wrap' });
    const searchIcon = searchWrap.createSpan({ cls: 'jp-search-bar-icon' });
    setIcon(searchIcon, 'search');

    const inputEl = searchWrap.createEl('input', {
      cls: 'jp-search-input jp-thread-link-search-input',
      attr: {
        type: 'search',
        placeholder: t('thread.linkSearchPlaceholder'),
      },
    });
    this.inputEl = inputEl;

    const clearBtn = searchWrap.createEl('button', {
      cls: 'jp-search-bar-clear-btn is-hidden',
      attr: { type: 'button', 'aria-label': t('search.clearQuery') },
    });
    setIcon(clearBtn, 'x');
    this.clearBtn = clearBtn;

    clearBtn.addEventListener('click', () => {
      inputEl.value = '';
      clearBtn.addClass('is-hidden');
      this.renderResults('');
      inputEl.focus();
    });

    inputEl.addEventListener('input', () => {
      const value = inputEl.value;
      clearBtn.toggleClass('is-hidden', value.length === 0);
      if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
      this.debounceTimer = window.setTimeout(() => {
        this.debounceTimer = null;
        this.renderResults(value);
      }, 100);
    });

    inputEl.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Escape' && inputEl.value.length > 0) {
        e.preventDefault();
        e.stopPropagation?.();
        inputEl.value = '';
        clearBtn.addClass('is-hidden');
        this.renderResults('');
      }
    });

    const listEl = contentEl.createDiv({ cls: 'jp-thread-link-list' });
    this.listEl = listEl;
    listEl.createDiv({ cls: 'jp-thread-link-status', text: t('search.searching') });

    void this.opts.loadCandidates().then((candidates) => {
      if (this.closed) return;
      this.candidates = candidates;
      this.renderResults(this.inputEl?.value ?? '');
    }).catch((err) => {
      if (this.closed) return;
      console.error('[Spark Memo] load thread link candidates failed', err);
      listEl.empty();
      listEl.createDiv({
        cls: 'jp-thread-link-status',
        text: t('notice.threadLinkFailed', { error: err instanceof Error ? err.message : String(err) }),
      });
    });

    window.setTimeout(() => this.inputEl?.focus(), 0);
  }

  private renderResults(rawQuery: string): void {
    const listEl = this.listEl;
    if (!listEl || this.closed) return;
    listEl.empty();

    if (this.candidates.length === 0) {
      listEl.createDiv({ cls: 'jp-thread-link-status', text: t('thread.linkEmpty') });
      return;
    }

    const terms = rawQuery
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const filtered = terms.length === 0
      ? this.candidates
      : this.candidates.filter(c => terms.every(term => c.searchHaystack.includes(term)));

    if (filtered.length === 0) {
      listEl.createDiv({ cls: 'jp-thread-link-status', text: t('thread.linkNoMatches') });
      return;
    }

    const limit = terms.length === 0 ? 50 : 80;
    const slice = filtered.slice(0, limit);
    const currentYear = createMoment().year();

    for (const candidate of slice) {
      const item = listEl.createDiv({
        cls: candidate.isAlreadyLinked
          ? 'jp-thread-link-item jp-thread-link-item--disabled'
          : 'jp-thread-link-item',
        attr: candidate.isAlreadyLinked
          ? { role: 'button', 'aria-disabled': 'true' }
          : { role: 'button', tabindex: '0' },
      });

      const meta = item.createDiv({ cls: 'jp-thread-link-item-meta' });
      const dateLabel = candidate.date.format(candidate.date.year() === currentYear ? 'M/D' : 'YYYY/M/D');
      meta.createSpan({ cls: 'jp-timestamp', text: `${dateLabel} ${candidate.timestamp}` });
      if (candidate.locationName) {
        meta.createSpan({ cls: 'jp-thread-link-item-loc', text: candidate.locationName });
      }
      if (candidate.isAlreadyLinked) {
        meta.createSpan({ cls: 'jp-thread-linked-badge', text: t('thread.alreadyLinked') });
      }

      item.createDiv({ cls: 'jp-thread-link-item-preview', text: candidate.previewText });

      if (!candidate.isAlreadyLinked) {
        const select = () => {
          if (this.busy) return;
          this.busy = true;
          void this.opts.onSelect(candidate).then((ok) => {
            if (ok && !this.closed) this.close();
          }).finally(() => {
            this.busy = false;
          });
        };
        item.addEventListener('click', select);
        item.addEventListener('keydown', (e: KeyboardEvent) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            select();
          }
        });
      }
    }
  }

  onClose(): void {
    this.closed = true;
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.listEl = null;
    this.inputEl = null;
    this.clearBtn = null;
    this.contentEl.empty();
  }
}
