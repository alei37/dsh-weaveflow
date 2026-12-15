import { describe, expect, it } from 'vitest';
import {
  appendBody,
  appendDirective,
  appendNoteJsonl,
  computeFileDiff,
  createNodeMarkdown,
  defaultGraph,
  diffLines,
  extractGraphBlock,
  firstHeading,
  formatLocalTimestamp,
  hasTrailingNewline,
  hashLines,
  joinLines,
  lineCount,
  normalizeDirectiveLine,
  normalizeEol,
  normalizeGraph,
  parseDirectives,
  parseNodeMarkdown,
  parseNotesJsonl,
  parseYamlMapping,
  patchFrontMatter,
  renderFrontMatterEntry,
  renderGraphBlock,
  renderNewBoardMd,
  replaceBody,
  replaceGraphBlock,
  replaceLines,
  selectLines,
  setNodeTitle,
  sha256Hex,
  splitFrontMatter,
  splitLines,
  yamlDump,
  yamlScalar,
} from '../../packages/core/src/md-codec';
import type { BoardGraph } from '../../packages/core/src/protocol';

describe('line helpers', () => {
  it('hashes with sha256 hex', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('splits lines without counting a trailing newline as a line', () => {
    expect(splitLines('a\nb\n')).toEqual(['a', 'b']);
    expect(splitLines('a\nb')).toEqual(['a', 'b']);
    expect(splitLines('')).toEqual([]);
    expect(splitLines('a\r\nb\r\n')).toEqual(['a', 'b']);
    expect(splitLines('\n')).toEqual(['']);
    expect(lineCount('\n')).toBe(1);
    expect(lineCount('')).toBe(0);
    expect(lineCount('a\nb\n')).toBe(2);
    expect(lineCount('a')).toBe(1);
    expect(normalizeEol('a\r\nb')).toBe('a\nb');
    expect(hasTrailingNewline('a\n')).toBe(true);
    expect(hasTrailingNewline('a')).toBe(false);
    expect(joinLines(['a', 'b'])).toBe('a\nb\n');
    expect(joinLines(['a', 'b'], false)).toBe('a\nb');
    expect(joinLines([])).toBe('');
  });

  it('selects and hashes 1-based inclusive line ranges with clamping', () => {
    const raw = 'l1\nl2\nl3\nl4\n';
    expect(selectLines(raw, 2, 3)).toBe('l2\nl3');
    expect(selectLines(raw, 4, 4)).toBe('l4');
    expect(selectLines(raw, 1, 99)).toBe('l1\nl2\nl3\nl4');
    expect(selectLines(raw, 3, 2)).toBe('l2\nl3');
    expect(selectLines(raw.replace(/\n/g, '\r\n'), 2, 3)).toBe('l2\nl3');
    expect(hashLines(raw, 2, 3)).toBe(sha256Hex('l2\nl3'));
    expect(hashLines('l1\r\nl2\r\n', 1, 1)).toBe(sha256Hex('l1'));
  });
});

describe('splitFrontMatter', () => {
  it('detects front matter and body boundaries', () => {
    const raw = '---\nid: a\ntitle: A\n---\n\n# A\nbody\n';
    const fm = splitFrontMatter(raw);
    expect(fm.hasFrontmatter).toBe(true);
    expect(fm.openLine).toBe(1);
    expect(fm.closeLine).toBe(4);
    expect(fm.yamlStartLine).toBe(2);
    expect(fm.yamlLines).toEqual(['id: a', 'title: A']);
    expect(fm.bodyStartLine).toBe(5);
    expect(fm.body).toBe('\n# A\nbody\n');
    expect(fm.eol).toBe('\n');
    expect(fm.trailingNewline).toBe(true);
  });

  it('handles documents without front matter', () => {
    const fm = splitFrontMatter('# Title\n');
    expect(fm.hasFrontmatter).toBe(false);
    expect(fm.closeLine).toBe(0);
    expect(fm.bodyStartLine).toBe(1);
    expect(fm.body).toBe('# Title\n');
  });

  it('handles unclosed front matter and CRLF', () => {
    const unclosed = splitFrontMatter('---\nid: a\nbody');
    expect(unclosed.hasFrontmatter).toBe(true);
    expect(unclosed.closeLine).toBe(0);
    expect(unclosed.bodyStartLine).toBe(4);
    const crlf = splitFrontMatter('---\r\nid: a\r\n---\r\nbody\r\n');
    expect(crlf.eol).toBe('\r\n');
    expect(crlf.bodyStartLine).toBe(4);
    expect(crlf.body).toBe('body\n');
  });
});

describe('parseYamlMapping', () => {
  it('parses valid mappings and empty documents', () => {
    const ok = parseYamlMapping('a: 1\nb:\n  - x\n  - y\n', 5);
    expect(ok.ok).toBe(true);
    expect(ok.data).toEqual({ a: 1, b: ['x', 'y'] });
    expect(ok.issues).toEqual([]);
    const empty = parseYamlMapping('', 1);
    expect(empty.ok).toBe(true);
    expect(empty.data).toEqual({});
  });

  it('reports YAML syntax errors and non-mapping documents', () => {
    const bad = parseYamlMapping('a: [1, 2\nb: 3', 10);
    expect(bad.ok).toBe(false);
    expect(bad.data).toBeNull();
    expect(bad.issues[0]!.code).toBe('YAML_PARSE');
    expect(bad.issues[0]!.line).toBeGreaterThanOrEqual(1);

    const list = parseYamlMapping('- a\n- b\n', 3);
    expect(list.ok).toBe(false);
    expect(list.issues[0]!.code).toBe('YAML_NOT_MAPPING');
    expect(list.issues[0]!.line).toBe(3);
  });

  it('serializes scalars and dumps values', () => {
    expect(yamlScalar('hello')).toBe('hello');
    expect(yamlScalar('a: b')).toContain('a: b');
    expect(yamlScalar(42)).toBe('42');
    expect(parseYamlMapping(yamlDump({ a: 'x' }, 2), 1).data).toEqual({ a: 'x' });
  });
});

describe('parseNodeMarkdown', () => {
  it('extracts front matter, body, outputs and directives', () => {
    const raw = [
      '---',
      'id: n1',
      'title: My Node',
      'status: running',
      'summary: do it',
      'owner_session: sess_1',
      'owner_role: worker',
      'tags:',
      '  - ui',
      '  - core',
      'outputs:',
      '  - path: out/a.png',
      '    caption: A',
      '    pinned: true',
      '---',
      '',
      '# Ignored H1',
      '',
      'Body text',
      '![Inline](img/b.png)',
      '',
      '<!-- canvas:directives:start -->',
      '- [2026-01-01 10:00][human] please fix',
      '- plain directive',
      '<!-- canvas:directives:end -->',
      '',
    ].join('\n');
    const parsed = parseNodeMarkdown(raw, { fileName: 'n1.md' });
    expect(parsed.degraded).toBe(false);
    expect(parsed.issues).toEqual([]);
    expect(parsed.title).toBe('My Node');
    expect(parsed.status).toBe('running');
    expect(parsed.summary).toBe('do it');
    expect(parsed.owner_session).toBe('sess_1');
    expect(parsed.owner_role).toBe('worker');
    expect(parsed.tags).toEqual(['ui', 'core']);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.bodyStartLine).toBe(16);
    expect(parsed.totalLines).toBe(25);
    expect(parsed.bodySha256).toBe(sha256Hex(parsed.body));
    expect(parsed.outputs.map((o) => [o.path, o.caption, o.pinned])).toEqual([
      ['out/a.png', 'A', true],
      ['img/b.png', 'Inline', false],
    ]);
    expect(parsed.outputs[0]!.origin).toBe('frontmatter');
    expect(parsed.outputs[1]!.origin).toBe('markdown');
    expect(parsed.directives).toHaveLength(2);
    expect(parsed.directives[0]).toMatchObject({ time: '2026-01-01 10:00', author: 'human', text: 'please fix', line: 23 });
    expect(parsed.directives[1]).toMatchObject({ text: 'plain directive', line: 24 });
  });

  it('uses the H1, then the file name, then a fallback as title', () => {
    expect(parseNodeMarkdown('# From H1\n\nbody\n').title).toBe('From H1');
    expect(parseNodeMarkdown('body only\n', { fileName: 'file-name.md' }).title).toBe('file-name');
    expect(parseNodeMarkdown('body only\n').title).toBe('未命名节点');
    expect(parseNodeMarkdown('# H1\n', {}).status).toBe('pending');
  });

  it('degrades only the node on YAML errors and keeps going', () => {
    const raw = '---\ntitle: [broken\nstatus: done\n---\n# Body\n';
    const parsed = parseNodeMarkdown(raw);
    expect(parsed.degraded).toBe(true);
    expect(parsed.frontmatter).toBeNull();
    expect(parsed.issues.some((issue) => issue.code === 'YAML_PARSE')).toBe(true);
    expect(parsed.issues[0]!.line).toBeGreaterThanOrEqual(2);
    // Body and title still parse.
    expect(parsed.title).toBe('Body');
    expect(parsed.status).toBe('pending');
    expect(parsed.body).toBe('# Body\n');
  });

  it('degrades on unclosed front matter', () => {
    const parsed = parseNodeMarkdown('---\nid: a\nbody without end');
    expect(parsed.degraded).toBe(true);
    expect(parsed.issues[0]!.code).toBe('FRONTMATTER_UNCLOSED');
  });

  it('reports invalid status but keeps a safe default', () => {
    const parsed = parseNodeMarkdown('---\nstatus: weird\n---\nbody\n');
    expect(parsed.status).toBe('pending');
    expect(parsed.issues.some((issue) => issue.code === 'STATUS_INVALID')).toBe(true);
    expect(parsed.degraded).toBe(false);
  });

  it('uses the asset resolver for outputs', () => {
    const parsed = parseNodeMarkdown('---\noutputs:\n  - out/a.png\n---\n![x](img/b.png)\n', {
      resolver: {
        resolve: (rawPath, origin) => `${origin}/${rawPath}`,
        exists: () => true,
        mtime: () => 123,
      },
    });
    expect(parsed.outputs.map((o) => o.path)).toEqual(['frontmatter/out/a.png', 'markdown/img/b.png']);
    expect(parsed.outputs.every((o) => o.exists === true && o.mtime === 123)).toBe(true);
  });

  it('flags non-array outputs and invalid output entries', () => {
    const notArray = parseNodeMarkdown('---\noutputs: nope\n---\nbody\n');
    expect(notArray.issues.some((issue) => issue.code === 'OUTPUTS_NOT_ARRAY')).toBe(true);
    const missingPath = parseNodeMarkdown('---\noutputs:\n  - caption: no path\n---\nbody\n');
    expect(missingPath.issues.some((issue) => issue.code === 'OUTPUT_PATH_INVALID')).toBe(true);
    expect(missingPath.outputs).toEqual([]);
  });
});

