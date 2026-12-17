/**
 * Tolerant Markdown codec for the collaboration canvas.
 *
 * Rules encoded here:
 * - A node's front matter is parsed tolerantly. A YAML error degrades ONLY
 *   that node (with a 1-based file line number) and never rewrites the file.
 * - Edits are lossless: only the changed front matter keys, the graph block,
 *   or the explicitly selected body lines change; every other byte survives.
 * - Geometry never enters Markdown.
 */
import { createHash } from 'node:crypto';
import {
  parseDocument,
  stringify as yamlStringify,
  type Document,
} from 'yaml';
export { yamlStringify };
import {
  DIRECTIVES_END,
  DIRECTIVES_START,
  GRAPH_END,
  GRAPH_START,
  GRAPH_SCHEMA_VERSION,
  type ArtifactInput,
  type AutomationConfig,
  type BoardGraph,
  type Directive,
  type GraphEdge,
  type GraphNode,
  type NodeFrontmatter,
  type NodeStatus,
  type OutputArtifact,
  type ParseIssue,
  type ParsedNode,
  isNodeStatus,
} from './protocol';

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function splitLines(raw: string): string[] {
  // A trailing newline does not create an extra selectable line.
  const normalized = raw.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function lineCount(raw: string): number {
  if (raw === '') return 0;
  return splitLines(raw).length;
}

export function normalizeEol(raw: string): string {
  return raw.replace(/\r\n/g, '\n');
}

export function hasTrailingNewline(raw: string): boolean {
  return raw.endsWith('\n');
}

export function joinLines(lines: string[], trailingNewline = true): string {
  if (lines.length === 0) return '';
  return lines.join('\n') + (trailingNewline ? '\n' : '');
}

/** The exact bytes of selected 1-based inclusive lines, joined with `\n`. */
export function selectLines(raw: string, startLine: number, endLine: number): string {
  const lines = splitLines(raw);
  const start = Math.max(1, Math.min(startLine, endLine, lines.length || 1));
  const end = Math.max(start, Math.min(Math.max(startLine, endLine), lines.length));
  return lines.slice(start - 1, end).join('\n');
}

export function hashLines(raw: string, startLine: number, endLine: number): string {
  return sha256Hex(selectLines(raw, startLine, endLine));
}

export interface FrontMatterSplit {
  hasFrontmatter: boolean;
  frontmatterRaw: string;
  body: string;
  /** 1-based line number of the first body line. */
  bodyStartLine: number;
  /** 1-based line of the closing `---`, or 0. */
  closeLine: number;
  openLine: number;
  /** Raw lines that belong to the front matter, excluding delimiters. */
  yamlStartLine: number;
  yamlLines: string[];
  eol: '\n' | '\r\n';
  trailingNewline: boolean;
}

export function splitFrontMatter(raw: string): FrontMatterSplit {
  const eol: '\n' | '\r\n' = raw.includes('\r\n') ? '\r\n' : '\n';
  const normalized = raw.replace(/\r\n/g, '\n');
  const trailingNewline = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (trailingNewline && lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const first = lines[0] ?? '';
  const bom = first.startsWith('\uFEFF') ? 1 : 0;
  const stripped = bom === 1 ? first.slice(1) : first;
  if (stripped.trim() !== '---') {
    return {
      hasFrontmatter: false,
      frontmatterRaw: '',
      body: normalized,
      bodyStartLine: 1,
      closeLine: 0,
      openLine: 0,
      yamlStartLine: 1,
      yamlLines: [],
      eol,
      trailingNewline,
    };
  }
  let closeIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const text = (lines[i] ?? '').trim();
    if (text === '---' || text === '...') {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex === -1) {
    return {
      hasFrontmatter: true,
      frontmatterRaw: lines.slice(1).join('\n'),
      body: '',
      bodyStartLine: lines.length + 1,
      closeLine: 0,
      openLine: 1,
      yamlStartLine: 2,
      yamlLines: lines.slice(1),
      eol,
      trailingNewline,
    };
  }
  const yamlLines = lines.slice(1, closeIndex);
  const bodyLines = lines.slice(closeIndex + 1);
  return {
    hasFrontmatter: true,
    frontmatterRaw: yamlLines.join('\n'),
    body: bodyLines.join('\n') + (trailingNewline ? '\n' : ''),
    bodyStartLine: closeIndex + 2,
    closeLine: closeIndex + 1,
    openLine: 1,
    yamlStartLine: 2,
    yamlLines,
    eol,
    trailingNewline,
  };
}

export interface FrontMatterParseResult {
  data: Record<string, unknown> | null;
  issues: ParseIssue[];
  /** Whether the YAML parsed without errors. */
  ok: boolean;
}

function yamlErrorMessage(error: any): string {
  return String(error?.message ?? error ?? 'YAML parse error').split('\n')[0] ?? 'YAML parse error';
}

function yamlErrorLine(error: any, fallbackBase: number): number | undefined {
  const linePos = error?.linePos ?? error?.linePos?.[0];
  if (Array.isArray(linePos) && typeof linePos[0] === 'number') return linePos[0];
  const first = Array.isArray(error?.linePos) ? error.linePos[0] : linePos;
  if (first && typeof first.line === 'number') return fallbackBase + first.line - 1;
  const offset = typeof error?.pos === 'number' ? error.pos : undefined;
  if (typeof offset === 'number') {
    // Best-effort: count newlines up to the offset in the source is caller work;
    // leave line as the base marker.
    return fallbackBase;
  }
  return undefined;
}

export function parseYamlMapping(
  text: string,
  baseLine = 1,
): { data: Record<string, unknown> | null; issues: ParseIssue[]; ok: boolean; doc: Document | null } {
  const issues: ParseIssue[] = [];
  let doc: Document | null = null;
  try {
    doc = parseDocument(text, { prettyErrors: true, uniqueKeys: false, strict: false });
  } catch (error: any) {
    issues.push({ code: 'YAML_PARSE', message: yamlErrorMessage(error), line: baseLine });
    return { data: null, issues, ok: false, doc: null };
  }
  if (doc.errors && doc.errors.length > 0) {
    for (const error of doc.errors.slice(0, 6)) {
      const line = yamlErrorLine(error, baseLine);
      issues.push({ code: 'YAML_PARSE', message: yamlErrorMessage(error), ...(line ? { line } : {}) });
    }
    return { data: null, issues, ok: false, doc };
  }
  let data: unknown;
  try {
    data = doc.toJS({ maxAliasCount: 100 });
  } catch (error: any) {
    issues.push({ code: 'YAML_PARSE', message: yamlErrorMessage(error), line: baseLine });
    return { data: null, issues, ok: false, doc };
  }
  if (data === null || data === undefined) return { data: {}, issues, ok: true, doc };
  if (typeof data !== 'object' || Array.isArray(data)) {
    issues.push({
      code: 'YAML_NOT_MAPPING',
      message: 'front matter 必须是 YAML 映射（key: value），当前是 ' + (Array.isArray(data) ? '数组' : typeof data),
      line: baseLine,
    });
    return { data: null, issues, ok: false, doc };
  }
  return { data: data as Record<string, unknown>, issues, ok: true, doc };
}

export function yamlScalar(value: unknown): string {
  // `yaml` handles quoting for strings that need it, multi-line strings, etc.
  return yamlStringify(value, { lineWidth: 0, defaultStringType: 'PLAIN', defaultKeyType: 'PLAIN' }).replace(/\n$/, '');
}

export function yamlDump(value: unknown, indent = 2): string {
  return yamlStringify(value, { lineWidth: 0, indent, defaultStringType: 'QUOTE_DOUBLE' }).replace(/\n$/, '');
}

/**
 * Render one top-level front matter entry as one or more YAML lines. Scalars
 * stay on one line; arrays/objects are emitted as indented block YAML so that
 * `tags:` / `outputs:` round-trip correctly.
 */
export function renderFrontMatterEntry(key: string, value: unknown): string[] {
  if (value === undefined) return [];
  if (value === null) return [`${key}: null`];
  if (typeof value === 'object') {
    const dumped = yamlStringify(value, {
      lineWidth: 0,
      indent: 2,
      defaultStringType: 'QUOTE_DOUBLE',
      defaultKeyType: 'PLAIN',
    }).replace(/\n$/, '');
    if (dumped === '[]' || dumped === '{}') return [`${key}: ${dumped}`];
    return [`${key}:`, ...dumped.split('\n').map((line) => `  ${line}`)];
  }
  const rendered = yamlScalar(value);
  const lines = rendered.split('\n');
  if (lines.length === 1) return [`${key}: ${rendered}`];
  return [`${key}: ${lines[0]}`, ...lines.slice(1)];
}

function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

/** Trimmed non-empty text from string/number; anything else (or empty) is null. */
export function asOptionalText(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => asString(item)).filter((item) => item.length > 0);
  if (typeof value === 'string' && value.trim() !== '') {
    return value.includes(',') ? value.split(',').map((part) => part.trim()).filter(Boolean) : [value.trim()];
  }
  return [];
}

export interface AssetResolver {
  /** Resolve a Markdown/front-matter asset path to a workspace-relative path. */
  resolve?: (rawPath: string, origin: 'frontmatter' | 'markdown') => string | null;
  /** Whether the resolved workspace-relative path exists. */
  exists?: (relPath: string) => boolean;
  /** File mtime for cache busting. */
  mtime?: (relPath: string) => number | null;
}

const IMAGE_RE = /!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g;

function artifactIdFromPath(path: string): string {
  return `img_${sha256Hex(path).slice(0, 8)}`;
}

function isRemoteOrData(path: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path) || path.startsWith('data:');
}

