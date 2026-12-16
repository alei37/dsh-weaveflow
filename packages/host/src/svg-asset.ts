/**
 * svg-asset.ts — Secure read/write helpers for the Interactive SVG Workbench.
 *
 * Pure validation helpers:
 *   - `validateSvgContent` performs a conservative well-formedness check on
 *     SVG text and rejects active content (`<script>`, `on*` event attributes,
 *     `javascript:` URLs, `<!ENTITY>` / external DTD constructs).
 *   - `validateSvgPath` normalizes a workspace-relative POSIX `.svg` path and
 *     rejects absolute / traversal / NUL / non-svg inputs.
 *
 * Filesystem helpers (all confined to the workspace real root):
 *   - `resolveSvgTarget` resolves an existing (or, for writes, new) file and
 *     guarantees its canonical path stays inside the workspace root.
 *   - `createSvgBackup` snapshots the previous bytes under
 *     `.dsh-canvas/trash/svg-backups/`.
 *   - `writeSvgAtomic` writes through a same-directory tmp file + fsync + rename.
 */

import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';

import { canonicalizePath, isPathInside } from './host-adapter.js';

/** Max SVG text size accepted by POST /asset/svg (3 MiB utf8). */
export const SVG_MAX_CONTENT_BYTES = 3 * 1024 * 1024;
/** Workspace-relative directory where previous SVG versions are snapshotted. */
export const SVG_BACKUP_DIR_REL = '.dsh-canvas/trash/svg-backups';

// ---------------------------------------------------------------------------
// Shared result / failure shapes (rpc.ts maps failures to HttpError)
// ---------------------------------------------------------------------------

export interface SvgFailure {
  ok: false;
  status: number;
  code: string;
  message: string;
}

export type SvgContentValidation = { ok: true } | { ok: false; message: string };

export type SvgPathValidation = { ok: true; path: string } | SvgFailure;

// ---------------------------------------------------------------------------
// Content validation
// ---------------------------------------------------------------------------

function invalidContent(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

const XML_NAME_START = /[A-Za-z_:]/;
const XML_NAME_CHAR = /[A-Za-z0-9_:.\-]/;
const XML_ATTR_NAME = /^[A-Za-z_:][A-Za-z0-9_:.\-]*$/;
const XML_TAG_NAME = /^[A-Za-z_:][A-Za-z0-9_:.\-]*$/;

function isXmlWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/** Decode the XML entity references that could hide a `javascript:` scheme. */
function decodeXmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, entity: string) => {
    if (entity.startsWith('#')) {
      const isHex = entity[1] === 'x' || entity[1] === 'X';
      const code = Number.parseInt(isHex ? entity.slice(2) : entity.slice(1), isHex ? 16 : 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return whole;
        }
      }
      return whole;
    }
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      case 'colon':
        return ':';
      case 'Tab':
        return '\t';
      case 'NewLine':
        return '\n';
      default:
        return whole;
    }
  });
}

function attributeHasJavascriptUrl(rawValue: string): boolean {
  const decoded = decodeXmlEntities(rawValue);
  const compact = decoded.replace(/[\u0000-\u0020\u007f-\u009f]+/g, '').toLowerCase();
  return compact.includes('javascript:');
}

function isInlineEventAttribute(attrName: string): boolean {
  const colon = attrName.lastIndexOf(':');
  const local = colon >= 0 ? attrName.slice(colon + 1) : attrName;
  return /^on/i.test(local);
}

/**
 * Validate SVG content for the workbench: non-empty string <= 3 MiB utf8, basic
 * XML well-formedness, single `<svg>` root, and no active content.
 *
 * Exported pure so it can be unit-tested directly.
 */
