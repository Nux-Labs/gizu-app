import { useRef, useState } from 'react'
import {
  ArrowLeft,
  Check,
  Copy,
  Download,
  Grid2x2,
  Pause,
  Play,
  X,
} from 'lucide-react'
import AsciiChameleon from '../chameleon/AsciiChameleon'
import { DOCS_URL, LANDING_URL, REPOSITORY_URL, TELEGRAM_URL } from '../links'

type LogoAsset = {
  id: string
  title: string
  subtitle: string
  src: string
  filename: string
  surface: 'dark' | 'light'
  kind: 'mark' | 'wordmark'
  width: number
  height: number
}

const LOGO_ASSETS: LogoAsset[] = [
  {
    id: 'mark-light',
    title: 'Logomark (On Dark)',
    subtitle: 'Primary symbol for dark backgrounds',
    src: '/brand/gizu-mark-light.svg',
    filename: 'gizu-mark-light',
    surface: 'dark',
    kind: 'mark',
    width: 638,
    height: 866,
  },
  {
    id: 'mark-dark',
    title: 'Logomark (On Light)',
    subtitle: 'High-contrast ink symbol for light surfaces',
    src: '/brand/gizu-mark-dark.svg',
    filename: 'gizu-mark-dark',
    surface: 'light',
    kind: 'mark',
    width: 638,
    height: 866,
  },
  {
    id: 'mark-neon',
    title: 'Logomark (Neon)',
    subtitle: 'Editorial and special dark-mode highlights',
    src: '/brand/gizu-mark-neon.svg',
    filename: 'gizu-mark-neon',
    surface: 'dark',
    kind: 'mark',
    width: 638,
    height: 866,
  },
  {
    id: 'wordmark-light',
    title: 'Primary Lockup (On Dark)',
    subtitle: 'Mark paired with Gizu wordmark',
    src: '/brand/gizu-wordmark-light.svg',
    filename: 'gizu-wordmark-light',
    surface: 'dark',
    kind: 'wordmark',
    width: 1120,
    height: 520,
  },
  {
    id: 'wordmark-dark',
    title: 'Primary Lockup (On Light)',
    subtitle: 'Mark paired with Gizu wordmark on light',
    src: '/brand/gizu-wordmark-dark.svg',
    filename: 'gizu-wordmark-dark',
    surface: 'light',
    kind: 'wordmark',
    width: 1120,
    height: 520,
  },
]

const COLORS = [
  {
    name: 'Ink',
    role: 'Primary canvas background',
    hex: '#04060A',
    rgb: '4, 6, 10',
    lightText: true,
    border: true,
  },
  {
    name: 'Ink Surface',
    role: 'Cards, panels and elevated containers',
    hex: '#0B1018',
    rgb: '11, 16, 24',
    lightText: true,
    border: true,
  },
  {
    name: 'Neon Cyan',
    role: 'Primary brand accent and focus state',
    hex: '#7CE8F2',
    rgb: '124, 232, 242',
    lightText: false,
    border: false,
  },
  {
    name: 'Violet',
    role: 'Secondary accent and gradient companion',
    hex: '#B9A6FF',
    rgb: '185, 166, 255',
    lightText: false,
    border: false,
  },
  {
    name: 'Off-White',
    role: 'Primary typography and dark-mode mark',
    hex: '#F1F4F8',
    rgb: '241, 244, 248',
    lightText: false,
    border: false,
  },
  {
    name: 'Muted Slate',
    role: 'Secondary copy, dividers and grid lines',
    hex: '#475668',
    rgb: '71, 86, 104',
    lightText: true,
    border: false,
  },
]

const TYPE_WEIGHTS = [
  { label: 'Regular', weight: 400 },
  { label: 'Medium', weight: 500 },
  { label: 'Bold', weight: 700 },
  { label: 'Heavy', weight: 800 },
] as const

const TYPE_SCALE = [
  {
    role: 'Display',
    spec: '72px / 0.98 / -0.03em',
    sample: 'Onchain Investing',
    className: 'text-[30px] font-semibold leading-[1.02] tracking-[-0.03em] sm:text-[42px]',
  },
  {
    role: 'Section Heading',
    spec: '48px / 1.08 / -0.035em',
    sample: 'Connected across chains.',
    className: 'text-[24px] font-semibold leading-[1.08] tracking-[-0.035em] sm:text-[32px]',
  },
  {
    role: 'Card Title',
    spec: '22px / 1.2 / -0.025em',
    sample: 'A passkey wallet. No seed phrase.',
    className: 'text-[18px] font-medium leading-snug tracking-[-0.025em] sm:text-[22px]',
  },
  {
    role: 'Body Copy',
    spec: '15px / 1.7 / 0em',
    sample: 'Your keys stay on your device, and nothing moves without your approval.',
    className: 'text-[14.5px] font-normal leading-[1.7] text-white/70 sm:text-[15px]',
  },
]

