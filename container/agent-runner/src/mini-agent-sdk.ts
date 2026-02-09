/**
 * Mini Agent SDK - Drop-in replacement for @anthropic-ai/claude-agent-sdk
 */

import { z } from 'zod';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface Message {
  role: MessageRole;
  content: string | Array<{ type: string; [key: string]: any }>;
  tool_call_id?: string;
}

export interface Tool {
  name: string;
  description: string;
  schema: any;
  handler: (args: any) => Promise<any>;
}

export interface McpServer {
  name: string;
  version: string;
  tools: Tool[];
}

export interface QueryOptions {
  prompt: string;
  options: any;
}

export interface QueryMessage {
  type: 'system' | 'assistant' | 'tool';
  subtype?: 'init' | 'text' | 'tool_use' | 'tool_result';
  session_id?: string;
  result?: string;
  content?: any;
}

export interface QueryResult {
  finalContent: string;
  messages: Message[];
  turnsUsed: number;
  sessionId: string;
}

export type HookCallback = (
  input: any,
  toolUseId: string,
  context: any,
) => Promise<Record<string, any>>;

const SESSIONS_DIR = process.env.SESSIONS_DIR || '/home/node/.sessions';

function getSessionPath(sessionId: string): string {
  return path.join(SESSIONS_DIR, `${sessionId}.json`);
}

function loadSession(sessionId: string): any | null {
  const sessionPath = getSessionPath(sessionId);
  if (!fs.existsSync(sessionPath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(sessionPath, 'utf-8'));
    data.lastAccessed = new Date().toISOString();
    saveSession(data);
    return data;
  } catch (err) {
    console.error(`Failed to load session ${sessionId}:`, err);
    return null;
  }
}

function saveSession(session: any): void {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  const sessionPath = getSessionPath(session.sessionId);
  fs.writeFileSync(sessionPath, JSON.stringify(session, null, 2));
}

function generateSessionId(): string {
  return `sess_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
}

function createBuiltinTools(cwd: string): Tool[] {
  return [
    {
      name: 'Bash',
      description: 'Execute bash commands in the specified working directory',
      schema: z.object({
        command: z.string().describe('The bash command to execute'),
        timeout: z.number().optional().describe('Timeout in milliseconds'),
      }),
      handler: async (args: any) => {
        try {
          const result = execSync(args.command, {
            cwd,
            timeout: args.timeout || 120000,
            encoding: 'utf-8',
          });
          return { stdout: result, stderr: '' };
        } catch (err: any) {
          return {
            stdout: err.stdout || '',
            stderr: err.stderr || err.message,
            exitCode: err.status || 1,
          };
        }
      },
    },
    {
      name: 'Read',
      description: 'Read the contents of a file',
      schema: z.object({
        file_path: z.string().describe('Path to the file to read'),
      }),
      handler: async (args: any) => {
        const fullPath = path.resolve(cwd, args.file_path);
        if (!fullPath.startsWith(cwd) && !fullPath.startsWith('/workspace/')) {
          throw new Error('Access denied: file outside allowed directories');
        }
        return fs.readFileSync(fullPath, 'utf-8');
      },
    },
    {
      name: 'Write',
      description: 'Write content to a file',
      schema: z.object({
        file_path: z.string().describe('Path to the file to write'),
        content: z.string().describe('Content to write'),
      }),
      handler: async (args: any) => {
        const fullPath = path.resolve(cwd, args.file_path);
        if (!fullPath.startsWith(cwd) && !fullPath.startsWith('/workspace/')) {
          throw new Error('Access denied: file outside allowed directories');
        }
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, args.content);
        return { success: true, bytes_written: args.content.length };
      },
    },
    {
      name: 'Edit',
      description: 'Edit a file by replacing old string with new string',
      schema: z.object({
        file_path: z.string().describe('Path to the file to edit'),
        old_string: z.string().describe('String to replace'),
        new_string: z.string().describe('Replacement string'),
      }),
      handler: async (args: any) => {
        const fullPath = path.resolve(cwd, args.file_path);
        if (!fullPath.startsWith(cwd) && !fullPath.startsWith('/workspace/')) {
          throw new Error('Access denied: file outside allowed directories');
        }
        const content = fs.readFileSync(fullPath, 'utf-8');
        if (!content.includes(args.old_string)) {
          throw new Error('old_string not found in file');
        }
        const newContent = content.replace(args.old_string, args.new_string);
        fs.writeFileSync(fullPath, newContent);
        return { success: true };
      },
    },
    {
      name: 'Glob',
      description: 'Find files matching a pattern',
      schema: z.object({
        pattern: z.string().describe('Glob pattern (e.g., "**/*.ts")'),
        path: z
          .string()
          .optional()
          .describe('Base directory (defaults to cwd)'),
      }),
      handler: async (args: any) => {
        const { glob } = await import('glob');
        const basePath = args.path ? path.resolve(cwd, args.path) : cwd;
        const files = await glob(args.pattern, {
          cwd: basePath,
          absolute: false,
        });
        return files;
      },
    },
    {
      name: 'Grep',
      description: 'Search for text in files',
      schema: z.object({
        pattern: z.string().describe('Regex pattern to search for'),
        path: z.string().optional().describe('Directory or file to search in'),
        include: z
          .string()
          .optional()
          .describe('File pattern to include (e.g., "*.ts")'),
      }),
      handler: async (args: any) => {
        const basePath = args.path ? path.resolve(cwd, args.path) : cwd;
        const includeFlag = args.include ? `--include="${args.include}"` : '';
        try {
          const result = execSync(
            `grep -r ${includeFlag} -n "${args.pattern}" "${basePath}" 2>/dev/null || true`,
            {
              encoding: 'utf-8',
              maxBuffer: 10 * 1024 * 1024,
            },
          );
          return result.split('\n').filter(Boolean);
        } catch {
          return [];
        }
      },
    },
    {
      name: 'WebSearch',
      description: 'Search the web using a search engine',
      schema: z.object({
        query: z.string().describe('Search query'),
      }),
      handler: async (args: any) => {
        try {
          const result = execSync(
            `agent-browser search "${args.query.replace(/"/g, '\\"')}" 2>&1 || echo "Web search not available"`,
            {
              encoding: 'utf-8',
              timeout: 30000,
            },
          );
          return result;
        } catch {
          return 'Web search not available. Please use WebFetch to access specific URLs.';
        }
      },
    },
    {
      name: 'WebFetch',
      description: 'Fetch content from a URL',
      schema: z.object({
        url: z.string().describe('URL to fetch'),
      }),
      handler: async (args: any) => {
        const response = await fetch(args.url);
        const text = await response.text();
        return text.slice(0, 50000);
      },
    },
  ];
}

