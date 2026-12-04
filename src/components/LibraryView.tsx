import {ExternalLink, FolderPlus, Play, Plus, Star, Trash2} from 'lucide-react';
import {useState} from 'react';
import type {
  CustomCollection,
  DiscoveredTitle,
  DiscoveryRunSummary,
  LibraryItem,
} from '../shared/types';

type LibrarySection =
  | 'watchlist'
  | 'watched'
  | 'favorites'
  | 'likes_ratings'
  | 'dislikes_hidden'
  | 'collections'
  | 'history';

interface LibraryViewProps {
  items: LibraryItem[];
  collections: CustomCollection[];
  history: DiscoveryRunSummary[];
  researchSessions: Array<{
    id: string;
    status: string;
    current_stage: number;
    stage_label: string;
    query: string;
    category: string;
    created_at: string;
    updated_at: string;
  }>;
  onUpdateItem: (
    item: LibraryItem,
    patch: {
      inWatchlist?: boolean;
      watched?: boolean;
      isFavorite?: boolean;
      sentiment?: 'like' | 'dislike' | null;
      rating?: number | null;
      isHidden?: boolean;
    },
  ) => Promise<void>;
  onDeleteItem: (itemKey: string) => Promise<void>;
  onCreateCollection: (name: string, description?: string) => Promise<void>;
  onDeleteCollection: (id: string) => Promise<void>;
  onToggleCollectionItem: (collectionId: string, libraryItemId: string, action: 'add' | 'remove') => Promise<void>;
  onOpenResearchSession: (sessionId: string) => Promise<void>;
  onReopenDiscoveryRun: (run: DiscoveryRunSummary) => void;
}

