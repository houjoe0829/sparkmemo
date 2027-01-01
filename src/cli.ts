import type { CliData, CliFlags, TFile } from 'obsidian';
import {
  TAG_TOKEN_RE,
  type SparkMemoSettings,
  appendToJournalSection,
  buildEntryLine,
  findSection,
  generateTimestamp,
  parseJournalEntries,
} from './section';
import {
  appendThreadMetadataToText,
  ensureEntryBlockIdInSection,
  extractThreadMetadata,
} from './threads';

export interface SparkMemoDailyNoteRef {
  date: string;
  path: string;
  basename: string;
}

export interface SparkMemoCliDeps {
  getSettings(): SparkMemoSettings;
  isDailyNotesEnabled(): boolean;
  todayIso(): string;
  nowTime(): string;
  listDailyNotes(): SparkMemoDailyNoteRef[];
  getDailyNoteByDate(date: string): SparkMemoDailyNoteRef | null;
  getDailyNoteByPath(path: string): SparkMemoDailyNoteRef | null;
  ensureDailyNote(date: string): Promise<SparkMemoDailyNoteRef>;
  readNote(path: string): Promise<string>;
  processNote(path: string, updater: (content: string) => string): Promise<string>;
  registerCliHandler?: (
    command: string,
    description: string,
    flags: CliFlags | null,
    handler: (params: CliData) => string | Promise<string>,
  ) => void;
}

export interface ParsedCliMemoRecord {
  date: string;
  path: string;
  basename: string;
  lineIndex: number;
  time: string;
  text: string;
  rawText: string;
  tags: string[];
  blockId: string | null;
  followUpTarget: { linkText: string; blockId: string } | null;
}

export const SPARK_MEMO_CLI_COMMANDS = {
  list: 'spark-memo:list',
  search: 'spark-memo:search',
  add: 'spark-memo:add',
  reply: 'spark-memo:reply',
} as const;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function okJson(data: Record<string, unknown>): string {
  return JSON.stringify({ ok: true, ...data }, null, 2);
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (typeof error === 'number' || typeof error === 'boolean' || typeof error === 'bigint') {
    return String(error);
  }
  try {
    return JSON.stringify(error);
  } catch {
    return 'Unknown error';
  }
}

function errorJson(error: unknown): string {
  return JSON.stringify({ ok: false, error: formatErrorMessage(error) }, null, 2);
}

async function runCliJson(
  fn: () => Promise<Record<string, unknown>> | Record<string, unknown>,
): Promise<string> {
  try {
    return okJson(await fn());
  } catch (error) {
    return errorJson(error);
  }
}

function cleanParam(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseIsoDate(value: string, fieldName: string): string {
  if (!ISO_DATE_RE.test(value)) {
    throw new Error(`${fieldName} 必须是有效的 YYYY-MM-DD 日期：${value}`);
  }
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y
    || dt.getUTCMonth() !== m - 1
    || dt.getUTCDate() !== d
  ) {
    throw new Error(`${fieldName} 必须是有效的 YYYY-MM-DD 日期：${value}`);
  }
  return value;
}

function parseTimeHHMM(value: string): string {
  if (!TIME_HHMM_RE.test(value)) {
    throw new Error(`time 必须是 24 小时制 HH:MM 格式：${value}`);
  }
  return value;
}

function parsePositiveLimit(raw: string | undefined, fallback?: number): number | undefined {
  const cleaned = cleanParam(raw);
  if (!cleaned) return fallback;
  const num = Number(cleaned);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`limit 必须是正整数：${cleaned}`);
  }
  return num;
}

function parseNonNegativeInt(raw: string, fieldName: string): number {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`${fieldName} 必须是非负整数：${raw}`);
  }
  return num;
}

function normalizeTag(raw: string): string {
  return raw.trim().replace(/^#+/, '');
}

export function extractTags(text: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  const re = new RegExp(TAG_TOKEN_RE.source, TAG_TOKEN_RE.flags);
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const tag = match[2];
    const lower = tag.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      tags.push(tag);
    }
  }
  return tags;
}

