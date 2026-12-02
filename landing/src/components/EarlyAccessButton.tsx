import { ArrowUpRight } from 'lucide-react'

export default function EarlyAccessButton({
  onClick,
  className = '',
}: {
  onClick: () => void
  className?: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`early-access-button ${className}`.trim()}
    >
      <span>Join waitlist</span>
      <ArrowUpRight className="h-4 w-4 sm:h-[18px] sm:w-[18px]" aria-hidden="true" />
    </button>
  )
}