export function validateSvgContent(content: unknown): SvgContentValidation {
  if (typeof content !== 'string') return invalidContent('SVG 内容必须是字符串');
  if (content.trim() === '') return invalidContent('SVG 内容不能为空');
  if (Buffer.byteLength(content, 'utf8') > SVG_MAX_CONTENT_BYTES) {
    return invalidContent('SVG 内容过大（上限 3 MiB）');
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(content)) {
    return invalidContent('SVG 内容包含非法控制字符');
  }

  const lower = content.toLowerCase();
  if (lower.includes('<script') || lower.includes('</script')) {
    return invalidContent('SVG 内容禁止包含 <script> 标签');
  }
  if (lower.includes('<!entity')) {
    return invalidContent('SVG 内容禁止包含实体声明（<!ENTITY>）或外部实体');
  }

  const len = content.length;
  let i = 0;
  let rootSeen = false;
  let rootClosed = false;
  let doctypeSeen = false;
  const stack: string[] = [];

  const fail = (message: string): SvgContentValidation => invalidContent(message);

  while (i < len) {
    const lt = content.indexOf('<', i);
    const textEnd = lt === -1 ? len : lt;
    const text = content.slice(i, textEnd);
    if (stack.length === 0 && text.trim() !== '') {
      return fail(
        rootClosed || rootSeen
          ? 'SVG 根元素之后不允许出现文本内容'
          : 'SVG 根元素之前不允许出现文本内容',
      );
    }
    if (lt === -1) break;
    i = lt;
    const next = content[i + 1] ?? '';

    if (next === '!') {
      if (content.startsWith('<!--', i)) {
        const end = content.indexOf('-->', i + 4);
        if (end === -1) return fail('SVG 注释未闭合（缺少 -->）');
        i = end + 3;
        continue;
      }
      if (content.startsWith('<![CDATA[', i)) {
        if (stack.length === 0) return fail('SVG CDATA 段必须位于根元素内部');
        const end = content.indexOf(']]>', i + 9);
        if (end === -1) return fail('SVG CDATA 段未闭合（缺少 ]]>）');
        i = end + 3;
        continue;
      }
      if (content.startsWith('<!DOCTYPE', i)) {
        if (rootSeen || stack.length > 0) return fail('DOCTYPE 声明只能出现在 SVG 根元素之前');
        if (doctypeSeen) return fail('SVG 内容只能包含一个 DOCTYPE 声明');
        let j = i + 9;
        let inSubset = false;
        let quote = '';
        let end = -1;
        for (; j < len; j += 1) {
          const ch = content[j]!;
          if (quote) {
            if (ch === quote) quote = '';
            continue;
          }
          if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
          }
          if (ch === '[') inSubset = true;
          else if (ch === ']') inSubset = false;
          else if (ch === '>' && !inSubset) {
            end = j;
            break;
          }
        }
        if (end === -1) return fail('SVG DOCTYPE 声明未闭合');
        if (quote) return fail('SVG DOCTYPE 声明中的引号未闭合');
        const decl = content.slice(i, end + 1).toLowerCase();
        if (/\bsystem\b/.test(decl) || /\bpublic\b/.test(decl) || decl.includes('[')) {
          return fail('SVG 内容禁止包含外部 DTD 或实体声明（SYSTEM/PUBLIC/内部子集）');
        }
        i = end + 1;
        doctypeSeen = true;
        continue;
      }
      return fail('SVG 内容包含不支持的声明（仅支持注释、CDATA、DOCTYPE 与处理指令）');
    }

    if (next === '?') {
      const end = content.indexOf('?>', i + 2);
      if (end === -1) return fail('SVG 处理指令未闭合（缺少 ?>）');
      i = end + 2;
      continue;
    }

    if (next === '/') {
      const gt = content.indexOf('>', i + 2);
      if (gt === -1) return fail('SVG 结束标签未闭合（缺少 >）');
      const inner = content.slice(i + 2, gt).trim();
      if (!inner || !XML_TAG_NAME.test(inner)) return fail(`SVG 结束标签格式无效：</${inner}>`);
      if (stack.length === 0) return fail(`SVG 结束标签没有对应的开始标签：</${inner}>`);
      const top = stack.pop()!;
      if (top !== inner) return fail(`SVG 标签不匹配：期望 </${top}>，实际 </${inner}>`);
      if (stack.length === 0) rootClosed = true;
      i = gt + 1;
      continue;
    }

    if (!XML_NAME_START.test(next)) {
      return fail('SVG 内容包含未转义的 "<" 或无效标签');
    }

    // Opening or self-closing tag: parse name + attributes.
    let j = i + 1;
    const nameStart = j;
    while (j < len && XML_NAME_CHAR.test(content[j]!)) j += 1;
    const name = content.slice(nameStart, j);
    if (!name || !XML_TAG_NAME.test(name)) return fail(`SVG 标签名无效：<${name}>`);

    let selfClosing = false;
    let tagEnd = -1;
    while (j < len) {
      while (j < len && isXmlWhitespace(content[j]!)) j += 1;
      if (j >= len) break;
      const ch = content[j]!;
      if (ch === '>') {
        tagEnd = j;
        break;
      }
      if (ch === '/') {
        if (content[j + 1] === '>') {
          selfClosing = true;
          tagEnd = j + 1;
          break;
        }
        return fail(`SVG 标签 <${name}> 中出现孤立的 "/"`);
      }
      if (ch === '<') return fail(`SVG 标签 <${name}> 未闭合（标签内出现 "<"）`);

      const attrStart = j;
      while (
        j < len &&
        !isXmlWhitespace(content[j]!) &&
        content[j] !== '=' &&
        content[j] !== '>' &&
        content[j] !== '/' &&
        content[j] !== '<' &&
        content[j] !== '"' &&
        content[j] !== "'"
      ) {
        j += 1;
      }
      if (j === attrStart) return fail(`SVG 标签 <${name}> 的属性格式无效`);
      const attrName = content.slice(attrStart, j);
      if (!XML_ATTR_NAME.test(attrName)) return fail(`SVG 标签 <${name}> 的属性名无效：${attrName}`);
      while (j < len && isXmlWhitespace(content[j]!)) j += 1;
      if (content[j] !== '=') return fail(`SVG 标签 <${name}> 的属性 ${attrName} 缺少值`);
      j += 1;
      while (j < len && isXmlWhitespace(content[j]!)) j += 1;
      const quote = content[j] ?? '';
      if (quote !== '"' && quote !== "'") {
        return fail(`SVG 标签 <${name}> 的属性 ${attrName} 必须使用引号包裹`);
      }
      j += 1;
      const valueStart = j;
      while (j < len && content[j] !== quote) {
        if (content[j] === '<') {
          return fail(`SVG 标签 <${name}> 的属性 ${attrName} 值中不允许出现 "<"`);
        }
        j += 1;
      }
      if (j >= len) return fail(`SVG 标签 <${name}> 的属性 ${attrName} 引号未闭合`);
      const attrValue = content.slice(valueStart, j);
      j += 1;

      if (isInlineEventAttribute(attrName)) {
        return fail(`SVG 内容禁止包含内联事件属性：${attrName}`);
      }
      if (attributeHasJavascriptUrl(attrValue)) {
        return fail(`SVG 属性 ${attrName} 中禁止使用 javascript: URL`);
      }
    }
    if (tagEnd === -1) return fail(`SVG 标签 <${name}> 未闭合`);

    if (stack.length === 0) {
      if (rootSeen) return fail('SVG 内容只能有一个根元素');
      if (name !== 'svg') return fail(`SVG 根元素必须是 <svg>，实际为 <${name}>`);
      rootSeen = true;
    }
    if (selfClosing) {
      if (stack.length === 0) rootClosed = true;
    } else {
      stack.push(name);
    }
    i = tagEnd + 1;
  }

  if (stack.length > 0) return fail(`SVG 标签未闭合：<${stack[stack.length - 1]}>`);
  if (!rootSeen) return fail('SVG 内容缺少 <svg> 根元素');
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Path validation
// ---------------------------------------------------------------------------