describe('patchFrontMatter', () => {
  it('updates existing keys, appends new keys and preserves everything else', () => {
    const raw = [
      '---',
      '# keep this comment',
      'id: a',
      'title: Old',
      'tags: [x, y]',
      'nested:',
      '  k: v',
      '---',
      '',
      '# Heading',
      'body stays bytes',
      '',
    ].join('\n');
    const patched = patchFrontMatter(raw, {
      title: 'New Title',
      status: 'done',
      tags: ['a', 'b'],
      owner_session: null,
      missing: undefined,
    });
    expect(patched).toContain('# keep this comment');
    expect(patched).toContain('id: a');
    expect(patched).toContain('title: New Title');
    expect(patched).toContain('status: done');
    expect(patched).toContain('owner_session: null');
    expect(patched).not.toContain('missing');
    expect(patched).toContain('nested:\n  k: v');
    expect(patched.endsWith('---\n\n# Heading\nbody stays bytes\n')).toBe(true);
    const reparsed = parseNodeMarkdown(patched);
    expect(reparsed.title).toBe('New Title');
    expect(reparsed.status).toBe('done');
    expect(reparsed.tags).toEqual(['a', 'b']);
    expect(reparsed.frontmatter!.owner_session).toBeNull();
    expect(reparsed.frontmatter!.nested).toEqual({ k: 'v' });
  });

  it('creates front matter when missing and there are updates', () => {
    const raw = '# Title\n\nbody\n';
    const patched = patchFrontMatter(raw, { id: 'n1', title: 'T' });
    expect(patched).toBe('---\nid: n1\ntitle: T\n---\n# Title\n\nbody\n');
    expect(patchFrontMatter(raw, { id: undefined })).toBe(raw);
    const parsed = parseNodeMarkdown(patched);
    expect(parsed.frontmatter).toMatchObject({ id: 'n1', title: 'T' });
  });

  it('replaces indented block sequences without leaving old items behind', () => {
    const raw = createNodeMarkdown({ id: 'n1', title: 'T', tags: ['a', 'b'] });
    expect(raw).toContain('  - "a"');
    const patched = patchFrontMatter(raw, { tags: ['c'] });
    const parsed = parseNodeMarkdown(patched);
    expect(parsed.tags).toEqual(['c']);
    expect(parsed.title).toBe('T');
    expect(parseNodeMarkdown(patchFrontMatter(patched, { tags: [] })).tags).toEqual([]);
    // Other keys are untouched.
    expect(patchFrontMatter(raw, { title: 'T2' })).toContain('tags:\n  - "a"\n  - "b"');
  });

  it('preserves CRLF and throws on unclosed front matter', () => {
    const crlf = '---\r\nid: a\r\ntitle: Old\r\n---\r\nbody\r\n';
    const patched = patchFrontMatter(crlf, { title: 'New' });
    expect(patched).toContain('title: New\r\n');
    expect(patched.replace(/\r\n/g, '')).not.toContain('\n');
    expect(() => patchFrontMatter('---\nid: a\nbody', { title: 'x' })).toThrow(/结束分隔行/);
  });

  it('handles multi-line values and null replacement of existing keys', () => {
    const raw = '---\noutputs:\n  - path: a.png\n  - path: b.png\n---\nbody\n';
    const patched = patchFrontMatter(raw, { outputs: [{ path: 'c.png', pinned: true }], owner_role: null });
    const parsed = parseNodeMarkdown(patched);
    expect(parsed.outputs.map((o) => o.path)).toEqual(['c.png']);
    expect(parsed.owner_role).toBeNull();
  });
});