export function tool(
  name: string,
  description: string,
  schemaOrShape: any,
  handler: (args: any) => Promise<any>,
): Tool {
  let schema: any;
  if (
    schemaOrShape &&
    typeof schemaOrShape === 'object' &&
    '_def' in schemaOrShape &&
    'type' in schemaOrShape
  ) {
    schema = schemaOrShape;
  } else {
    schema = z.object(schemaOrShape);
  }
  return { name, description, schema, handler };
}

export function createSdkMcpServer(config: {
  name: string;
  version: string;
  tools: Tool[];
}): McpServer {
  return config;
}

abstract class LLMProvider {
  abstract createCompletion(
    messages: Message[],
    tools: Tool[] | undefined,
    options: any,
  ): Promise<{
    content: string | null;
    toolCalls?: Array<{ id: string; name: string; args: any }>;
  }>;
}

class AnthropicProvider extends LLMProvider {
  private client: Anthropic;
  constructor(apiKey?: string) {
    super();
    this.client = new Anthropic({
      apiKey: apiKey || process.env.ANTHROPIC_API_KEY,
    });
  }
  async createCompletion(
    messages: Message[],
    tools: Tool[] | undefined,
    options: any,
  ) {
    const anthropicTools = tools?.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: zodToJsonSchema(t.schema),
    }));
    const systemMessage = messages.find((m) => m.role === 'system');
    const chatMessages = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'tool' ? 'user' : m.role,
        content:
          typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      }));
    const response = await this.client.messages.create({
      model: options.model || 'claude-3-5-sonnet-20241022',
      max_tokens: 4096,
      temperature: options.temperature ?? 0.7,
      system:
        typeof systemMessage?.content === 'string'
          ? systemMessage.content
          : undefined,
      messages: chatMessages as any,
      tools: anthropicTools,
      tool_choice: tools ? { type: 'auto' } : undefined,
    });
    const contentBlock = response.content[0];
    if (contentBlock.type === 'text') {
      return { content: contentBlock.text, toolCalls: undefined };
    }
    if (contentBlock.type === 'tool_use') {
      return {
        content: null,
        toolCalls: [
          {
            id: contentBlock.id,
            name: contentBlock.name,
            args: contentBlock.input,
          },
        ],
      };
    }
    return { content: null, toolCalls: undefined };
  }
}

