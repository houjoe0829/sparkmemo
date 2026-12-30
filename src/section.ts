/**
 * Shared section + timestamp utilities.
 *
 * Used by both the editor extensions in `main.ts` and the capture sidebar
 * view in `capture-view.ts`. Keeps the source of truth for section detection
 * and timestamp parsing in one place.
 */

import type { LanguagePreference } from './i18n';
import { RangeSetBuilder } from '@codemirror/state';
import { Decoration, DecorationSet } from '@codemirror/view';

// ── Types & defaults ────────────────────────────────────────────────────────

export interface SparkMemoSettings {
  /** Plugin UI language; system preserves the existing Obsidian-language behavior. */
  language: LanguagePreference;
  /** Desktop-only composer mode; mobile ignores synced values without resetting them. */
  captureZenMode: boolean;
  /** The heading text that activates the plugin (without # symbols) */
  targetHeading: string;
  /** Heading level: 1 → #, 2 → ##, … */
  headingLevel: number;
  /** Regex pattern whose first match (or capture group 1) is the timestamp */
  timestampPattern: string;
  /** Foreground color of the timestamp badge */
  timestampColor: string;
  /** Background color of the timestamp badge */
  timestampBgColor: string;
  /** When true, editing a timestamp in the editor is blocked */
  readonlyTimestamps: boolean;
  /** When true, pressing Enter inside the journal section auto-inserts a timestamp on the new line */
  autoTimestamp: boolean;
  /** OpenAI-compatible audio transcription endpoint (e.g. https://api.openai.com/v1/audio/transcriptions). Empty disables STT. */
  sttEndpoint: string;
  /** Bearer API key sent to the STT endpoint. */
  sttApiKey: string;
  /** Model name passed in the multipart `model` field (e.g. whisper-1, whisper-large-v3). */
  sttModel: string;
  /** ISO-639-1 language hint passed as `language` (e.g. zh, en). Empty lets the model auto-detect. */
  sttLanguage: string;
  /** When true, transcription runs live in ~1.5s chunks while recording (dictation-style). */
  sttRealtime: boolean;
  /** Vault-relative folder for saving audio recordings. Empty uses Obsidian's attachment folder. */
  recordingFolder: string;
  /** Vault-relative folder for saving pasted/uploaded images. Empty uses Obsidian's attachment folder. */
  imageFolder: string;
  /** When true, adding an image whose capture time differs from now by more than 5 minutes prompts to use the image's time instead. */
  imageTimeCheck: boolean;
  /** When true, images are downscaled/re-encoded before saving to the vault. Off by default. */
  imageCompressionEnabled: boolean;
  /** WebP re-encode quality, 0.1–1.0. Ignored for PNG (lossless) and GIF (untouched, to preserve animation). */
  imageCompressionQuality: number;
  /** Max long-edge size in pixels; images larger than this are downscaled. 0 disables resizing. */
  imageCompressionMaxSize: number;
  /**
   * Recently used `#tag`s in most-recent-first order, recorded when memos are
   * submitted or edited so `#` autocomplete reflects actual usage rather than
   * backfilled EXIF entry timestamps.
   */
  recentTags: string[];
  /**
   * Master switch for the "Send to MyClaudian" entry in the memo context menu.
   * Deliberately absent from the settings tab: this is a personal hook that only
   * works alongside a locally installed MyClaudian, so turning it on means editing
   * this default and rebuilding, not flipping a switch a stranger might find.
   */
  sendToMyClaudianEnabled: boolean;
}

export const DEFAULT_SETTINGS: SparkMemoSettings = {
  language: 'system',
  captureZenMode: false,
  targetHeading: 'Memo',
  headingLevel: 2,
  timestampPattern: '\\d{2}:\\d{2}',
  timestampColor: '#7c3aed',
  timestampBgColor: '#ede9fe',
  readonlyTimestamps: true,
  autoTimestamp: true,
  sttEndpoint: '',
  sttApiKey: '',
  sttModel: 'whisper-1',
  sttLanguage: 'zh',
  sttRealtime: true,
  recordingFolder: '',
  imageFolder: '',
  imageTimeCheck: true,
  imageCompressionEnabled: true,
  imageCompressionQuality: 0.8,
  imageCompressionMaxSize: 1920,
  recentTags: [],
  sendToMyClaudianEnabled: false,
};

export type Rng = { from: number; to: number };