/**
 * Validate and normalize a workspace-relative POSIX `.svg` path.
 * Rejects absolute paths, Windows drive/backslash paths, `..` segments, NUL
 * bytes and non-`.svg` suffixes (case-insensitive).
 */
export function validateSvgPath(rawPath: unknown): SvgPathValidation {
  if (typeof rawPath !== 'string') {
    return { ok: false, status: 400, code: 'INVALID_PATH', message: '资源路径无效' };
  }
  const raw = rawPath.trim();
  if (!raw) {
    return { ok: false, status: 400, code: 'MISSING_PATH', message: '缺少 path 参数' };
  }
  if (raw.includes('\0')) {
    return { ok: false, status: 400, code: 'INVALID_PATH', message: '资源路径无效（包含空字符）' };
  }
  if (raw.includes('\\')) {
    return {
      ok: false,
      status: 403,
      code: 'ASSET_FORBIDDEN',
      message: '资源路径必须使用 POSIX 分隔符（/）',
    };
  }
  if (
    path.posix.isAbsolute(raw) ||
    path.isAbsolute(raw) ||
    raw.startsWith('//') ||
    /^[A-Za-z]:/.test(raw)
  ) {
    return { ok: false, status: 403, code: 'ASSET_FORBIDDEN', message: '不允许访问工作区外的资源' };
  }
  if (raw.split('/').includes('..')) {
    return {
      ok: false,
      status: 403,
      code: 'ASSET_FORBIDDEN',
      message: '资源路径不允许包含上级目录（..）',
    };
  }
  const normalized = path.posix.normalize(raw);
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    path.posix.isAbsolute(normalized)
  ) {
    return { ok: false, status: 403, code: 'ASSET_FORBIDDEN', message: '资源路径无效或越出工作区' };
  }
  if (normalized.endsWith('/')) {
    return { ok: false, status: 403, code: 'ASSET_FORBIDDEN', message: '资源路径无效（不能以 / 结尾）' };
  }
  if (path.posix.extname(normalized).toLowerCase() !== '.svg') {
    return { ok: false, status: 403, code: 'ASSET_FORBIDDEN', message: '仅允许读写 .svg 文件' };
  }
  return { ok: true, path: normalized };
}

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

