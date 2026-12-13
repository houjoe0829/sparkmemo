/**
 * Pure, Obsidian-free utilities for detecting and safely merging iCloud-style
 * daily-note conflict copies (e.g. `2026-12-13 2.md`) back into their primary
 * daily note (`2026-12-13.md`).
 */

import {
  findSection,
  isContinuationLine,
  type SparkMemoSettings,
} from './section';

export interface RawJournalEntryBlock {
  timestamp: string;
  /** Original lines belonging to this entry, preserving indentation and soft breaks. */
  raw: string;
  /** Normalized form used only for exact-duplicate detection. */
  normalized: string;
}

export type ConflictMergeReason =
  | 'ok'
  | 'empty-conflict'
  | 'extra-content'
  | 'non-entry-lines';

export interface ConflictMergePlan {
  canAutoMerge: boolean;
  reason: ConflictMergeReason;
  mergedContent: string;
  addedCount: number;
  duplicateCount: number;
  changed: boolean;
}

/**
 * Extract the primary daily note basename from an iCloud conflict copy basename.
 *
 * iCloud Drive appends ` 2`, ` 3`, ... before `.md` when two devices create or
 * edit the same file concurrently. Returns `null` when the basename does not
 * follow that pattern.
 */
export function extractPrimaryBasenameFromConflict(
  conflictBasename: string,
): string | null {
  const m = conflictBasename.match(/^(.+)\s+(\d+)$/);
  if (!m) return null;
  const copyNum = Number.parseInt(m[2], 10);
  if (!Number.isFinite(copyNum) || copyNum < 2) return null;
  const primary = m[1].trim();
  return primary.length > 0 ? primary : null;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function stripLeadingFrontmatter(doc: string): string {
  const norm = normalizeNewlines(doc);
  if (!norm.startsWith('---\n') && norm !== '---') return norm;
  const lines = norm.split('\n');
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      return lines.slice(i + 1).join('\n');
    }
  }
  return norm;
}

