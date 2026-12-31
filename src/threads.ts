import { type JournalEntry, type SparkMemoSettings, findSection, isContinuationLine } from './section';

export interface FollowUpTarget {
  linkText: string;
  blockId: string;
}

export interface EntryThreadMeta {
  cleanText: string;
  blockId: string | null;
  followUpTarget: FollowUpTarget | null;
}

export interface ThreadEntryRecord {
  filePath: string;
  dateKey: string;
  timestamp: string;
  lineIndex: number;
  entry: JournalEntry;
  meta: EntryThreadMeta;
  isRoot: boolean;
}

export interface ThreadGroup {
  key: string;
  rootFilePath: string;
  rootBlockId: string;
  root: ThreadEntryRecord | null;
  followUps: ThreadEntryRecord[];
  items: ThreadEntryRecord[];
}

export interface ThreadIndex {
  threads: Map<string, ThreadGroup>;
  entryToThreadKey: Map<string, string>;
}

const TRAILING_BLOCK_ID_RE = /(?:^|[ \t]+)\^([a-zA-Z0-9-]+)$/;
const TRAILING_WIKILINK_FOLLOWUP_RE = /(?:^|[ \t]+)\[\[([^\]#|]+)#\^([a-zA-Z0-9-]+)\|↩\]\]$/;
const TRAILING_MD_FOLLOWUP_RE = /(?:^|[ \t]+)\[↩\]\(([^)#]+)#\^([a-zA-Z0-9-]+)\)$/;
const FENCE_CLOSE_RE = /^\s*```/;
const BLOCK_ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** Build a stable per-entry key for thread index lookups. */
export function makeThreadEntryKey(filePath: string, lineIndex: number): string {
  return `${filePath}:${lineIndex}`;
}

/** Build a canonical thread key pointing to a root entry's file path and block ID. */
export function makeThreadKey(rootFilePath: string, rootBlockId: string): string {
  return `${rootFilePath}#${rootBlockId}`;
}

function stripTrailingMatch(lines: string[], match: RegExpMatchArray): string[] {
  const lastIdx = lines.length - 1;
  const lastLine = lines[lastIdx];
  const nextLast = lastLine.slice(0, match.index ?? 0).replace(/[ \t]+$/, '');
  const nextLines = lines.slice();
  if (nextLast.length === 0) {
    nextLines.pop();
    while (nextLines.length > 0 && nextLines[nextLines.length - 1].trim().length === 0) {
      nextLines.pop();
    }
  } else {
    nextLines[lastIdx] = nextLast;
  }
  return nextLines;
}

/**
 * Strip Spark Memo's trailing Obsidian block ID (`^id`) and follow-up backlink
 * (`[[note#^id|↩]]` or `[↩](note#^id)`) from an entry body without disturbing
 * ordinary links, mid-body references, or interior blank lines.
 */
export function extractThreadMetadata(text: string): EntryThreadMeta {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let lines = normalized.split('\n');
  let blockId: string | null = null;
  let followUpTarget: FollowUpTarget | null = null;

  if (lines.length > 0) {
    const idMatch = lines[lines.length - 1].match(TRAILING_BLOCK_ID_RE);
    if (idMatch) {
      blockId = idMatch[1];
      lines = stripTrailingMatch(lines, idMatch);
    }
  }

  if (lines.length > 0) {
    const lastLine = lines[lines.length - 1];
    const wikiMatch = lastLine.match(TRAILING_WIKILINK_FOLLOWUP_RE);
    if (wikiMatch) {
      followUpTarget = { linkText: wikiMatch[1].trim(), blockId: wikiMatch[2] };
      lines = stripTrailingMatch(lines, wikiMatch);
    } else {
      const mdMatch = lastLine.match(TRAILING_MD_FOLLOWUP_RE);
      if (mdMatch) {
        followUpTarget = { linkText: mdMatch[1].trim(), blockId: mdMatch[2] };
        lines = stripTrailingMatch(lines, mdMatch);
      }
    }
  }

  return {
    cleanText: lines.join('\n'),
    blockId,
    followUpTarget,
  };
}

/**
 * Append follow-up backlink and/or Obsidian block ID to an entry body.
 * Order invariant: `[[link#^id|↩]]` always precedes `^blockId`, which stays
 * at the very end so Obsidian indexes it as the block ID of the entry.
 */
export function appendThreadMetadataToText(
  text: string,
  meta: { followUpTarget?: FollowUpTarget | null; blockId?: string | null },
): string {
  const tokens: string[] = [];
  if (meta.followUpTarget) {
    tokens.push(`[[${meta.followUpTarget.linkText}#^${meta.followUpTarget.blockId}|↩]]`);
  }
  if (meta.blockId) {
    tokens.push(`^${meta.blockId}`);
  }
  if (tokens.length === 0) return text;

  const suffix = tokens.join(' ');
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normalized.trim().length === 0) {
    return suffix;
  }

  const lines = normalized.split('\n');
  let lastNonEmpty = lines.length - 1;
  while (lastNonEmpty >= 0 && lines[lastNonEmpty].trim().length === 0) {
    lastNonEmpty--;
  }
  if (lastNonEmpty < 0) return suffix;

  const lastLine = lines[lastNonEmpty];
  if (FENCE_CLOSE_RE.test(lastLine)) {
    return `${normalized}\n${suffix}`;
  }
  lines[lastNonEmpty] = `${lastLine.replace(/[ \t]+$/, '')} ${suffix}`;
  return lines.join('\n');
}

/** Generate a short unique block ID prefixed with `sm-`. */
export function generateBlockId(
  existingIds: Set<string>,
  rng: () => number = Math.random,
): string {
  for (let attempt = 0; attempt < 200; attempt++) {
    let body = '';
    for (let i = 0; i < 6; i++) {
      body += BLOCK_ID_CHARS[Math.floor(rng() * BLOCK_ID_CHARS.length) % BLOCK_ID_CHARS.length];
    }
    const id = `sm-${body}`;
    if (!existingIds.has(id)) return id;
  }
  return `sm-${Date.now().toString(36)}`;
}

/** Collect every trailing Obsidian block ID already present in a document. */
export function collectBlockIdsInDocument(content: string): Set<string> {
  const ids = new Set<string>();
  const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  for (const line of normalized.split('\n')) {
    const m = line.match(TRAILING_BLOCK_ID_RE);
    if (m) ids.add(m[1]);
  }
  return ids;
}

/**
 * Ensure the entry starting at `lineIndex` inside the target section ends with
 * an Obsidian block ID. Reuses an existing block ID when present; otherwise
 * generates a collision-free `^sm-xxxxxx` ID and returns the updated document.
 */
export function ensureEntryBlockIdInSection(
  content: string,
  settings: SparkMemoSettings,
  lineIndex: number,
  rng: () => number = Math.random,
): { content: string; blockId: string | null; changed: boolean } {
  const section = findSection(content, settings.targetHeading, settings.headingLevel);
  if (!section) return { content, blockId: null, changed: false };

  const sectionText = content.slice(section.from, section.to);
  const lines = sectionText.split('\n');
  if (lineIndex < 0 || lineIndex >= lines.length) {
    return { content, blockId: null, changed: false };
  }

  const tsRe = new RegExp(`^[-*+]\\s+(${settings.timestampPattern})(?=\\s|$)`);
  if (!tsRe.test(lines[lineIndex])) {
    return { content, blockId: null, changed: false };
  }

  let end = lineIndex + 1;
  while (end < lines.length && isContinuationLine(lines, end)) {
    end++;
  }

  let lastNonEmpty = end - 1;
  while (lastNonEmpty > lineIndex && lines[lastNonEmpty].trim().length === 0) {
    lastNonEmpty--;
  }

  const existingMatch = lines[lastNonEmpty].match(TRAILING_BLOCK_ID_RE);
  if (existingMatch) {
    return { content, blockId: existingMatch[1], changed: false };
  }

  const blockId = generateBlockId(collectBlockIdsInDocument(content), rng);
  const lastLine = lines[lastNonEmpty];
  if (FENCE_CLOSE_RE.test(lastLine)) {
    lines.splice(lastNonEmpty + 1, 0, `  ^${blockId}`);
  } else {
    lines[lastNonEmpty] = `${lastLine.replace(/[ \t]+$/, '')} ^${blockId}`;
  }

  const newSection = lines.join('\n');
  return {
    content: content.slice(0, section.from) + newSection + content.slice(section.to),
    blockId,
    changed: true,
  };
}

/**
 * Determine whether an entry is already part of any thread (either as a root
 * with follow-ups or as a follow-up itself). Entries with only a lone unrelated
 * `^blockId` and no follow-up relationship return `false`.
 */
export function isEntryAlreadyLinkedInThread(
  threadIndex: ThreadIndex | null,
  filePath: string,
  lineIndex: number,
  meta: EntryThreadMeta,
): boolean {
  if (meta.followUpTarget !== null) return true;
  if (!threadIndex) return false;
  return threadIndex.entryToThreadKey.has(makeThreadEntryKey(filePath, lineIndex));
}

/**
 * Attach a follow-up backlink (`[[linkText#^blockId|↩]]`) to an existing entry
 * inside the target section without modifying its body, timestamp, location, or
 * attachments. Preserves any existing trailing `^blockId` at the absolute end.
 */
export function attachFollowUpToEntryInSection(
  content: string,
  settings: SparkMemoSettings,
  lineIndex: number,
  followUpTarget: FollowUpTarget,
): { content: string; changed: boolean; reason?: 'missing-section' | 'invalid-line' | 'already-linked' } {
  const section = findSection(content, settings.targetHeading, settings.headingLevel);
  if (!section) return { content, changed: false, reason: 'missing-section' };

  const sectionText = content.slice(section.from, section.to);
  const lines = sectionText.split('\n');
  if (lineIndex < 0 || lineIndex >= lines.length) {
    return { content, changed: false, reason: 'invalid-line' };
  }

  const tsRe = new RegExp(`^[-*+]\\s+(${settings.timestampPattern})(?=\\s|$)`);
  const headMatch = lines[lineIndex].match(tsRe);
  if (!headMatch) {
    return { content, changed: false, reason: 'invalid-line' };
  }

  let end = lineIndex + 1;
  while (end < lines.length && isContinuationLine(lines, end)) {
    end++;
  }

  const headBody = lines[lineIndex].slice(headMatch[0].length).replace(/^[ \t]+/, '');
  const entryText = [headBody, ...lines.slice(lineIndex + 1, end)].join('\n');
  const existingMeta = extractThreadMetadata(entryText);
  if (existingMeta.followUpTarget !== null) {
    return { content, changed: false, reason: 'already-linked' };
  }

  let lastNonEmpty = end - 1;
  while (lastNonEmpty > lineIndex && lines[lastNonEmpty].trim().length === 0) {
    lastNonEmpty--;
  }

  const linkToken = `[[${followUpTarget.linkText}#^${followUpTarget.blockId}|↩]]`;
  const lastLine = lines[lastNonEmpty];
  const idMatch = lastLine.match(TRAILING_BLOCK_ID_RE);

  if (idMatch) {
    const existingId = idMatch[1];
    const beforeId = lastLine.slice(0, idMatch.index ?? 0);
    if (beforeId.trim().length === 0) {
      const indent = lastLine.match(/^[ \t]*/)?.[0] ?? '  ';
      lines[lastNonEmpty] = `${indent}${linkToken} ^${existingId}`;
    } else {
      lines[lastNonEmpty] = `${beforeId.replace(/[ \t]+$/, '')} ${linkToken} ^${existingId}`;
    }
  } else if (FENCE_CLOSE_RE.test(lastLine)) {
    lines.splice(lastNonEmpty + 1, 0, `  ${linkToken}`);
  } else {
    lines[lastNonEmpty] = `${lastLine.replace(/[ \t]+$/, '')} ${linkToken}`;
  }

  const newSection = lines.join('\n');
  return {
    content: content.slice(0, section.from) + newSection + content.slice(section.to),
    changed: true,
  };
}

function compareThreadRecords(a: ThreadEntryRecord, b: ThreadEntryRecord): number {
  if (a.dateKey !== b.dateKey) return a.dateKey < b.dateKey ? -1 : 1;
  if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
  return a.lineIndex - b.lineIndex;
}

/**
 * Group entries into flat chronological threads keyed by `<rootFilePath>#<blockId>`.
 * Entries with a lone block ID and no follow-ups are intentionally omitted.
 */
export function buildThreadIndex(
  days: Array<{ filePath: string; dateKey: string; entries: JournalEntry[] }>,
  resolveLinkTarget: (linkText: string, sourceFilePath: string) => string | null,
): ThreadIndex {
  const potentialRoots = new Map<string, ThreadEntryRecord>();
  const followUpsByKey = new Map<string, { rootFilePath: string; rootBlockId: string; list: ThreadEntryRecord[] }>();

  for (const day of days) {
    for (const entry of day.entries) {
      const meta = extractThreadMetadata(entry.text);
      const record: ThreadEntryRecord = {
        filePath: day.filePath,
        dateKey: day.dateKey,
        timestamp: entry.timestamp,
        lineIndex: entry.lineIndex,
        entry,
        meta,
        isRoot: false,
      };

      if (meta.blockId) {
        potentialRoots.set(makeThreadKey(day.filePath, meta.blockId), record);
      }

      if (meta.followUpTarget) {
        const resolvedPath =
          resolveLinkTarget(meta.followUpTarget.linkText, day.filePath) ??
          meta.followUpTarget.linkText;
        const threadKey = makeThreadKey(resolvedPath, meta.followUpTarget.blockId);
        // Ignore accidental self-link loops where an entry points to its own block ID.
        if (meta.blockId && resolvedPath === day.filePath && meta.followUpTarget.blockId === meta.blockId) {
          continue;
        }
        let bucket = followUpsByKey.get(threadKey);
        if (!bucket) {
          bucket = {
            rootFilePath: resolvedPath,
            rootBlockId: meta.followUpTarget.blockId,
            list: [],
          };
          followUpsByKey.set(threadKey, bucket);
        }
        bucket.list.push(record);
      }
    }
  }

  const threads = new Map<string, ThreadGroup>();
  const entryToThreadKey = new Map<string, string>();

  for (const [threadKey, bucket] of followUpsByKey.entries()) {
    if (bucket.list.length === 0) continue;
    const rawRoot = potentialRoots.get(threadKey) ?? null;
    const root = rawRoot ? { ...rawRoot, isRoot: true } : null;
    const seenKeys = new Set<string>();
    const items: ThreadEntryRecord[] = [];
    if (root) {
      const rKey = makeThreadEntryKey(root.filePath, root.lineIndex);
      seenKeys.add(rKey);
      items.push(root);
    }
    const followUps: ThreadEntryRecord[] = [];
    for (const f of bucket.list) {
      const fKey = makeThreadEntryKey(f.filePath, f.lineIndex);
      if (seenKeys.has(fKey)) continue;
      seenKeys.add(fKey);
      followUps.push(f);
      items.push(f);
    }
    if (followUps.length === 0) continue;

    followUps.sort(compareThreadRecords);
    items.sort(compareThreadRecords);

    threads.set(threadKey, {
      key: threadKey,
      rootFilePath: bucket.rootFilePath,
      rootBlockId: bucket.rootBlockId,
      root,
      followUps,
      items,
    });

    for (const item of items) {
      entryToThreadKey.set(makeThreadEntryKey(item.filePath, item.lineIndex), threadKey);
    }
  }

  return { threads, entryToThreadKey };
}