/** Lowercase SHA-256 hex digest of a UTF-8 string or raw bytes. */
export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

// ---------------------------------------------------------------------------
// Target resolution (workspace real-root confinement)
// ---------------------------------------------------------------------------

export interface SvgResolvedTarget {
  ok: true;
  /** Normalized workspace-relative POSIX path. */
  relPath: string;
  /** Canonical absolute file path (or canonical new-file path for writes). */
  filePath: string;
  exists: boolean;
  size: number | null;
  mtimeMs: number | null;
}

export type SvgTargetResult = SvgResolvedTarget | SvgFailure;

function failure(status: number, code: string, message: string): SvgFailure {
  return { ok: false, status, code, message };
}

function isMissingFsError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Resolve a validated workspace-relative `.svg` path against the workspace real
 * root. Only files strictly inside `root` are accepted (never configured
 * `assetRoots`). In `'read'` mode a missing target yields 404 `ASSET_NOT_FOUND`;
 * in `'write'` mode a missing target is accepted when its parent directory
 * exists and resolves inside `root`, otherwise it fails with 400 `INVALID_PATH`.
 */
export async function resolveSvgTarget(
  root: string,
  relPath: string,
  mode: 'read' | 'write' = 'read',
): Promise<SvgTargetResult> {
  const canonicalRoot = await canonicalizePath(root);
  const lexical = path.resolve(canonicalRoot, relPath);
  if (lexical === canonicalRoot || !isPathInside(canonicalRoot, lexical)) {
    return failure(403, 'ASSET_FORBIDDEN', '不允许访问工作区外的资源');
  }

  let lst: Stats | null = null;
  try {
    lst = await fsp.lstat(lexical);
  } catch (error) {
    if (isMissingFsError(error)) lst = null;
    else throw error;
  }

  if (lst !== null) {
    let real: string;
    try {
      real = await fsp.realpath(lexical);
    } catch {
      return failure(403, 'ASSET_FORBIDDEN', '目标路径无效或越出工作区');
    }
    if (!isPathInside(canonicalRoot, real)) {
      return failure(403, 'ASSET_FORBIDDEN', '拒绝访问工作区外的资源');
    }
    if (path.extname(real).toLowerCase() !== '.svg') {
      return failure(403, 'ASSET_FORBIDDEN', '仅允许读写 .svg 文件');
    }
    let st: Stats;
    try {
      st = await fsp.stat(real);
    } catch (error) {
      if (isMissingFsError(error)) return failure(404, 'ASSET_NOT_FOUND', '资源不存在');
      throw error;
    }
    if (!st.isFile()) return failure(403, 'ASSET_FORBIDDEN', '该路径不是文件');
    return { ok: true, relPath, filePath: real, exists: true, size: st.size, mtimeMs: st.mtimeMs };
  }

  if (mode === 'read') return failure(404, 'ASSET_NOT_FOUND', '资源不存在');

  const parentLexical = path.dirname(lexical);
  if (!isPathInside(canonicalRoot, parentLexical)) {
    return failure(403, 'ASSET_FORBIDDEN', '拒绝访问工作区外的资源');
  }
  let parentReal: string;
  try {
    parentReal = await fsp.realpath(parentLexical);
  } catch (error) {
    if (isMissingFsError(error)) {
      return failure(
        400,
        'INVALID_PATH',
        `目标父目录不存在：${path.posix.dirname(relPath)}`,
      );
    }
    throw error;
  }
  if (!isPathInside(canonicalRoot, parentReal)) {
    return failure(403, 'ASSET_FORBIDDEN', '拒绝访问工作区外的资源');
  }
  let parentStat: Stats;
  try {
    parentStat = await fsp.stat(parentReal);
  } catch (error) {
    if (isMissingFsError(error)) {
      return failure(400, 'INVALID_PATH', `目标父目录不存在：${path.posix.dirname(relPath)}`);
    }
    throw error;
  }
  if (!parentStat.isDirectory()) {
    return failure(400, 'INVALID_PATH', `目标父路径不是目录：${path.posix.dirname(relPath)}`);
  }
  const base = path.posix.basename(relPath);
  if (!base || base === '.' || base === '..') {
    return failure(400, 'INVALID_PATH', '资源路径无效');
  }
  const absTarget = path.join(parentReal, base);
  if (!isPathInside(canonicalRoot, absTarget)) {
    return failure(403, 'ASSET_FORBIDDEN', '拒绝访问工作区外的资源');
  }
  // Guard against a raced creation / aliasing through a symlinked parent.
  try {
    const existing = await fsp.lstat(absTarget);
    if (existing) {
      const real = await fsp.realpath(absTarget);
      if (!isPathInside(canonicalRoot, real)) {
        return failure(403, 'ASSET_FORBIDDEN', '拒绝访问工作区外的资源');
      }
      if (path.extname(real).toLowerCase() !== '.svg') {
        return failure(403, 'ASSET_FORBIDDEN', '仅允许读写 .svg 文件');
      }
      const st = await fsp.stat(real);
      if (!st.isFile()) return failure(403, 'ASSET_FORBIDDEN', '该路径不是文件');
      return { ok: true, relPath, filePath: real, exists: true, size: st.size, mtimeMs: st.mtimeMs };
    }
  } catch (error) {
    if (!isMissingFsError(error)) throw error;
  }
  return { ok: true, relPath, filePath: absTarget, exists: false, size: null, mtimeMs: null };
}