describe('renderFrontMatterEntry', () => {
  it('renders scalars, nulls, empty and nested collections as front matter lines', () => {
    expect(renderFrontMatterEntry('title', 'Hello')).toEqual(['title: Hello']);
    expect(renderFrontMatterEntry('owner_session', null)).toEqual(['owner_session: null']);
    expect(renderFrontMatterEntry('missing', undefined)).toEqual([]);
    expect(renderFrontMatterEntry('tags', [])).toEqual(['tags: []']);
    expect(renderFrontMatterEntry('meta', {})).toEqual(['meta: {}']);
    const arrayLines = renderFrontMatterEntry('tags', ['a', 'b']);
    expect(arrayLines[0]).toBe('tags:');
    expect(arrayLines.slice(1).every((line) => line.startsWith('  - '))).toBe(true);
    const mappingLines = renderFrontMatterEntry('outputs', [{ path: 'a.png', pinned: true }]);
    expect(mappingLines[0]).toBe('outputs:');
    expect(mappingLines.slice(1).every((line) => line.startsWith('  '))).toBe(true);
    // Round-trips through parseYamlMapping as a front matter mapping.
    const parsed = parseYamlMapping([...arrayLines, ...mappingLines].join('\n'), 1);
    expect(parsed.ok).toBe(true);
    expect(parsed.data).toEqual({ tags: ['a', 'b'], outputs: [{ path: 'a.png', pinned: true }] });
  });
});