/** A single parsed timeline entry from the journal section. */
export interface JournalEntry {
  /** Raw timestamp text, e.g. "16:17" */
  timestamp: string;
  /** Body text after the timestamp, may include continuation from indented child lines */
  text: string;
  /** Source line index inside the section (0-based, for stable ordering) */
  lineIndex: number;
}

// ── Section detection ──────────────────────────────────────────────────────

/**
 * Find the character range occupied by the body of a heading section.
 * Returns null if the heading is not found.
 */
export function findSection(
  doc: string,
  headingName: string,
  headingLevel: number,
): Rng | null {
  const prefix = '#'.repeat(headingLevel) + ' ';
  const lines = doc.split('\n');
  let charOffset = 0;
  let startOffset = -1;

  for (const line of lines) {
    if (startOffset === -1) {
      if (
        line.startsWith(prefix) &&
        line.slice(prefix.length).trim() === headingName
      ) {
        // Section body starts on the next line
        startOffset = charOffset + line.length + 1;
      }
    } else {
      // A heading of the same level or higher ends the section
      const m = line.match(/^(#+)\s/);
      if (m && m[1].length <= headingLevel) {
        return { from: startOffset, to: charOffset };
      }
    }
    charOffset += line.length + 1;
  }

  return startOffset === -1 ? null : { from: startOffset, to: doc.length };
}

/**
 * Collect the document character ranges that contain timestamp text inside
 * the target section.
 */
export function getTimestampRanges(
  doc: string,
  settings: SparkMemoSettings,
): Rng[] {
  const section = findSection(
    doc,
    settings.targetHeading,
    settings.headingLevel,
  );
  if (!section) return [];

  // Match optional list-marker prefix, then capture the timestamp
  const linePattern = new RegExp(
    `^(?:[-*+]\\s+)?(${settings.timestampPattern})(?=\\s|$)`,
  );

  const sectionText = doc.slice(section.from, section.to);
  const lines = sectionText.split('\n');
  const result: Rng[] = [];
  let offset = section.from;

  for (const line of lines) {
    const m = linePattern.exec(line);
    if (m?.[1] !== undefined) {
      const prefixLen = m[0].length - m[1].length;
      const from = offset + (m.index ?? 0) + prefixLen;
      result.push({ from, to: from + m[1].length });
    }
    offset += line.length + 1; // +1 for the newline character
  }

  return result;
}

/** Format a `Date` as a local HH:MM timestamp string. */
export function formatTimeHHMM(date: Date): string {
  return (
    String(date.getHours()).padStart(2, '0') +
    ':' +
    String(date.getMinutes()).padStart(2, '0')
  );
}

/** Generate a timestamp string for the current local time in HH:MM format. */
export function generateTimestamp(): string {
  return formatTimeHHMM(new Date());
}

/** Build a CM6 DecorationSet that marks every timestamp in the target section. */
export function buildDecorations(
  doc: string,
  settings: SparkMemoSettings,
): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const mark = Decoration.mark({
    class: 'jp-timestamp',
    inclusiveStart: false,
    inclusiveEnd: false,
  });

  for (const { from, to } of getTimestampRanges(doc, settings)) {
    builder.add(from, to, mark);
  }

  return builder.finish();
}

// ── Capture-view helpers ───────────────────────────────────────────────────

/**
 * Parse the body of a journal section into ordered timeline entries.
 *
 * Rules:
 * - Top-level list items (`- HH:MM ...`, `* HH:MM ...`, `+ HH:MM ...`) become entries
 * - Indented continuation lines (any leading whitespace) are appended to the
 *   previous entry's text, joined with a space — supports markdown soft breaks
 *   produced by `buildEntryLine` for multi-line input
 * - Lines without a timestamp at the top level are skipped
 */
/**
 * Parse the body of a journal section into ordered timeline entries.
 *
 * Rules:
 * - Top-level list items (`- HH:MM ...`, `* HH:MM ...`, `+ HH:MM ...`) become entries
 * - Indented continuation lines (any leading whitespace) are appended to the
 *   previous entry's text, joined with a newline so the markdown renderer
 *   sees the original structure (soft breaks, lists, etc.)
 * - Lines without a timestamp at the top level are skipped
 */
/**
 * Does `lines[i]` still belong to the entry that started on an earlier line?
 *
 * An indented, non-empty line always does — that's the continuation indent
 * `buildEntryLine` writes. A blank line only does when an indented line still
 * follows it (with at most more blank lines in between); otherwise the blank
 * lines that separate entries, or that trail the section, would be swallowed
 * into the preceding entry and deleted along with it.
 *
 * Every span-walking caller (parse / delete / edit / retag / relocate) must go
 * through this, or the parsed entry text and the character range those callers
 * splice would disagree about where an entry ends.
 */
export function isContinuationLine(lines: string[], i: number): boolean {
  const line = lines[i];
  if (/^\s+\S/.test(line)) return true;
  if (line.trim().length > 0) return false;
  for (let j = i + 1; j < lines.length; j++) {
    if (/^\s+\S/.test(lines[j])) return true;
    if (lines[j].trim().length > 0) return false;
  }
  return false;
}

export function parseJournalEntries(
  sectionText: string,
  pattern: string,
): JournalEntry[] {
  const tsRe = new RegExp(`^[-*+]\\s+(${pattern})\\s+(.*)$`);
  // Normalize line endings (CRLF / lone CR → LF). Otherwise a trailing "\r"
  // breaks the `(.*)$` anchor below — `.` won't match CR and `$` (no `m`
  // flag) won't anchor before it, so every entry silently fails to parse on
  // Windows/iCloud-synced files.
  const lines = sectionText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const entries: JournalEntry[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];

    // Indented line → continuation of previous entry. Strip the 2-space
    // continuation indent that buildEntryLine adds, but preserve the rest
    // (including a trailing soft-break "  ") so MarkdownRenderer sees the
    // original line structure.
    if (entries.length > 0 && isContinuationLine(lines, i)) {
      const cont = raw.trim().length === 0 ? '' : raw.replace(/^(?:\t| {1,2})/, '');
      entries[entries.length - 1].text += '\n' + cont;
      continue;
    }

    const m = tsRe.exec(raw);
    if (!m) continue;

    entries.push({
      timestamp: m[1],
      text: m[2],
      lineIndex: i,
    });
  }

  return entries;
}