export function formatBodyWithTags(text: string, tagsParam: string | undefined): string {
  const normalizedText = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!tagsParam) return normalizedText;
  const requested = tagsParam
    .split(',')
    .map(normalizeTag)
    .filter(tag => tag.length > 0);
  if (requested.length === 0) return normalizedText;

  const existing = new Set(extractTags(normalizedText).map(tag => tag.toLowerCase()));
  const missing: string[] = [];
  for (const tag of requested) {
    const lower = tag.toLowerCase();
    if (!existing.has(lower)) {
      existing.add(lower);
      missing.push(`#${tag}`);
    }
  }
  if (missing.length === 0) return normalizedText;
  return normalizedText.length > 0
    ? `${missing.join(' ')} ${normalizedText}`
    : missing.join(' ');
}

function parseMemoRecordsFromContent(
  note: SparkMemoDailyNoteRef,
  content: string,
  settings: SparkMemoSettings,
): ParsedCliMemoRecord[] {
  const section = findSection(content, settings.targetHeading, settings.headingLevel);
  if (!section) return [];
  const sectionText = content.slice(section.from, section.to);
  return parseJournalEntries(sectionText, settings.timestampPattern).map(entry => {
    const meta = extractThreadMetadata(entry.text);
    return {
      date: note.date,
      path: note.path,
      basename: note.basename,
      lineIndex: entry.lineIndex,
      time: entry.timestamp,
      text: meta.cleanText,
      rawText: entry.text,
      tags: extractTags(meta.cleanText),
      blockId: meta.blockId,
      followUpTarget: meta.followUpTarget,
    };
  });
}

function serializeRecord(record: ParsedCliMemoRecord): Record<string, unknown> {
  return {
    date: record.date,
    path: record.path,
    lineIndex: record.lineIndex,
    time: record.time,
    text: record.text,
    rawText: record.rawText,
    tags: record.tags,
    blockId: record.blockId,
    followUpTarget: record.followUpTarget,
  };
}

function matchesTag(record: ParsedCliMemoRecord, tagFilter: string | undefined): boolean {
  if (!tagFilter) return true;
  const target = normalizeTag(tagFilter).toLowerCase();
  if (!target) return true;
  return record.tags.some(tag => {
    const lower = tag.toLowerCase();
    return lower === target || lower.startsWith(`${target}/`);
  });
}

function normalizeDateRange(params: CliData, defaultToday: string | null): { from?: string; to?: string } {
  const dateParam = cleanParam(params.date);
  const fromParam = cleanParam(params.from);
  const toParam = cleanParam(params.to);

  if (dateParam) {
    const d = parseIsoDate(dateParam, 'date');
    return { from: d, to: d };
  }
  if (!fromParam && !toParam) {
    return defaultToday ? { from: defaultToday, to: defaultToday } : {};
  }
  const from = fromParam ? parseIsoDate(fromParam, 'from') : undefined;
  const to = toParam ? parseIsoDate(toParam, 'to') : from;
  if (from && to && from > to) {
    throw new Error(`开始日期不能晚于结束日期：${from} > ${to}`);
  }
  return { from, to };
}

function findMatchingNotes(
  deps: SparkMemoCliDeps,
  range: { from?: string; to?: string },
): SparkMemoDailyNoteRef[] {
  return deps
    .listDailyNotes()
    .filter(note => {
      if (range.from && note.date < range.from) return false;
      if (range.to && note.date > range.to) return false;
      return true;
    })
    .sort((a, b) => a.date.localeCompare(b.date));
}

function normalizeBlockId(raw: string): string {
  return raw.trim().replace(/^\^+/, '');
}