const GRADIENT_CSS = 'linear-gradient(90deg, #7CE8F2 0%, #B9A6FF 100%)'

const BOILERPLATE =
  'Gizu is a confidential onchain investment app. Powered by passkey wallets, shielded balances, and fresh investment addresses, Gizu lets you invest across chains while keeping your portfolio off the public record.'

const SECTIONS = [
  { id: 'logo', label: 'Logo' },
  { id: 'usage', label: 'Usage' },
  { id: 'mascot', label: 'Mascot' },
  { id: 'colors', label: 'Colors' },
  { id: 'typography', label: 'Typography' },
  { id: 'social', label: 'Social Kit' },
]

async function downloadSvgAsPng(asset: LogoAsset) {
  const response = await fetch(asset.src)
  const svgText = await response.text()
  const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image()
      image.onload = () => resolve(image)
      image.onerror = reject
      image.src = url
    })
    const targetWidth = asset.kind === 'wordmark' ? 1600 : 1024
    const targetHeight = Math.round((targetWidth * asset.height) / asset.width)
    const canvas = document.createElement('canvas')
    canvas.width = targetWidth
    canvas.height = targetHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.drawImage(img, 0, 0, targetWidth, targetHeight)
    const link = document.createElement('a')
    link.download = `${asset.filename}.png`
    link.href = canvas.toDataURL('image/png')
    link.click()
  } finally {
    URL.revokeObjectURL(url)
  }
}