describe('body and line editing', () => {
  it('replaces and appends body while preserving front matter and EOL', () => {
    const raw = '---\nid: a\n---\n\nold body\n';
    const replaced = replaceBody(raw, 'new body');
    expect(replaced).toBe('---\nid: a\n---\nnew body\n');
    expect(replaceBody('# Only body\n', 'x\n')).toBe('x\n');
    const crlf = replaceBody('---\r\nid: a\r\n---\r\nold\r\n', 'new');
    expect(crlf).toBe('---\r\nid: a\r\n---\r\nnew\r\n');
    const appended = appendBody('---\nid: a\n---\n\nold body\n', 'more text');
    expect(appended).toBe('---\nid: a\n---\n\nold body\n\nmore text\n');
    expect(appendBody('---\nid: a\n---\n', 'first')).toContain('first\n');
    expect(() => replaceBody('---\nid: a\nbody', 'x')).toThrow(/结束分隔行/);
  });

  it('replaces 1-based inclusive line ranges', () => {
    const raw = 'l1\nl2\nl3\nl4\n';
    expect(replaceLines(raw, 2, 3, 'X\nY')).toBe('l1\nX\nY\nl4\n');
    expect(replaceLines(raw, 2, 3, 'Z')).toBe('l1\nZ\nl4\n');
    expect(replaceLines(raw, 2, 3, '')).toBe('l1\nl4\n');
    expect(replaceLines(raw, 4, 4, 'last')).toBe('l1\nl2\nl3\nlast\n');
    expect(replaceLines(raw, 1, 1, 'first\n')).toBe('first\nl2\nl3\nl4\n');
    // CRLF is preserved.
    expect(replaceLines('l1\r\nl2\r\nl3\r\n', 2, 2, 'x')).toBe('l1\r\nx\r\nl3\r\n');
    expect(() => replaceLines(raw, 0, 1, 'x')).toThrow(/行范围无效/);
    expect(() => replaceLines(raw, 3, 2, 'x')).toThrow(/行范围无效/);
    expect(() => replaceLines(raw, 1, 9, 'x')).toThrow(/行范围无效/);
    expect(() => replaceLines(raw, 1.5, 2, 'x')).toThrow(/行范围无效/);
    // Replacing the last line with empty content on a file without trailing newline.
    expect(replaceLines('a\nb', 2, 2, '')).toBe('a');
  });
});

