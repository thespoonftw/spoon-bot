import {
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  IntentsBitField,
  OverwriteType,
  Partials,
  PermissionFlagsBits,
} from "discord.js";
import type { Message } from "discord.js";
import dotenv from "dotenv";
import { config } from "./config";
import { makeMemberEntry } from "./types";
import { eventStates, groupStates, loadState, persistState, loadGroupState, persistGroupState } from "./state";
import { updateEventMessages, updateGroupMessages } from "./messageSync";
import { handleEventInteractions } from "./interactions/eventInteractions";
import { handleDatePickerInteractions } from "./interactions/datePickerInteractions";
import { handleGroupInteractions } from "./interactions/groupInteractions";
import { handleLeaveInteractions } from "./interactions/leaveInteractions";
import { loadBirthdays, handleBirthdayInteractions, scheduleBirthdayAnnouncements } from "./birthdays";
import { loadAlbums, handleAlbumReaction, handleAlbumMessageCreate, handleAlbumUploadInteraction } from "./albums";
import { handleCalendarInteraction } from "./calendarFeed";
import { setEventDiscordClient, handleInviteInteraction } from "./eventCreation";
import { startWebServer, setAlbumDiscordClient, setUpdateEventMessages } from "./albumServer";
import { initAuth } from "./auth";
import { startArchipelagoRelay } from "./archipelago";
import { setReviewsDiscordClient } from "./reviews";
import { startLocationShares, handleLocationInteractions } from "./location";
import { hasPresenceIntent, startSnekTracking, countSnekMessage } from "./snekMembers";
import { startSmartSearch } from "./smartSearch";
import { startFaceScan } from "./faces";
import { handleCustomiseInteractions, sweepIconRoles } from "./customise";
import { scheduleGroupSort } from "./groupOrder";

dotenv.config();

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildVoiceStates,
  ],
  partials: [Partials.Message, Partials.Reaction, Partials.Channel],
});

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);

  loadState();
  loadGroupState();
  const sortGuild = readyClient.guilds.cache.get(config.guildId);
  if (sortGuild) scheduleGroupSort(sortGuild);
  loadBirthdays();
  loadAlbums();
  scheduleBirthdayAnnouncements(readyClient);
  startWebServer();
  setAlbumDiscordClient(readyClient);
  setReviewsDiscordClient(readyClient);
  setEventDiscordClient(readyClient);
  if (config.albumsEnabled) startLocationShares(readyClient);
  if (config.albumsEnabled) startSnekTracking(readyClient, presenceIntent);
  if (config.albumsEnabled) startSmartSearch();
  if (config.albumsEnabled) startFaceScan();
  setUpdateEventMessages(updateEventMessages);
  await initAuth(readyClient);
  startArchipelagoRelay(readyClient);