function normalizeRawPath(input: string): string | null {
  let value = input.trim();
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1);
  if (value === '' || isRemoteOrData(value)) return null;
  if (value.startsWith('#')) return null;
  return value;
}

function parseOutputs(value: unknown, resolver?: AssetResolver): { outputs: OutputArtifact[]; issues: ParseIssue[] } {
  const outputs: OutputArtifact[] = [];
  const issues: ParseIssue[] = [];
  if (value === undefined || value === null) return { outputs, issues };
  if (!Array.isArray(value)) {
    issues.push({ code: 'OUTPUTS_NOT_ARRAY', message: 'front matter outputs 必须是数组' });
    return { outputs, issues };
  }
  for (const item of value) {
    if (typeof item === 'string') {
      const rawPath = normalizeRawPath(item);
      if (!rawPath) continue;
      const path = resolver?.resolve?.(rawPath, 'frontmatter') ?? rawPath;
      outputs.push({
        id: artifactIdFromPath(path),
        path,
        origin: 'frontmatter',
        exists: resolver?.exists ? resolver.exists(path) : undefined,
        mtime: resolver?.mtime ? resolver.mtime(path) : undefined,
      });
      continue;
    }
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const rawPath = normalizeRawPath(asString(record.path));
    if (!rawPath) {
      issues.push({ code: 'OUTPUT_PATH_INVALID', message: 'outputs 条目缺少 path' });
      continue;
    }
    const path = resolver?.resolve?.(rawPath, 'frontmatter') ?? rawPath;
    const id = asString(record.id).trim() || artifactIdFromPath(path);
    outputs.push({
      id,
      path,
      caption: asString(record.caption) || undefined,
      pinned: record.pinned === true,
      version: asString(record.version) || undefined,
      origin: 'frontmatter',
      exists: resolver?.exists ? resolver.exists(path) : undefined,
      mtime: resolver?.mtime ? resolver.mtime(path) : undefined,
    });
  }
  return { outputs, issues };
}