/**
 * Split entry text into the blocks the user separated with blank lines.
 *
 * Needed because markdown throws that separation away inside a list: a blank
 * line between two list items doesn't split the list, it only flips the whole
 * list to "loose" (every item gains a `<p>`), and the result is byte-identical
 * whether one pair of items was separated or all of them. Rendering each block
 * into its own container is the only way to put the gap back where it was
 * typed.
 *
 * Blank lines inside a fenced code block are content, not separators, so
 * fences are kept whole.
 */
export function splitMarkdownBlocks(text: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  let inList = false;
  let inQuote = false;
  const listStart = /^\s*(?:[-*+]|\d+[.)])\s+/;
  const quoteStart = /^\s*>/;

  const flush = () => {
    if (current.length > 0) {
      blocks.push(current.join('\n'));
      current = [];
    }
  };

  for (const line of text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (fence !== null) {
      current.push(line);
      // A closing fence uses the same character, at least as long as the opener.
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) {
      fence = marker;
      inList = false;
      inQuote = false;
      current.push(line);
      continue;
    }
    if (line.trim().length === 0) {
      flush();
      inList = false;
      inQuote = false;
      continue;
    }
    if (quoteStart.test(line)) {
      if (inList) {
        flush();
        inList = false;
      }
      inQuote = true;
    } else if (inQuote) {
      flush();
      inQuote = false;
      if (listStart.test(line)) {
        inList = true;
      }
    } else if (listStart.test(line)) {
      inList = true;
    } else if (inList && !/^\s{2,}/.test(line)) {
      // A non-indented, non-list line right after a list is a markdown "lazy
      // continuation": it gets absorbed into the last list item instead of
      // standing on its own. The user pressed Enter once and expects a new
      // paragraph, so break the block here even without a blank line.
      flush();
      inList = false;
    }
    current.push(line);
  }
  flush();

  return blocks;
}

/**
 * Construct a journal entry line to append to the section.
 *
 * Single-line input becomes `- HH:MM text`.
 * Multi-line input uses markdown soft-breaks (two trailing spaces) so the
 * entry stays inside the same list item:
 *
 *   - 16:17 first line
 *     second line
 *     third line
 *
 * Non-blank lines end with two spaces to render as a soft break, and are
 * indented two spaces so they belong to the same list item.
 *
 * Blank lines the user typed are kept, written as genuinely empty lines. They
 * are what lets a memo hold a list followed by a standalone paragraph: without
 * one, a plain line sitting at the same indent as the bullets above it is a
 * markdown lazy continuation and gets absorbed into the last bullet. Runs of
 * blank lines collapse to one, and leading/trailing ones are dropped.
 */