if (eventStates.size > 0) {
    const guild = readyClient.guilds.cache.get(config.guildId);
    if (guild) {
      for (const [channelId, state] of eventStates) {
        const channel = guild.channels.cache.get(channelId);
        if (channel && channel.type === ChannelType.GuildText) {
          for (const [id, overwrite] of channel.permissionOverwrites.cache) {
            if (overwrite.type !== OverwriteType.Member) continue;
            if (!overwrite.allow.has(PermissionFlagsBits.ViewChannel)) continue;
            if (state.members.has(id)) continue;
            try {
              const member = await guild.members.fetch(id);
              state.members.set(id, makeMemberEntry(id, member.displayName));
            } catch {}
          }
        }
      }
      persistState();
      for (const channelId of eventStates.keys()) {
        try { await updateEventMessages(guild, channelId); } catch (e) { console.error(`Failed to refresh ${channelId}:`, e); }
      }
      console.log(`Refreshed ${eventStates.size} event message(s).`);
    }
  }

  if (config.groupsChannelId) {
    const guild = readyClient.guilds.cache.get(config.guildId);
    if (guild) {
      const justPopulated: string[] = [];
      for (const [channelId, state] of groupStates) {
        if (state.members.size === 0) {
          const channel = guild.channels.cache.get(channelId);
          if (channel && channel.type === ChannelType.GuildText) {
            for (const [id, overwrite] of channel.permissionOverwrites.cache) {
              if (overwrite.type !== OverwriteType.Member) continue;
              if (!overwrite.allow.has(PermissionFlagsBits.ViewChannel)) continue;
              try {
                const member = await guild.members.fetch(id);
                state.members.set(id, { userId: id, displayName: member.displayName });
              } catch {}
            }
            if (state.members.size > 0) justPopulated.push(channelId);
          }
        }
      }
      persistGroupState();
      if (justPopulated.length > 0) {
        for (const channelId of justPopulated) {
          try { await updateGroupMessages(guild, channelId); } catch (e) { console.error(`Failed to refresh group ${channelId}:`, e); }
        }
        console.log(`Refreshed ${justPopulated.length} group message(s).`);
      }
    }
  }

  if (process.env.HEADER_MESSAGE_ID) {
    const headerContent = [
      "Welcome to **brunch-events**.",
      "- Click the buttons to join the events.",
      "- Use the command `/event` to create your own events.",
      "- Use the command `/addevent` in an existing channel to list it here.",
      "- Click 📅 Subscribe on an event to add the brunch events to your own calendar.",
      "- Messages in this channel will be automatically deleted.",
    ].join("\n");
    try {
      const guild = readyClient.guilds.cache.get(config.guildId);
      const channel = guild?.channels.cache.get(config.eventChannelId);
      if (channel?.isTextBased()) {
        const msg = await channel.messages.fetch(process.env.HEADER_MESSAGE_ID);
        if (msg.content !== headerContent) await msg.edit(headerContent);
      }
    } catch (e) { console.error("Failed to update header message:", e); }
  }

  if (process.env.GROUPS_HEADER_MESSAGE_ID && config.groupsChannelId) {
    const headerContent = [
      "Welcome to **snek-groups**.",
      "- Click the buttons to join the groups.",
      "- Use the command `/group` to create your own groups.",
      "- Use the command `/addgroup` in an existing channel to list it here.",
      "- Messages in this channel will be automatically deleted.",
    ].join("\n");
    try {
      const guild = readyClient.guilds.cache.get(config.guildId);
      const channel = guild?.channels.cache.get(config.groupsChannelId);
      if (channel?.isTextBased()) {
        const msg = await channel.messages.fetch(process.env.GROUPS_HEADER_MESSAGE_ID);
        if (msg.content !== headerContent) await msg.edit(headerContent);
      }
    } catch (e) { console.error("Failed to update groups header message:", e); }
  }
});

// Discord only allows ephemeral messages in reply to interactions, so a typed message gets a DM instead
// (falling back to a self-deleting reply if their DMs are closed). One notice per person per 10 minutes.
const deletionNoticeAt = new Map<string, number>();
async function explainDeletion(message: Message, kind: string, createCmd: string, addCmd: string): Promise<void> {
  const now = Date.now();
  const last = deletionNoticeAt.get(message.author.id);
  if (last && now - last < 10 * 60_000) return;
  deletionNoticeAt.set(message.author.id, now);

  const explanation = `Messages in <#${message.channelId}> are deleted automatically so it stays a tidy list of ${kind}. ` +
    `Use \`${createCmd}\` to make a new one, or \`${addCmd}\` in an existing channel to list it there.`;
  const text = message.content.trim();
  const quoted = text ? `\n\nHere's what you wrote, in case you want it:\n${text.slice(0, 1500).split("\n").map(l => `> ${l}`).join("\n")}` : "";
  try {
    await message.author.send(explanation + quoted);
  } catch {
    if (!message.channel.isSendable()) return;
    const reply = await message.channel.send({ content: `<@${message.author.id}> ${explanation}`, allowedMentions: { users: [message.author.id] } });
    setTimeout(() => reply.delete().catch(() => {}), 15_000);
  }
}

