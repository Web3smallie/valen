import { cn } from '@/lib/format'

type Variant = 'success' | 'danger' | 'warning' | 'neutral' | 'accent'

const variantClasses: Record<Variant, string> = {
  success: 'bg-[var(--success-dim)] text-[var(--success)]',
  danger: 'bg-[var(--danger-dim)] text-[var(--danger)]',
  warning: 'bg-[var(--warning-dim)] text-[var(--warning)]',
  neutral: 'bg-[var(--surface-strong)] text-[var(--muted)]',
  accent: 'bg-[var(--accent-dim)] text-[var(--accent)]',
}

export function Badge({ children, variant = 'neutral', className }: {
  children: React.ReactNode
  variant?: Variant
  className?: string
}) {
  return (
    <span className={cn(
      'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold',
      variantClasses[variant],
      className,
    )}>
      {children}
    </span>
  )
}