function extractMarkdownImages(body: string, resolver?: AssetResolver): { outputs: OutputArtifact[]; issues: ParseIssue[] } {
  const outputs: OutputArtifact[] = [];
  const issues: ParseIssue[] = [];
  let match: RegExpExecArray | null;
  IMAGE_RE.lastIndex = 0;
  while ((match = IMAGE_RE.exec(body)) !== null) {
    const alt = (match[1] ?? '').trim();
    const rawPath = normalizeRawPath(match[2] ?? '');
    if (!rawPath) continue;
    const path = resolver?.resolve?.(rawPath, 'markdown') ?? rawPath;
    outputs.push({
      id: artifactIdFromPath(path),
      path,
      caption: alt || undefined,
      origin: 'markdown',
      pinned: false,
      exists: resolver?.exists ? resolver.exists(path) : undefined,
      mtime: resolver?.mtime ? resolver.mtime(path) : undefined,
    });
  }
  return { outputs, issues };
}

function mergeOutputs(primary: OutputArtifact[], extra: OutputArtifact[]): OutputArtifact[] {
  const seen = new Set<string>();
  const merged: OutputArtifact[] = [];
  for (const item of [...primary, ...extra]) {
    const key = item.id;
    const pathKey = `path:${item.path}`;
    if (seen.has(key) || seen.has(pathKey)) continue;
    seen.add(key);
    seen.add(pathKey);
    merged.push(item);
  }
  // Pinned outputs lead, preserving relative order otherwise.
  return [...merged.filter((item) => item.pinned === true), ...merged.filter((item) => item.pinned !== true)];
}

export function parseDirectives(raw: string): Directive[] {
  const lines = splitLines(raw);
  const start = lines.findIndex((line) => line.trim() === DIRECTIVES_START);
  if (start === -1) return [];
  const end = lines.findIndex((line, index) => index > start && line.trim() === DIRECTIVES_END);
  const stop = end === -1 ? lines.length : end;
  const result: Directive[] = [];
  for (let i = start + 1; i < stop; i += 1) {
    const text = (lines[i] ?? '').trim();
    if (text === '') continue;
    const content = text.replace(/^[-*]\s+/, '');
    const match = /^\[([^\]]+)\]\s*(?:\[([^\]]+)\])?\s*(.*)$/.exec(content);
    result.push({
      time: match ? match[1] : undefined,
      author: match ? match[2] : undefined,
      text: match ? match[3] : content,
      line: i + 1,
      raw: lines[i] ?? '',
    });
  }
  return result;
}

export interface ParseNodeOptions {
  fileName?: string;
  resolver?: AssetResolver;
}