export function LibraryView({
  items,
  collections,
  history,
  researchSessions,
  onUpdateItem,
  onDeleteItem,
  onCreateCollection,
  onDeleteCollection,
  onToggleCollectionItem,
  onOpenResearchSession,
  onReopenDiscoveryRun,
}: LibraryViewProps) {
  const [section, setSection] = useState<LibrarySection>('watchlist');
  const [selectedCollectionId, setSelectedCollectionId] = useState<string | null>(null);
  const [newColName, setNewColName] = useState('');
  const [newColDesc, setNewColDesc] = useState('');

  const watchlistItems = items.filter((i) => i.inWatchlist && !i.isHidden);
  const watchedItems = items.filter((i) => i.watched);
  const favoriteItems = items.filter((i) => i.isFavorite);
  const likedOrRatedItems = items.filter((i) => i.sentiment === 'like' || i.rating !== null);
  const dislikedOrHiddenItems = items.filter((i) => i.sentiment === 'dislike' || i.isHidden);

  const activeCollection = collections.find((c) => c.id === selectedCollectionId) || collections[0] || null;
  const activeCollectionItems = activeCollection
    ? items.filter((i) => i.collectionIds.includes(activeCollection.id))
    : [];

  const tabs: Array<{id: LibrarySection; label: string; count: number}> = [
    {id: 'watchlist', label: 'Watchlist', count: watchlistItems.length},
    {id: 'watched', label: 'Watched', count: watchedItems.length},
    {id: 'favorites', label: 'Favorites', count: favoriteItems.length},
    {id: 'likes_ratings', label: 'Likes & Ratings', count: likedOrRatedItems.length},
    {id: 'dislikes_hidden', label: 'Dislikes & Hidden', count: dislikedOrHiddenItems.length},
    {id: 'collections', label: 'Collections', count: collections.length},
    {id: 'history', label: 'History', count: history.length + researchSessions.length},
  ];

  const visibleItems =
    section === 'watchlist'
      ? watchlistItems
      : section === 'watched'
        ? watchedItems
        : section === 'favorites'
          ? favoriteItems
          : section === 'likes_ratings'
            ? likedOrRatedItems
            : section === 'dislikes_hidden'
              ? dislikedOrHiddenItems
              : activeCollectionItems;

  return (
    <div className="mx-auto max-w-6xl px-6 py-10 space-y-8">
      <div className="space-y-2 max-w-2xl">
        <h1 className="font-display text-3xl font-medium text-[#F3F1EC]">Personal Library</h1>
        <p className="text-sm text-[#9C9890]">
          Your watchlist, watched log, ratings, custom collections, hidden titles, and past discovery dossiers—stored
          persistently in Cloudflare D1.
        </p>
      </div>

      {/* Segmented library navigation */}
      <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-white/10 bg-[#16181D] p-1.5">
        {tabs.map((t) => {
          const active = section === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setSection(t.id)}
              className={`rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                active ? 'bg-[#E5A93C] text-[#0E0F12]' : 'text-[#9C9890] hover:text-[#F3F1EC]'
              }`}
            >
              {t.label} <span className="font-mono-tabular opacity-75">({t.count})</span>
            </button>
          );
        })}
      </div>

      {section === 'collections' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          <div className="rounded-xl border border-white/10 bg-[#16181D] p-5 space-y-4">
            <h2 className="font-display text-lg font-medium text-[#F3F1EC]">Custom Collections</h2>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!newColName.trim()) return;
                await onCreateCollection(newColName.trim(), newColDesc.trim() || undefined);
                setNewColName('');
                setNewColDesc('');
              }}
              className="space-y-2.5"
            >
              <input
                type="text"
                value={newColName}
                onChange={(e) => setNewColName(e.target.value)}
                placeholder="New collection name..."
                className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
              />
              <input
                type="text"
                value={newColDesc}
                onChange={(e) => setNewColDesc(e.target.value)}
                placeholder="Optional theme or description"
                className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
              />
              <button
                type="submit"
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#E5A93C] px-4 py-2 text-xs font-semibold text-[#0E0F12] hover:bg-[#ebb754] cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Create Collection</span>
              </button>
            </form>

            <div className="space-y-2 pt-2 border-t border-white/10">
              {collections.length === 0 ? (
                <p className="text-xs text-[#9C9890]">No custom collections yet.</p>
              ) : (
                collections.map((col) => {
                  const selected = activeCollection?.id === col.id;
                  return (
                    <div
                      key={col.id}
                      className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
                        selected
                          ? 'border-[#E5A93C]/50 bg-[#E5A93C]/10 text-[#F3F1EC]'
                          : 'border-white/10 bg-[#0E0F12] text-[#D7D4CC]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setSelectedCollectionId(col.id)}
                        className="flex-1 text-left cursor-pointer"
                      >
                        <div className="font-medium">{col.name}</div>
                        <div className="font-mono-tabular text-[11px] text-[#9C9890]">{col.itemCount} titles</div>
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete ${col.name}`}
                        onClick={() => onDeleteCollection(col.id)}
                        className="p-1 text-[#9C9890] hover:text-red-300 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <div className="lg:col-span-2 space-y-3">
            {activeCollection ? (
              <>
                <div className="flex items-baseline justify-between">
                  <div>
                    <h3 className="font-display text-xl font-medium text-[#F3F1EC]">{activeCollection.name}</h3>
                    {activeCollection.description && (
                      <p className="text-xs text-[#9C9890]">{activeCollection.description}</p>
                    )}
                  </div>
                </div>
                {activeCollectionItems.length === 0 ? (
                  <div className="rounded-xl border border-white/10 bg-[#16181D] p-6 text-xs text-[#9C9890]">
                    This collection is empty. Use the Collections button on any discovered title to add it here.
                  </div>
                ) : (
                  activeCollectionItems.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-4 rounded-xl border border-white/10 bg-[#16181D] p-4"
                    >
                      <div className="min-w-0">
                        <div className="font-display text-base text-[#F3F1EC]">{item.title}</div>
                        <div className="text-xs text-[#9C9890] capitalize">
                          {item.category.replace(/_/g, ' ')} {item.year ? `· ${item.year}` : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onToggleCollectionItem(activeCollection.id, item.id, 'remove')}
                        className="rounded-md border border-white/10 px-3 py-1.5 text-xs text-[#9C9890] hover:text-red-300 cursor-pointer"
                      >
                        Remove
                      </button>
                    </div>
                  ))
                )}
              </>
            ) : (
              <div className="rounded-xl border border-white/10 bg-[#16181D] p-6 text-xs text-[#9C9890]">
                Create a custom collection on the left to organize themed watchlists.
              </div>
            )}
          </div>
        </div>
      )}

      {section === 'history' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <div className="space-y-3">
            <h2 className="font-display text-xl font-medium text-[#F3F1EC]">Deep Research Sessions</h2>
            {researchSessions.length === 0 ? (
              <p className="rounded-xl border border-white/10 bg-[#16181D] p-5 text-xs text-[#9C9890]">
                No Deep Research dossiers recorded yet.
              </p>
            ) : (
              researchSessions.map((rs) => (
                <div
                  key={rs.id}
                  className="flex items-center justify-between gap-4 rounded-xl border border-white/10 bg-[#16181D] p-4"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="text-sm font-medium text-[#F3F1EC] truncate">{rs.query}</div>
                    <div className="text-xs text-[#9C9890]">
                      <span className="capitalize">{rs.status.replace('_', ' ')}</span> · Stage{' '}
                      <span className="font-mono-tabular">{rs.current_stage}/5</span> ·{' '}
                      <span className="capitalize">{rs.category.replace(/_/g, ' ')}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onOpenResearchSession(rs.id)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#0E0F12] px-3 py-1.5 text-xs font-medium text-[#E5A93C] hover:border-[#E5A93C] shrink-0 cursor-pointer"
                  >
                    <Play className="h-3 w-3" />
                    <span>{rs.status === 'completed' || rs.status === 'cancelled' ? 'View' : 'Resume'}</span>
                  </button>
                </div>
              ))
            )}
          </div>

          <div className="space-y-3">
            <h2 className="font-display text-xl font-medium text-[#F3F1EC]">Recommendation Runs</h2>
            {history.length === 0 ? (
              <p className="rounded-xl border border-white/10 bg-[#16181D] p-5 text-xs text-[#9C9890]">
                No discovery history recorded yet.
              </p>
            ) : (
              history.map((run) => (
                <div
                  key={run.id}
                  className="flex items-center justify-between gap-4 rounded-xl border border-white/10 bg-[#16181D] p-4"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="text-sm font-medium text-[#F3F1EC] truncate">{run.query || 'Explore session'}</div>
                    <div className="text-xs text-[#9C9890]">
                      <span className="capitalize">{run.mode.replace(/_/g, ' ')}</span> ·{' '}
                      <span className="font-mono-tabular">{run.results.length}</span> titles ·{' '}
                      <span>{new Date(run.createdAt).toLocaleDateString()}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onReopenDiscoveryRun(run)}
                    className="rounded-lg border border-white/15 bg-[#0E0F12] px-3 py-1.5 text-xs font-medium text-[#F3F1EC] hover:border-[#E5A93C] shrink-0 cursor-pointer"
                  >
                    Reopen
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {section !== 'collections' && section !== 'history' && (
        <div className="space-y-3">
          {visibleItems.length === 0 ? (
            <div className="rounded-xl border border-white/10 bg-[#16181D] p-8 text-center text-sm text-[#9C9890]">
              No titles in this library view yet.
            </div>
          ) : (
            visibleItems.map((item) => (
              <div
                key={item.id}
                className="flex flex-col gap-4 rounded-xl border border-white/10 bg-[#16181D] p-5 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-x-2 text-xs text-[#9C9890] capitalize">
                    <span>{item.category.replace(/_/g, ' ')}</span>
                    {item.year && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono-tabular">{item.year}</span>
                      </>
                    )}
                    {item.watched && item.watchedAt && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Watched {new Date(item.watchedAt).toLocaleDateString()}</span>
                      </>
                    )}
                    {item.sentiment && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className={item.sentiment === 'like' ? 'text-[#E5A93C]' : 'text-red-300'}>
                          {item.sentiment === 'like' ? 'Liked' : 'Disliked'}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-3">
                    <h3 className="font-display text-lg font-medium text-[#F3F1EC]">{item.title}</h3>
                    {item.rating !== null && (
                      <span className="inline-flex items-center gap-1 font-mono-tabular text-xs text-[#E5A93C]">
                        <Star className="h-3.5 w-3.5 fill-[#E5A93C]" />
                        {item.rating}/5
                      </span>
                    )}
                  </div>

                  {item.notes && <p className="text-xs italic text-[#D7D4CC]">“{item.notes}”</p>}

                  {item.sourceUrl && (
                    <a
                      href={item.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      referrerPolicy="no-referrer"
                      className="inline-flex items-center gap-1 text-xs text-[#9C9890] underline underline-offset-4 hover:text-[#E5A93C]"
                    >
                      <span>{item.sourceName || 'Verified source'}</span>
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0 text-xs">
                  <button
                    type="button"
                    onClick={() => onUpdateItem(item, {watched: !item.watched})}
                    className="rounded-md border border-white/10 bg-[#0E0F12] px-3 py-1.5 text-[#D7D4CC] hover:border-white/25 cursor-pointer"
                  >
                    {item.watched ? 'Unmark Watched' : 'Mark Watched'}
                  </button>
                  <button
                    type="button"
                    onClick={() => onUpdateItem(item, {isFavorite: !item.isFavorite})}
                    className="rounded-md border border-white/10 bg-[#0E0F12] px-3 py-1.5 text-[#D7D4CC] hover:border-white/25 cursor-pointer"
                  >
                    {item.isFavorite ? 'Unfavorite' : 'Favorite'}
                  </button>
                  {item.isHidden && (
                    <button
                      type="button"
                      onClick={() => onUpdateItem(item, {isHidden: false})}
                      className="rounded-md border border-[#E5A93C]/40 bg-[#E5A93C]/10 px-3 py-1.5 text-[#E5A93C] cursor-pointer"
                    >
                      Unhide
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={`Remove ${item.title} from library`}
                    onClick={() => onDeleteItem(item.itemKey)}
                    className="rounded-md border border-white/10 bg-[#0E0F12] p-1.5 text-[#9C9890] hover:text-red-300 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

export function libraryItemToDiscovered(item: LibraryItem): DiscoveredTitle {
  return {
    itemKey: item.itemKey,
    title: item.title,
    category: item.category,
    year: item.year,
    runtimeMinutes: item.runtimeMinutes,
    country: item.country,
    language: item.language,
    creators: item.creators,
    genres: item.metadata?.genres || [],
    moods: item.metadata?.moods || [],
    themes: item.metadata?.themes || [],
    summary: item.summary || '',
    rationale: '',
    fitFactors: [],
    sources: item.metadata?.sources || (item.sourceUrl ? [{source: item.sourceName || 'Source', url: item.sourceUrl, verified: true}] : []),
    matchScore: 90,
    verifiedBySources: true,
  };
}
