import { ConnectKitButton } from 'connectkit'

export function TopBar() {
  return (
    <header className="lg:hidden flex items-center justify-between px-4 py-3 border-b border-[var(--border)] bg-[var(--chrome)]/90 backdrop-blur-md sticky top-0 z-40">
      <div className="flex items-center gap-2">
        <img src="/valen-logo.png" alt="Valen" className="h-7 w-auto" style={{ filter: 'drop-shadow(0 0 10px rgba(232,121,249,0.30))' }} />
        <span className="text-[10px] font-semibold bg-[var(--accent-dim)] text-[var(--accent)] px-1.5 py-0.5 rounded-full ml-1">
          Testnet
        </span>
      </div>
      <ConnectKitButton mode="light" />
    </header>
  )
}
