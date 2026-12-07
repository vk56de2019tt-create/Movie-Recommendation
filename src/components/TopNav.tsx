export type ActiveTab = 'discover' | 'explore' | 'library' | 'taste' | 'api_keys';

interface TopNavProps {
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  onOpenAccountModal: () => void;
  accountLabel: string;
}

export function TopNav({activeTab, onSelectTab, onOpenAccountModal, accountLabel}: TopNavProps) {
  const navItems: Array<{id: ActiveTab; label: string}> = [
    {id: 'discover', label: 'Discover'},
    {id: 'explore', label: 'Explore'},
    {id: 'library', label: 'Library'},
    {id: 'taste', label: 'Taste & Setup'},
    {id: 'api_keys', label: 'API Keys'},
  ];

  return (
    <header className="sticky top-0 z-30 border-b border-white/10 bg-[#0E0F12]/95 backdrop-blur-md">
      <div className="mx-auto flex max-w-6xl items-center justify-between gap-8 px-6 py-4">
        <button
          type="button"
          onClick={() => onSelectTab('discover')}
          className="font-display text-xl font-semibold tracking-tight text-[#F3F1EC] whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#E5A93C]"
        >
          Discovery
        </button>

        <nav aria-label="Primary" className="hidden md:flex items-center gap-7 text-sm font-medium">
          {navItems.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                className={`relative py-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#E5A93C] ${
                  active ? 'text-[#F3F1EC]' : 'text-[#9C9890] hover:text-[#F3F1EC]'
                }`}
              >
                {item.label}
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute right-0 -bottom-[17px] left-0 h-[2px] bg-[#E5A93C]"
                  />
                )}
              </button>
            );
          })}
        </nav>

        <div className="flex items-center shrink-0">
          <button
            type="button"
            onClick={onOpenAccountModal}
            className="rounded-lg border border-white/15 bg-[#16181D] px-4 py-2 text-xs font-medium text-[#F3F1EC] transition-colors hover:border-[#E5A93C]/60 hover:bg-[#1C1F26] whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E5A93C]"
          >
            {accountLabel}
          </button>
        </div>
      </div>

      {/* Mobile secondary nav row */}
      <nav aria-label="Mobile Navigation" className="flex md:hidden items-center gap-5 overflow-x-auto border-t border-white/5 px-6 py-2.5 text-xs font-medium">
        {navItems.map((item) => {
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectTab(item.id)}
              className={`whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                active ? 'text-[#E5A93C]' : 'text-[#9C9890] hover:text-[#F3F1EC]'
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </nav>
    </header>
  );
}