// ---------------------------------------------------------------------------
// Atomic write + backup
// ---------------------------------------------------------------------------

let randomCounter = 0;

function randomTag(): string {
  randomCounter += 1;
  return `${Date.now().toString(36)}${randomCounter.toString(36)}${Math.floor(Math.random() * 0xffffff).toString(36)}`;
}

/**
 * Atomically write UTF-8 text to `absPath`: same-directory tmp file, fsync,
 * rename over the target. Cleans up the tmp file on any failure.
 */
export async function writeSvgAtomic(absPath: string, content: string): Promise<void> {
  const tmp = `${absPath}.tmp-${process.pid}-${randomTag()}`;
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(tmp, 'wx');
    await handle.writeFile(content, 'utf8');
    try {
      await handle.sync();
    } catch {
      // fsync can fail on some virtual filesystems; the rename is still atomic.
    }
    await handle.close();
    handle = null;
    await fsp.rename(tmp, absPath);
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        /* ignore */
      }
    }
    try {
      await fsp.unlink(tmp);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

export interface SvgBackupResult {
  absPath: string;
  /** Backup path relative to the workspace root, POSIX separators. */
  relPath: string;
}

function backupTimestamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function sanitizeBackupBase(relPath: string): string {
  const base = path.posix.basename(relPath, path.posix.extname(relPath));
  let cleaned = base
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  if (cleaned.length > 48) cleaned = cleaned.slice(0, 48).replace(/[-.]+$/g, '');
  return cleaned || 'svg';
}

/**
 * Snapshot `oldBytes` into `<root>/.dsh-canvas/trash/svg-backups/` and return
 * the backup's workspace-relative path. Uses exclusive creation (unique file
 * name `<base>-<YYYYMMDD-HHmmss>-<hash8>.svg`, with a numeric suffix on
 * collision).
 */
export async function createSvgBackup(
  root: string,
  relPath: string,
  oldBytes: Buffer,
  now: Date = new Date(),
): Promise<SvgBackupResult> {
  const backupDirAbs = path.join(root, ...SVG_BACKUP_DIR_REL.split('/'));
  await fsp.mkdir(backupDirAbs, { recursive: true });
  const base = sanitizeBackupBase(relPath);
  const stamp = backupTimestamp(now);
  const hash8 = sha256Hex(oldBytes).slice(0, 8);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const name =
      attempt === 0 ? `${base}-${stamp}-${hash8}.svg` : `${base}-${stamp}-${hash8}-${attempt}.svg`;
    const absPath = path.join(backupDirAbs, name);
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(absPath, 'wx');
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'EEXIST') continue;
      throw error;
    }
    try {
      await handle.writeFile(oldBytes);
      try {
        await handle.sync();
      } catch {
        // fsync is best-effort; a partial backup still never replaces a good write.
      }
      await handle.close();
    } catch (error) {
      try {
        await handle.close();
      } catch {
        /* ignore */
      }
      try {
        await fsp.unlink(absPath);
      } catch {
        /* ignore */
      }
      throw error;
    }
    const rel = path.relative(root, absPath).split(path.sep).join('/');
    return { absPath, relPath: rel };
  }
  throw new Error('无法生成唯一的 SVG 备份文件名');
}