export function parseNodeMarkdown(raw: string, options: ParseNodeOptions = {}): ParsedNode {
  const fm = splitFrontMatter(raw);
  const issues: ParseIssue[] = [];
  let frontmatter: NodeFrontmatter | null = null;
  let degraded = false;
  let fmOk = true;
  if (fm.hasFrontmatter && fm.closeLine === 0) {
    issues.push({
      code: 'FRONTMATTER_UNCLOSED',
      message: 'front matter 缺少结束的 --- 分隔行',
      line: 1,
    });
    fmOk = false;
  } else if (fm.hasFrontmatter) {
    const parsed = parseYamlMapping(fm.frontmatterRaw, fm.yamlStartLine);
    if (!parsed.ok || !parsed.data) {
      fmOk = false;
      for (const issue of parsed.issues) {
        const line = issue.line && issue.line >= 1 ? Math.min(issue.line, Math.max(1, fm.closeLine)) : fm.yamlStartLine;
        issues.push({ ...issue, line });
      }
    } else {
      frontmatter = parsed.data as NodeFrontmatter;
    }
  }
  if (!fmOk) degraded = true;

  const body = fm.body;
  const h1 = /^#\s+(.+?)\s*#*\s*$/m.exec(body);
  const titleFromH1 = h1 ? h1[1].trim() : '';
  const fallbackTitle = options.fileName ? options.fileName.replace(/\.md$/i, '') : '未命名节点';
  let status: NodeStatus = 'pending';
  const fmStatus = frontmatter?.status;
  if (typeof fmStatus === 'string' && isNodeStatus(fmStatus)) {
    status = fmStatus;
  } else if (fmStatus !== undefined && fmStatus !== null && frontmatter) {
    issues.push({ code: 'STATUS_INVALID', message: `未知 status "${String(fmStatus)}"，按 pending 处理` });
  }
  const tags = frontmatter ? asStringArray(frontmatter.tags) : [];
  const title = asString(frontmatter?.title).trim() || titleFromH1 || fallbackTitle;
  const summary = asString(frontmatter?.summary).trim();
  const blocker_reason = asOptionalText(frontmatter?.blocker_reason);
  const next_action = asOptionalText(frontmatter?.next_action);
  const ownerSessionRaw = frontmatter?.owner_session;
  const owner_session = typeof ownerSessionRaw === 'string' && ownerSessionRaw.trim() !== '' ? ownerSessionRaw.trim() : null;
  const ownerRoleRaw = frontmatter?.owner_role;
  const owner_role = typeof ownerRoleRaw === 'string' && ownerRoleRaw.trim() !== '' ? ownerRoleRaw.trim() : null;

  const fmOutputs = frontmatter ? parseOutputs(frontmatter.outputs, options.resolver) : { outputs: [], issues: [] };
  issues.push(...fmOutputs.issues);
  const mdOutputs = extractMarkdownImages(body, options.resolver);
  const outputs = mergeOutputs(fmOutputs.outputs, mdOutputs.outputs);
  const directives = parseDirectives(raw);

  return {
    raw,
    body,
    bodyStartLine: fm.bodyStartLine,
    totalLines: lineCount(raw),
    hasFrontmatter: fm.hasFrontmatter,
    frontmatter,
    frontmatterRaw: fm.frontmatterRaw,
    bodySha256: sha256Hex(body),
    title,
    status,
    summary,
    blocker_reason,
    next_action,
    tags,
    owner_session,
    owner_role,
    outputs,
    directives,
    issues,
    degraded,
  };
}

/**
 * Losslessly patch top-level front matter keys. Unchanged keys, comments,
 * blank lines, the body and the directives stay byte-identical. Values are
 * serialized as YAML; `undefined` deletes the key.
 */
export function patchFrontMatter(raw: string, updates: Record<string, unknown>): string {
  const fm = splitFrontMatter(raw);
  const eol = fm.eol;
  const normalized = raw.replace(/\r\n/g, '\n');
  const hasTrailing = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (hasTrailing && lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  if (!fm.hasFrontmatter) {
    // Only create front matter when there is at least one update.
    const keys = Object.entries(updates).filter(([, value]) => value !== undefined);
    if (keys.length === 0) return raw;
    const block = ['---'];
    for (const [key, value] of keys) block.push(`${key}: ${yamlScalar(value)}`);
    block.push('---');
    const output = [...block, ...lines].join('\n') + (hasTrailing ? '\n' : '\n');
    return eol === '\r\n' ? output.replace(/\n/g, '\r\n') : output;
  }
  if (fm.closeLine === 0) {
    throw new Error('front matter 缺少结束分隔行，无法安全回写');
  }
  const yamlStart = fm.openLine; // 0-based index of first YAML line = line 2 - 1
  const yamlEndExclusive = fm.closeLine - 1; // index of closing `---`
  const yaml = lines.slice(yamlStart, yamlEndExclusive);
  const topKeyRe = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:(.*)$/;

  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) continue;
    // Find top-level key line.
    let start = -1;
    for (let i = 0; i < yaml.length; i += 1) {
      const line = yaml[i] ?? '';
      if (/^\s/.test(line) || line.trim() === '' || line.trimStart().startsWith('#')) continue;
      const match = topKeyRe.exec(line);
      if (match && match[1] === key) {
        start = i;
        break;
      }
    }
    let end = -1;
    if (start !== -1) {
      end = start + 1;
      while (end < yaml.length) {
        const line = yaml[end] ?? '';
        if (line.trim() === '') {
          // Blank lines belong to the old block only when indented content
          // follows them; otherwise they separate this key from the next.
          let next = end + 1;
          while (next < yaml.length && (yaml[next] ?? '').trim() === '') next += 1;
          const nextLine = yaml[next] ?? '';
          if (next < yaml.length && /^\s/.test(nextLine)) {
            end = next + 1;
            continue;
          }
          break;
        }
        if (/^\s/.test(line)) {
          // Indented continuation lines (block sequence/mapping items, multi-line
          // strings, indented comments) all belong to the previous key.
          end += 1;
          continue;
        }
        break;
      }
    }
    const replacement = renderFrontMatterEntry(key, value);
    if (start === -1) yaml.push(...replacement);
    else yaml.splice(start, end - start, ...replacement);
  }
  const outLines = [...lines.slice(0, yamlStart), ...yaml, ...lines.slice(yamlEndExclusive)];
  const output = outLines.join('\n') + (normalized.endsWith('\n') ? '\n' : '');
  return eol === '\r\n' ? output.replace(/\n/g, '\r\n') : output;
}

/** Replace the Markdown body while preserving front matter (and its EOL style). */
export function replaceBody(raw: string, content: string): string {
  const eol: '\n' | '\r\n' = raw.includes('\r\n') ? '\r\n' : '\n';
  const fm = splitFrontMatter(raw);
  const normalizedRaw = raw.replace(/\r\n/g, '\n');
  let body = content.replace(/\r\n/g, '\n');
  if (body !== '' && !body.endsWith('\n')) body += '\n';
  let result: string;
  if (!fm.hasFrontmatter) {
    result = body;
  } else if (fm.closeLine === 0) {
    throw new Error('front matter 缺少结束分隔行，无法安全回写');
  } else {
    const head = normalizedRaw.split('\n').slice(0, fm.closeLine).join('\n');
    result = `${head}\n${body}`;
  }
  return eol === '\r\n' ? result.replace(/\n/g, '\r\n') : result;
}