async function resolveReplyTarget(
  deps: SparkMemoCliDeps,
  params: CliData,
  settings: SparkMemoSettings,
): Promise<{ note: SparkMemoDailyNoteRef; record: ParsedCliMemoRecord }> {
  const targetPath = cleanParam(params.targetPath);
  const targetDateRaw = cleanParam(params.targetDate);
  const targetBlockIdRaw = cleanParam(params.targetBlockId);
  const targetLineRaw = cleanParam(params.targetLine);
  const targetTimeRaw = cleanParam(params.targetTime);

  if (!targetBlockIdRaw && !targetLineRaw && !targetTimeRaw) {
    throw new Error('请至少提供 targetBlockId、targetLine 或 targetTime 来定位原 Memo。');
  }

  const targetBlockId = targetBlockIdRaw ? normalizeBlockId(targetBlockIdRaw) : undefined;
  const targetLine = targetLineRaw !== undefined ? parseNonNegativeInt(targetLineRaw, 'targetLine') : undefined;
  const targetTime = targetTimeRaw ? parseTimeHHMM(targetTimeRaw) : undefined;

  let candidateNotes: SparkMemoDailyNoteRef[] = [];
  if (targetPath) {
    const note = deps.getDailyNoteByPath(targetPath);
    if (!note) {
      throw new Error(`未找到目标日记：${targetPath}`);
    }
    candidateNotes = [note];
  } else if (targetDateRaw) {
    const targetDate = parseIsoDate(targetDateRaw, 'targetDate');
    const note = deps.getDailyNoteByDate(targetDate);
    if (!note) {
      throw new Error(`未找到日期为 ${targetDate} 的日记。`);
    }
    candidateNotes = [note];
  } else if (targetBlockId) {
    candidateNotes = deps.listDailyNotes().sort((a, b) => b.date.localeCompare(a.date));
  } else {
    throw new Error('按 targetLine 或 targetTime 定位时，必须同时传入 targetDate 或 targetPath。');
  }

  const matches: Array<{ note: SparkMemoDailyNoteRef; record: ParsedCliMemoRecord }> = [];
  for (const note of candidateNotes) {
    const content = await deps.readNote(note.path);
    const records = parseMemoRecordsFromContent(note, content, settings);
    for (const record of records) {
      if (targetBlockId && record.blockId !== targetBlockId) continue;
      if (targetLine !== undefined && record.lineIndex !== targetLine) continue;
      if (targetTime && record.time !== targetTime) continue;
      matches.push({ note, record });
    }
  }

  if (matches.length === 0) {
    throw new Error('未找到匹配的原 Memo 条目。');
  }
  if (matches.length > 1) {
    throw new Error(`匹配到 ${matches.length} 条 Memo，请改用 targetLine 或 targetBlockId 精确定位。`);
  }
  return matches[0];
}

