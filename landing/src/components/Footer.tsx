import AsciiChameleon from '../chameleon/AsciiChameleon'
import Reveal from './Reveal'
import { BRAND_URL, DOCS_URL, REPOSITORY_URL, TELEGRAM_URL } from '../links'
import EarlyAccessButton from './EarlyAccessButton'

const LINKS = [
  { label: 'FAQ', href: '#faq', external: false },
  { label: 'Brand', href: BRAND_URL, external: false },
  { label: 'Docs', href: DOCS_URL, external: true },
  { label: 'GitHub', href: REPOSITORY_URL, external: true },
  { label: 'Telegram', href: TELEGRAM_URL, external: true },
]

export default function Footer({ onEarlyAccess }: { onEarlyAccess: () => void }) {
  return (
    <footer className="relative overflow-hidden border-t border-white/[0.07]">
      <div className="shell relative pt-11 sm:pt-16">
        <Reveal direction="left" className="flex flex-col gap-6 sm:gap-10 md:flex-row md:items-center md:justify-between">
          <div className="flex items-center gap-2 sm:gap-2.5">
            <img src="/gizulogo.svg" alt="" className="h-5 w-auto sm:h-6" />
            <span className="text-[16px] font-medium tracking-tight sm:text-[17px]">Gizu</span>
          </div>

          <div className="flex flex-col items-start gap-3.5 sm:flex-row sm:flex-wrap sm:items-center sm:gap-5">
            <p className="text-[13px] text-white/60 sm:text-sm">Gizu for iOS and Android.</p>
            <EarlyAccessButton onClick={onEarlyAccess} />
          </div>
        </Reveal>
      </div>

      {/* the mascot gets its own strip between the form and the links */}
      <div
        aria-hidden
        className="pointer-events-none relative mt-2 h-[180px] sm:mt-4 sm:h-[260px] md:h-[300px] [mask-image:linear-gradient(to_bottom,transparent,#000_22%,#000_78%,transparent)]"
      >
        <AsciiChameleon anchorX={0.5} anchorY={0.52} size={0.25} />
      </div>

      <div className="shell relative pb-8 sm:pb-12">
        <div className="flex flex-col gap-4 border-t border-white/[0.06] pt-5 sm:flex-row sm:items-center sm:justify-between sm:gap-5 sm:pt-7">
          <nav aria-label="Footer" className="flex flex-wrap items-center gap-x-5 gap-y-1.5 sm:gap-x-7 sm:gap-y-3">
            {LINKS.map((l) => (
              <a
                key={l.label}
                href={l.href}
                target={l.external ? '_blank' : undefined}
                rel={l.external ? 'noopener noreferrer' : undefined}
                className="inline-flex min-h-10 items-center text-[13px] text-white/60 hover:text-white sm:min-h-11 sm:text-[13.5px]"
              >
                {l.label}
              </a>
            ))}
          </nav>

          <p className="text-[12px] text-white/30 sm:text-[12.5px]">
            Encryption does not remove investment risk.
          </p>
        </div>
      </div>
    </footer>
  )
}
