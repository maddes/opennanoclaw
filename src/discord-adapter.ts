/**
 * Discord Adapter for NanoClaw
 * Handles Discord connection, message events, and context path resolution
 */
import {
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  Message,
  Channel,
  ThreadChannel,
  DMChannel,
  TextChannel,
  Guild,
} from 'discord.js';
import { logger } from './logger.js';
import { RegisteredContext } from './types.js';

export interface DiscordConfig {
  token: string;
  clientId?: string;
}

export interface MessageEvent {
  id: string;
  content: string;
  authorId: string;
  authorName: string;
  channelId: string;
  channelName: string;
  guildId?: string;
  guildName?: string;
  threadId?: string;
  threadName?: string;
  isDM: boolean;
  timestamp: string;
  mentionsBot: boolean;
  platform: 'discord';
}

export class DiscordAdapter {
  private client: Client;
  private config: DiscordConfig;
  private registeredContexts: Map<string, RegisteredContext> = new Map();
  private messageHandler?: (msg: MessageEvent) => Promise<void>;

  constructor(config: DiscordConfig) {
    this.config = config;
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
      ],
      partials: [Partials.Channel, Partials.Message],
    });
  }

  async connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.client.once(Events.ClientReady, () => {
        logger.info(
          { username: this.client.user?.tag },
          'Discord client ready',
        );

        // Register all existing guilds and channels
        this.client.guilds.cache.forEach((guild) => {
          this.autoRegisterGuildChannels(guild);
        });

        resolve();
      });

      this.client.on(Events.Error, (error) => {
        logger.error({ error }, 'Discord client error');
        reject(error);
      });

      this.client.login(this.config.token);
    });
  }

  setupEventHandlers(): void {
    this.client.on(Events.GuildCreate, (guild) => {
      this.autoRegisterGuildChannels(guild);
    });

    this.client.on(Events.ChannelCreate, (channel) => {
      this.autoRegisterChannel(channel);
    });

    this.client.on(Events.MessageCreate, async (message) => {
      if (message.author.id === this.client.user?.id) return;
      if (message.author.bot) return;

      logger.info(
        {
          channelId: message.channel.id,
          author: message.author.username,
          content: message.content.substring(0, 50),
        },
        'Received Discord message',
      );

      const event = this.convertToMessageEvent(message);
      if (this.messageHandler) {
        await this.messageHandler(event);
      }
    });
  }

  private autoRegisterGuildChannels(guild: Guild): void {
    logger.info(
      { guildName: guild.name, guildId: guild.id },
      'Registering guild channels',
    );

    const textChannels = guild.channels.cache.filter(
      (ch) => ch.isTextBased() && !ch.isDMBased(),
    );

    logger.info({ channelCount: textChannels.size }, 'Found text channels');

    textChannels.forEach((channel) => {
      this.autoRegisterChannel(channel);
    });
  }

  private autoRegisterChannel(channel: Channel): void {
    if (!channel.isTextBased() || channel.isDMBased()) return;

    const channelId = channel.id;

    if (!this.registeredContexts.has(channelId)) {
      const folder = this.sanitizeName(channel.name);

      const context: RegisteredContext = {
        name: channel.name,
        folder: folder,
        trigger: `@${this.client.user?.username || 'Bot'}`,
        added_at: new Date().toISOString(),
      };

      this.registeredContexts.set(channelId, context);
      logger.info(
        { channelId, name: channel.name, folder },
        'Auto-registered channel',
      );
    }
  }

  private sanitizeName(name: string): string {
    return name.replace(/[^a-zA-Z0-9-]/g, '-').toLowerCase();
  }

  private convertToMessageEvent(message: Message): MessageEvent {
    const channel = message.channel;
    const guild = message.guild;
    const isDM = channel.isDMBased();
    const isThread = channel.isThread();

    const mentionsBot = message.mentions.has(this.client.user?.id || '');

    return {
      id: message.id,
      content: message.content,
      authorId: message.author.id,
      authorName: message.author.displayName || message.author.username,
      channelId: isThread && channel.parentId ? channel.parentId : channel.id,
      channelName:
        channel.isTextBased() && !isDM
          ? isThread && channel.parent
            ? channel.parent.name
            : channel.name
          : 'DM',
      guildId: guild?.id,
      guildName: guild?.name,
      threadId: isThread ? channel.id : undefined,
      threadName: isThread ? channel.name : undefined,
      isDM,
      timestamp: message.createdAt.toISOString(),
      mentionsBot,
      platform: 'discord',
    };
  }

  setMessageHandler(handler: (msg: MessageEvent) => Promise<void>): void {
    this.messageHandler = handler;
  }

  async sendMessage(channelId: string, content: string): Promise<void> {
    const channel = await this.client.channels.fetch(channelId);
    if (channel && 'send' in channel && typeof channel.send === 'function') {
      await channel.send(content);
    }
  }

  getRegisteredContexts(): Map<string, RegisteredContext> {
    return this.registeredContexts;
  }

  getContext(channelId: string): RegisteredContext | undefined {
    return this.registeredContexts.get(channelId);
  }
}
