/**
 * NanoClaw - Discord-based AI Assistant
 * Connects to Discord and routes messages to isolated agent containers
 */
import 'dotenv/config';
import fs from 'fs';
import OpenAI from 'openai';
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
import {
  NewMessage,
  RegisteredContext,
  Session,
  buildSessionKey,
} from './types.js';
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
  saveJson(
    path.join(DATA_DIR, 'last_agent_timestamps.json'),
    lastAgentTimestamp,
  );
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
      platform: event.platform,
      server_id: event.guildId,
      server_name: event.guildName,
      thread_id: event.threadId,
      thread_name: event.threadName,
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
      logger.info(
        { channelId, folder: context.folder },
        'Registered Discord channel',
      );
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

/**
 * LLM-based reply detection - uses cheap model to decide if bot should respond
 * Configurable via DECISION_MODEL_PROVIDER and DECISION_MODEL env vars
 */
async function shouldLLMReply(
  event: MessageEvent,
  lastMessages: NewMessage[],
  assistantName: string,
): Promise<boolean> {
  const isMainContext =
    event.channelName === 'general' || event.channelName === 'main';

  // Always respond in main channels
  if (isMainContext) return true;

  // Always respond when mentioned
  if (event.mentionsBot) return true;

  // Always respond in DMs
  if (event.isDM) return true;

  // Use cheap LLM for decision
  const decisionProvider = process.env.DECISION_PROVIDER || 'nvidia';
  const decisionModel =
    process.env.DECISION_MODEL || 'nvidia/llama-3.1-nemotron-nano-4b-v1.1';
  const decisionApiKey =
    process.env.DECISION_API_KEY || process.env.NVIDIA_API_KEY;

  if (!decisionApiKey) {
    logger.warn('No decision API key configured, defaulting to heuristics');
    return simpleHeuristicDecision(event.content);
  }

  try {
    const OpenAI = (await import('openai')).default;
    const client = new OpenAI({
      apiKey: decisionApiKey,
      baseURL:
        decisionProvider === 'nvidia'
          ? 'https://integrate.api.nvidia.com/v1'
          : 'https://api.openai.com/v1',
    });

    // Build conversation context
    const recentContext = lastMessages
      .slice(-3)
      .map((m) => `${m.sender_name}: ${m.content}`)
      .join('\n');

    const prompt = `You are ${assistantName}, an AI assistant in a Discord channel.

Recent conversation context:
${recentContext || '(No previous messages)'}

New message from ${event.authorName}: "${event.content}"

Should you respond to this message? Consider:
- Is the user asking a question?
- Is the user requesting help or information?
- Is this a technical or work-related topic?
- Would your input be valuable?
- Is this casual chat that doesn't require a response?
- Is the user addressing you or asking for your opinion?

Respond with only "YES" or "NO".`;

    const response = await client.chat.completions.create({
      model: decisionModel,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 10,
      temperature: 0.1,
    });

    const decision =
      response.choices[0]?.message?.content?.toUpperCase().trim() || 'NO';
    const shouldReply = decision.includes('YES');

    logger.debug(
      { shouldReply, decision: decision.substring(0, 50) },
      'LLM reply decision',
    );

    return shouldReply;
  } catch (err) {
    logger.warn({ err }, 'LLM decision failed, falling back to heuristics');
    return simpleHeuristicDecision(event.content);
  }
}

/**
 * Simple heuristic fallback when LLM is unavailable
 */
function simpleHeuristicDecision(content: string): boolean {
  const lower = content.toLowerCase().trim();

  // Respond to questions
  if (lower.endsWith('?')) return true;

  // Respond to requests for help
  const helpKeywords = [
    'help',
    'what',
    'how',
    'why',
    'can you',
    'could you',
    'please',
  ];
  if (helpKeywords.some((kw) => lower.includes(kw))) return true;

  // Respond to technical terms
  const techKeywords = [
    'code',
    'error',
    'bug',
    'fix',
    'implement',
    'deploy',
    'config',
  ];
  if (techKeywords.some((kw) => lower.includes(kw))) return true;

  return false;
}

async function processMessage(
  msg: NewMessage,
  discord: DiscordAdapter,
  event: MessageEvent,
): Promise<void> {
  const context = registeredContexts[msg.chat_id];
  if (!context) {
    logger.debug(
      { chatId: msg.chat_id },
      'No registered context for this chat',
    );
    return;
  }

  const isMainContext = context.folder === MAIN_CONTEXT_FOLDER;

  try {
    // Get missed messages since last agent interaction
    const sinceTimestamp =
      lastAgentTimestamp[msg.chat_id] || new Date(0).toISOString();
    const missedMessages = getMessagesSince(
      msg.chat_id,
      sinceTimestamp,
      ASSISTANT_NAME,
    );

    // Check if we should smart-reply
    const shouldReply = await shouldLLMReply(
      event,
      missedMessages,
      ASSISTANT_NAME,
    );
    if (!shouldReply) {
      logger.debug({ chatId: msg.chat_id }, 'Smart reply: skipping message');
      // Still store the message for context, but don't reply
      storeChatMetadata(msg.chat_id, msg.timestamp, event.guildName || 'DM');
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
      return;
    }

    // Store chat metadata (required for foreign key constraint)
    storeChatMetadata(msg.chat_id, msg.timestamp, event.guildName || 'DM');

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

    // Build hierarchical session key for this conversation context
    const sessionKey = buildSessionKey({
      platform: msg.platform || 'unknown',
      server: msg.server_name,
      channel: context.folder,
      thread: msg.thread_name,
    });

    // Build prompt with context
    const prompt = buildPrompt(missedMessages, msg);

    // Run the agent
    const currentSessionId = sessions[sessionKey];
    logger.info(
      { sessionKey, sessionId: currentSessionId || 'NEW' },
      'Running agent',
    );

    const input: ContainerInput = {
      prompt,
      contextFolder: context.folder,
      chatId: msg.chat_id,
      isMain: isMainContext,
      sessionId: currentSessionId,
      sessionKey,
    };

    const output = await runContainerAgent(context, input);

    logger.info(
      {
        contextFolder: context.folder,
        hasNewSessionId: !!output.newSessionId,
        newSessionId: output.newSessionId,
        outputKeys: Object.keys(output),
      },
      'Container output received',
    );

    // Update session
    if (output.newSessionId) {
      sessions[sessionKey] = output.newSessionId;
      logger.info(
        { sessionKey, newSessionId: output.newSessionId },
        'Session saved',
      );
      saveState();
    }

    // Send response
    if (output.status === 'success' && output.result) {
      await discord.sendMessage(msg.chat_id, output.result);
      lastAgentTimestamp[msg.chat_id] = msg.timestamp;
      saveState();
    } else if (output.error) {
      logger.error({ error: output.error }, 'Agent error');
    }
  } catch (err) {
    logger.error({ err }, 'Error processing message');
  }
}

function buildPrompt(
  missedMessages: NewMessage[],
  currentMsg: NewMessage,
): string {
  const lines: string[] = [];

  for (const msg of missedMessages) {
    lines.push(
      `<message sender="${msg.sender_name}" time="${msg.timestamp}">\n${msg.content}\n</message>`,
    );
  }

  lines.push(
    `<message sender="${currentMsg.sender_name}" time="${currentMsg.timestamp}">\n${currentMsg.content}\n</message>`,
  );

  return `<messages>\n${lines.join('\n')}\n</messages>`;
}

main().catch((err) => {
  logger.error({ err }, 'Fatal error');
  process.exit(1);
});