describe('directives', () => {
  it('parses directive blocks', () => {
    const raw = [
      '# T',
      '',
      '<!-- canvas:directives:start -->',
      '- [2026-01-01 10:00][human] first',
      '- [2026-01-02 11:00][worker] second',
      '- free form',
      '',
      '<!-- canvas:directives:end -->',
      'after',
    ].join('\n');
    const directives = parseDirectives(raw);
    expect(directives).toHaveLength(3);
    expect(directives[0]).toMatchObject({ time: '2026-01-01 10:00', author: 'human', text: 'first', line: 4 });
    expect(directives[2]).toMatchObject({ text: 'free form', line: 6, author: undefined, time: undefined });
    expect(parseDirectives('no block here')).toEqual([]);
  });

  it('normalizes and appends directive lines', () => {
    expect(normalizeDirectiveLine('  hello   world ', 'worker', '2026-01-01 10:00')).toBe(
      '- [2026-01-01 10:00][worker] hello world',
    );
    const stamp = formatLocalTimestamp(new Date(2026, 0, 2, 3, 4));
    expect(stamp).toBe('2026-01-02 03:04');
    expect(normalizeDirectiveLine('x', 'human', '2026-01-01 10:00')).toContain('[human] x');

    const appended = appendDirective('# T\n\nbody\n', 'do it', 'human', '2026-01-01 10:00');
    expect(appended).toContain('<!-- canvas:directives:start -->');
    expect(appended).toContain('- [2026-01-01 10:00][human] do it');
    expect(appended).toContain('<!-- canvas:directives:end -->');
    expect(parseDirectives(appended)).toHaveLength(1);

    const second = appendDirective(appended, 'again', 'worker', '2026-01-01 11:00');
    expect(parseDirectives(second).map((d) => d.text)).toEqual(['do it', 'again']);
  });
});