class OpenAIProvider extends LLMProvider {
  private client: OpenAI;
  constructor(apiKey?: string, baseURL?: string) {
    super();
    this.client = new OpenAI({
      apiKey: apiKey || process.env.OPENAI_API_KEY,
      baseURL: baseURL,
    });
  }
  async createCompletion(
    messages: Message[],
    tools: Tool[] | undefined,
    options: any,
  ) {
    const openaiTools = tools?.map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: zodToJsonSchema(t.schema),
      },
    }));
    const response = await this.client.chat.completions.create({
      model: options.model || 'gpt-4o-mini',
      messages: messages as any,
      tools: openaiTools,
      tool_choice: tools ? 'auto' : undefined,
      temperature: options.temperature ?? 0.7,
    });

    if (!response.choices || response.choices.length === 0) {
      throw new Error(
        `LLM API returned no choices. Response: ${JSON.stringify(response)}`,
      );
    }

    const choice = response.choices[0];
    const message = choice.message;
    if (message.content) {
      return { content: message.content, toolCalls: undefined };
    }
    if (message.tool_calls) {
      return {
        content: null,
        toolCalls: message.tool_calls.map((tc: any) => ({
          id: tc.id,
          name: tc.function.name,
          args: JSON.parse(tc.function.arguments),
        })),
      };
    }
    return { content: null, toolCalls: undefined };
  }
}

class OpenRouterProvider extends OpenAIProvider {
  constructor(apiKey?: string) {
    super(
      apiKey || process.env.OPENROUTER_API_KEY,
      'https://openrouter.ai/api/v1',
    );
  }
}

class OpenCodeZenProvider extends OpenAIProvider {
  constructor(apiKey?: string) {
    super(
      apiKey || process.env.OPENCODE_ZEN_API_KEY,
      'https://opencode.ai/zen/v1',
    );
  }
}

class NvidiaProvider extends OpenAIProvider {
  constructor(apiKey?: string) {
    super(
      apiKey || process.env.NVIDIA_API_KEY,
      'https://integrate.api.nvidia.com/v1',
    );
  }
}

function zodToJsonSchema(schema: any): any {
  if (schema instanceof z.ZodObject) {
    // Zod v3: shape is a function that returns the shape object
    const shape = schema._def.shape();
    const properties: Record<string, any> = {};
    const required: string[] = [];
    for (const [key, value] of Object.entries(shape)) {
      properties[key] = zodTypeToJson(value as any);
      if (!(value instanceof z.ZodOptional)) {
        required.push(key);
      }
    }
    return { type: 'object', properties, required };
  }
  return { type: 'object' };
}

function zodTypeToJson(schema: any): any {
  if (schema instanceof z.ZodString) return { type: 'string' };
  if (schema instanceof z.ZodNumber) return { type: 'number' };
  if (schema instanceof z.ZodBoolean) return { type: 'boolean' };
  if (schema instanceof z.ZodArray) {
    return { type: 'array', items: zodTypeToJson(schema._def.type) };
  }
  if (schema instanceof z.ZodOptional) {
    return zodTypeToJson(schema._def.innerType);
  }
  if (schema instanceof z.ZodEnum) {
    // Zod v3: enum values are in _def.values
    return { type: 'string', enum: schema._def.values };
  }
  return { type: 'string' };
}