/** Append body content after existing body, separated by a blank line. */
export function appendBody(raw: string, addition: string): string {
  const fm = splitFrontMatter(raw);
  const body = fm.body.replace(/\s+$/, '');
  const additionClean = addition.replace(/^\s+/, '').replace(/\s+$/, '');
  const combined = body === '' ? `${additionClean}\n` : `${body}\n\n${additionClean}\n`;
  return replaceBody(raw, combined);
}

/**
 * Replace 1-based inclusive lines `startLine..endLine` with `content`.
 * The selected span may include any part of the file (front matter, body,
 * directives). `content` is inserted verbatim (as lines); CRLF is preserved.
 */
export function replaceLines(
  raw: string,
  startLine: number,
  endLine: number,
  content: string,
): string {
  const eol: '\n' | '\r\n' = raw.includes('\r\n') ? '\r\n' : '\n';
  const normalized = raw.replace(/\r\n/g, '\n');
  const hasTrailing = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (hasTrailing && lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const total = lines.length;
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine || endLine > total) {
    throw new Error(`行范围无效：${startLine}-${endLine}（文件共 ${total} 行）`);
  }
  const inserted = content.replace(/\r\n/g, '\n');
  let insertedLines: string[];
  if (inserted === '') insertedLines = [];
  else {
    insertedLines = inserted.split('\n');
    if (inserted.endsWith('\n')) insertedLines.pop();
  }
  const next = [...lines.slice(0, startLine - 1), ...insertedLines, ...lines.slice(endLine)];
  let output = next.join('\n');
  if (output !== '' && (hasTrailing || insertedLines.length > 0) && !output.endsWith('\n')) output += '\n';
  if (output !== '' && !hasTrailing && endLine === total && insertedLines.length === 0) {
    output = output.replace(/\n$/, '');
  }
  return eol === '\r\n' ? output.replace(/\n/g, '\r\n') : output;
}

export function normalizeDirectiveLine(text: string, author = 'human', time = ''): string {
  const stamp = time || formatLocalTimestamp(new Date());
  const clean = text.replace(/\s+/g, ' ').trim();
  return `- [${stamp}][${author}] ${clean}`;
}

export function formatLocalTimestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function appendDirective(raw: string, text: string, author = 'human', time = ''): string {
  const eol: '\n' | '\r\n' = raw.includes('\r\n') ? '\r\n' : '\n';
  const entry = normalizeDirectiveLine(text, author, time);
  const lines = splitLines(raw);
  const start = lines.findIndex((line) => line.trim() === DIRECTIVES_START);
  if (start !== -1) {
    const end = lines.findIndex((line, index) => index > start && line.trim() === DIRECTIVES_END);
    if (end !== -1) {
      const insertAt = end;
      // Keep a blank line before the first directive only if the block is empty.
      lines.splice(insertAt, 0, entry);
    } else {
      lines.push(entry);
      lines.push(DIRECTIVES_END);
    }
  } else {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') lines.push('');
    lines.push(DIRECTIVES_START);
    lines.push(entry);
    lines.push(DIRECTIVES_END);
  }
  const output = joinLines(lines, true);
  return eol === '\r\n' ? output.replace(/\n/g, '\r\n') : output;
}

export interface GraphBlockParse {
  graph: BoardGraph | null;
  issues: ParseIssue[];
  hasBlock: boolean;
  /** 1-based line numbers of the marker pair (inclusive). */
  startLine: number;
  endLine: number;
}

export function defaultGraph(boardId: string): BoardGraph {
  return {
    schema_version: GRAPH_SCHEMA_VERSION,
    board_id: boardId,
    paused: false,
    nodes: [],
    edges: [],
  };
}

