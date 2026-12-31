import Markdown from 'react-markdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkBreaks from 'remark-breaks'

export function safeWebUrl(value: string | null | undefined): string | null {
  if (!value) {
    return null
  }
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null
  } catch {
    return null
  }
}

const markdownComponents: Components = {
  a: ({ children, href, title }) => {
    const safe = safeWebUrl(href)
    if (!safe) {
      return <span title={title}>{children}</span>
    }
    return (
      <a
        href={safe}
        target="_blank"
        rel="noreferrer noopener nofollow"
        title={title}
        className="ae-report-link"
      >
        {children}
      </a>
    )
  },
  img: ({ alt }) => <span>{alt ?? ''}</span>,
  table: ({ children }) => (
    <div className="ae-report-table-wrap">
      <table className="ae-report-table tabular-nums">{children}</table>
    </div>
  )
}

/**
 * Safe Markdown renderer shared by Auto Evolve center surfaces: GFM plus an
 * optional single-newline-to-<br> mode; raw HTML is strictly skipped
 * (no rehype-raw, skipHtml=true) to prevent XSS.
 */
export function AutoEvolveMarkdown({
  markdown,
  breaks = false,
  testId = 'auto-evolve-markdown'
}: {
  markdown: string
  /** Render single newlines as <br> so plain-text bodies keep their lines. */
  breaks?: boolean
  testId?: string
}): React.JSX.Element {
  return (
    <div className="ae-report-md" data-testid={testId}>
      <Markdown
        remarkPlugins={breaks ? [remarkGfm, remarkBreaks] : [remarkGfm]}
        skipHtml
        components={markdownComponents}
      >
        {markdown}
      </Markdown>
    </div>
  )
}