export function registerSparkMemoCliWithDeps(deps: SparkMemoCliDeps): void {
  if (typeof deps.registerCliHandler !== 'function') {
    return;
  }

  deps.registerCliHandler(
    SPARK_MEMO_CLI_COMMANDS.list,
    '按日期或范围列出 Spark Memo 条目',
    {
      date: { value: '<YYYY-MM-DD>', description: '查询单日日记（默认今天）' },
      from: { value: '<YYYY-MM-DD>', description: '开始日期' },
      to: { value: '<YYYY-MM-DD>', description: '结束日期（默认同开始日期）' },
      tag: { value: '<tag>', description: '按标签筛选（可不带 #）' },
      limit: { value: '<number>', description: '最多返回条数' },
    },
    async params => runCliJson(async () => {
      if (!deps.isDailyNotesEnabled()) {
        throw new Error('未启用核心「日记」插件，无法读取 Spark Memo。');
      }
      const settings = deps.getSettings();
      const range = normalizeDateRange(params, deps.todayIso());
      const tagFilter = cleanParam(params.tag);
      const limit = parsePositiveLimit(params.limit);
      const notes = findMatchingNotes(deps, range);

      let records: ParsedCliMemoRecord[] = [];
      for (const note of notes) {
        const content = await deps.readNote(note.path);
        const dayRecords = parseMemoRecordsFromContent(note, content, settings)
          .filter(record => matchesTag(record, tagFilter));
        records.push(...dayRecords);
      }

      const total = records.length;
      if (limit !== undefined) {
        records = records.slice(0, limit);
      }
      return {
        from: range.from ?? null,
        to: range.to ?? null,
        count: records.length,
        total,
        entries: records.map(serializeRecord),
      };
    }),
  );

  deps.registerCliHandler(
    SPARK_MEMO_CLI_COMMANDS.search,
    '跨日记搜索 Spark Memo 条目',
    {
      query: { value: '<text>', description: '正文关键词（不区分大小写）' },
      tag: { value: '<tag>', description: '按标签筛选（可不带 #）' },
      from: { value: '<YYYY-MM-DD>', description: '开始日期' },
      to: { value: '<YYYY-MM-DD>', description: '结束日期' },
      limit: { value: '<number>', description: '最多返回条数（默认 50）' },
    },
    async params => runCliJson(async () => {
      if (!deps.isDailyNotesEnabled()) {
        throw new Error('未启用核心「日记」插件，无法搜索 Spark Memo。');
      }
      const query = cleanParam(params.query)?.toLowerCase();
      const tagFilter = cleanParam(params.tag);
      const range = normalizeDateRange(params, null);
      if (!query && !tagFilter && !range.from && !range.to) {
        throw new Error('请至少提供 query、tag 或日期范围（from / to）之一。');
      }

      const settings = deps.getSettings();
      const limit = parsePositiveLimit(params.limit, 50) ?? 50;
      const notes = findMatchingNotes(deps, range).reverse();

      const matched: ParsedCliMemoRecord[] = [];
      for (const note of notes) {
        const content = await deps.readNote(note.path);
        const dayRecords = parseMemoRecordsFromContent(note, content, settings).reverse();
        for (const record of dayRecords) {
          if (!matchesTag(record, tagFilter)) continue;
          if (query && !record.rawText.toLowerCase().includes(query)) continue;
          matched.push(record);
        }
      }

      const total = matched.length;
      const entries = matched.slice(0, limit);
      return {
        count: entries.length,
        total,
        entries: entries.map(serializeRecord),
      };
    }),
  );

  deps.registerCliHandler(
    SPARK_MEMO_CLI_COMMANDS.add,
    '按 Spark Memo 当前设置追加一条 Memo 到日记',
    {
      text: { value: '<text>', description: 'Memo 正文（支持 \\n 换行）', required: true },
      tags: { value: '<a,b>', description: '要附带的标签，英文逗号分隔' },
      date: { value: '<YYYY-MM-DD>', description: '目标日记日期（默认今天）' },
      time: { value: '<HH:MM>', description: '条目时间戳（默认当前时间）' },
    },
    async params => runCliJson(async () => {
      if (!deps.isDailyNotesEnabled()) {
        throw new Error('未启用核心「日记」插件，无法写入 Spark Memo。');
      }
      const rawText = params.text;
      if (typeof rawText !== 'string' || rawText.trim().length === 0) {
        throw new Error('缺少必填参数 text。');
      }

      const dateRaw = cleanParam(params.date);
      const date = dateRaw ? parseIsoDate(dateRaw, 'date') : deps.todayIso();
      const timeRaw = cleanParam(params.time);
      const time = timeRaw ? parseTimeHHMM(timeRaw) : deps.nowTime();
      const body = formatBodyWithTags(rawText, cleanParam(params.tags));
      const settings = deps.getSettings();
      const line = buildEntryLine(body, time);

      const note = await deps.ensureDailyNote(date);
      const updatedContent = await deps.processNote(
        note.path,
        content => appendToJournalSection(content, settings, line),
      );
      const records = parseMemoRecordsFromContent(note, updatedContent, settings);
      const last = records[records.length - 1];

      return {
        date: note.date,
        path: note.path,
        time,
        lineIndex: last?.lineIndex ?? null,
        text: body,
        tags: extractTags(body),
      };
    }),
  );

  deps.registerCliHandler(
    SPARK_MEMO_CLI_COMMANDS.reply,
    '按 Spark Memo 原生独立追记格式追加追记并挂反向链接',
    {
      text: { value: '<text>', description: '追记正文', required: true },
      tags: { value: '<a,b>', description: '要附带的标签，英文逗号分隔' },
      date: { value: '<YYYY-MM-DD>', description: '追记写入的日记日期（默认今天）' },
      time: { value: '<HH:MM>', description: '追记时间戳（默认当前时间）' },
      targetDate: { value: '<YYYY-MM-DD>', description: '原 Memo 所在日记日期' },
      targetPath: { value: '<path>', description: '原 Memo 所在日记精确路径' },
      targetBlockId: { value: '<id>', description: '原 Memo 块标识（如 sm-xxxxxx）' },
      targetLine: { value: '<number>', description: '原 Memo 在章节内的行索引' },
      targetTime: { value: '<HH:MM>', description: '原 Memo 的时间戳' },
    },
    async params => runCliJson(async () => {
      if (!deps.isDailyNotesEnabled()) {
        throw new Error('未启用核心「日记」插件，无法写入追记。');
      }
      const rawText = params.text;
      if (typeof rawText !== 'string' || rawText.trim().length === 0) {
        throw new Error('缺少必填参数 text。');
      }

      const settings = deps.getSettings();
      const target = await resolveReplyTarget(deps, params, settings);

      let ensuredBlockId: string | null = null;
      await deps.processNote(target.note.path, content => {
        const res = ensureEntryBlockIdInSection(content, settings, target.record.lineIndex);
        ensuredBlockId = res.blockId;
        return res.changed ? res.content : content;
      });
      if (!ensuredBlockId) {
        throw new Error('未能为原 Memo 生成或读取块标识。');
      }

      const replyDateRaw = cleanParam(params.date);
      const replyDate = replyDateRaw ? parseIsoDate(replyDateRaw, 'date') : deps.todayIso();
      const timeRaw = cleanParam(params.time);
      const time = timeRaw ? parseTimeHHMM(timeRaw) : deps.nowTime();
      const baseBody = formatBodyWithTags(rawText, cleanParam(params.tags));
      const replyBody = appendThreadMetadataToText(baseBody, {
        followUpTarget: {
          linkText: target.note.basename,
          blockId: ensuredBlockId,
        },
      });
      const line = buildEntryLine(replyBody, time);

      const replyNote = await deps.ensureDailyNote(replyDate);
      const updatedReplyContent = await deps.processNote(
        replyNote.path,
        content => appendToJournalSection(content, settings, line),
      );
      const replyRecords = parseMemoRecordsFromContent(replyNote, updatedReplyContent, settings);
      const last = replyRecords[replyRecords.length - 1];

      return {
        date: replyNote.date,
        path: replyNote.path,
        time,
        lineIndex: last?.lineIndex ?? null,
        targetDate: target.note.date,
        targetPath: target.note.path,
        targetBlockId: ensuredBlockId,
        targetLine: target.record.lineIndex,
        text: replyBody,
      };
    }),
  );
}

