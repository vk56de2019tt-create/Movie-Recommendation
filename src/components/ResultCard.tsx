import {Bookmark, Check, EyeOff, ExternalLink, FolderPlus, Heart, Star, ThumbsDown, ThumbsUp} from 'lucide-react';
import {useState} from 'react';
import type {CustomCollection, DiscoveredTitle, LibraryItem} from '../shared/types';

interface ResultCardProps {
  item: DiscoveredTitle;
  libraryEntry?: LibraryItem;
  collections: CustomCollection[];
  onSaveUpdate: (
    item: DiscoveredTitle,
    patch: {
      inWatchlist?: boolean;
      watched?: boolean;
      isFavorite?: boolean;
      sentiment?: 'like' | 'dislike' | null;
      rating?: number | null;
      notes?: string | null;
      isHidden?: boolean;
    },
  ) => Promise<void>;
  onToggleCollection: (collectionId: string, item: DiscoveredTitle, isMember: boolean) => Promise<void>;
  onExcludeTitle?: (title: string) => Promise<void>;
  onExploreSimilar?: (title: string) => void;
}

export function ResultCard({
  item,
  libraryEntry,
  collections,
  onSaveUpdate,
  onToggleCollection,
  onExcludeTitle,
  onExploreSimilar,
}: ResultCardProps) {
  const [showCollections, setShowCollections] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  const [noteDraft, setNoteDraft] = useState(libraryEntry?.notes || '');
  const [busy, setBusy] = useState(false);

  const inWatchlist = Boolean(libraryEntry?.inWatchlist);
  const watched = Boolean(libraryEntry?.watched);
  const isFavorite = Boolean(libraryEntry?.isFavorite);
  const sentiment = libraryEntry?.sentiment ?? null;
  const rating = libraryEntry?.rating ?? null;

  const metaParts = [
    item.category.replace(/_/g, ' '),
    item.year ? String(item.year) : null,
    item.runtimeMinutes ? `${item.runtimeMinutes}m` : null,
    item.country || item.language || null,
    item.obscurityLabel || null,
  ].filter(Boolean);

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="rounded-xl border border-white/10 bg-[#16181D] p-5 transition-colors hover:border-white/20">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-2.5">
          {/* Clean unboxed metadata row */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#9C9890]">
            {metaParts.map((part, i) => (
              <span key={`${part}-${i}`} className="flex items-center gap-2 capitalize">
                {i > 0 && <span aria-hidden="true">·</span>}
                <span className={/^\d+$/.test(part!) || part!.endsWith('m') ? 'font-mono-tabular' : ''}>{part}</span>
              </span>
            ))}
          </div>

          <div className="flex items-baseline justify-between gap-4">
            <div className="flex flex-wrap items-baseline gap-2.5 min-w-0">
              <h3 className="font-display text-xl font-medium tracking-tight text-[#F3F1EC]">{item.title}</h3>
              {(() => {
                const status =
                  item.verificationStatus ||
                  (item.verifiedBySources
                    ? 'fully_verified'
                    : item.catalogVerified
                      ? 'catalog_verified_partial_constraints'
                      : 'discovery_lead');
                const unverifiedList = item.unverifiedConstraints || [];
                const isCatalogMatch =
                  status === 'fully_verified' ||
                  status === 'catalog_verified_partial_constraints' ||
                  item.catalogVerified === true;
                const catalogLabel = isCatalogMatch ? 'Catalog verified' : 'Unverified discovery lead';
                const catalogTitle = isCatalogMatch
                  ? 'Catalog record verified: matched to a title-specific record on a trusted entertainment catalog.'
                  : 'Discovery lead only: surfaced via web/community search and not corroborated on a trusted catalog.';
                const catalogStyle = isCatalogMatch
                  ? 'border-emerald-400/30 bg-emerald-500/10 text-emerald-200'
                  : 'border-amber-400/30 bg-amber-500/10 text-amber-200';
                const constraintBadge =
                  (status === 'fully_verified' || status === 'constraints_verified_discovery_lead') &&
                  item.constraintsVerified === true
                    ? {
                        label: 'Constraints verified',
                        style: 'border-sky-400/30 bg-sky-500/10 text-sky-200',
                        title: 'Explicit hard constraints (media type, year, runtime, country, language) were confirmed in retrieved metadata.',
                      }
                    : status === 'catalog_verified_partial_constraints' ||
                        unverifiedList.length > 0 ||
                        item.constraintsVerified === null
                      ? {
                          label: unverifiedList.length
                            ? `Constraints unverified (${unverifiedList.slice(0, 2).join(', ')})`
                            : 'Constraints unverified',
                          style: 'border-amber-400/30 bg-amber-500/10 text-amber-200',
                          title: unverifiedList.length
                            ? `Hard constraints unverified for: ${unverifiedList.join(', ')}. Missing metadata is neither confirmed nor violated.`
                            : 'Some explicit hard-constraint metadata was not present in retrieved records.',
                        }
                      : null;

                return (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`rounded-full border px-2 py-0.5 font-mono-tabular text-[10px] ${catalogStyle}`}
                      title={catalogTitle}
                    >
                      {catalogLabel}
                    </span>
                    {constraintBadge && (
                      <span
                        className={`rounded-full border px-2 py-0.5 font-mono-tabular text-[10px] ${constraintBadge.style}`}
                        title={constraintBadge.title}
                      >
                        {constraintBadge.label}
                      </span>
                    )}
                  </div>
                );
              })()}
            </div>
            <span
              className="font-mono-tabular shrink-0 text-xs text-[#E5A93C]"
              title="Subjective evidence-fit score based on retrieved synopsis and metadata only; not factual verification of subjective traits."
            >
              {item.confidence === 'insufficient'
                ? 'Insufficient evidence'
                : `${item.matchScore}% evidence fit${item.confidence ? ` · ${item.confidence} evidence` : ''}`}
            </span>
          </div>

          {item.creators && (
            <p className="text-xs text-[#9C9890]">By {item.creators}</p>
          )}

          <p className="text-sm leading-relaxed text-[#D7D4CC]">{item.summary}</p>

          <p className="text-sm leading-relaxed text-[#E5A93C]/90">
            <span className="font-medium">Why it fits:</span> {item.rationale}
          </p>

          {item.scoreBreakdown && (
            <details className="text-xs text-[#9C9890]">
              <summary className="w-fit cursor-pointer underline decoration-white/20 underline-offset-4">
                Subjective evidence fit (not factual verification)
              </summary>
              <div className="mt-2 space-y-1.5">
                <p className="text-[11px] text-[#9C9890]/90">
                  Subjective fit and confidence measure retrieved text/metadata evidence only, not factual verification of creative quality or subjective traits.
                </p>
                <p className="font-mono-tabular">
                  Premise {item.scoreBreakdown.premiseSimilarity}/25 · Genre {item.scoreBreakdown.genreAlignment}/20 · Story {item.scoreBreakdown.narrativeSimilarity}/20 · Character {item.scoreBreakdown.characterSimilarity}/15 · Tone {item.scoreBreakdown.moodAtmosphere}/15
                  {item.scoreBreakdown.userPreferences !== 0
                    ? ` · Taste ${item.scoreBreakdown.userPreferences > 0 ? `+${item.scoreBreakdown.userPreferences}` : item.scoreBreakdown.userPreferences}`
                    : ''}
                </p>
                {item.fitFactors.length > 0 && (
                  <ul className="list-disc space-y-1 pl-4">
                    {item.fitFactors.map((factor, index) => <li key={`${factor}-${index}`}>{factor}</li>)}
                  </ul>
                )}
              </div>
            </details>
          )}

          {/* Grounded external source citations */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-1 text-xs">
            <span className="text-[#9C9890]">Sources:</span>
            {item.sources.map((src, idx) => (
              <a
                key={`${src.url}-${idx}`}
                href={src.url}
                target="_blank"
                rel="noopener noreferrer"
                referrerPolicy="no-referrer"
                className="inline-flex items-center gap-1 text-[#F3F1EC]/85 underline decoration-white/25 underline-offset-4 transition-colors hover:text-[#E5A93C] hover:decoration-[#E5A93C]"
              >
                <span>{src.source}</span>
                <ExternalLink className="h-3 w-3" />
              </a>
            ))}
            {onExploreSimilar && (
              <button
                type="button"
                onClick={() => onExploreSimilar(item.title)}
                className="text-[#9C9890] underline decoration-white/20 underline-offset-4 hover:text-[#E5A93C] cursor-pointer"
              >
                Find similar
              </button>
            )}
          </div>
        </div>

        {item.posterUrl && (
          <div className="hidden sm:block h-28 w-20 shrink-0 overflow-hidden rounded-lg border border-white/10 bg-[#0E0F12]">
            <img
              src={item.posterUrl}
              alt={`${item.title} visual`}
              referrerPolicy="no-referrer"
              className="h-full w-full object-cover"
              onError={(e) => {
                (e.currentTarget.parentElement as HTMLElement).style.display = 'none';
              }}
            />
          </div>
        )}
      </div>

      {/* Personal Library & Taste Learning Action Bar */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-3.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => runAction(() => onSaveUpdate(item, {inWatchlist: !inWatchlist}))}
            className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              inWatchlist
                ? 'border-[#E5A93C]/50 bg-[#E5A93C]/15 text-[#E5A93C]'
                : 'border-white/10 bg-[#0E0F12] text-[#D7D4CC] hover:border-white/25'
            }`}
          >
            <Bookmark className="h-3.5 w-3.5" />
            <span>{inWatchlist ? 'In Watchlist' : 'Watchlist'}</span>
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => runAction(() => onSaveUpdate(item, {watched: !watched}))}
            className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              watched
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                : 'border-white/10 bg-[#0E0F12] text-[#D7D4CC] hover:border-white/25'
            }`}
          >
            <Check className="h-3.5 w-3.5" />
            <span>{watched ? 'Watched' : 'Mark Watched'}</span>
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => runAction(() => onSaveUpdate(item, {isFavorite: !isFavorite}))}
            aria-label={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              isFavorite
                ? 'border-rose-400/40 bg-rose-500/15 text-rose-300'
                : 'border-white/10 bg-[#0E0F12] text-[#9C9890] hover:text-[#F3F1EC]'
            }`}
          >
            <Heart className="h-3.5 w-3.5" />
            <span>Favorite</span>
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => runAction(() => onSaveUpdate(item, {sentiment: sentiment === 'like' ? null : 'like'}))}
            aria-label="Like title"
            className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 transition-colors cursor-pointer ${
              sentiment === 'like'
                ? 'border-[#E5A93C]/50 bg-[#E5A93C]/15 text-[#E5A93C]'
                : 'border-white/10 bg-[#0E0F12] text-[#9C9890] hover:text-[#F3F1EC]'
            }`}
          >
            <ThumbsUp className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => runAction(() => onSaveUpdate(item, {sentiment: sentiment === 'dislike' ? null : 'dislike'}))}
            aria-label="Dislike title"
            className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 transition-colors cursor-pointer ${
              sentiment === 'dislike'
                ? 'border-red-400/40 bg-red-500/15 text-red-300'
                : 'border-white/10 bg-[#0E0F12] text-[#9C9890] hover:text-[#F3F1EC]'
            }`}
          >
            <ThumbsDown className="h-3.5 w-3.5" />
          </button>

          {/* 1-5 Personal Rating */}
          <div className="flex items-center gap-0.5 rounded-md border border-white/10 bg-[#0E0F12] px-2 py-1">
            {[1, 2, 3, 4, 5].map((star) => (
              <button
                key={star}
                type="button"
                disabled={busy}
                aria-label={`Rate ${star} out of 5`}
                onClick={() => runAction(() => onSaveUpdate(item, {rating: rating === star ? null : star}))}
                className="p-0.5 cursor-pointer"
              >
                <Star
                  className={`h-3.5 w-3.5 ${
                    rating !== null && star <= rating ? 'fill-[#E5A93C] text-[#E5A93C]' : 'text-[#57544E]'
                  }`}
                />
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowCollections((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-[#0E0F12] px-2.5 py-1.5 text-[#D7D4CC] hover:border-white/25 cursor-pointer"
          >
            <FolderPlus className="h-3.5 w-3.5" />
            <span>Collections</span>
          </button>

          <button
            type="button"
            onClick={() => setShowNotes((v) => !v)}
            className="rounded-md border border-white/10 bg-[#0E0F12] px-2.5 py-1.5 text-[#D7D4CC] hover:border-white/25 cursor-pointer"
          >
            {libraryEntry?.notes ? 'Edit Note' : 'Note'}
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() =>
              runAction(async () => {
                await onSaveUpdate(item, {isHidden: true});
                if (onExcludeTitle) {
                  await onExcludeTitle(item.title);
                }
              })
            }
            className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-[#0E0F12] px-2.5 py-1.5 text-[#9C9890] hover:border-red-400/40 hover:text-red-300 cursor-pointer"
          >
            <EyeOff className="h-3.5 w-3.5" />
            <span>Hide</span>
          </button>
        </div>
      </div>

      {showCollections && (
        <div className="mt-3 rounded-lg border border-white/10 bg-[#0E0F12] p-3 text-xs">
          <div className="mb-2 font-medium text-[#F3F1EC]">Assign to Custom Collections</div>
          {collections.length === 0 ? (
            <p className="text-[#9C9890]">No custom collections yet. Create one in the Library tab.</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {collections.map((col) => {
                const isMember = Boolean(libraryEntry?.collectionIds?.includes(col.id));
                return (
                  <button
                    key={col.id}
                    type="button"
                    onClick={() => onToggleCollection(col.id, item, isMember)}
                    className={`rounded-md border px-2.5 py-1 transition-colors cursor-pointer ${
                      isMember
                        ? 'border-[#E5A93C] bg-[#E5A93C]/15 text-[#E5A93C]'
                        : 'border-white/10 bg-[#16181D] text-[#D7D4CC] hover:border-white/25'
                    }`}
                  >
                    {isMember ? `✓ ${col.name}` : `+ ${col.name}`}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {showNotes && (
        <div className="mt-3 flex gap-2">
          <input
            type="text"
            value={noteDraft}
            onChange={(e) => setNoteDraft(e.target.value)}
            placeholder="Personal note or reminder..."
            className="flex-1 rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-1.5 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
          />
          <button
            type="button"
            onClick={() =>
              runAction(async () => {
                await onSaveUpdate(item, {notes: noteDraft.trim() || null});
                setShowNotes(false);
              })
            }
            className="rounded-lg bg-[#E5A93C] px-3 py-1.5 text-xs font-semibold text-[#0E0F12] hover:bg-[#ebb754] cursor-pointer"
          >
            Save
          </button>
        </div>
      )}
    </article>
  );
}