export function normalizeGraph(value: unknown, boardId: string): { graph: BoardGraph; issues: ParseIssue[] } {
  const issues: ParseIssue[] = [];
  if (value === null || value === undefined) return { graph: defaultGraph(boardId), issues };
  if (typeof value !== 'object' || Array.isArray(value)) {
    issues.push({ code: 'GRAPH_NOT_MAPPING', message: 'workflow-graph 必须是 YAML 映射' });
    return { graph: defaultGraph(boardId), issues };
  }
  const record = value as Record<string, unknown>;
  const nodesRaw = Array.isArray(record.nodes) ? record.nodes : [];
  const edgesRaw = Array.isArray(record.edges) ? record.edges : [];
  if (record.nodes !== undefined && !Array.isArray(record.nodes)) {
    issues.push({ code: 'GRAPH_NODES_NOT_ARRAY', message: 'nodes 必须是数组' });
  }
  if (record.edges !== undefined && !Array.isArray(record.edges)) {
    issues.push({ code: 'GRAPH_EDGES_NOT_ARRAY', message: 'edges 必须是数组' });
  }
  const seenNodes = new Set<string>();
  const nodes = nodesRaw
    .filter((item) => item !== null && typeof item === 'object' && !Array.isArray(item))
    .map((item) => item as Record<string, unknown>)
    .filter((item) => {
      const id = asString(item.id).trim();
      if (!id || seenNodes.has(id)) {
        issues.push({ code: 'GRAPH_NODE_ID_INVALID', message: `节点 id 缺失或重复：${String(item.id ?? '')}` });
        return false;
      }
      seenNodes.add(id);
      return true;
    })
    .map((item) => {
      const id = asString(item.id).trim();
      const kindRaw = asString(item.kind, 'step');
      const node = { ...item } as GraphNode;
      node.id = id;
      node.kind = (NODE_KINDS_SET.has(kindRaw) ? kindRaw : 'step') as GraphNode['kind'];
      if (kindRaw !== node.kind) {
        issues.push({ code: 'GRAPH_KIND_INVALID', message: `节点 ${id} 的 kind "${kindRaw}" 未知，按 step 处理` });
      }
      if (typeof node.source === 'string' && node.source.trim() !== '') node.source = node.source.trim();
      else delete node.source;
      if (typeof node.gate_mode !== 'string' || node.gate_mode.trim() === '') delete node.gate_mode;
      if (typeof node.target_board !== 'string' || node.target_board.trim() === '') delete node.target_board;
      return node;
    });
  const seenEdges = new Set<string>();
  const edges = edgesRaw
    .filter((item) => item !== null && typeof item === 'object' && !Array.isArray(item))
    .map((item) => item as Record<string, unknown>)
    .filter((item) => {
      const id = asString(item.id).trim();
      if (!id || seenEdges.has(id)) {
        issues.push({ code: 'GRAPH_EDGE_ID_INVALID', message: `边 id 缺失或重复：${String(item.id ?? '')}` });
        return false;
      }
      seenEdges.add(id);
      return true;
    })
    .map((item) => {
      const edge = { ...item } as GraphEdge;
      edge.id = asString(item.id).trim();
      edge.from = asString(item.from).trim();
      edge.to = asString(item.to).trim();
      const edgeType = asString(item.edge_type, 'normal');
      edge.edge_type = (EDGE_TYPES_SET.has(edgeType) ? edgeType : 'normal') as GraphEdge['edge_type'];
      if (typeof edge.label !== 'string') delete edge.label;
      if (typeof edge.condition !== 'string') delete edge.condition;
      if (!edge.from || !edge.to) {
        issues.push({ code: 'GRAPH_EDGE_ENDPOINT_MISSING', message: `边 ${edge.id} 缺少 from/to` });
      }
      return edge;
    });
  const graph: BoardGraph = {
    ...record,
    schema_version: typeof record.schema_version === 'number' ? record.schema_version : GRAPH_SCHEMA_VERSION,
    board_id: asString(record.board_id, boardId).trim() || boardId,
    paused: record.paused === true,
    nodes,
    edges,
  } as BoardGraph;
  if (typeof record.title === 'string' && record.title.trim() !== '') graph.title = record.title.trim();
  if (record.automation && typeof record.automation === 'object' && !Array.isArray(record.automation)) {
    const auto = record.automation as Record<string, unknown>;
    const normalizedAuto: AutomationConfig = {};
    if (auto.auto_advance !== undefined) normalizedAuto.auto_advance = auto.auto_advance === true;
    if (Array.isArray(auto.rules)) {
      normalizedAuto.rules = auto.rules
        .filter((rule): rule is Record<string, unknown> => !!rule && typeof rule === 'object' && !Array.isArray(rule))
        .map((rule) => ({
          on: asString(rule.on),
          notify: asStringArray(rule.notify),
          ...(typeof rule.enabled === 'boolean' ? { enabled: rule.enabled } : {}),
        }))
        .filter((rule) => rule.on !== '' && rule.notify.length > 0);
    }
    graph.automation = normalizedAuto;
  }
  return { graph, issues };
}

const NODE_KINDS_SET = new Set<string>([
  'step',
  'gate',
  'group_ref',
  'board_link',
  'note',
  'reference',
  'artifact',
]);
const EDGE_TYPES_SET = new Set<string>(['normal', 'conditional', 'loop_back']);