client.on(Events.MessageCreate, async (message: Message) => {
  if (message.author.bot) return;
  if (config.albumsEnabled) countSnekMessage(message);
  await handleAlbumMessageCreate(message).catch(e => console.error("Album message create error:", e));

  if (process.env.HEADER_MESSAGE_ID && message.channelId === config.eventChannelId) {
    message.delete().catch(() => {});
    explainDeletion(message, "events", "/event", "/addevent").catch(e => console.error("Deletion notice failed:", e));
    return;
  }

  if (config.groupsChannelId && message.channelId === config.groupsChannelId) {
    message.delete().catch(() => {});
    explainDeletion(message, "groups", "/group", "/addgroup").catch(e => console.error("Deletion notice failed:", e));
    return;
  }


  if (process.env.WOOF_ENABLED === "true") {
    const match = message.content.match(/himiko([!?.,]*)/i);
    if (match && message.channel.isSendable()) {
      const word = match[0].replace(/[!?.,]*$/, "");
      const punct = match[1];
      let woof: string;
      if (word === word.toUpperCase()) woof = "WOOF";
      else if (word[0] === word[0].toUpperCase()) woof = "Woof";
      else woof = "woof";
      message.channel.send(woof + punct);
    }
  }
});

// Keep the groups category alphabetical whenever a channel lands in it, is renamed, or is dragged out of place.
// The bot's own reordering fires these too, but the sort is a no-op once the order is right.
client.on(Events.ChannelCreate, (channel) => {
  if (config.groupsCategoryId && channel.parentId === config.groupsCategoryId) scheduleGroupSort(channel.guild);
});
client.on(Events.ChannelUpdate, (before, after) => {
  if (after.isDMBased() || !config.groupsCategoryId || after.parentId !== config.groupsCategoryId) return;
  if (before.isDMBased() || before.name !== after.name || before.parentId !== after.parentId ||
      ("rawPosition" in before && "rawPosition" in after && before.rawPosition !== after.rawPosition)) scheduleGroupSort(after.guild);
});

client.on(Events.GuildMemberRemove, (member) => {
  sweepIconRoles(member.guild).catch(e => console.error("Icon role cleanup failed:", e));
});

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isButton()) console.log(`Button interaction: ${interaction.customId}`);
    const hasRole = () => {
      const roles = interaction.member?.roles;
      if (!roles) return false;
      if (Array.isArray(roles)) return roles.includes(config.requiredRoleId);
      return roles.cache.has(config.requiredRoleId);
    };

    if (interaction.isChatInputCommand() && !hasRole()) {
      await interaction.reply({ content: "You don't have permission to use this command.", ephemeral: true });
      return;
    }

    if (await handleAlbumUploadInteraction(interaction)) return;
    if (await handleInviteInteraction(interaction)) return;
    await handleEventInteractions(interaction, interaction.guild);
    await handleDatePickerInteractions(interaction);
    await handleGroupInteractions(interaction, interaction.guild);
    await handleLeaveInteractions(interaction);
    await handleBirthdayInteractions(interaction);
    await handleLocationInteractions(interaction);
    await handleCustomiseInteractions(interaction);
    await handleCalendarInteraction(interaction);
  } catch (error) {
    console.error("Unhandled interaction error:", error);
    try {
      const msg = { content: "Something went wrong. Check the debug log.", ephemeral: true };
      if (interaction.isRepliable()) {
        if ((interaction as any).deferred || (interaction as any).replied) {
          await (interaction as any).followUp(msg);
        } else {
          await (interaction as any).reply(msg);
        }
      }
    } catch {}
  }
});

client.on(Events.MessageReactionAdd, async (reaction, user) => {
  if (user.bot) return;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  try { await handleAlbumReaction(reaction as any, user as any); } catch (e) { console.error("Reaction handler error:", e); }
});

process.on('unhandledRejection', (reason) => { console.error('Unhandled rejection:', reason); });
process.on('uncaughtException', (err) => { console.error('Uncaught exception:', err); });
process.on('exit', (code) => { console.log(`Process exiting with code ${code}`); });
process.on('SIGTERM', () => { console.log('Received SIGTERM'); process.exit(0); });
process.on('SIGHUP', () => { console.log('Received SIGHUP'); process.exit(0); });

// Presences (online time on the /snek page) are asked for only when the Developer Portal allows them,
// since asking without that permission gets the login refused.
let presenceIntent = false;
hasPresenceIntent(process.env.DISCORD_TOKEN ?? "").then(allowed => {
  presenceIntent = allowed;
  if (allowed) client.options.intents = new IntentsBitField(client.options.intents).add(GatewayIntentBits.GuildPresences).freeze();
  return client.login(process.env.DISCORD_TOKEN);
});
