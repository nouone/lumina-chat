/** biome-ignore-all lint/security/noDangerouslySetInnerHtml: Mermaid sanitizes the generated SVG before returning it */
import DataObjectIcon from '@mui/icons-material/DataObject'
import { ChartBarStacked } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Gallery, Item } from 'react-photoswipe-gallery'
import { trackJkAutoEvent } from '@/analytics/jk'
import { JK_EVENTS, JK_PAGE_NAMES } from '@/analytics/jk-events'
import { cn } from '@/lib/utils'
import { copyToClipboard } from '@/packages/navigator'
import * as picUtils from '@/packages/pic_utils'
import platform from '@/platform'
import { useUIStore } from '@/stores/uiStore'
import * as toastActions from '../stores/toastActions'

export function MessageMermaid(props: { source: string; theme: 'light' | 'dark'; generating?: boolean }) {
  const { source, theme, generating } = props

  const [svgId, setSvgId] = useState('')
  const [svgCode, setSvgCode] = useState('')
  const [renderError, setRenderError] = useState<string | null>(null)
  useEffect(() => {
    if (generating) {
      return
    }

    let cancelled = false
    setRenderError(null)
    setSvgCode('')
    setSvgId('')
    void (async () => {
      try {
        const { id, svg } = await mermaidCodeToSvgCode(source, theme)
        if (cancelled) {
          return
        }
        setSvgCode(svg)
        setSvgId(id)
      } catch (error) {
        if (cancelled) {
          return
        }
        const reason = getErrorReason(error)
        console.error('Failed to render Mermaid diagram:', error)
        trackJkAutoEvent(JK_EVENTS.MERMAID_RENDER_FAILED, {
          pageName: JK_PAGE_NAMES.CHAT_PAGE,
          content: source,
          contentType: 'mermaid',
          props: {
            content_add_info: {
              content: reason,
            },
          },
        })
        setRenderError(reason)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [source, theme, generating])

  if (generating) {
    // Testing showed this method has the best visual effect.
    // Deciding by whether mermaid renders normally is unreliable: broken mermaid can still render partial graphics, causing visual flicker and confusion.
    return <Loading />
  }

  if (renderError) {
    return <MermaidRenderError source={source} reason={renderError} />
  }

  return (
    // <SVGPreview xmlCode={svgCode} />
    <MermaidSVGPreviewDangerous svgId={svgId} svgCode={svgCode} mermaidCode={source} />
  )
}

function MermaidRenderError(props: { source: string; reason: string }) {
  const { source, reason } = props
  return (
    <div className="my-2 overflow-hidden rounded-lg border border-solid border-[var(--chatbox-border-error)]">
      <div className="bg-[var(--chatbox-background-error-secondary)] px-3 py-2 text-sm text-[var(--chatbox-tint-error)]">
        {reason}
      </div>
      <pre className="m-0 overflow-auto whitespace-pre p-3 text-sm">
        <code>{source}</code>
      </pre>
    </div>
  )
}

function getErrorReason(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name
  }
  return String(error)
}

export function Loading() {
  return (
    <div className="inline-flex items-center gap-2 border border-solid border-gray-500 rounded-lg p-2 my-2">
      <ChartBarStacked size={30} strokeWidth={1} />
      <span>Loading...</span>
    </div>
  )
}

/**
 * Inject the svg code directly into the page, let the browser's own repair capability fix it, then use serializeToString to get canonical svg code.
 * Various tests showed the svg code mermaid generates is sometimes non-canonical; converting straight to base64 would display incompletely.
 * The approach here is to inject the svg code directly into the page, let the browser's own repair capability fix it, then use serializeToString to get canonical svg code.
 */
export function MermaidSVGPreviewDangerous(props: {
  svgCode: string
  svgId: string
  mermaidCode: string
  className?: string
  generating?: boolean
}) {
  const { svgId, svgCode, mermaidCode, className, generating } = props
  const { t } = useTranslation()
  const setPictureShow = useUIStore((s) => s.setPictureShow)
  if (!svgCode.includes('</svg') && generating) {
    return <Loading />
  }
  return (
    <div
      className={cn('cursor-pointer my-2', className)}
      onClick={async () => {
        const svg = document.getElementById(svgId)
        if (!svg) {
          return
        }
        const serializedSvgCode = new XMLSerializer().serializeToString(svg)
        const base64 = picUtils.svgCodeToBase64(serializedSvgCode)
        const pngBase64 = await picUtils.svgToPngBase64(base64)
        setPictureShow({
          picture: {
            url: pngBase64,
          },
          extraButtons: [
            {
              onClick: () => {
                copyToClipboard(mermaidCode)
                toastActions.add(t('copied to clipboard'))
              },
              icon: <DataObjectIcon />,
            },
          ],
        })
      }}
    >
      {/* The svg code is injected directly here */}
      <div dangerouslySetInnerHTML={{ __html: svgCode }} />
    </div>
  )
}

export function SVGPreview(props: { xmlCode: string; className?: string; generating?: boolean }) {
  let { xmlCode, className, generating } = props
  const svgBase64 = useMemo(() => {
    if (!xmlCode.includes('</svg') && generating) {
      return ''
    }
    // The xmlns attribute tells the browser this XML document uses the SVG namespace; without it the browser can't render the SVG code correctly.
    if (!xmlCode.includes('xmlns="http://www.w3.org/2000/svg"')) {
      xmlCode = xmlCode.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"')
    }
    try {
      return picUtils.svgCodeToBase64(xmlCode)
    } catch (e) {
      console.error(e)
      return ''
    }
  }, [xmlCode, generating])

  const size = useMemo(() => {
    const parser = new DOMParser()
    const doc = parser.parseFromString(xmlCode, 'image/svg+xml')
    const svgEl = doc.documentElement

    let width = parseInt(svgEl.getAttribute('width') || '') || 0
    let height = parseInt(svgEl.getAttribute('height') || '') || 0
    const viewBox = svgEl.getAttribute('viewBox')
    if ((!width || !height) && viewBox) {
      const vb = viewBox.trim().split(/\s+/).map(Number)
      if (vb.length === 4 && Number.isFinite(vb[2]) && Number.isFinite(vb[3])) {
        width = width || Math.max(1, Math.round(vb[2]))
        height = height || Math.max(1, Math.round(vb[3]))
      }
    }
    return { width, height }
  }, [xmlCode])

  if (!svgBase64) {
    return <Loading />
  }

  return (
    <Gallery
      uiElements={[
        {
          name: 'custom-rotate-button',
          ariaLabel: 'Rotate',
          order: 9,
          isButton: true,
          html: {
            isCustomSVG: true,
            inner:
              '<path d="M20.5 14.3 17.1 18V10h-2.2v7.9l-3.4-3.6L10 16l6 6.1 6-6.1ZM23 23H9v2h14Z" id="pswp__icn-download"/>',
            outlineID: 'pswp__icn-download',
          },
          appendTo: 'bar',
          onClick: async () => {
            if (platform.type === 'mobile') {
              const pngBase64 = await picUtils.svgToPngBase64(svgBase64)
              platform.exporter.exportImageFile(`svg_${Math.random().toString(36).substring(7)}`, pngBase64)
            } else {
              platform.exporter.exportByUrl(`svg_${Math.random().toString(36).substring(7)}`, svgBase64)
            }
          },
        },
      ]}
    >
      <div className={cn('cursor-pointer my-2', className)}>
        <Item original={svgBase64} thumbnail={svgBase64} width={size.width} height={size.height}>
          {({ ref, open }) => (
            <img
              className="!w-auto min-w-24"
              ref={ref}
              src={svgBase64}
              alt="svg preview"
              width={size.width}
              // height={size.height}
              onClick={open}
            />
          )}
        </Item>
      </div>
    </Gallery>
  )
}

async function mermaidCodeToSvgCode(source: string, theme: 'light' | 'dark') {
  if (typeof structuredClone !== 'function') {
    await import('core-js/actual/structured-clone.js')
  }
  const { default: mermaid } = await import('mermaid')
  mermaid.initialize({ theme: theme === 'light' ? 'default' : 'dark', suppressErrorRendering: true })
  const id = `mermaidtmp${Math.random().toString(36).substring(2, 15)}`
  const result = await mermaid.render(id, source)
  // Since the mermaid tool internally already uses dompurify, its output can be assumed safe for now
  // Testing showed dompurify.sanitize sometimes leaves the final svg displayed incompletely
  // Modern browsers don't execute script tags inside svg, so no sanitize here. Reference: https://stackoverflow.com/questions/7917008/xss-when-loading-untrusted-svg-using-img-tag
  // return dompurify.sanitize(result.svg, { USE_PROFILES: { svg: true, svgFilters: true } })
  return { id, svg: result.svg }
}
