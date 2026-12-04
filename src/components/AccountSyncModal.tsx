import {Check, Copy, KeyRound, UserCheck, X} from 'lucide-react';
import {useState} from 'react';
import {api} from '../api/client';
import type {WorkspaceSessionInfo} from '../shared/types';

interface AccountSyncModalProps {
  open: boolean;
  onClose: () => void;
  workspace: WorkspaceSessionInfo | null;
  onWorkspaceUpdated: (next: WorkspaceSessionInfo) => Promise<void>;
}

export function AccountSyncModal({open, onClose, workspace, onWorkspaceUpdated}: AccountSyncModalProps) {
  const [recoveryInput, setRecoveryInput] = useState('');
  const [copied, setCopied] = useState(false);
  const [authMode, setAuthMode] = useState<'signin' | 'signup'>('signin');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  const handleCopy = async () => {
    if (!workspace?.recoveryKey) return;
    try {
      await navigator.clipboard.writeText(workspace.recoveryKey);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setStatusMsg('Copy manually from the box below.');
    }
  };

  const handleRecover = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!recoveryInput.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const next = await api.recoverWorkspace(recoveryInput.trim());
      await onWorkspaceUpdated(next);
      setRecoveryInput('');
      setStatusMsg('Guest workspace restored securely from D1.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Recovery failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      if (authMode === 'signup') {
        await api.authSignUp(name.trim() || email.split('@')[0], email.trim(), password);
      } else {
        await api.authSignIn(email.trim(), password);
      }
      await api.syncWorkspaceToAccount();
      const next = await api.initWorkspace();
      await onWorkspaceUpdated(next);
      setStatusMsg('Signed in and linked current guest library to your account.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      await api.authSignOut();
      const next = await api.initWorkspace();
      await onWorkspaceUpdated(next);
      setStatusMsg('Signed out. Guest workspace remains intact.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Sign-out failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Workspace Recovery and Account Sync"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
    >
      <div className="w-full max-w-lg rounded-xl border border-white/15 bg-[#16181D] p-6 space-y-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="font-display text-2xl font-medium text-[#F3F1EC]">Workspace &amp; Cross-Device Sync</h2>
            <p className="text-xs text-[#9C9890] mt-1">
              Your guest workspace is secured in D1 with a cryptographic token. Accounts are strictly optional.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="rounded-lg p-1.5 text-[#9C9890] hover:bg-white/5 hover:text-[#F3F1EC] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Stage 1 Cryptographic Guest Recovery */}
        <div className="space-y-3 rounded-xl border border-white/10 bg-[#0E0F12] p-4 text-xs">
          <div className="flex items-center gap-2 font-medium text-[#F3F1EC]">
            <KeyRound className="h-3.5 w-3.5 text-[#E5A93C]" />
            <span>Guest Workspace Recovery Key</span>
          </div>
          <p className="text-[#9C9890]">
            Save this key to restore your watchlist, taste profile, and Deep Research dossiers on another browser.
          </p>
          <div className="flex items-center gap-2">
            <input
              type="text"
              readOnly
              value={workspace?.recoveryKey || 'Stored in secure HttpOnly cookie'}
              className="flex-1 rounded-lg border border-white/10 bg-[#16181D] px-3 py-2 font-mono-tabular text-[11px] text-[#D7D4CC]"
            />
            {workspace?.recoveryKey && (
              <button
                type="button"
                onClick={handleCopy}
                className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-[#16181D] px-3 py-2 text-xs text-[#F3F1EC] hover:border-[#E5A93C] cursor-pointer"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-[#E5A93C]" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </button>
            )}
          </div>

          <form onSubmit={handleRecover} className="flex gap-2 pt-2">
            <input
              type="text"
              value={recoveryInput}
              onChange={(e) => setRecoveryInput(e.target.value)}
              placeholder="Paste existing workspace key to restore..."
              className="flex-1 rounded-lg border border-white/10 bg-[#16181D] px-3 py-2 font-mono-tabular text-[11px] text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
            />
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg border border-white/15 px-3 py-2 text-xs font-medium text-[#F3F1EC] hover:border-[#E5A93C] cursor-pointer"
            >
              Restore
            </button>
          </form>
        </div>

        {/* Stage 2 Optional Better Auth Cross-Device Account */}
        <div className="space-y-3 rounded-xl border border-white/10 bg-[#0E0F12] p-4 text-xs">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 font-medium text-[#F3F1EC]">
              <UserCheck className="h-3.5 w-3.5 text-[#E5A93C]" />
              <span>Optional Account Sync (Better Auth + D1)</span>
            </div>
            {!workspace?.authEnabled && (
              <span className="font-mono-tabular text-[11px] text-[#9C9890]">Requires BETTER_AUTH_SECRET</span>
            )}
          </div>

          {workspace?.user ? (
            <div className="flex items-center justify-between gap-3 pt-1">
              <div>
                <div className="font-medium text-[#F3F1EC]">{workspace.user.name}</div>
                <div className="text-[#9C9890]">{workspace.user.email}</div>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={handleSignOut}
                className="rounded-lg border border-white/15 px-3 py-1.5 text-xs text-[#F3F1EC] hover:border-red-400/50 cursor-pointer"
              >
                Sign Out
              </button>
            </div>
          ) : workspace?.authEnabled ? (
            <form onSubmit={handleAuthSubmit} className="space-y-2.5">
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setAuthMode('signin')}
                  className={`rounded px-2.5 py-1 text-xs cursor-pointer ${
                    authMode === 'signin' ? 'bg-[#E5A93C] text-[#0E0F12] font-semibold' : 'text-[#9C9890]'
                  }`}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  onClick={() => setAuthMode('signup')}
                  className={`rounded px-2.5 py-1 text-xs cursor-pointer ${
                    authMode === 'signup' ? 'bg-[#E5A93C] text-[#0E0F12] font-semibold' : 'text-[#9C9890]'
                  }`}
                >
                  Create Account
                </button>
              </div>
              {authMode === 'signup' && (
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Display name"
                  className="w-full rounded-lg border border-white/10 bg-[#16181D] px-3 py-2 text-xs text-[#F3F1EC]"
                />
              )}
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="Email address"
                className="w-full rounded-lg border border-white/10 bg-[#16181D] px-3 py-2 text-xs text-[#F3F1EC]"
              />
              <input
                type="password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Password (min 8 characters)"
                className="w-full rounded-lg border border-white/10 bg-[#16181D] px-3 py-2 text-xs text-[#F3F1EC]"
              />
              <button
                type="submit"
                disabled={busy}
                className="w-full rounded-lg bg-[#E5A93C] px-4 py-2 text-xs font-semibold text-[#0E0F12] hover:bg-[#ebb754] cursor-pointer"
              >
                {authMode === 'signup' ? 'Create Account & Sync Library' : 'Sign In & Sync Library'}
              </button>
            </form>
          ) : (
            <p className="text-[#9C9890]">
              Guest mode is 100% active right now. Add <code className="text-[#D7D4CC]">BETTER_AUTH_SECRET</code> to
              Worker secrets (or <code className="text-[#D7D4CC]">.dev.vars</code> locally) to enable email/password
              sign-in and cross-device synchronization.
            </p>
          )}
        </div>

        {statusMsg && <p className="text-xs text-[#E5A93C]">{statusMsg}</p>}
        {errorMsg && <p className="text-xs text-red-300">{errorMsg}</p>}
      </div>
    </div>
  );
}
