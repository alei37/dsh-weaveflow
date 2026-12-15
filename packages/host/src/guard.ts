/**
 * guard.ts — `tools/pre-execute` write guard for strict-mode frozen nodes.
 *
 * Boards whose `acl.yaml` uses `mode: strict` must not let agents rewrite the
 * `.md` files of human-frozen nodes with ordinary file tools. The store's
 * `frozenSources()` already returns exactly those workspace-relative node
 * files (strict boards only, frozen node or frozen group, file exists), so it
 * is used as the guarded set (cached with a short TTL on the runtime).
 *
 * Intercepted tools and their arguments:
 *   - `write` / `edit`      → `{ file_path }`
 *   - `apply_patch`         → `{ input: "*** Begin Patch ... *** Update File: p" }`
 *                             (Add File / Update File / Delete File / Move to)
 * `bash` is intentionally not intercepted: the plugin cannot reliably parse
 * arbitrary shell commands here; external disk edits are caught by the watcher
 * and surfaced as alerts with rollback.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';

import {
  canonicalizePath,
  errorMessage,
  isRecord,
  type HostAdapter,
  type HostLoggerLike,
  type PreExecuteLike,
  type PreExecuteListener,
  type PreToolDecisionLike,
} from './host-adapter.js';
import type { WorkspaceRegistry } from './workspaces.js';

const GUARDED_TOOLS = new Set(['write', 'edit', 'apply_patch']);

const PATCH_FILE_RE = /^\s*\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/;
const PATCH_MOVE_RE = /^\s*\*\*\* Move to:\s*(.+?)\s*$/;

/** Extract target paths from an `apply_patch` patch text. */
export function extractApplyPatchPaths(input: string): string[] {
  const paths: string[] = [];
  if (typeof input !== 'string' || input === '') return paths;
  for (const line of input.split(/\r?\n/)) {
    const match = PATCH_FILE_RE.exec(line) ?? PATCH_MOVE_RE.exec(line);
    if (match && match[1]) {
      const value = match[1].trim();
      if (value) paths.push(value);
    }
  }
  return paths;
}

/**
 * Extract the file paths a guarded tool call intends to touch. Returns `[]`
 * for unknown shapes (the guard then allows the call).
 */
export function extractWriteTargets(toolName: string, args: unknown): string[] {
  if (!isRecord(args)) return [];
  if (toolName === 'write' || toolName === 'edit') {
    const raw =
      typeof args.file_path === 'string'
        ? args.file_path
        : typeof args.path === 'string'
          ? args.path
          : '';
    return raw.trim() ? [raw.trim()] : [];
  }
  if (toolName === 'apply_patch') {
    for (const key of ['input', 'patch', 'diff']) {
      const text = args[key];
      if (typeof text === 'string' && text.trim() !== '') return extractApplyPatchPaths(text);
    }
    if (Array.isArray(args.files)) {
      const paths: string[] = [];
      for (const item of args.files) {
        if (typeof item === 'string' && item.trim()) paths.push(item.trim());
        else if (isRecord(item)) {
          const p =
            typeof item.file_path === 'string'
              ? item.file_path
              : typeof item.path === 'string'
                ? item.path
                : '';
          if (p.trim()) paths.push(p.trim());
        }
      }
      return paths;
    }
  }
  return [];
}

/** Candidate canonical paths for a target (existing file or not-yet-created). */
async function canonicalTargetPaths(cwd: string, filePath: string): Promise<string[]> {
  const abs = path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(cwd, filePath);
  const variants = new Set<string>([path.resolve(abs)]);
  try {
    variants.add(await fsp.realpath(abs));
  } catch {
    try {
      const parentReal = await fsp.realpath(path.dirname(abs));
      variants.add(path.join(parentReal, path.basename(abs)));
    } catch {
      // parent missing too; normalized absolute path is the best we have
    }
  }
  return [...variants];
}

function denyReason(toolName: string, relPath: string): string {
  return (
    `FROZEN_BY_HUMAN: 文件 ${relPath} 是「严格权限模式（acl.mode=strict）」下人类冻结节点的 Markdown 文件，` +
    `禁止通过 ${toolName} 直接改写。请改用 canvas_patch（持有有效 ticket 时仅在票据范围内生效），` +
    `或请人类先在画布上解冻该节点；本次写入已被拒绝，磁盘文件未被修改。`
  );
}

export interface FrozenWriteGuardDeps {
  adapter: HostAdapter;
  registry: WorkspaceRegistry;
  logger: HostLoggerLike;
}

/** Register the `tools/pre-execute` guard; returns the disposer. */
export function registerFrozenWriteGuard(deps: FrozenWriteGuardDeps): () => void {
  const { adapter, registry, logger } = deps;

  const listener: PreExecuteListener = async (
    exec: PreExecuteLike,
    next,
  ): Promise<PreToolDecisionLike> => {
    const toolName = String(exec?.name ?? '');
    if (!GUARDED_TOOLS.has(toolName)) return next();
    const targets = extractWriteTargets(toolName, exec?.arguments);
    if (targets.length === 0) return next();
    const cwdRaw = exec?.agent?.session?.header?.cwd;
    if (typeof cwdRaw !== 'string' || !cwdRaw.trim()) return next();

    let runtime;
    try {
      runtime = await registry.ensure(await canonicalizePath(cwdRaw));
    } catch (error) {
      logger.debug?.(`冻结写保护无法挂载工作区：${errorMessage(error)}`);
      return next();
    }
    let guardMap: Map<string, { relPath: string; boardIds: string[] }>;
    try {
      guardMap = await runtime.getFrozenGuardMap();
    } catch (error) {
      logger.debug?.(`冻结写保护读取冻结清单失败：${errorMessage(error)}`);
      return next();
    }
    if (guardMap.size === 0) return next();

    const cwd = runtime.root;
    for (const target of targets) {
      let variants: string[];
      try {
        variants = await canonicalTargetPaths(cwd, target);
      } catch {
        continue;
      }
      for (const variant of variants) {
        const hit = guardMap.get(variant);
        if (hit) {
          logger.warn(`已拦截对严格模式冻结节点文件的直接写入：${hit.relPath}（${toolName}）`);
          return { kind: 'deny', reason: denyReason(toolName, hit.relPath) };
        }
      }
    }
    return next();
  };

  return adapter.onPreExecute(listener);
}

export { GUARDED_TOOLS };