function normalizeEntryForDedup(raw: string): string {
  return normalizeNewlines(raw)
    .split('\n')
    .map(line => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .trim();
}

function compareTimestamp(a: string, b: string): number {
  const ma = a.match(/^(\d{1,2}):(\d{2})$/);
  const mb = b.match(/^(\d{1,2}):(\d{2})$/);
  if (ma && mb) {
    const minsA = Number.parseInt(ma[1], 10) * 60 + Number.parseInt(ma[2], 10);
    const minsB = Number.parseInt(mb[1], 10) * 60 + Number.parseInt(mb[2], 10);
    return minsA - minsB;
  }
  return a.localeCompare(b);
}

interface ParsedRawSection {
  entries: RawJournalEntryBlock[];
  /** Non-empty lines that are neither an entry head nor a continuation line. */
  strayLines: string[];
  /** Lines before the first entry (for preserving primary section preamble). */
  leadingLines: string[];
  /** Lines after the last entry (for preserving primary section trailer). */
  trailingLines: string[];
}

function parseRawSectionBlocks(
  sectionText: string,
  timestampPattern: string,
): ParsedRawSection {
  const tsRe = new RegExp(`^[-*+]\\s+(${timestampPattern})(?=\\s|$)`);
  const lines = normalizeNewlines(sectionText).split('\n');
  const entries: RawJournalEntryBlock[] = [];
  const strayLines: string[] = [];
  const leadingLines: string[] = [];
  const trailingLines: string[] = [];

  let i = 0;
  let seenFirstEntry = false;
  let lastEntryEnd = 0;

  while (i < lines.length) {
    const line = lines[i];
    const m = tsRe.exec(line);
    if (m) {
      seenFirstEntry = true;
      const start = i;
      i++;
      while (i < lines.length && isContinuationLine(lines, i)) {
        i++;
      }
      const raw = lines.slice(start, i).join('\n');
      entries.push({
        timestamp: m[1],
        raw,
        normalized: normalizeEntryForDedup(raw),
      });
      lastEntryEnd = i;
      continue;
    }

    if (!seenFirstEntry) {
      leadingLines.push(line);
    }
    if (line.trim().length > 0) {
      strayLines.push(line);
    }
    i++;
  }

  if (seenFirstEntry && lastEntryEnd < lines.length) {
    trailingLines.push(...lines.slice(lastEntryEnd));
  }

  return { entries, strayLines, leadingLines, trailingLines };
}

function findHeadingLineStart(doc: string, sectionFrom: number): number {
  if (sectionFrom <= 0) return 0;
  // `section.from` points right after the `\n` at the end of the heading line.
  const headingLineEnd = sectionFrom - 1;
  const prevNewline = doc.lastIndexOf('\n', headingLineEnd - 1);
  return prevNewline === -1 ? 0 : prevNewline + 1;
}

/**
 * Plan a safe, chronological merge of `conflictContent` into `primaryContent`.
 *
 * Refuses to auto-merge (and leaves `changed: false`) if the conflict copy
 * contains non-empty content outside the target Memo section or non-entry lines
 * inside it, so no user text can ever be silently dropped.
 */
export function planConflictMerge(
  primaryContent: string,
  conflictContent: string,
  settings: Pick<SparkMemoSettings, 'targetHeading' | 'headingLevel' | 'timestampPattern'>,
): ConflictMergePlan {
  const primaryNorm = normalizeNewlines(primaryContent);
  const conflictBody = stripLeadingFrontmatter(conflictContent);

  if (conflictBody.trim().length === 0) {
    return {
      canAutoMerge: true,
      reason: 'empty-conflict',
      mergedContent: primaryNorm,
      addedCount: 0,
      duplicateCount: 0,
      changed: false,
    };
  }

  const conflictSection = findSection(
    conflictBody,
    settings.targetHeading,
    settings.headingLevel,
  );
  if (!conflictSection) {
    return {
      canAutoMerge: false,
      reason: 'extra-content',
      mergedContent: primaryNorm,
      addedCount: 0,
      duplicateCount: 0,
      changed: false,
    };
  }

  const headingStart = findHeadingLineStart(conflictBody, conflictSection.from);
  const beforeHeading = conflictBody.slice(0, headingStart);
  const afterSection = conflictBody.slice(conflictSection.to);
  if (beforeHeading.trim().length > 0 || afterSection.trim().length > 0) {
    return {
      canAutoMerge: false,
      reason: 'extra-content',
      mergedContent: primaryNorm,
      addedCount: 0,
      duplicateCount: 0,
      changed: false,
    };
  }

  const conflictSectionText = conflictBody.slice(
    conflictSection.from,
    conflictSection.to,
  );
  const parsedConflict = parseRawSectionBlocks(
    conflictSectionText,
    settings.timestampPattern,
  );

  if (parsedConflict.strayLines.length > 0) {
    return {
      canAutoMerge: false,
      reason: 'non-entry-lines',
      mergedContent: primaryNorm,
      addedCount: 0,
      duplicateCount: 0,
      changed: false,
    };
  }

  if (parsedConflict.entries.length === 0) {
    return {
      canAutoMerge: true,
      reason: 'empty-conflict',
      mergedContent: primaryNorm,
      addedCount: 0,
      duplicateCount: 0,
      changed: false,
    };
  }

  const primarySection = findSection(
    primaryNorm,
    settings.targetHeading,
    settings.headingLevel,
  );

  if (!primarySection) {
    const deduped: RawJournalEntryBlock[] = [];
    const seen = new Set<string>();
    let duplicateCount = 0;
    for (const entry of parsedConflict.entries) {
      if (seen.has(entry.normalized)) {
        duplicateCount++;
        continue;
      }
      seen.add(entry.normalized);
      deduped.push(entry);
    }
    deduped.sort((a, b) => compareTimestamp(a.timestamp, b.timestamp));
    const prefix = '#'.repeat(settings.headingLevel) + ' ' + settings.targetHeading;
    const sep = primaryNorm.length === 0 || primaryNorm.endsWith('\n') ? '' : '\n';
    const joined = deduped.map(e => e.raw).join('\n');
    const mergedContent = `${primaryNorm}${sep}\n${prefix}\n${joined}\n`;
    return {
      canAutoMerge: true,
      reason: 'ok',
      mergedContent,
      addedCount: deduped.length,
      duplicateCount,
      changed: deduped.length > 0,
    };
  }

  const primarySectionText = primaryNorm.slice(
    primarySection.from,
    primarySection.to,
  );
  const parsedPrimary = parseRawSectionBlocks(
    primarySectionText,
    settings.timestampPattern,
  );

  const seen = new Set<string>(parsedPrimary.entries.map(e => e.normalized));
  const mergedEntries = [...parsedPrimary.entries];
  let addedCount = 0;
  let duplicateCount = 0;

  for (const entry of parsedConflict.entries) {
    if (seen.has(entry.normalized)) {
      duplicateCount++;
      continue;
    }
    seen.add(entry.normalized);
    // Insert after all entries whose timestamp is <= this entry's timestamp
    // so existing primary order is preserved and ties keep primary first.
    let insertAt = mergedEntries.length;
    for (let idx = 0; idx < mergedEntries.length; idx++) {
      if (compareTimestamp(entry.timestamp, mergedEntries[idx].timestamp) < 0) {
        insertAt = idx;
        break;
      }
    }
    mergedEntries.splice(insertAt, 0, entry);
    addedCount++;
  }

  if (addedCount === 0) {
    return {
      canAutoMerge: true,
      reason: 'ok',
      mergedContent: primaryNorm,
      addedCount: 0,
      duplicateCount,
      changed: false,
    };
  }

  const beforeSection = primaryNorm.slice(0, primarySection.from);
  const afterPrimarySection = primaryNorm.slice(primarySection.to);

  // Preserve any non-empty leading lines in the primary section (if any),
  // followed by all merged entries, without stacking blank lines.
  const leadingNonEmpty = parsedPrimary.leadingLines
    .filter(l => l.trim().length > 0);
  const bodyLines = [
    ...leadingNonEmpty,
    ...mergedEntries.map(e => e.raw),
  ];
  const newSectionBody = bodyLines.join('\n') + '\n';

  let mergedContent: string;
  if (afterPrimarySection.length === 0) {
    mergedContent = beforeSection + newSectionBody;
  } else {
    mergedContent = beforeSection + newSectionBody + '\n' + afterPrimarySection;
  }

  return {
    canAutoMerge: true,
    reason: 'ok',
    mergedContent,
    addedCount,
    duplicateCount,
    changed: true,
  };
}
