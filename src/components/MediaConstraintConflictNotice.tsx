import type {MediaConstraintConflict} from '../shared/types';

export function MediaConstraintConflictNotice({conflict}: {conflict: MediaConstraintConflict}) {
  return (
    <div
      role="alert"
      className="rounded-lg border border-amber-400/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-100"
    >
      {conflict.message}
    </div>
  );
}
