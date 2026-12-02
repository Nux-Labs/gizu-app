import PhoneFrame from './PhoneFrame'
import Reveal from './Reveal'

// Captured from the interactive demo using the native app's layout and tokens.
const SCREENS = [
  { src: '/screens/portfolio.webp', title: 'Portfolio', caption: 'Everything you hold, in one view.', tilt: 'md:[transform:perspective(1600px)_rotateY(14deg)_scale(0.92)]' },
  { src: '/screens/discover.webp', title: 'Earn', caption: 'Find and compare vault strategies.', tilt: '', featured: true },
  { src: '/screens/confirm.webp', title: 'Confirm', caption: 'Review every move before you approve.', tilt: 'md:[transform:perspective(1600px)_rotateY(-14deg)_scale(0.92)]' },
]

export default function AppScreens() {
  return (
    <section id="app" aria-labelledby="app-title" className="relative scroll-mt-24 overflow-hidden border-y border-white/[0.07] bg-[#070a0f] sm:scroll-mt-28">
      <div className="shell py-14 sm:py-20 md:py-28">
        <Reveal direction="up" className="mb-9 sm:mb-14 md:mb-20">
          <h2 id="app-title" className="text-center text-[clamp(24px,3.6vw,48px)] font-semibold leading-[1.08] tracking-[-0.04em]">
            Your portfolio, in your pocket.
          </h2>
        </Reveal>

        <div className="no-scrollbar -mx-4 flex snap-x snap-mandatory gap-4 overflow-x-auto px-4 pb-3 sm:-mx-6 sm:gap-6 sm:px-6 sm:pb-4 md:mx-0 md:grid md:grid-cols-3 md:items-end md:gap-10 md:overflow-visible md:px-0 lg:gap-16">
          {SCREENS.map((screen, index) => (
            <Reveal
              key={screen.title}
              direction="up"
              delay={index * 0.12}
              className="w-[62vw] max-w-[232px] shrink-0 snap-center sm:max-w-[260px] md:w-auto md:max-w-none"
            >
              {/* the reveal animates its own transform, so the lift sits on the figure */}
              <figure className={screen.featured ? 'md:-translate-y-10' : ''}>
                <PhoneFrame
                  src={screen.src}
                  alt={`Gizu ${screen.title.toLowerCase()} interface preview with sample data`}
                  className={screen.tilt}
                />
                <figcaption className="mt-5 text-center sm:mt-8">
                  <div className="font-mono text-[11px] text-neon/70">{screen.title}</div>
                  <div className="mt-1.5 text-[14px] text-white/60 sm:mt-2 sm:text-[15px]">{screen.caption}</div>
                </figcaption>
              </figure>
            </Reveal>
          ))}
        </div>
        <p className="mt-6 text-center text-[11.5px] leading-relaxed text-white/35 sm:mt-10 sm:text-xs">App interface preview. Balances, rates and transactions are illustrative.</p>
      </div>
    </section>
  )
}
