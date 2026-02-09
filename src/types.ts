export interface AdditionalMount {
  hostPath: string; // Absolute path on host (supports ~ for home)
  containerPath: string; // Path inside container (under /workspace/extra/)
  readonly?: boolean; // Default: true for safety
}

/**
 * Mount Allowlist - Security configuration for additional mounts
 * This file should be stored at ~/.config/nanoclaw/mount-allowlist.json
 * and is NOT mounted into any container, making it tamper-proof from agents.
 */
export interface MountAllowlist {
  // Directories that can be mounted into containers
  allowedRoots: AllowedRoot[];
  // Glob patterns for paths that should never be mounted (e.g., ".ssh", ".gnupg")
  blockedPatterns: string[];
  // If true, non-main contexts can only mount read-only regardless of config
  nonMainReadOnly: boolean;
}

export interface AllowedRoot {
  // Absolute path or ~ for home (e.g., "~/projects", "/var/repos")
  path: string;
  // Whether read-write mounts are allowed under this root
  allowReadWrite: boolean;
  // Optional description for documentation
  description?: string;
}

export interface ContainerConfig {
  additionalMounts?: AdditionalMount[];
  timeout?: number; // Default: 300000 (5 minutes)
  env?: Record<string, string>;
}

export interface RegisteredContext {
  name: string;
  folder: string;
  trigger: string;
  added_at: string;
  containerConfig?: ContainerConfig;
}

/**
 * Hierarchical session key for multi-platform conversation contexts.
 * Format: platform[/server][/channel][/thread]
 * Examples:
 *   - discord/server123/general/thread456
 *   - email/gmail/thread/abc123
 *   - telegram/group456
 *   - whatsapp/community123/group456
 *   - x/thread/123
 */
export type SessionKey = string;

export interface Session {
  [sessionKey: SessionKey]: string;
}

/**
 * Session key builder interface for platform adapters.
 * Adapters implement this to define how their platform's hierarchical
 * context maps to session keys.
 */
export interface SessionKeyBuilder {
  /**
   * Build a hierarchical session key from platform-specific context.
   * Should return a filesystem-safe string.
   */
  buildKey(context: SessionKeyContext): SessionKey;

  /**
   * Parse a session key back into its hierarchical components.
   */
  parseKey(key: SessionKey): SessionKeyContext;
}

/**
 * Context for building session keys.
 * All fields optional to support different platform hierarchies.
 */
export interface SessionKeyContext {
  platform: string;
  server?: string;
  channel?: string;
  thread?: string;
  user?: string;
  extra?: Record<string, string>;
}

export interface NewMessage {
  id: string;
  chat_id: string;
  sender: string;
  sender_name: string;
  content: string;
  timestamp: string;
  platform?: string;
  server_id?: string;
  server_name?: string;
  thread_id?: string;
  thread_name?: string;
}

/**
 * Utility to build hierarchical session keys from context.
 * Ensures filesystem-safe output.
 */
export function buildSessionKey(context: {
  platform: string;
  server?: string;
  channel: string;
  thread?: string;
}): SessionKey {
  const parts = [
    sanitizeForFilesystem(context.platform),
    context.server && sanitizeForFilesystem(context.server),
    sanitizeForFilesystem(context.channel),
    context.thread && sanitizeForFilesystem(context.thread),
  ].filter(Boolean) as string[];

  return parts.join('/');
}

function sanitizeForFilesystem(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-_.~\/]/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 50);
}

export interface ScheduledTask {
  id: string;
  context_folder: string;
  session_key: string;
  chat_id: string;
  prompt: string;
  schedule_type: 'cron' | 'interval' | 'once';
  schedule_value: string;
  context_mode: 'context' | 'isolated';
  next_run: string | null;
  last_run: string | null;
  last_result: string | null;
  status: 'active' | 'paused' | 'completed';
  created_at: string;
}

export interface TaskRunLog {
  task_id: string;
  run_at: string;
  duration_ms: number;
  status: 'success' | 'error';
  result: string | null;
  error: string | null;
}