export function buildEntryLine(text: string, ts: string): string {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normalized.trim().length === 0) return `- ${ts} `;

  const parts: string[] = [];
  const inFenceFlags: boolean[] = [];
  let openFence: { char: string; len: number } | null = null;
  const fenceRe = /^ {0,3}(`{3,}|~{3,})(.*)$/;

  for (const raw of normalized.split('\n')) {
    const fenceMatch = raw.match(fenceRe);
    if (openFence) {
      const isClose = Boolean(
        fenceMatch
        && fenceMatch[1][0] === openFence.char
        && fenceMatch[1].length >= openFence.len
        && !fenceMatch[2].trim(),
      );
      if (raw.trim().length === 0) {
        parts.push('');
        inFenceFlags.push(true);
      } else {
        const line = raw
          .replace(/^[ \t]+/, ws => ws.replace(/\t/g, '  '))
          .replace(/\s+$/, '');
        parts.push(line);
        inFenceFlags.push(true);
      }
      if (isClose) openFence = null;
      continue;
    }

    if (raw.trim().length === 0) {
      if (parts.length === 0 || parts[parts.length - 1] === '') continue;
      parts.push('');
      inFenceFlags.push(false);
      continue;
    }
    const line = raw
      .replace(/^[ \t]+/, ws => ws.replace(/\t/g, '  '))
      .replace(/\s+$/, '');
    parts.push(parts.length === 0 ? line.replace(/^ +/, '') : line);
    if (fenceMatch) {
      openFence = { char: fenceMatch[1][0], len: fenceMatch[1].length };
      inFenceFlags.push(true);
    } else {
      inFenceFlags.push(false);
    }
  }
  while (parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop();
    inFenceFlags.pop();
  }
  if (parts.length === 1) {
    return `- ${ts} ${parts[0]}`;
  }

  return parts
    .map((line, idx) => {
      const body =
        idx === 0 ? `- ${ts} ${line}` : line.length === 0 ? '' : `  ${line}`;
      // A soft break is only meaningful between two non-blank lines outside
      // fenced code blocks — before a blank line the paragraph already ends.
      const next = parts[idx + 1];
      const softBreak = !inFenceFlags[idx] && line.length > 0 && next !== undefined && next.length > 0;
      return softBreak ? `${body}  ` : body;
    })
    .join('\n');
}

/**
 * Append a built entry line to the journal section of `content`.
 *
 * - If the section exists, the line is inserted at the section's end (just
 *   before the next heading of the same/higher level, or end-of-file).
 * - If the section does not exist, the heading + line are appended to the
 *   end of the document.
 *
 * Whitespace handling: the result always has exactly one trailing newline
 * after the inserted line, and no duplicated blank lines stacked at the
 * insertion point.
 */
export function appendToJournalSection(
  content: string,
  settings: SparkMemoSettings,
  line: string,
): string {
  const section = findSection(
    content,
    settings.targetHeading,
    settings.headingLevel,
  );

  if (!section) {
    // Section absent — create it at the end of the document
    const prefix = '#'.repeat(settings.headingLevel) + ' ' + settings.targetHeading;
    const sep = content.length === 0 || content.endsWith('\n') ? '' : '\n';
    const headingBlock = `${sep}\n${prefix}\n${line}\n`;
    return content + headingBlock;
  }

  // Section exists — insert just before section.to.
  // Trim any trailing blank-line run at the insertion point so we don't
  // accumulate empty lines on every append.
  const before = content.slice(0, section.to);
  const after = content.slice(section.to);

  const beforeTrimmed = before.replace(/\n+$/, '');
  const insertion = `\n${line}\n`;

  if (after.length === 0) {
    return beforeTrimmed + insertion;
  }
  // `after` starts at the next heading line — prepend a blank-line separator
  return beforeTrimmed + insertion + '\n' + after;
}

// ── Entry mutation helpers (delete / extract embedded audio) ───────────────

/** Recognized audio file extensions for the "delete-with-audio" feature. */
const AUDIO_EXT_RE = /\.(m4a|mp3|wav|ogg|flac|opus|aac|webm)$/i;

/** Recognized image file extensions — mirrors what the capture box can attach. */
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|heic|heif|tiff?)$/i;

/** Shared wiki-embed matcher: `![[path]]`, `![[path#heading]]`, `![[path|alias]]`. */
const EMBED_RE = /!\[\[([^\]|#^]+)(?:[#^][^\]|]*)?(?:\|[^\]]*)?\]\]/g;

/**
 * Extract the vault-relative paths of all audio attachments wiki-embedded in
 * an entry's body text. Picks up `![[Assets/audio/x.m4a]]`, optional
 * `|alias`/`|size` segments are tolerated; the alias is stripped.
 *
 * Non-audio embeds (images, PDFs, other notes) are ignored, so this is safe
 * to call on any entry text.
 */
export function extractAudioEmbeds(text: string): string[] {
  const out: string[] = [];
  let m: RegExpExecArray | null;
  EMBED_RE.lastIndex = 0;
  while ((m = EMBED_RE.exec(text)) !== null) {
    const path = m[1].trim();
    if (path.length > 0 && AUDIO_EXT_RE.test(path)) {
      out.push(path);
    }
  }
  return out;
}

/**
 * Same as `extractAudioEmbeds`, but for image attachments — used to rebuild
 * the "编辑" pending-attachment previews instead of showing raw embed text.
 */
export function extractImageEmbeds(text: string): string[] {
  const out: string[] = [];
  let m: RegExpExecArray | null;
  EMBED_RE.lastIndex = 0;
  while ((m = EMBED_RE.exec(text)) !== null) {
    const path = m[1].trim();
    if (path.length > 0 && IMAGE_EXT_RE.test(path)) {
      out.push(path);
    }
  }
  return out;
}

/**
 * Recognized "generic file" extensions — anything the file picker accepts
 * as an attachment card (PDF, docs, archives, video, etc.). Note embeds
 * (`.md`, no extension) are intentionally excluded so `![[SomeNote]]` stays
 * a note embed, not an attachment card.
 */
const FILE_EXT_RE = /\.[a-z0-9]{1,8}$/i;

/**
 * True when a path should be treated as a "generic file" attachment
 * (i.e. not audio, not image, and not a note embed).
 */
function isFileAttachmentPath(path: string): boolean {
  if (path.length === 0) return false;
  if (AUDIO_EXT_RE.test(path)) return false;
  if (IMAGE_EXT_RE.test(path)) return false;
  if (/\.md$/i.test(path)) return false;
  return FILE_EXT_RE.test(path);
}

/**
 * Extract vault-relative paths of "generic file" embeds — anything that is
 * neither audio nor image nor a note (PDF, docx, zip, mp4, etc.). Used to
 * rebuild the pending-attachment strip on edit and to render file cards in
 * the timeline.
 */
export function extractFileEmbeds(text: string): string[] {
  const out: string[] = [];
  let m: RegExpExecArray | null;
  EMBED_RE.lastIndex = 0;
  while ((m = EMBED_RE.exec(text)) !== null) {
    const path = m[1].trim();
    if (isFileAttachmentPath(path)) out.push(path);
  }
  return out;
}

/**
 * Strip all audio/image/file wiki-embed tokens out of a standalone piece of entry
 * text (not the whole document), collapsing whitespace left behind. Used to
 * populate the input box for "编辑" — the embeds themselves are restored as
 * pending attachment previews instead, so the raw `![[...]]` text shouldn't
 * also show up for editing. Note embeds (`![[SomeNote]]`) are preserved.
 *
 * Blank lines the user typed survive; only lines *emptied* by removing an
 * embed disappear. Dropping both would silently rewrite the entry on every
 * edit round-trip: the blank line separating a list from the paragraph after
 * it would vanish from the input box, and saving would re-glue that paragraph
 * onto the last bullet.
 */
export function stripAttachmentEmbeds(text: string): string {
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    const wasBlank = raw.trim().length === 0;
    const line = raw
      .replace(EMBED_RE, (full, path: string) => {
        const p = path.trim();
        if (AUDIO_EXT_RE.test(p) || IMAGE_EXT_RE.test(p) || isFileAttachmentPath(p)) return '';
        return full;
      })
      .replace(/\s+$/, '');
    if (line.trim().length === 0) {
      if (!wasBlank) continue; // emptied by an embed removal
      if (out.length === 0) continue; // no leading blank
      if (out[out.length - 1] === '') continue; // collapse runs
      out.push('');
      continue;
    }
    out.push(line);
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

/**
 * Remove one entry (identified by its `lineIndex` within the section body)
 * from the given full document content.
 *
 * Behaviour:
 * - Locates the journal section via `findSection`
 * - Deletes the head line at `lineIndex` *plus* any immediately following
 *   continuation lines (lines that start with whitespace + non-whitespace),
 *   matching the rule in `parseJournalEntries`
 * - Returns the new content. If the section is missing or `lineIndex` is
 *   out of range / not a valid entry head, returns the original content
 *   unchanged.
 *
 * Whitespace handling: we slice on full-line boundaries so the surrounding
 * document is left clean — no orphan blank lines accumulate.
 */
export function deleteEntryFromSection(
  content: string,
  settings: SparkMemoSettings,
  lineIndex: number,
): string {
  const section = findSection(
    content,
    settings.targetHeading,
    settings.headingLevel,
  );
  if (!section) return content;

  const sectionText = content.slice(section.from, section.to);
  const lines = sectionText.split('\n');
  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  // Validate that the target line is an entry head, not a continuation or
  // unrelated line — avoids "deleting from the middle of a multi-line memo".
  const tsRe = new RegExp(`^[-*+]\\s+(${settings.timestampPattern})(?=\\s|$)`);
  if (!tsRe.test(lines[lineIndex])) return content;

  // Find end (exclusive) of the entry: head + continuation lines.
  let end = lineIndex + 1;
  while (end < lines.length && isContinuationLine(lines, end)) {
    end++;
  }

  // Compute character offsets within the section body, then translate to
  // full-document offsets.
  let charStart = 0;
  for (let i = 0; i < lineIndex; i++) {
    charStart += lines[i].length + 1; // +1 for newline
  }
  let charEnd = charStart;
  for (let i = lineIndex; i < end; i++) {
    charEnd += lines[i].length + 1;
  }
  // If the entry ran to the very last line (no trailing newline), pull back
  // the +1 we over-counted on that last line.
  if (end === lines.length) {
    charEnd -= 1;
    // And also chew up the newline preceding the entry, if any, so we don't
    // leave a trailing blank line in the section body.
    if (charStart > 0 && sectionText[charStart - 1] === '\n') {
      charStart -= 1;
    }
  }

  const absStart = section.from + charStart;
  const absEnd = section.from + charEnd;
  return content.slice(0, absStart) + content.slice(absEnd);
}

/**
 * Strip all audio wiki-embeds from one entry, in place inside the section,
 * leaving the rest of the entry's text intact.
 *
 * Used by the "仅删除录音文件" context-menu action: the user wants to keep
 * the typed memo but jettison the recording. The function:
 * 1. Locates the entry head at `lineIndex` (returns content unchanged if
 *    that line isn't a valid entry head, mirroring `deleteEntryFromSection`)
 * 2. Walks head + continuation lines, removing `![[*.m4a]]` etc. tokens
 * 3. Collapses whitespace left behind by removals so the rendered output
 *    doesn't have double spaces or a dangling separator
 *
 * Returns the new document content. Non-audio embeds are preserved.
 */
export function removeAudioEmbedsFromEntry(
  content: string,
  settings: SparkMemoSettings,
  lineIndex: number,
): string {
  const section = findSection(
    content,
    settings.targetHeading,
    settings.headingLevel,
  );
  if (!section) return content;

  const sectionText = content.slice(section.from, section.to);
  const lines = sectionText.split('\n');
  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  const tsRe = new RegExp(`^[-*+]\\s+(${settings.timestampPattern})(?=\\s|$)`);
  if (!tsRe.test(lines[lineIndex])) return content;

  // Find inclusive range of this entry: head + continuation lines.
  let end = lineIndex + 1;
  while (end < lines.length && isContinuationLine(lines, end)) {
    end++;
  }

  // Audio-embed regex: must match the same shape as extractAudioEmbeds.
  const audioEmbedRe = /!\[\[([^\]|#^]+)(?:[#^][^\]|]*)?(?:\|[^\]]*)?\]\]/g;

  let changed = false;
  for (let i = lineIndex; i < end; i++) {
    const before = lines[i];
    const after = before.replace(audioEmbedRe, (full, path: string) => {
      if (AUDIO_EXT_RE.test(path.trim())) {
        changed = true;
        return '';
      }
      return full;
    });
    if (!changed && after === before) continue;
    // Tidy up: collapse internal double spaces and trim trailing spaces
    // left where the embed used to sit. Keep markdown soft-break "  "
    // intact at line end (parseJournalEntries relies on it).
    let tidy = after.replace(/[^\S\n]{2,}/g, ' ');
    // Restore intentional soft-break (two trailing spaces) if the line
    // was originally a non-final continuation row in a multi-line entry.
    const wasSoftBreak = /[^\S\n] {2}$/.test(before) || / {2}$/.test(before);
    if (wasSoftBreak && !/ {2}$/.test(tidy)) {
      tidy = tidy.replace(/\s+$/, '') + '  ';
    } else {
      tidy = tidy.replace(/[^\S\n]+$/, '');
    }
    lines[i] = tidy;
  }

  if (!changed) return content;

  // Edge case: if the head line is now just `- HH:MM` with no body, that's
  // still a valid (empty) entry — leave it. parseJournalEntries will show
  // it with an empty bubble, which matches the user's expectation: they
  // explicitly asked to keep the memo.

  const newSection = lines.join('\n');
  return content.slice(0, section.from) + newSection + content.slice(section.to);
}

/**
 * Replace one entry's body text in place, preserving its original timestamp
 * and list marker unless `newTimestamp` is given (e.g. an EXIF capture time
 * applied while editing). Used by the "编辑" context-menu action.
 *
 * Rebuilds the head + continuation lines via `buildEntryLine` (so multi-line
 * input still gets proper soft-breaks) and splices them in at the entry's
 * original location, replacing the old head + continuation-line range.
 *
 * Returns the original content unchanged if the section is missing or
 * `lineIndex` isn't a valid entry head (e.g. the file changed under us since
 * the menu was opened).
 */
export function replaceEntryTextInSection(
  content: string,
  settings: SparkMemoSettings,
  lineIndex: number,
  timestamp: string,
  newText: string,
  newTimestamp?: string,
): string {
  const section = findSection(
    content,
    settings.targetHeading,
    settings.headingLevel,
  );
  if (!section) return content;

  const sectionText = content.slice(section.from, section.to);
  const lines = sectionText.split('\n');
  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  const tsRe = new RegExp(`^[-*+]\\s+(${settings.timestampPattern})(?=\\s|$)`);
  if (!tsRe.test(lines[lineIndex])) return content;

  let end = lineIndex + 1;
  while (end < lines.length && isContinuationLine(lines, end)) {
    end++;
  }

  const marker = lines[lineIndex].match(/^([-*+])\s+/)?.[1] ?? '-';
  const newLine = buildEntryLine(newText, newTimestamp ?? timestamp).replace(/^-/, marker);

  lines.splice(lineIndex, end - lineIndex, ...newLine.split('\n'));

  const newSection = lines.join('\n');
  return content.slice(0, section.from) + newSection + content.slice(section.to);
}

/** Matches an inline `#tag` token, requiring a line-start/whitespace boundary before the `#`. Purely-numeric tags (e.g. "#2026") still match here — callers filter those out separately, mirroring Obsidian's own tag rules. Shared with `extractEntryTags` in capture-view.ts. */
export const TAG_TOKEN_RE = /(^|\s)#([\p{L}\p{N}_][\p{L}\p{N}_\-/]*)/gu;

/**
 * Applies `mapTag` to every `#tag` token found in `text` — the shared
 * primitive behind tag rename / move-under-parent / merge / delete. `mapTag`
 * receives a token exactly as written (e.g. "#work/meeting") and returns:
 *   - the same string → left untouched
 *   - a different string → the token is replaced with it
 *   - null → the token is stripped out entirely
 */
export function rewriteTagsInText(text: string, mapTag: (tag: string) => string | null): string {
  let changed = false;
  const rewritten = text.replace(TAG_TOKEN_RE, (whole, boundary: string, raw: string) => {
    const tag = `#${raw}`;
    const mapped = mapTag(tag);
    if (mapped === null) {
      changed = true;
      return boundary; // strip the tag, keep the separator it followed
    }
    if (mapped === tag) return whole;
    changed = true;
    return boundary + mapped;
  });
  // No tag actually touched — return the original untouched. Critically,
  // this must be a hard bail-out, not just an optimization: a follow-on
  // whitespace cleanup applied unconditionally would "fix" pre-existing
  // double spaces (or the deliberate two-space Markdown soft break at a
  // line's end) on every entry in the vault, not just ones we edited.
  if (!changed) return text;
  // A stripped tag can leave a doubled space/tab behind — collapse it, but
  // only when followed by more content on the same line. Trailing
  // whitespace (including a soft-break's two spaces) is left alone.
  return rewritten.replace(/[ \t]{2,}(?=\S)/g, ' ');
}

/**
 * Runs `rewriteTagsInText` over every entry in the target section, rewriting
 * matched entries in place (bottom-to-top, so earlier `lineIndex`es stay
 * valid while later ones get spliced). Returns the rewritten document plus
 * how many entries actually changed, so the caller can skip a no-op write.
 */
export function rewriteTagsInSection(
  content: string,
  settings: SparkMemoSettings,
  mapTag: (tag: string) => string | null,
): { content: string; changedCount: number } {
  const section = findSection(content, settings.targetHeading, settings.headingLevel);
  if (!section) return { content, changedCount: 0 };

  const sectionText = content.slice(section.from, section.to);
  const lines = sectionText.split('\n');
  const entries = parseJournalEntries(sectionText, settings.timestampPattern);

  let changedCount = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    const newText = rewriteTagsInText(entry.text, mapTag);
    if (newText === entry.text) continue;

    let end = entry.lineIndex + 1;
    while (end < lines.length && isContinuationLine(lines, end)) end++;

    const marker = lines[entry.lineIndex].match(/^([-*+])\s+/)?.[1] ?? '-';
    const newLine = buildEntryLine(newText, entry.timestamp).replace(/^-/, marker);
    lines.splice(entry.lineIndex, end - entry.lineIndex, ...newLine.split('\n'));
    changedCount++;
  }

  if (changedCount === 0) return { content, changedCount: 0 };
  const newSection = lines.join('\n');
  return { content: content.slice(0, section.from) + newSection + content.slice(section.to), changedCount };
}

/**
 * Replaces the display name inside an entry's `[名字](geo:lat,lon)` location
 * tag — used by the timeline's "重试" button when the name was left as the
 * "位置" placeholder because reverse geocoding failed at submit time.
 *
 * Matches by exact coordinate (formatted the same way `handleSubmit` writes
 * it, 6 decimal places) rather than by the old name, since the old name is
 * whatever placeholder text was showing. Returns the original content
 * unchanged if `lineIndex` isn't a valid entry head, or no tag with that
 * exact coordinate is found in the entry (e.g. the note was edited since).
 */
export function updateEntryLocationName(
  content: string,
  settings: SparkMemoSettings,
  lineIndex: number,
  latitude: number,
  longitude: number,
  newName: string,
): string {
  const section = findSection(
    content,
    settings.targetHeading,
    settings.headingLevel,
  );
  if (!section) return content;

  const sectionText = content.slice(section.from, section.to);
  const lines = sectionText.split('\n');
  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  const tsRe = new RegExp(`^[-*+]\\s+(${settings.timestampPattern})(?=\\s|$)`);
  if (!tsRe.test(lines[lineIndex])) return content;

  let end = lineIndex + 1;
  while (end < lines.length && isContinuationLine(lines, end)) {
    end++;
  }

  const marker = `](geo:${latitude.toFixed(6)},${longitude.toFixed(6)})`;
  for (let i = lineIndex; i < end; i++) {
    const idx = lines[i].indexOf(marker);
    if (idx === -1) continue;
    const openIdx = lines[i].lastIndexOf('[', idx);
    if (openIdx === -1) continue;
    lines[i] = lines[i].slice(0, openIdx) + `[${newName}` + lines[i].slice(idx);

    const newSection = lines.join('\n');
    return content.slice(0, section.from) + newSection + content.slice(section.to);
  }
  return content;
}

// ── Recently used tag helpers ──────────────────────────────────────────────

export const MAX_RECENT_TAGS = 50;

export function normalizeRecentTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const normalized = trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
    if (normalized.length <= 1 || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= MAX_RECENT_TAGS) break;
  }
  return out;
}

export function recordRecentTags(
  existing: readonly string[],
  usedTags: readonly string[],
  maxCount = MAX_RECENT_TAGS,
): string[] {
  if (usedTags.length === 0) return [...existing];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of usedTags) {
    const normalized = raw.startsWith('#') ? raw : `#${raw}`;
    if (normalized.length <= 1 || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= maxCount) return out;
  }
  for (const tag of existing) {
    if (seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= maxCount) break;
  }
  return out;
}

export function rewriteRecentTags(
  existing: readonly string[],
  mapTag: (tag: string) => string | null,
  maxCount = MAX_RECENT_TAGS,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of existing) {
    const mapped = mapTag(tag);
    if (!mapped) continue;
    const normalized = mapped.startsWith('#') ? mapped : `#${mapped}`;
    if (normalized.length <= 1 || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= maxCount) break;
  }
  return out;
}

export function rankEmptyQueryTagSuggestions(
  recentTags: readonly string[],
  fallbackTags: readonly string[],
  validTags: ReadonlySet<string> | null,
  limit = 8,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of recentTags) {
    if (validTags && !validTags.has(tag)) continue;
    if (seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= limit) return out;
  }
  for (const tag of fallbackTags) {
    if (seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= limit) break;
  }
  return out;
}
