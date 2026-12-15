import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Markdown } from '../../packages/web-ui/src/markdown'

function render(source: string): string {
  return renderToStaticMarkup(React.createElement(Markdown, { source }))
}

describe('Markdown renderer', () => {
  it('renders nested inline emphasis without stalling (regression: shared regex lastIndex)', () => {
    const html = render('**bold** text with *em*, `code`, ~~gone~~ and [link](https://example.com)')
    expect(html).toContain('<strong>bold</strong>')
    expect(html).toContain('<em>em</em>')
    expect(html).toContain('cc-md-inline-code')
    expect(html).toContain('<del>gone</del>')
    expect(html).toContain('href="https://example.com"')
  })

  it('renders headings, tables, lists, quotes, code fences and drops unsafe links', () => {
    const source = [
      '# Title',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | **2** |',
      '',
      '- one',
      '- two',
      '',
      '> quote **bold**',
      '',
      '```js',
      'const x = 1',
      '```',
      '',
      '[bad](javascript:alert(1))',
    ].join('\n')
    const html = render(source)
    expect(html).toContain('<h1')
    expect(html).toContain('<table')
    expect(html).toContain('<strong>2</strong>')
    expect(html).toContain('<li')
    expect(html).toContain('cc-md-quote')
    expect(html).toContain('cc-md-code')
    expect(html).toContain('bad')
    expect(html).not.toContain('javascript:alert')
  })

  it('does not loop forever on malformed fences and handles empty input', () => {
    const html = render('```js extra\nnot a closing fence\nplain paragraph')
    expect(html.length).toBeGreaterThan(0)
    expect(render('')).toContain('暂无正文')
  })
})
