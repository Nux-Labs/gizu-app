import type { PointerEvent, ReactNode } from 'react'

/** Adapted from Wildjury's Otari bento: pointer-lit surface and masked border. */
export default function BentoCard({
  number, title, body, children, wide = false,
}: {
  number: string
  title: string
  body: string
  children: ReactNode
  wide?: boolean
}) {
  const fromLeft = Number(number) % 2 === 1
  const track = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType !== 'mouse') return
    const rect = event.currentTarget.getBoundingClientRect()
    event.currentTarget.style.setProperty('--mx', `${event.clientX - rect.left}px`)
    event.currentTarget.style.setProperty('--my', `${event.clientY - rect.top}px`)
  }

  return (
    <article
      className={`bento-tile ${wide ? 'bento-wide' : ''}`} onPointerMove={track}
      data-reveal-direction={fromLeft ? 'left' : 'right'}
      data-reveal-distance="48"
    >
      <div aria-hidden="true" className="bento-art">{children}</div>
      <div className="bento-copy">
        <span className="font-mono text-[11px] text-neon/70">{number}</span>
        <h3 className="mt-2.5 text-[19px] font-medium leading-tight tracking-[-0.025em] sm:mt-4 sm:text-[23px]">{title}</h3>
        <p className="mt-2 max-w-[54ch] text-[14px] leading-[1.65] text-white/55 sm:mt-3 sm:text-[15px] sm:leading-[1.75]">{body}</p>
      </div>
    </article>
  )
}
