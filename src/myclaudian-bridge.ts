import { type App, Platform } from 'obsidian';
import { t } from './i18n';
import { notice } from './notice';

export interface MemoSeed {
  /** `HH:MM` as written in the journal. */
  timestamp: string;
  /** `YYYY-MM-DD`. */
  date: string;
  /** Raw markdown body, without the `- HH:MM` prefix. */
  text: string;
  /**
   * Vault-relative path of the daily note this memo lives in, or null when the day
   * has no file behind it. Sent along so the conversation is recorded under that
   * note's 「与此相关」 rather than floating free of where it came from.
   */
  notePath: string | null;
}

interface MyClaudianPlugin {
  openComposerWithContext(input: {
    kind: 'memo';
    date: string;
    timestamp: string;
    text: string;
    notePath?: string;
  }): Promise<boolean>;
}

interface PluginRegistry {
  enabledPlugins?: Set<string>;
  plugins?: Record<string, unknown>;
}

const DESKTOP_PLUGIN_IDS = ['koda', 'myclaudian'] as const;
const MOBILE_PLUGIN_IDS = ['koda', 'myclaudian-remote', 'myclaudian'] as const;

/**
 * Resolve Koda's plugin instance (`koda`, with legacy fallback to desktop `myclaudian`
 * or mobile `myclaudian-remote` / `myclaudian`), or null when missing, disabled, or
 * predating `openComposerWithContext`.
 */
export function getMyClaudian(app: App): MyClaudianPlugin | null {
  const registry = (app as unknown as { plugins?: PluginRegistry }).plugins;
  const ids = Platform.isMobile ? MOBILE_PLUGIN_IDS : DESKTOP_PLUGIN_IDS;
  for (const id of ids) {
    if (registry?.enabledPlugins && !registry.enabledPlugins.has(id)) continue;
    const plugin = registry?.plugins?.[id] as Partial<MyClaudianPlugin> | undefined;
    if (typeof plugin?.openComposerWithContext === 'function') {
      return plugin as MyClaudianPlugin;
    }
  }
  return null;
}

/** True when Koda (or legacy desktop/mobile plugin IDs) is enabled in this vault. */
export function isKodaEnabled(app: App): boolean {
  const registry = (app as unknown as { plugins?: PluginRegistry }).plugins;
  if (!registry) return false;
  const ids = Platform.isMobile ? MOBILE_PLUGIN_IDS : DESKTOP_PLUGIN_IDS;
  if (registry.enabledPlugins) {
    return ids.some(id => registry.enabledPlugins?.has(id) === true);
  }
  return ids.some(id => Boolean(registry.plugins?.[id]));
}

/** True when the "Send to Koda" entry has somewhere to open. */
export function isMyClaudianAvailable(app: App): boolean {
  return getMyClaudian(app) !== null;
}

/** Open Koda's blank composer with the memo attached as a removable context chip. */
export async function openMemoInMyClaudian(app: App, seed: MemoSeed): Promise<boolean> {
  const plugin = getMyClaudian(app);
  if (!plugin) {
    notice(t('myclaudian.unavailable'));
    return false;
  }
  try {
    return await plugin.openComposerWithContext({
      kind: 'memo',
      date: seed.date,
      timestamp: seed.timestamp,
      text: seed.text,
      ...(seed.notePath ? { notePath: seed.notePath } : {}),
    });
  } catch (error) {
    notice(t('myclaudian.sendError', { error: error instanceof Error ? error.message : String(error) }));
    return false;
  }
}
