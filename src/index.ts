/**
 * NanoClaw - Discord-based AI Assistant
 * Connects to Discord and routes messages to isolated agent containers
 */
import fs from 'fs';
import path from 'path';

import {
  ASSISTANT_NAME,
  CONTEXTS_DIR,
  DATA_DIR,
  MAIN_CONTEXT_FOLDER,
  POLL_INTERVAL,
  TIMEZONE,
  TRIGGER_PATTERN,
} from './config.js';
import {
  AvailableContext,
  runContainerAgent,
  ContainerInput,
} from './container-runner.js';
import {
  initDatabase,
  getAllChats,
  updateChatName,
  storeChatMetadata,
  storeMessage,
  getNewMessages,
  getMessagesSince,
} from './db.js';
import { DiscordAdapter, MessageEvent } from './discord-adapter.js';
import { NewMessage, RegisteredContext, Session } from './types.js';
import { loadJson, saveJson } from './utils.js';
import { logger } from './logger.js';

let sessions: Session = {};
let registeredContexts: Record<string, RegisteredContext> = {};
let lastAgentTimestamp: Record<string, string> = {};

// Load existing sessions and contexts
function loadState(): void {
  sessions = loadJson<Session>(path.join(DATA_DIR, 'sessions.json'), {});
  registeredContexts = loadJson<Record<string, RegisteredContext>>(
    path.join(DATA_DIR, 'registered_contexts.json'),
    {},
  );
  lastAgentTimestamp = loadJson<Record<string, string>>(
    path.join(DATA_DIR, 'last_agent_timestamps.json'),
    {},
  );
}

// Save state
function saveState(): void {
  saveJson(path.join(DATA_DIR, 'sessions.json'), sessions);
  saveJson(path.join(DATA_DIR, 'registered_contexts.json'), registeredContexts);
  saveJson(path.join(DATA_DIR, 'last_agent_timestamps.json'), lastAgentTimestamp);
}

async function main(): Promise<void> {
  logger.info('Starting NanoClaw with Discord...');

  // Initialize database
  initDatabase();

  // Load state
  loadState();

  // Create Discord adapter
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) {
    throw new Error('DISCORD_BOT_TOKEN environment variable is required');
  }

  const discord = new DiscordAdapter({ token });

  // Set up message handler
  discord.setMessageHandler(async (event: MessageEvent) => {
    const msg: NewMessage = {
      id: event.id,
      chat_id: event.channelId,
      sender: event.authorId,
      sender_name: event.authorName,
      content: event.content,
      timestamp: event.timestamp,
    };

    await processMessage(msg, discord, event);
  });

  // Connect to Discord
  await discord.connect();
  discord.setupEventHandlers();

  // Auto-register all available channels
  const contexts = discord.getRegisteredContexts();
  for (const [channelId, context] of contexts) {
    if (!registeredContexts[channelId]) {
      registeredContexts[channelId] = context;
      logger.info({ channelId, folder: context.folder }, 'Registered Discord channel');
    }
  }

  saveState();

  logger.info('NanoClaw is running with Discord');

  // Keep the process running
  process.on('SIGINT', async () => {
    logger.info('Shutting down...');
    saveState();
    process.exit(0);
  });
}

async function processMessage(
  msg: NewMessage,
  discord: DiscordAdapter,
  event: MessageEvent,
): Promise<void> {
  const context = registeredContexts[msg.chat_id];
  if (!context) {
    logger.debug({ chatId: msg.chat_id }, 'No registered context for this chat');
    return;
  }

  // Check if we should respond
  const isMainContext = context.folder === MAIN_CONTEXT_FOLDER;
  const shouldReply = isMainContext || 
    event.mentionsBot || 
    TRIGGER_PATTERN.test(msg.content);

  if (!shouldReply) {
    return;
  }

  try {
    // Get missed messages since last agent interaction
    const sinceTimestamp = lastAgentTimestamp[msg.chat_id] || new Date(0).toISOString();
    const missedMessages = getMessagesSince(msg.chat_id, sinceTimestamp, ASSISTANT_NAME);

    // Store the current message
    storeMessage(
      {
        id: msg.id,
        content: msg.content,
        timestamp: msg.timestamp,
        sender: msg.sender,
        senderName: msg.sender_name,
      },
      msg.chat_id,
      false,
    );

    // Build prompt with context
    const prompt = buildPrompt(missedMessages, msg);

    // Run the agent
    const input: ContainerInput = {
      prompt,
      contextFolder: context.folder,
      chatId: msg.chat_id,
      isMain: isMainContext,
      sessionId: sessions[context.folder],
    };

    const output = await runContainerAgent(context, input);

    // Update session
    if (output.newSessionId) {
      sessions[context.folder] = output.newSessionId;
      saveState();
    }

    // Send response
    if (output.status === 'success' && output.result) {
      await discord.sendMessage(msg.chat_id, `${ASSISTANT_NAME}: ${output.result}`);
      lastAgentTimestamp[msg.chat_id] = msg.timestamp;
      saveState();
    } else if (output.error) {
      logger.error({ error: output.error }, 'Agent error');
    }
  } catch (err) {
    logger.error({ err }, 'Error processing message');
  }
}

function buildPrompt(missedMessages: NewMessage[], currentMsg: NewMessage): string {
  const lines: string[] = [];
  
  for (const msg of missedMessages) {
    lines.push(`<message sender="${msg.sender_name}" time="${msg.timestamp}">\n${msg.content}\n</message>`);
  }
  
  lines.push(`<message sender="${currentMsg.sender_name}" time="${currentMsg.timestamp}">\n${currentMsg.content}\n</message>`);
  
  return `<messages>\n${lines.join('\n')}\n</messages>`;
}

main().catch((err) => {
  logger.error({ err }, 'Fatal error');
  process.exit(1);
});
