import { ChannelType } from "discord.js";
import type { Guild, GuildChannel } from "discord.js";
import { config } from "./config";

// Keeps the groups category tidy: the #snek-groups listing channel first, then every other
// text-style channel alphabetically. Voice channels are ordered separately by Discord, so they're left alone.

const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
const sortKey = (name: string) => name.replace(/[-_]+/g, " ").trim();

let timer: NodeJS.Timeout | null = null;

export function scheduleGroupSort(guild: Guild): void {
  if (!config.groupsCategoryId) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    sortGroupChannels(guild).catch(e => console.error("Failed to sort group channels:", e));
  }, 1000);
}

export async function sortGroupChannels(guild: Guild): Promise<void> {
  const categoryId = config.groupsCategoryId;
  if (!categoryId) return;
  const channels = [...guild.channels.cache.values()].filter(
    (c) => c.parentId === categoryId && !c.isThread() &&
      c.type !== ChannelType.GuildVoice && c.type !== ChannelType.GuildStageVoice
  ) as GuildChannel[];
  if (channels.length < 2) return;

  const current = [...channels].sort((a, b) => a.rawPosition - b.rawPosition || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  const desired = [...channels].sort((a, b) => {
    if (a.id === config.groupsChannelId) return -1;
    if (b.id === config.groupsChannelId) return 1;
    return collator.compare(sortKey(a.name), sortKey(b.name));
  });
  const positionsDistinct = new Set(current.map(c => c.rawPosition)).size === current.length;
  if (positionsDistinct && current.every((c, i) => c.id === desired[i].id)) return;

  const base = Math.min(...channels.map(c => c.rawPosition));
  await guild.channels.setPositions(desired.map((c, i) => ({ channel: c.id, position: base + i })));
  console.log(`Sorted ${desired.length} group channels.`);
}
