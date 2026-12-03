import React from 'react'
import Markdown from 'react-markdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import { translate } from '@/i18n/i18n'

/**
 * Board post body (D6, #141; design §3.5B "Markdown/code rendering treats post content as
 * untrusted").
 *
 * A Board post is text a *Worker* wrote, so it is rendered with the narrowest pipeline in the app:
 *
 * - raw HTML is sanitized (no `script`, no event handlers, no `style`);
 * - no remote image is ever fetched — an `img` becomes a labelled placeholder carrying only its alt
 *   text and a short origin, because a remote image is a tracking beacon aimed at whoever opens the
 *   Board;
 * - no `dangerouslySetInnerHTML`, no plugin that expands HTML into elements, no diff auto-apply and
 *   no code execution: opening a post is a read, and the design forbids anything else.
 *
 * It is deliberately not `MarkdownPreview` (the file preview): that surface carries file-link
 * routing, KaTeX, TOC and annotation affordances a post has no business invoking.
 */
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

const boardSanitizeSchema = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), 'kbd', 'sub', 'sup', 'ins', 'del'],
  attributes: {
    ...defaultSchema.attributes,
    a: [...(defaultSchema.attributes?.a ?? []), 'href', 'title'],
    code: [...(defaultSchema.attributes?.code ?? []), ['className', /^language-[\w-]+$/]],
    pre: [...(defaultSchema.attributes?.pre ?? []), ['className', /^language-[\w-]+$/]],
    // `img` keeps only what the placeholder may *label* with: the component below replaces the
    // element, so the URL is never attached to a request, and the origin is shown as text.
    img: ['src', 'alt']
  }
}

function safeHref(href: string | undefined): string | null {
  if (!href) {
    return null
  }
  try {
    const parsed = new URL(href)
    return ALLOWED_PROTOCOLS.has(parsed.protocol) ? parsed.toString() : null
  } catch {
    // A relative href has no origin to leak from; the Board has no base URL, so it is inert text.
    return null
  }
}

function BoardImage({ alt, src }: { alt?: string; src?: string }): React.JSX.Element {
  const origin = React.useMemo(() => {
    if (!src) {
      return null
    }
    try {
      return new URL(src).origin
    } catch {
      return null
    }
  }, [src])
  return (
    <span
      className="my-1 inline-flex max-w-full items-center gap-1.5 rounded border border-border/60 bg-muted/30 px-2 py-1 text-[12px] text-muted-foreground"
      data-board-remote-image="not-loaded"
    >
      <span aria-hidden="true">🖼</span>
      <span className="truncate">
        {alt?.trim() || translate('auto.components.runs.BoardPostBody.8681d21ae6', 'image')}
      </span>
      {origin ? <span className="truncate opacity-70">{origin}</span> : null}
      <span className="opacity-70">
        {translate('auto.components.runs.BoardPostBody.ec5953474b', '(not loaded)')}
      </span>
    </span>
  )
}

const boardComponents: Components = {
  a: ({ children, href, title }) => {
    const safe = safeHref(href)
    if (!safe) {
      return <span title={title}>{children}</span>
    }
    return (
      <a href={safe} target="_blank" rel="noreferrer noopener nofollow" title={title}>
        {children}
      </a>
    )
  },
  img: ({ alt, src }) => <BoardImage alt={alt} src={typeof src === 'string' ? src : undefined} />
}

export function BoardPostBody({ body }: { body: string }): React.JSX.Element {
  return (
    // Why `markdown-body`: the app already ships the markdown element styles for post-like prose
    // (the editor preview uses the same class), so a comment does not need a second typography set.
    <div className="markdown-body max-w-none break-words text-[13px] leading-relaxed">
      <Markdown
        components={boardComponents}
        remarkPlugins={[remarkGfm]}
        // Why raw first, sanitize second: sanitizing before `rehype-raw` would let the parse step
        // rebuild the tags the sanitizer just removed.
        rehypePlugins={[rehypeRaw, [rehypeSanitize, boardSanitizeSchema]]}
      >
        {body}
      </Markdown>
    </div>
  )
}
