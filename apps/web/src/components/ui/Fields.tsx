import { cn } from '@rexezuge/web';

/**
 * The two form pieces the kit does not have. `Input`, `Label`, `Select` and `Textarea` are the kit's
 * (`@rexezuge/web`); a native checkbox with a hint and an inline field hint are this app's.
 */

/**
 * A labelled native checkbox.
 *
 * Native rather than a rebuilt switch: the platform control keeps its keyboard
 * behaviour, its form semantics and its screen-reader announcement, and the
 * accent colour is enough to make it belong here.
 */
export function Checkbox({
  label,
  className,
  hint,
  ...props
}: React.InputHTMLAttributes<HTMLInputElement> & { label: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <label className={cn('flex items-start gap-2.5 text-sm text-[var(--color-text-secondary)] cursor-pointer', className)}>
      <input
        type="checkbox"
        className="mt-0.5 h-4 w-4 shrink-0 rounded border-[var(--color-border)] bg-[var(--color-surface-base)] accent-[var(--color-accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/40"
        {...props}
      />
      <span className="min-w-0">
        <span className="block text-[var(--color-text-primary)]">{label}</span>
        {hint && <span className="mt-0.5 block text-xs text-[var(--color-text-muted)]">{hint}</span>}
      </span>
    </label>
  );
}

export function FieldHint({ className, children }: { className?: string; children: React.ReactNode }) {
  return <p className={cn('text-xs text-[var(--color-text-muted)]', className)}>{children}</p>;
}