export function extractGraphBlock(boardMd: string): GraphBlockParse {
  const lines = splitLines(boardMd);
  const startIdx = lines.findIndex((line) => line.trim() === GRAPH_START);
  const endIdx = lines.findIndex((line) => line.trim() === GRAPH_END);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    // Fall back to a bare ```workflow-graph fence.
    const fenceStart = lines.findIndex((line) => /^```+\s*workflow-graph\s*$/.test(line.trim()));
    if (fenceStart !== -1) {
      let fenceEnd = -1;
      for (let i = fenceStart + 1; i < lines.length; i += 1) {
        if (/^```+\s*$/.test(lines[i].trim())) {
          fenceEnd = i;
          break;
        }
      }
      if (fenceEnd !== -1) {
        const yaml = lines.slice(fenceStart + 1, fenceEnd).join('\n');
        const parsed = parseYamlMapping(yaml, fenceStart + 2);
        if (parsed.ok && parsed.data) {
          const normalized = normalizeGraph(parsed.data, '');
          return {
            graph: normalized.graph,
            issues: [...parsed.issues, ...normalized.issues],
            hasBlock: true,
            startLine: fenceStart + 1,
            endLine: fenceEnd + 1,
          };
        }
        return {
          graph: null,
          issues: parsed.issues.length > 0 ? parsed.issues : [{ code: 'GRAPH_PARSE', message: 'workflow-graph 解析失败' }],
          hasBlock: true,
          startLine: fenceStart + 1,
          endLine: fenceEnd + 1,
        };
      }
    }
    return { graph: null, issues: [], hasBlock: false, startLine: 0, endLine: 0 };
  }
  // Inner content between markers; unwrap an optional ```workflow-graph fence.
  let innerStart = startIdx + 1;
  let innerEnd = endIdx;
  while (innerStart < innerEnd && (lines[innerStart] ?? '').trim() === '') innerStart += 1;
  while (innerEnd > innerStart && (lines[innerEnd - 1] ?? '').trim() === '') innerEnd -= 1;
  if (innerStart < innerEnd && /^```+\s*workflow-graph\s*$/.test((lines[innerStart] ?? '').trim())) {
    innerStart += 1;
    if (innerEnd > innerStart && /^```+\s*$/.test((lines[innerEnd - 1] ?? '').trim())) innerEnd -= 1;
  }
  const yaml = lines.slice(innerStart, innerEnd).join('\n');
  const parsed = parseYamlMapping(yaml, innerStart + 1);
  if (!parsed.ok || !parsed.data) {
    return {
      graph: null,
      issues: parsed.issues.length > 0 ? parsed.issues : [{ code: 'GRAPH_PARSE', message: 'workflow-graph 解析失败' }],
      hasBlock: true,
      startLine: startIdx + 1,
      endLine: endIdx + 1,
    };
  }
  const boardIdFromGraph = asString((parsed.data as Record<string, unknown>).board_id);
  const normalized = normalizeGraph(parsed.data, boardIdFromGraph || '');
  return {
    graph: { ...normalized.graph, board_id: normalized.graph.board_id || boardIdFromGraph },
    issues: [...parsed.issues, ...normalized.issues],
    hasBlock: true,
    startLine: startIdx + 1,
    endLine: endIdx + 1,
  };
}

export function renderGraphBlock(graph: BoardGraph): string {
  const ordered: Record<string, unknown> = {
    schema_version: graph.schema_version ?? GRAPH_SCHEMA_VERSION,
    board_id: graph.board_id,
    paused: graph.paused === true,
  };
  if (graph.title !== undefined) ordered.title = graph.title;
  ordered.nodes = graph.nodes.map((node) => {
    const out: Record<string, unknown> = { id: node.id, kind: node.kind };
    if (node.gate_mode) out.gate_mode = node.gate_mode;
    if (node.source) out.source = node.source;
    if (node.target_board) out.target_board = node.target_board;
    if (node.title) out.title = node.title;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'id' || key === 'kind' || key === 'gate_mode' || key === 'source' || key === 'target_board' || key === 'title') continue;
      if (value !== undefined) out[key] = value;
    }
    return out;
  });
  ordered.edges = graph.edges.map((edge) => {
    const out: Record<string, unknown> = { id: edge.id, from: edge.from, to: edge.to };
    if (edge.label !== undefined) out.label = edge.label;
    if (edge.condition !== undefined) out.condition = edge.condition;
    if (edge.edge_type && edge.edge_type !== 'normal') out.edge_type = edge.edge_type;
    if (edge.edge_type === 'normal') out.edge_type = 'normal';
    for (const [key, value] of Object.entries(edge)) {
      if (['id', 'from', 'to', 'label', 'condition', 'edge_type'].includes(key)) continue;
      if (value !== undefined) out[key] = value;
    }
    return out;
  });
  if (graph.automation) ordered.automation = graph.automation;
  for (const [key, value] of Object.entries(graph)) {
    if (['schema_version', 'board_id', 'paused', 'title', 'nodes', 'edges', 'automation'].includes(key)) continue;
    if (value !== undefined) ordered[key] = value;
  }
  const yaml = yamlStringify(ordered, {
    lineWidth: 0,
    indent: 2,
    defaultStringType: 'QUOTE_DOUBLE',
    defaultKeyType: 'PLAIN',
    collectionStyle: 'block',
  }).replace(/\n$/, '');
  return `${GRAPH_START}\n\`\`\`workflow-graph\n${yaml}\n\`\`\`\n${GRAPH_END}`;
}

export function replaceGraphBlock(boardMd: string, graph: BoardGraph): string {
  const eol: '\n' | '\r\n' = boardMd.includes('\r\n') ? '\r\n' : '\n';
  const normalized = boardMd.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const startIdx = lines.findIndex((line) => line.trim() === GRAPH_START);
  const endIdx = lines.findIndex((line) => line.trim() === GRAPH_END);
  const block = renderGraphBlock(graph).split('\n');
  let next: string[];
  if (startIdx !== -1 && endIdx > startIdx) {
    next = [...lines.slice(0, startIdx), ...block, ...lines.slice(endIdx + 1)];
  } else {
    const base = normalized.replace(/\s+$/, '');
    next = [...(base === '' ? [] : base.split('\n')), ...(base === '' ? [] : ['']), ...block, ''];
  }
  let output = next.join('\n');
  if (!output.endsWith('\n')) output += '\n';
  return eol === '\r\n' ? output.replace(/\n/g, '\r\n') : output;
}

export function renderNewBoardMd(boardId: string, title: string, graph: BoardGraph, intro = ''): string {
  const description = intro || '> 简述本画板目标与当前口径。';
  const body = [`# ${title}`, '', description, ''].join('\n');
  return replaceGraphBlock(body + '\n' + renderGraphBlock(graph), graph);
}