export default function BrandPage() {
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [mascotPaused, setMascotPaused] = useState(false)
  const [mascotGrid, setMascotGrid] = useState(true)
  const [activeWeight, setActiveWeight] = useState<number>(500)
  const mascotWrapRef = useRef<HTMLDivElement>(null)

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current))
      }, 1800)
    } catch {
      /* Clipboard unavailable in restricted contexts. */
    }
  }

  const downloadMascotPng = () => {
    const source = mascotWrapRef.current?.querySelector('canvas')
    if (!source) return
    const out = document.createElement('canvas')
    out.width = source.width
    out.height = source.height
    const ctx = out.getContext('2d')
    if (!ctx) return
    ctx.fillStyle = '#04060a'
    ctx.fillRect(0, 0, out.width, out.height)
    ctx.drawImage(source, 0, 0)
    const link = document.createElement('a')
    link.download = 'gizu-ascii-chameleon.png'
    link.href = out.toDataURL('image/png')
    link.click()
  }

  return (
    <div className="min-h-screen bg-ink text-[#f1f4f8]">
      {/* Top bar */}
      <header className="sticky top-0 z-50 border-b border-white/[0.07] bg-ink/85 backdrop-blur-md">
        <div className="shell flex h-14 items-center justify-between gap-4 sm:h-16">
          <a
            href={LANDING_URL}
            aria-label="Gizu home"
            className="inline-flex items-center gap-2 text-[17px] font-medium tracking-[-0.03em] text-white sm:gap-2.5 sm:text-[19px]"
          >
            <img src="/gizulogo.svg" alt="" className="h-5 w-auto sm:h-6" />
            <span>Gizu</span>
          </a>

          <nav aria-label="Brand navigation" className="flex items-center">
            <a
              href={LANDING_URL}
              className="inline-flex min-h-10 items-center gap-1.5 text-[13px] font-medium text-white/65 transition-colors hover:text-white sm:text-[14px]"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Home</span>
            </a>
          </nav>
        </div>
      </header>

      <main>
        {/* Hero */}
        <section className="relative overflow-hidden border-b border-white/[0.07]">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 [mask-image:linear-gradient(to_bottom,transparent,#000_18%,#000_82%,transparent)]"
          >
            <AsciiChameleon anchorX={0.74} anchorY={0.54} size={0.22} />
            <div className="absolute inset-0 bg-gradient-to-r from-ink via-ink/80 to-ink/15 lg:via-ink/55 lg:to-transparent" />
          </div>
          <div className="shell relative py-14 sm:py-24 md:py-28">
            <div className="max-w-[620px]">
              <h1 className="text-[clamp(34px,6vw,74px)] font-semibold leading-[0.98] tracking-[-0.035em]">
                Gizu <span className="text-gradient">Brand Kit</span>
              </h1>
              <p className="mt-3.5 max-w-[50ch] text-[14.5px] leading-relaxed text-white/65 sm:mt-6 sm:text-[17px]">
                Official logos, usage rules, color tokens, typography, and our live ASCII chameleon mascot.
              </p>

              <nav
                aria-label="Brand sections"
                className="no-scrollbar -mx-4 mt-6 flex items-center gap-5 overflow-x-auto border-t border-white/[0.08] px-4 pt-4 sm:mx-0 sm:mt-8 sm:flex-wrap sm:gap-7 sm:overflow-visible sm:px-0 sm:pt-5"
              >
                {SECTIONS.map((sec) => (
                  <a
                    key={sec.id}
                    href={`#${sec.id}`}
                    className="shrink-0 whitespace-nowrap text-[13.5px] font-medium text-white/60 transition-colors hover:text-neon sm:text-[14px]"
                  >
                    {sec.label}
                  </a>
                ))}
              </nav>
            </div>
          </div>
        </section>

        {/* Logo & Wordmark */}
        <section id="logo" className="shell scroll-mt-16 py-11 sm:scroll-mt-20 sm:py-20">
          <div className="mb-6 sm:mb-12">
            <h2 className="text-[clamp(26px,4.2vw,52px)] font-semibold leading-[1.06] tracking-[-0.035em]">
              Logo &amp; Wordmark
            </h2>
            <p className="mt-2 max-w-[60ch] text-[14px] leading-relaxed text-white/55 sm:mt-3 sm:text-[16px]">
              Use the white mark on dark surfaces and the ink mark on light surfaces. Download vector SVGs for print and interfaces, or high-resolution PNGs for decks and social.
            </p>
          </div>

          <div className="grid gap-3.5 sm:grid-cols-3 sm:gap-4">
            {LOGO_ASSETS.filter((a) => a.kind === 'mark').map((asset) => {
              const isLight = asset.surface === 'light'
              return (
                <article
                  key={asset.id}
                  className="flex flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0b1018]"
                >
                  <div
                    className={`relative flex h-36 items-center justify-center p-6 sm:h-52 sm:p-8 ${
                      isLight
                        ? 'bg-[#f1f4f8]'
                        : 'bg-[#04060a] bg-[radial-gradient(rgba(255,255,255,0.06)_1px,transparent_1px)] [background-size:18px_18px]'
                    }`}
                  >
                    <img
                      src={asset.src}
                      alt={asset.title}
                      className="h-16 w-auto sm:h-24"
                    />
                  </div>
                  <div className="flex flex-1 flex-col justify-between gap-3.5 p-3.5 sm:gap-4 sm:p-5">
                    <div>
                      <h3 className="text-[15.5px] font-medium text-white sm:text-[16px]">
                        {asset.title}
                      </h3>
                      <p className="mt-1 text-[13px] text-white/50">{asset.subtitle}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <a
                        href={asset.src}
                        download={`${asset.filename}.svg`}
                        className="inline-flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.04] px-3 py-1.5 text-[12.5px] font-medium text-white/85 transition-colors hover:border-neon/45 hover:bg-neon/10 hover:text-neon"
                      >
                        <Download className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>SVG</span>
                      </a>
                      <button
                        type="button"
                        onClick={() => downloadSvgAsPng(asset)}
                        className="inline-flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.04] px-3 py-1.5 text-[12.5px] font-medium text-white/85 transition-colors hover:border-neon/45 hover:bg-neon/10 hover:text-neon"
                      >
                        <Download className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>PNG</span>
                      </button>
                    </div>
                  </div>
                </article>
              )
            })}
          </div>

          <div className="mt-3.5 grid gap-3.5 sm:mt-4 sm:grid-cols-2 sm:gap-4">
            {LOGO_ASSETS.filter((a) => a.kind === 'wordmark').map((asset) => {
              const isLight = asset.surface === 'light'
              return (
                <article
                  key={asset.id}
                  className="flex flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0b1018]"
                >
                  <div
                    className={`relative flex h-36 items-center justify-center p-6 sm:h-48 sm:p-8 ${
                      isLight
                        ? 'bg-[#f1f4f8]'
                        : 'bg-[#04060a] bg-[radial-gradient(rgba(255,255,255,0.06)_1px,transparent_1px)] [background-size:18px_18px]'
                    }`}
                  >
                    <img
                      src={asset.src}
                      alt={asset.title}
                      className="h-12 w-auto sm:h-16"
                    />
                  </div>
                  <div className="flex flex-1 flex-col justify-between gap-3.5 p-3.5 sm:gap-4 sm:p-5">
                    <div>
                      <h3 className="text-[15.5px] font-medium text-white sm:text-[16px]">
                        {asset.title}
                      </h3>
                      <p className="mt-1 text-[13px] text-white/50">{asset.subtitle}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <a
                        href={asset.src}
                        download={`${asset.filename}.svg`}
                        className="inline-flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.04] px-3 py-1.5 text-[12.5px] font-medium text-white/85 transition-colors hover:border-neon/45 hover:bg-neon/10 hover:text-neon"
                      >
                        <Download className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>SVG</span>
                      </a>
                      <button
                        type="button"
                        onClick={() => downloadSvgAsPng(asset)}
                        className="inline-flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.04] px-3 py-1.5 text-[12.5px] font-medium text-white/85 transition-colors hover:border-neon/45 hover:bg-neon/10 hover:text-neon"
                      >
                        <Download className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>PNG</span>
                      </button>
                    </div>
                  </div>
                </article>
              )
            })}
          </div>
        </section>

        {/* Clearspace & Logo Usage */}
        <section id="usage" className="scroll-mt-16 border-y border-white/[0.07] bg-[#070a0f] sm:scroll-mt-20">
          <div className="shell py-11 sm:py-20">
            <div className="mb-6 sm:mb-12">
              <h2 className="text-[clamp(26px,4.2vw,52px)] font-semibold leading-[1.06] tracking-[-0.035em]">
                Logo Usage
              </h2>
              <p className="mt-2 max-w-[60ch] text-[14px] leading-relaxed text-white/55 sm:mt-3 sm:text-[16px]">
                Keep the mark legible, balanced, and unobstructed across every medium.
              </p>
            </div>

            {/* Clearspace & Minimum Size */}
            <div className="mb-5 grid gap-3.5 sm:mb-6 sm:gap-4 md:grid-cols-[1.2fr_0.8fr]">
              <div className="flex flex-col justify-between rounded-2xl border border-white/[0.08] bg-[#0b1018] p-4 sm:p-7">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[15.5px] font-medium text-white sm:text-[16px]">Clearspace</h3>
                  <span className="text-[12px] font-medium text-neon/80 sm:text-[12.5px]">0.5x min padding</span>
                </div>
                <div className="my-5 flex items-center justify-center py-2 sm:my-6 sm:py-4">
                  <div className="relative inline-flex items-center justify-center border border-dashed border-neon/45 bg-neon/[0.03] px-8 py-6 sm:px-14 sm:py-10">
                    <span className="pointer-events-none absolute left-2 top-1 text-[10.5px] font-medium text-neon/75 sm:left-2.5 sm:top-1.5 sm:text-[11px]">
                      0.5x
                    </span>
                    <span className="pointer-events-none absolute bottom-1 right-2 text-[10.5px] font-medium text-neon/75 sm:bottom-1.5 sm:right-2.5 sm:text-[11px]">
                      0.5x
                    </span>
                    <div className="border border-white/15 bg-[#04060a] px-3.5 py-2.5 sm:px-4 sm:py-3">
                      <img src="/brand/gizu-mark-light.svg" alt="Gizu clearspace diagram" className="h-12 w-auto sm:h-20" />
                    </div>
                  </div>
                </div>
                <p className="text-[13px] leading-relaxed text-white/55 sm:text-[13.5px]">
                  Leave at least half the mark&apos;s width clear on all four sides. No text, borders, or other icons should enter this safe zone.
                </p>
              </div>

              <div className="flex flex-col justify-between rounded-2xl border border-white/[0.08] bg-[#0b1018] p-4 sm:p-7">
                <h3 className="text-[15.5px] font-medium text-white sm:text-[16px]">Minimum Sizes</h3>
                <div className="my-5 space-y-3 sm:my-6 sm:space-y-4">
                  <div className="flex items-center justify-between rounded-xl border border-white/[0.07] bg-[#04060a] px-3.5 py-3 sm:px-4 sm:py-3.5">
                    <div className="flex items-center gap-3">
                      <img src="/brand/gizu-mark-light.svg" alt="" className="h-5 w-auto sm:h-6" />
                      <span className="text-[13.5px] font-medium sm:text-[14px]">Logomark</span>
                    </div>
                    <span className="text-[12.5px] font-medium text-neon sm:text-[13px]">24px / 8mm</span>
                  </div>
                  <div className="flex items-center justify-between rounded-xl border border-white/[0.07] bg-[#04060a] px-3.5 py-3 sm:px-4 sm:py-3.5">
                    <div className="flex items-center gap-2.5">
                      <img src="/brand/gizu-mark-light.svg" alt="" className="h-[18px] w-auto sm:h-5" />
                      <span className="text-[14px] font-medium tracking-tight sm:text-[15px]">Gizu</span>
                    </div>
                    <span className="text-[12.5px] font-medium text-neon sm:text-[13px]">88px / 24mm</span>
                  </div>
                </div>
                <p className="text-[13px] leading-relaxed text-white/55 sm:text-[13.5px]">
                  Below 24px height, use the standalone mark without the wordmark so the silhouette stays sharp.
                </p>
              </div>
            </div>

            {/* Do & Don't Grid */}
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {/* Do 1 */}
              <div className="rounded-2xl border border-neon/20 bg-[#0b1018] p-4 sm:p-5">
                <div className="flex h-28 items-center justify-center rounded-xl bg-[#04060a]">
                  <img src="/brand/gizu-mark-light.svg" alt="" className="h-14 w-auto" />
                </div>
                <div className="mt-3.5 flex items-start gap-2.5">
                  <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-neon/15 text-neon">
                    <Check className="h-3 w-3" />
                  </span>
                  <p className="text-[13.5px] leading-snug text-white/75">
                    <strong className="font-medium text-white">Do</strong> place the white mark on deep ink or high-contrast dark surfaces.
                  </p>
                </div>
              </div>

              {/* Do 2 */}
              <div className="rounded-2xl border border-neon/20 bg-[#0b1018] p-4 sm:p-5">
                <div className="flex h-28 items-center justify-center rounded-xl bg-[#f1f4f8]">
                  <img src="/brand/gizu-mark-dark.svg" alt="" className="h-14 w-auto" />
                </div>
                <div className="mt-3.5 flex items-start gap-2.5">
                  <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-neon/15 text-neon">
                    <Check className="h-3 w-3" />
                  </span>
                  <p className="text-[13.5px] leading-snug text-white/75">
                    <strong className="font-medium text-white">Do</strong> switch to the ink mark when placing Gizu on light backgrounds.
                  </p>
                </div>
              </div>

              {/* Don't 1: Stretch */}
              <div className="rounded-2xl border border-rose-400/20 bg-[#0b1018] p-4 sm:p-5">
                <div className="flex h-28 items-center justify-center rounded-xl bg-[#04060a]">
                  <img
                    src="/brand/gizu-mark-light.svg"
                    alt=""
                    className="h-14 w-auto scale-x-150 opacity-75"
                  />
                </div>
                <div className="mt-3.5 flex items-start gap-2.5">
                  <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-rose-400/15 text-rose-300">
                    <X className="h-3 w-3" />
                  </span>
                  <p className="text-[13.5px] leading-snug text-white/75">
                    <strong className="font-medium text-white">Don&apos;t</strong> stretch, squash, or distort the mark&apos;s proportions.
                  </p>
                </div>
              </div>

              {/* Don't 2: Rotate */}
              <div className="rounded-2xl border border-rose-400/20 bg-[#0b1018] p-4 sm:p-5">
                <div className="flex h-28 items-center justify-center rounded-xl bg-[#04060a]">
                  <img
                    src="/brand/gizu-mark-light.svg"
                    alt=""
                    className="h-14 w-auto rotate-[28deg] opacity-75"
                  />
                </div>
                <div className="mt-3.5 flex items-start gap-2.5">
                  <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-rose-400/15 text-rose-300">
                    <X className="h-3 w-3" />
                  </span>
                  <p className="text-[13.5px] leading-snug text-white/75">
                    <strong className="font-medium text-white">Don&apos;t</strong> rotate or tilt the mark in static placements.
                  </p>
                </div>
              </div>

              {/* Don't 3: Off-palette / effects */}
              <div className="rounded-2xl border border-rose-400/20 bg-[#0b1018] p-4 sm:p-5">
                <div className="flex h-28 items-center justify-center rounded-xl bg-[#04060a]">
                  <img
                    src="/brand/gizu-mark-light.svg"
                    alt=""
                    className="h-14 w-auto opacity-85 [filter:hue-rotate(190deg)_saturate(4)_drop-shadow(0_0_12px_#ff3d7f)]"
                  />
                </div>
                <div className="mt-3.5 flex items-start gap-2.5">
                  <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-rose-400/15 text-rose-300">
                    <X className="h-3 w-3" />
                  </span>
                  <p className="text-[13.5px] leading-snug text-white/75">
                    <strong className="font-medium text-white">Don&apos;t</strong> apply off-palette colors, heavy glows, or outlines.
                  </p>
                </div>
              </div>

              {/* Don't 4: Low contrast */}
              <div className="rounded-2xl border border-rose-400/20 bg-[#0b1018] p-4 sm:p-5">
                <div className="flex h-28 items-center justify-center rounded-xl bg-gradient-to-br from-[#9eeaf2] to-[#d2c7ff]">
                  <img src="/brand/gizu-mark-light.svg" alt="" className="h-14 w-auto opacity-75" />
                </div>
                <div className="mt-3.5 flex items-start gap-2.5">
                  <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-rose-400/15 text-rose-300">
                    <X className="h-3 w-3" />
                  </span>
                  <p className="text-[13.5px] leading-snug text-white/75">
                    <strong className="font-medium text-white">Don&apos;t</strong> place the white mark over bright or low-contrast gradients.
                  </p>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Mascot */}
        <section id="mascot" className="shell scroll-mt-16 py-11 sm:scroll-mt-20 sm:py-20">
          <div className="mb-6 sm:mb-12">
            <h2 className="text-[clamp(26px,4.2vw,52px)] font-semibold leading-[1.06] tracking-[-0.035em]">
              Mascot
            </h2>
            <p className="mt-2 max-w-[62ch] text-[14px] leading-relaxed text-white/55 sm:mt-3 sm:text-[16px]">
              Gizu&apos;s mascot is an ASCII chameleon rendered on a live character field. Adaptive, quiet, and hard to trace, it blends into the chain without leaving a public trail.
            </p>
          </div>

          <div className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0b1018]">
            <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-white/[0.07] px-3.5 py-3 sm:gap-3 sm:px-6">
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-neon" />
                <span className="text-[13.5px] font-medium text-white/80 sm:text-[14px]">
                  ASCII Chameleon
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                <button
                  type="button"
                  onClick={() => setMascotPaused((v) => !v)}
                  className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.03] px-2.5 py-1 text-[12px] font-medium text-white/80 transition-colors hover:border-white/30 hover:text-white sm:min-h-9 sm:px-3 sm:py-1.5 sm:text-[12.5px]"
                >
                  {mascotPaused ? (
                    <>
                      <Play className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Play</span>
                    </>
                  ) : (
                    <>
                      <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Pause</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setMascotGrid((v) => !v)}
                  className={`inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] font-medium transition-colors sm:min-h-9 sm:px-3 sm:py-1.5 sm:text-[12.5px] ${
                    mascotGrid
                      ? 'border-neon/40 bg-neon/10 text-neon'
                      : 'border-white/12 bg-white/[0.03] text-white/75 hover:border-white/30 hover:text-white'
                  }`}
                >
                  <Grid2x2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Grid</span>
                </button>
                <button
                  type="button"
                  onClick={downloadMascotPng}
                  className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-neon/35 bg-neon/15 px-2.5 py-1 text-[12px] font-medium text-neon transition-colors hover:bg-neon/25 sm:min-h-9 sm:px-3 sm:py-1.5 sm:text-[12.5px]"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>PNG</span>
                </button>
              </div>
            </div>

            <div
              ref={mascotWrapRef}
              className="relative h-[220px] w-full bg-[#04060a] sm:h-[360px]"
            >
              <AsciiChameleon
                anchorX={0.5}
                anchorY={0.52}
                size={0.26}
                grid={mascotGrid}
                paused={mascotPaused}
              />
            </div>

            <div className="grid gap-4 border-t border-white/[0.07] p-4 sm:grid-cols-3 sm:p-6">
              <div>
                <h3 className="text-[14.5px] font-medium text-white">Character Grid</h3>
                <p className="mt-1.5 text-[13.5px] leading-relaxed text-white/55">
                  Rendered on tinted character tiles with cyan-to-violet luminance ramps and subtle drifting ambient dust.
                </p>
              </div>
              <div>
                <h3 className="text-[14.5px] font-medium text-white">Surface Rule</h3>
                <p className="mt-1.5 text-[13.5px] leading-relaxed text-white/55">
                  Always render the chameleon on deep ink (#04060A) so the tinted ASCII cells hold their contrast.
                </p>
              </div>
              <div>
                <h3 className="text-[14.5px] font-medium text-white">Editorial Use</h3>
                <p className="mt-1.5 text-[13.5px] leading-relaxed text-white/55">
                  Ideal for section dividers, X headers, launch visuals, and splash screens. Never replace the primary logomark with the mascot.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Color Palette */}
        <section id="colors" className="scroll-mt-16 border-y border-white/[0.07] bg-[#070a0f] sm:scroll-mt-20">
          <div className="shell py-11 sm:py-20">
            <div className="mb-6 sm:mb-12">
              <h2 className="text-[clamp(26px,4.2vw,52px)] font-semibold leading-[1.06] tracking-[-0.035em]">
                Color Palette
              </h2>
              <p className="mt-2 max-w-[60ch] text-[14px] leading-relaxed text-white/55 sm:mt-3 sm:text-[16px]">
                Click any swatch to copy its HEX code. Gizu pairs obsidian ink surfaces with restrained neon cyan and violet accents.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-2.5 sm:gap-3.5 lg:grid-cols-3">
              {COLORS.map((color) => {
                const isCopied = copiedKey === color.hex
                return (
                  <button
                    key={color.hex}
                    type="button"
                    onClick={() => copyText(color.hex, color.hex)}
                    className="group flex flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-[#0b1018] text-left transition-colors hover:border-neon/40 sm:rounded-2xl"
                  >
                    <div
                      className={`relative flex h-20 w-full items-end justify-between p-2.5 sm:h-28 sm:p-4 ${
                        color.border ? 'border-b border-white/[0.07]' : ''
                      }`}
                      style={{ backgroundColor: color.hex }}
                    >
                      <span
                        className={`text-[12px] font-semibold tracking-tight sm:text-[13px] ${
                          color.lightText ? 'text-white/90' : 'text-[#04060a]'
                        }`}
                      >
                        {color.hex}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium sm:px-2 sm:py-1 sm:text-[11.5px] ${
                          color.lightText
                            ? 'bg-white/10 text-white'
                            : 'bg-black/10 text-[#04060a]'
                        }`}
                      >
                        {isCopied ? (
                          <>
                            <Check className="h-3 w-3" />
                            <span className="hidden sm:inline">Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" />
                            <span className="hidden sm:inline">Copy</span>
                          </>
                        )}
                      </span>
                    </div>
                    <div className="p-3 sm:p-4">
                      <div className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-2">
                        <h3 className="text-[14px] font-medium text-white sm:text-[15.5px]">{color.name}</h3>
                        <span className="text-[11px] text-white/40 sm:text-[12px]">RGB {color.rgb}</span>
                      </div>
                      <p className="mt-1 hidden text-[13px] text-white/50 sm:block">{color.role}</p>
                    </div>
                  </button>
                )
              })}
            </div>

            {/* Signature gradient */}
            <button
              type="button"
              onClick={() => copyText('gradient', GRADIENT_CSS)}
              className="mt-4 flex w-full flex-col justify-between gap-3 overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0b1018] p-4 text-left transition-colors hover:border-neon/40 sm:flex-row sm:items-center sm:p-5"
            >
              <div className="flex items-center gap-4">
                <div
                  className="h-11 w-20 shrink-0 rounded-lg sm:w-28"
                  style={{ background: GRADIENT_CSS }}
                />
                <div>
                  <div className="text-[15.5px] font-medium text-white">Signature Gradient</div>
                  <div className="mt-0.5 text-[13px] text-white/50">
                    #7CE8F2 to #B9A6FF for headline accents and highlights
                  </div>
                </div>
              </div>
              <span className="inline-flex items-center gap-1.5 self-start rounded-lg border border-white/10 bg-white/[0.03] px-3 py-1.5 text-[12.5px] font-medium text-white/75 sm:self-center">
                {copiedKey === 'gradient' ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-neon" />
                    <span className="text-neon">Copied CSS</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>Copy CSS</span>
                  </>
                )}
              </span>
            </button>
          </div>
        </section>

        {/* Typography */}
        <section id="typography" className="shell scroll-mt-16 py-11 sm:scroll-mt-20 sm:py-20">
          <div className="mb-6 sm:mb-12">
            <h2 className="text-[clamp(26px,4.2vw,52px)] font-semibold leading-[1.06] tracking-[-0.035em]">
              Typography
            </h2>
            <p className="mt-2 max-w-[60ch] text-[14px] leading-relaxed text-white/55 sm:mt-3 sm:text-[16px]">
              Gizu uses Helvetica Neue LT across headlines, interfaces, and editorial copy. Tight display tracking keeps headlines crisp and authoritative.
            </p>
          </div>

          <div className="grid gap-4 sm:gap-5 lg:grid-cols-[0.95fr_1.05fr]">
            {/* Interactive Specimen Card */}
            <div className="flex flex-col justify-between overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0b1018] p-5 sm:p-8">
              <div>
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <h3 className="text-[20px] font-semibold tracking-[-0.025em] text-white sm:text-[22px]">
                      Helvetica Neue LT
                    </h3>
                    <p className="mt-0.5 text-[13px] text-white/50 sm:text-[13.5px]">Primary Typeface</p>
                  </div>
                  <div className="flex flex-wrap gap-3 sm:gap-4">
                    {TYPE_WEIGHTS.map((item) => (
                      <button
                        key={item.weight}
                        type="button"
                        onClick={() => setActiveWeight(item.weight)}
                        className={`border-b pb-1 text-[12.5px] font-medium transition-colors ${
                          activeWeight === item.weight
                            ? 'border-neon text-neon'
                            : 'border-transparent text-white/50 hover:text-white'
                        }`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div
                  className="mt-6 text-[84px] leading-[0.92] tracking-[-0.05em] text-white transition-all sm:mt-8 sm:text-[136px]"
                  style={{ fontWeight: activeWeight }}
                >
                  Aa
                </div>
              </div>

              <div className="mt-6 space-y-1.5 border-t border-white/[0.07] pt-4 sm:mt-8 sm:space-y-2 sm:pt-5" style={{ fontWeight: activeWeight }}>
                <p className="break-all text-[14px] tracking-[-0.015em] text-white/80 sm:break-normal sm:text-[18px]">
                  ABCDEFGHIJKLMNOPQRSTUVWXYZ
                </p>
                <p className="break-all text-[14px] tracking-[-0.015em] text-white/65 sm:break-normal sm:text-[18px]">
                  abcdefghijklmnopqrstuvwxyz
                </p>
                <p className="text-[14px] tracking-[-0.01em] text-white/45 sm:text-[18px]">
                  0123456789 $ % &amp; @ #
                </p>
              </div>
            </div>

            {/* Hierarchy & Scale */}
            <div className="flex flex-col justify-between rounded-2xl border border-white/[0.08] bg-[#0b1018] p-5 sm:p-8">
              <div className="divide-y divide-white/[0.07]">
                {TYPE_SCALE.map((row) => (
                  <div key={row.role} className="py-4 first:pt-0 last:pb-0 sm:py-5">
                    <div className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
                      <span className="text-[12.5px] font-medium text-neon/80 sm:text-[13px]">{row.role}</span>
                      <span className="text-[11.5px] text-white/40 sm:text-[12px]">{row.spec}</span>
                    </div>
                    <p className={`mt-1.5 text-white sm:mt-2 ${row.className}`}>{row.sample}</p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Social & Press Kit */}
        <section id="social" className="scroll-mt-16 border-t border-white/[0.07] bg-[#070a0f] sm:scroll-mt-20">
          <div className="shell py-11 sm:py-20">
            <div className="mb-6 sm:mb-12">
              <h2 className="text-[clamp(26px,4.2vw,52px)] font-semibold leading-[1.06] tracking-[-0.035em]">
                Social &amp; Press Kit
              </h2>
              <p className="mt-2 max-w-[60ch] text-[14px] leading-relaxed text-white/55 sm:mt-3 sm:text-[16px]">
                Official social profile assets rendered directly from the Gizu ASCII chameleon field, plus a short description for press and listings.
              </p>
            </div>

            <div className="grid gap-3.5 sm:gap-4 lg:grid-cols-[0.7fr_1.3fr]">
              {/* Avatar */}
              <div className="flex flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0b1018]">
                <div className="flex flex-1 items-center justify-center bg-[#04060a] p-5 sm:p-6">
                  <img
                    src="/brand/gizu-x-avatar.png"
                    alt="Gizu social avatar"
                    className="h-28 w-28 rounded-2xl border border-white/10 object-cover sm:h-40 sm:w-40"
                    loading="lazy"
                  />
                </div>
                <div className="flex items-center justify-between gap-3 border-t border-white/[0.07] p-4 sm:p-5">
                  <div>
                    <div className="text-[15px] font-medium text-white">Social Avatar</div>
                    <div className="text-[12.5px] text-white/45">400 × 400 PNG</div>
                  </div>
                  <a
                    href="/brand/gizu-x-avatar.png"
                    download="gizu-x-avatar.png"
                    className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.04] px-3 py-1.5 text-[12.5px] font-medium text-white/85 transition-colors hover:border-neon/45 hover:bg-neon/10 hover:text-neon"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>PNG</span>
                  </a>
                </div>
              </div>

              {/* Cover */}
              <div className="flex flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0b1018]">
                <div className="flex flex-1 items-center justify-center bg-[#04060a] p-4 sm:p-6">
                  <img
                    src="/brand/gizu-x-cover.png"
                    alt="Gizu social header cover"
                    className="w-full rounded-xl border border-white/10 object-cover"
                    loading="lazy"
                  />
                </div>
                <div className="flex items-center justify-between gap-3 border-t border-white/[0.07] p-4 sm:p-5">
                  <div>
                    <div className="text-[15px] font-medium text-white">Social Header</div>
                    <div className="text-[12.5px] text-white/45">1500 × 500 PNG</div>
                  </div>
                  <a
                    href="/brand/gizu-x-cover.png"
                    download="gizu-x-cover.png"
                    className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.04] px-3 py-1.5 text-[12.5px] font-medium text-white/85 transition-colors hover:border-neon/45 hover:bg-neon/10 hover:text-neon"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>PNG</span>
                  </a>
                </div>
              </div>
            </div>

            {/* Boilerplate */}
            <div className="mt-4 rounded-2xl border border-white/[0.08] bg-[#0b1018] p-5 sm:p-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3 className="text-[16px] font-medium text-white">About Gizu</h3>
                <button
                  type="button"
                  onClick={() => copyText('boilerplate', BOILERPLATE)}
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.04] px-3 py-1.5 text-[12.5px] font-medium text-white/80 transition-colors hover:border-neon/45 hover:text-neon"
                >
                  {copiedKey === 'boilerplate' ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-neon" />
                      <span className="text-neon">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>Copy text</span>
                    </>
                  )}
                </button>
              </div>
              <p className="mt-3 max-w-[78ch] text-[14.5px] leading-relaxed text-white/70 sm:text-[15px]">
                {BOILERPLATE}
              </p>
            </div>
          </div>
        </section>
      </main>

      {/* Compact Brand Footer */}
      <footer className="border-t border-white/[0.07] bg-ink">
        <div className="shell py-8 sm:py-10">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <nav aria-label="Brand footer" className="flex flex-wrap items-center gap-x-5 gap-y-1.5 sm:gap-x-7">
              <a href={LANDING_URL} className="inline-flex min-h-10 items-center text-[13px] text-white/60 hover:text-white">
                Home
              </a>
              <a href={`${LANDING_URL}/#faq`} className="inline-flex min-h-10 items-center text-[13px] text-white/60 hover:text-white">
                FAQ
              </a>
              <a
                href={DOCS_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-10 items-center text-[13px] text-white/60 hover:text-white"
              >
                Docs
              </a>
              <a
                href={REPOSITORY_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-10 items-center text-[13px] text-white/60 hover:text-white"
              >
                GitHub
              </a>
              <a
                href={TELEGRAM_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-10 items-center text-[13px] text-white/60 hover:text-white"
              >
                Telegram
              </a>
            </nav>
            <p className="text-[12.5px] text-white/35">
              Gizu
            </p>
          </div>
        </div>
      </footer>
    </div>
  )
}