export type RegisterCliHandlerFn = (
  command: string,
  description: string,
  flags: CliFlags | null,
  handler: (params: CliData) => string | Promise<string>,
) => void;

export interface SparkMemoPluginCliHost {
  settings: SparkMemoSettings;
  app: {
    vault: {
      getFileByPath(path: string): TFile | null;
      cachedRead(file: TFile): Promise<string>;
      process(file: TFile, fn: (data: string) => string): Promise<string>;
    };
  };
  registerCliHandler?: RegisterCliHandlerFn;
  dailyNotes: {
    isLoaded(): boolean;
    getAllDailyNotes(): Record<string, TFile>;
    getDateIsoFromFile(file: TFile): string | null;
    getDailyNoteByDate(date: string): TFile | null;
    createDailyNoteByDate(date: string): Promise<TFile>;
    todayIso(): string;
  };
}

function toNoteRef(date: string, file: TFile): SparkMemoDailyNoteRef {
  return { date, path: file.path, basename: file.basename };
}

export function registerSparkMemoCli(plugin: SparkMemoPluginCliHost): void {
  const deps: SparkMemoCliDeps = {
    getSettings: () => plugin.settings,
    isDailyNotesEnabled: () => plugin.dailyNotes.isLoaded(),
    todayIso: () => plugin.dailyNotes.todayIso(),
    nowTime: () => generateTimestamp(),
    listDailyNotes: () => {
      const all = plugin.dailyNotes.getAllDailyNotes();
      const refs: SparkMemoDailyNoteRef[] = [];
      for (const file of Object.values(all)) {
        const date = plugin.dailyNotes.getDateIsoFromFile(file);
        if (date) refs.push(toNoteRef(date, file));
      }
      return refs;
    },
    getDailyNoteByDate: date => {
      const file = plugin.dailyNotes.getDailyNoteByDate(date);
      return file ? toNoteRef(date, file) : null;
    },
    getDailyNoteByPath: path => {
      const file = plugin.app.vault.getFileByPath(path);
      if (!file) return null;
      const date = plugin.dailyNotes.getDateIsoFromFile(file) ?? '';
      return toNoteRef(date, file);
    },
    ensureDailyNote: async date => {
      const existing = plugin.dailyNotes.getDailyNoteByDate(date);
      if (existing) return toNoteRef(date, existing);
      const created = await plugin.dailyNotes.createDailyNoteByDate(date);
      return toNoteRef(date, created);
    },
    readNote: async path => {
      const file = plugin.app.vault.getFileByPath(path);
      if (!file) throw new Error(`未找到日记文件：${path}`);
      return await plugin.app.vault.cachedRead(file);
    },
    processNote: async (path, updater) => {
      const file = plugin.app.vault.getFileByPath(path);
      if (!file) throw new Error(`未找到日记文件：${path}`);
      return await plugin.app.vault.process(file, updater);
    },
    registerCliHandler: plugin.registerCliHandler,
  };
  registerSparkMemoCliWithDeps(deps);
}