export interface DiffLine {
  type: 'equal' | 'add' | 'del';
  text: string;
  old_line?: number;
  new_line?: number;
}

export interface FileDiffHunk {
  path: string;
  binary?: boolean;
  before: string | null;
  after: string | null;
  lines: DiffLine[];
  added: number;
  removed: number;
}

/** Tiny line diff (LCS) suitable for UI review of small files. Caps at 2000 lines per side. */
export function diffLines(before: string | null, after: string | null): DiffLine[] {
  const a = (before ?? '').replace(/\r\n/g, '\n').split('\n');
  const b = (after ?? '').replace(/\r\n/g, '\n').split('\n');
  const max = 2000;
  const aTrim = a.length > max ? a.slice(0, max) : a;
  const bTrim = b.length > max ? b.slice(0, max) : b;
  const n = aTrim.length;
  const m = bTrim.length;
  const dp: Uint32Array[] = [];
  for (let i = 0; i <= n; i += 1) dp.push(new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = aTrim[i] === bTrim[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (aTrim[i] === bTrim[j]) {
      out.push({ type: 'equal', text: aTrim[i], old_line: i + 1, new_line: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'del', text: aTrim[i], old_line: i + 1 });
      i += 1;
    } else {
      out.push({ type: 'add', text: bTrim[j], new_line: j + 1 });
      j += 1;
    }
  }
  while (i < n) {
    out.push({ type: 'del', text: aTrim[i], old_line: i + 1 });
    i += 1;
  }
  while (j < m) {
    out.push({ type: 'add', text: bTrim[j], new_line: j + 1 });
    j += 1;
  }
  return out;
}

export function computeFileDiff(path: string, before: string | null, after: string | null): FileDiffHunk {
  const lines = diffLines(before, after);
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.type === 'add') added += 1;
    else if (line.type === 'del') removed += 1;
  }
  return { path, before, after, lines, added, removed };
}

export function parseNotesJsonl(text: string): { notes: NoteEntryLike[]; issues: ParseIssue[] } {
  const notes: NoteEntryLike[] = [];
  const issues: ParseIssue[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.trim() === '') continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && !Array.isArray(value)) notes.push(value as NoteEntryLike);
      else issues.push({ code: 'NOTE_INVALID', message: `notes.jsonl 第 ${i + 1} 行不是对象`, line: i + 1 });
    } catch (error: any) {
      issues.push({ code: 'NOTE_PARSE', message: `notes.jsonl 第 ${i + 1} 行 JSON 解析失败：${String(error?.message ?? error)}`, line: i + 1 });
    }
  }
  return { notes, issues };
}

type NoteEntryLike = import('./protocol').NoteEntry;

export function appendNoteJsonl(text: string, note: NoteEntryLike): string {
  const line = JSON.stringify(note);
  if (text === '') return `${line}\n`;
  const base = text.endsWith('\n') ? text : `${text}\n`;
  return `${base}${line}\n`;
}

export interface TitleParseResult {
  title: string;
  line?: number;
}

/** Find the first H1 in Markdown body. */
export function firstHeading(body: string): TitleParseResult | null {
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^#\s+(.+?)\s*#*\s*$/.exec(lines[i] ?? '');
    if (match) return { title: match[1].trim(), line: i + 1 };
  }
  return null;
}

/** Losslessly rewrite only the H1 text, or prepend one. */
export function setNodeTitle(raw: string, title: string): string {
  const fm = splitFrontMatter(raw);
  const bodyLines = fm.body.split('\n');
  for (let i = 0; i < bodyLines.length; i += 1) {
    const match = /^#\s+(.+?)\s*#*\s*$/.exec(bodyLines[i] ?? '');
    if (match) {
      bodyLines[i] = `# ${title}`;
      return replaceBody(raw, bodyLines.join('\n'));
    }
  }
  const body = fm.body.replace(/^\n+/, '');
  return replaceBody(raw, `# ${title}\n\n${body}`);
}

export function createNodeMarkdown(input: {
  id: string;
  title: string;
  status?: NodeStatus;
  summary?: string;
  blocker_reason?: string | null;
  next_action?: string | null;
  tags?: string[];
  owner_session?: string | null;
  owner_role?: string | null;
  outputs?: ArtifactInput[];
  body?: string;
}): string {
  const fm: Record<string, unknown> = {
    id: input.id,
    title: input.title,
    status: input.status ?? 'pending',
  };
  if (input.owner_session) fm.owner_session = input.owner_session;
  if (input.owner_role) fm.owner_role = input.owner_role;
  if (input.tags && input.tags.length > 0) fm.tags = input.tags;
  if (input.summary) fm.summary = input.summary;
  const blockerReason = asOptionalText(input.blocker_reason);
  if (blockerReason !== null) fm.blocker_reason = blockerReason;
  const nextAction = asOptionalText(input.next_action);
  if (nextAction !== null) fm.next_action = nextAction;
  if (input.outputs && input.outputs.length > 0) fm.outputs = input.outputs;
  const lines = ['---'];
  for (const [key, value] of Object.entries(fm)) lines.push(...renderFrontMatterEntry(key, value));
  lines.push('---', '', input.body ?? `# ${input.title}`, '');
  return lines.join('\n');
}