export async function* query(
  params: QueryOptions,
): AsyncGenerator<QueryMessage, void, unknown> {
  const { prompt, options } = params;
  const maxTurns = options.maxTurns ?? 15;
  const providerType = options.provider ?? 'anthropic';
  const cwd = options.cwd || process.cwd();
  let provider: LLMProvider;
  if (providerType === 'anthropic') {
    provider = new AnthropicProvider(options.apiKey);
  } else if (providerType === 'openai') {
    provider = new OpenAIProvider(options.apiKey);
  } else if (providerType === 'openrouter') {
    provider = new OpenRouterProvider(options.apiKey);
  } else if (providerType === 'opcodezen' || providerType === 'opencodezen') {
    provider = new OpenCodeZenProvider(options.apiKey);
  } else if (providerType === 'nvidia') {
    provider = new NvidiaProvider(options.apiKey);
  } else {
    throw new Error(`Unsupported provider: ${providerType}`);
  }
  let sessionId = options.resume;
  let messages: Message[] = [];
  if (sessionId) {
    const session = loadSession(sessionId);
    if (session) {
      messages = session.messages;
      console.error(`[mini-agent-sdk] Resumed session: ${sessionId}`);
    } else {
      console.error(
        `[mini-agent-sdk] Session not found: ${sessionId}, creating new`,
      );
      sessionId = generateSessionId();
    }
  } else {
    sessionId = generateSessionId();
  }
  yield { type: 'system', subtype: 'init', session_id: sessionId };
  if (options.systemPrompt && !messages.some((m) => m.role === 'system')) {
    messages.push({ role: 'system', content: options.systemPrompt });
  }
  messages.push({ role: 'user', content: prompt });
  let allTools: Tool[] = [];
  if (
    !options.allowedTools ||
    options.allowedTools.some((p: string) =>
      [
        'Bash',
        'Read',
        'Write',
        'Edit',
        'Glob',
        'Grep',
        'WebSearch',
        'WebFetch',
      ].some((t) => t.toLowerCase() === p.toLowerCase() || p === '*'),
    )
  ) {
    const builtinTools = createBuiltinTools(cwd);
    allTools.push(...builtinTools);
  }
  if (options.tools) {
    allTools.push(...options.tools);
  }
  if (options.mcpServers) {
    for (const [name, server] of Object.entries(options.mcpServers)) {
      const prefixedTools = (server as McpServer).tools.map((t) => ({
        ...t,
        name: `mcp__${name}__${t.name}`,
      }));
      allTools.push(...prefixedTools);
    }
  }
  if (options.allowedTools && !options.allowedTools.includes('*')) {
    allTools = allTools.filter((tool) => {
      return options.allowedTools.some((pattern: string) => {
        if (pattern === tool.name) return true;
        if (pattern.endsWith('*')) {
          const prefix = pattern.slice(0, -1);
          return tool.name.startsWith(prefix);
        }
        return false;
      });
    });
  }
  let turns = 0;
  let finalContent = '';
  while (turns < maxTurns) {
    turns++;
    console.error(`[mini-agent-sdk] Turn ${turns}/${maxTurns}`);
    const { content, toolCalls } = await provider.createCompletion(
      messages,
      allTools,
      options,
    );
    if (content) {
      finalContent = content;
      messages.push({ role: 'assistant', content });
      yield { type: 'assistant', subtype: 'text', content };
      break;
    }
    if (!toolCalls || toolCalls.length === 0) {
      throw new Error('LLM returned neither content nor tool calls');
    }
    for (const tc of toolCalls) {
      yield {
        type: 'assistant',
        subtype: 'tool_use',
        content: { id: tc.id, name: tc.name, input: tc.args },
      };
    }
    const toolResults = await Promise.all(
      toolCalls.map(async (tc) => {
        const tool = allTools.find((t) => t.name === tc.name);
        if (!tool) {
          return { tool_call_id: tc.id, content: `Tool not found: ${tc.name}` };
        }
        try {
          console.error(`[mini-agent-sdk] Executing tool: ${tc.name}`);
          const result = await tool.handler(tc.args);
          return {
            tool_call_id: tc.id,
            content:
              typeof result === 'string' ? result : JSON.stringify(result),
          };
        } catch (err) {
          console.error(`[mini-agent-sdk] Tool error: ${tc.name}`, err);
          return {
            tool_call_id: tc.id,
            content: `Tool error: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }),
    );
    for (const r of toolResults) {
      messages.push({
        role: 'tool',
        content: r.content,
        tool_call_id: r.tool_call_id,
      });
      yield { type: 'tool', subtype: 'tool_result', content: r.content };
    }
  }
  if (turns >= maxTurns) {
    throw new Error(
      `Max turns (${maxTurns}) exceeded — possible infinite loop`,
    );
  }
  saveSession({
    sessionId,
    messages,
    createdAt: new Date().toISOString(),
    lastAccessed: new Date().toISOString(),
    contextFolder: options.cwd?.replace('/workspace/', '') || 'unknown',
    chatId: options.chatId,
  });
  if (options.hooks?.PreCompact) {
    const transcriptPath = path.join(SESSIONS_DIR, `${sessionId}.json`);
    for (const hookGroup of options.hooks.PreCompact) {
      for (const hook of hookGroup.hooks) {
        try {
          await hook(
            { session_id: sessionId, transcript_path: transcriptPath },
            '',
            {},
          );
        } catch (err) {
          console.error(`[mini-agent-sdk] Hook error:`, err);
        }
      }
    }
  }
  yield { type: 'system', subtype: 'init', result: finalContent };
}

export class MiniAgent {
  async query(options: QueryOptions): Promise<QueryResult> {
    const messages: QueryMessage[] = [];
    let sessionId = '';
    let finalContent = '';
    for await (const message of query(options)) {
      messages.push(message);
      if (message.session_id) {
        sessionId = message.session_id;
      }
      if (message.result) {
        finalContent = message.result;
      }
    }
    return {
      finalContent,
      messages: messages.map((m) => ({
        role: (m.type === 'tool'
          ? 'tool'
          : m.type === 'assistant'
            ? 'assistant'
            : 'system') as MessageRole,
        content: m.content || '',
      })),
      turnsUsed: messages.filter(
        (m) => m.subtype === 'tool_use' || m.subtype === 'text',
      ).length,
      sessionId,
    };
  }
}

export default { query, MiniAgent, tool, createSdkMcpServer };