describe('graph block codec', () => {
  const graph = (): BoardGraph => ({
    schema_version: 1,
    board_id: 'b1',
    paused: false,
    title: 'Demo',
    nodes: [
      { id: 'a', kind: 'step', title: 'A', source: 'nodes/a.md' },
      { id: 'b', kind: 'gate', gate_mode: 'role:qc' },
      { id: 'c', kind: 'board_link', target_board: 'b2' },
    ],
    edges: [
      { id: 'e1', from: 'a', to: 'b', label: 'next', condition: 'ok' },
      { id: 'e2', from: 'b', to: 'c', edge_type: 'loop_back' },
    ],
    automation: { auto_advance: true, rules: [{ on: "status == 'failed'", notify: ['lead'] }] },
  });

  it('renders, extracts and replaces the graph block losslessly', () => {
    const block = renderGraphBlock(graph());
    expect(block.startsWith('<!-- canvas:graph:start -->')).toBe(true);
    expect(block).toContain('```workflow-graph');
    expect(block.trimEnd().endsWith('<!-- canvas:graph:end -->')).toBe(true);

    const board = `# Board\n\nintro text\n\n${block}\n\nfooter stays\n`;
    const extracted = extractGraphBlock(board);
    expect(extracted.hasBlock).toBe(true);
    expect(extracted.issues).toEqual([]);
    expect(extracted.graph).not.toBeNull();
    expect(extracted.graph!.board_id).toBe('b1');
    expect(extracted.graph!.nodes.map((n) => n.id)).toEqual(['a', 'b', 'c']);
    expect(extracted.graph!.nodes[1]).toMatchObject({ id: 'b', kind: 'gate', gate_mode: 'role:qc' });
    expect(extracted.graph!.nodes[2]).toMatchObject({ target_board: 'b2' });
    expect(extracted.graph!.edges[0]).toMatchObject({ id: 'e1', from: 'a', to: 'b', label: 'next', condition: 'ok' });
    expect(extracted.graph!.edges[1]).toMatchObject({ edge_type: 'loop_back' });
    expect(extracted.graph!.automation?.rules?.[0]).toMatchObject({ on: "status == 'failed'", notify: ['lead'] });

    const next = graph();
    next.nodes.push({ id: 'd', kind: 'note' });
    const replaced = replaceGraphBlock(board, next);
    expect(replaced.startsWith('# Board\n\nintro text\n\n')).toBe(true);
    expect(replaced.endsWith('\n\nfooter stays\n')).toBe(true);
    const reExtracted = extractGraphBlock(replaced);
    expect(reExtracted.graph!.nodes.map((n) => n.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('appends a graph block when none exists and renders a new board', () => {
    const replaced = replaceGraphBlock('# Board\n\nbody without graph\n', graph());
    expect(replaced).toContain('<!-- canvas:graph:start -->');
    expect(replaced.startsWith('# Board\n\nbody without graph\n')).toBe(true);
    const extracted = extractGraphBlock(replaced);
    expect(extracted.graph!.nodes).toHaveLength(3);

    const fresh = renderNewBoardMd('b1', 'Title', graph(), 'Intro line');
    expect(fresh).toContain('# Title');
    expect(fresh).toContain('Intro line');
    expect(extractGraphBlock(fresh).graph!.nodes).toHaveLength(3);
  });

  it('supports a bare ```workflow-graph fence and reports parse errors', () => {
    const fenced = '# T\n\n```workflow-graph\nboard_id: b9\nnodes:\n  - id: a\n    kind: step\nedges: []\n```\n';
    const parsed = extractGraphBlock(fenced);
    expect(parsed.hasBlock).toBe(true);
    expect(parsed.graph!.board_id).toBe('b9');
    expect(parsed.graph!.nodes).toHaveLength(1);

    const broken = '# T\n\n<!-- canvas:graph:start -->\n```workflow-graph\nnodes: [oops\n```\n<!-- canvas:graph:end -->\n';
    const bad = extractGraphBlock(broken);
    expect(bad.hasBlock).toBe(true);
    expect(bad.graph).toBeNull();
    expect(bad.issues.length).toBeGreaterThan(0);
    expect(['YAML_PARSE', 'GRAPH_PARSE']).toContain(bad.issues[0]!.code);

    const none = extractGraphBlock('# T\nno graph');
    expect(none.hasBlock).toBe(false);
    expect(none.graph).toBeNull();
  });

  it('normalizes tolerant graph structures', () => {
    const normalized = normalizeGraph(
      {
        board_id: 'x',
        nodes: [
          { id: 'a', kind: 'unknown' },
          { id: 'a', kind: 'step' },
          { kind: 'step' },
          { id: 'b', kind: 'gate', gate_mode: 'human' },
        ],
        edges: [
          { id: 'e1', from: 'a', to: 'b' },
          { id: 'e1', from: 'b', to: 'a' },
          { id: 'e2', from: 'a' },
          { from: 'a', to: 'b' },
        ],
        automation: { auto_advance: 'yes', rules: [{ on: "status == 'done'", notify: 'lead' }, { on: '', notify: [] }] },
      },
      'fallback',
    );
    expect(normalized.graph.board_id).toBe('x');
    expect(normalized.graph.nodes.map((n) => [n.id, n.kind])).toEqual([
      ['a', 'step'],
      ['b', 'gate'],
    ]);
    expect(normalized.graph.edges.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(normalized.graph.edges[0]).toMatchObject({ from: 'a', to: 'b', edge_type: 'normal' });
    expect(normalized.graph.automation).toEqual({
      auto_advance: false,
      rules: [{ on: "status == 'done'", notify: ['lead'] }],
    });
    const codes = normalized.issues.map((issue) => issue.code);
    expect(codes).toContain('GRAPH_KIND_INVALID');
    expect(codes).toContain('GRAPH_NODE_ID_INVALID');
    expect(codes).toContain('GRAPH_EDGE_ID_INVALID');
    expect(codes).toContain('GRAPH_EDGE_ENDPOINT_MISSING');

    // Non-mapping input and missing fields fall back to defaults.
    const nonMapping = normalizeGraph('oops', 'fallback');
    expect(nonMapping.issues[0]!.code).toBe('GRAPH_NOT_MAPPING');
    expect(nonMapping.graph.board_id).toBe('fallback');
    const empty = normalizeGraph(null, 'b');
    expect(empty.graph).toEqual(defaultGraph('b'));
    const badArrays = normalizeGraph({ nodes: 'x', edges: {} }, 'b');
    expect(badArrays.issues.map((i) => i.code)).toEqual(['GRAPH_NODES_NOT_ARRAY', 'GRAPH_EDGES_NOT_ARRAY']);
  });
});

describe('diff, notes and title helpers', () => {
  it('computes line diffs and file diff stats', () => {
    const diff = diffLines('a\nb\nc', 'a\nB\nc\nd');
    const added = diff.filter((line) => line.type === 'add').map((line) => line.text);
    const removed = diff.filter((line) => line.type === 'del').map((line) => line.text);
    expect(added).toContain('B');
    expect(added).toContain('d');
    expect(removed).toContain('b');
    expect(diff.filter((line) => line.type === 'equal').map((line) => line.text)).toEqual(['a', 'c']);
    expect(diffLines('x', 'x')).toEqual([{ type: 'equal', text: 'x', old_line: 1, new_line: 1 }]);

    const hunk = computeFileDiff('a.md', 'a\nb\n', 'a\nc\nd\n');
    expect(hunk.path).toBe('a.md');
    expect(hunk.added).toBe(2);
    expect(hunk.removed).toBe(1);
    const created = computeFileDiff('new.md', null, 'x\ny\n');
    expect(created.removed).toBe(0);
    expect(created.added).toBeGreaterThanOrEqual(2);
    expect(created.before).toBeNull();
  });

  it('parses and appends notes jsonl tolerantly', () => {
    const note = {
      id: 'n1',
      node_id: 'a',
      ts: '2026-01-01T00:00:00.000Z',
      author: { kind: 'human' as const, name: 'me' },
      kind: 'comment' as const,
      text: 'hi',
    };
    expect(appendNoteJsonl('', note)).toBe(`${JSON.stringify(note)}\n`);
    const appended = appendNoteJsonl('{"old":1}', note);
    expect(appended.split('\n').filter(Boolean)).toHaveLength(2);
    expect(appended.endsWith('\n')).toBe(true);

    const parsed = parseNotesJsonl(`${JSON.stringify(note)}\n\nnot json\n[1,2]\n`);
    expect(parsed.notes).toHaveLength(1);
    expect(parsed.notes[0]).toEqual(note);
    expect(parsed.issues.map((issue) => issue.code)).toEqual(['NOTE_PARSE', 'NOTE_INVALID']);
    expect(parseNotesJsonl('').notes).toEqual([]);
  });

  it('finds the first heading and rewrites titles losslessly', () => {
    expect(firstHeading('\n## sub\n# Main\n')).toEqual({ title: 'Main', line: 3 });
    expect(firstHeading('no heading')).toBeNull();

    const withH1 = '---\nid: a\n---\n\n# Old\n\nbody\n';
    const updated = setNodeTitle(withH1, 'New');
    expect(updated).toBe('---\nid: a\n---\n\n# New\n\nbody\n');
    const noH1 = '---\nid: a\n---\n\nbody\n';
    expect(setNodeTitle(noH1, 'Added')).toBe('---\nid: a\n---\n# Added\n\nbody\n');
  });

  it('creates node markdown that parses back', () => {
    const raw = createNodeMarkdown({
      id: 'n1',
      title: 'Node One',
      status: 'ready',
      summary: 'sum',
      tags: ['a', 'b'],
      owner_session: 's1',
      owner_role: 'worker',
      outputs: [{ path: 'out/a.png', caption: 'A', pinned: true }],
      body: '# Node One\n\nhi',
    });
    expect(raw.startsWith('---\n')).toBe(true);
    const parsed = parseNodeMarkdown(raw);
    expect(parsed.degraded).toBe(false);
    expect(parsed.issues).toEqual([]);
    expect(parsed.title).toBe('Node One');
    expect(parsed.status).toBe('ready');
    expect(parsed.summary).toBe('sum');
    expect(parsed.tags).toEqual(['a', 'b']);
    expect(parsed.owner_session).toBe('s1');
    expect(parsed.owner_role).toBe('worker');
    expect(parsed.outputs.map((o) => o.path)).toEqual(['out/a.png']);
    expect(parsed.body).toContain('# Node One');
    expect(parsed.body).toContain('hi');
    // Minimal node defaults.
    const minimal = parseNodeMarkdown(createNodeMarkdown({ id: 'n2', title: 'Bare' }));
    expect(minimal.title).toBe('Bare');
    expect(minimal.status).toBe('pending');
    expect(minimal.tags).toEqual([]);
  });
});
