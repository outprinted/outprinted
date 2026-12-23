import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLinkIcon, LoaderIcon, LogInIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { brand } from "../../shared/built";
import { Button } from "@platform/ui/button.tsx";
import { answered, getJson } from "@platform/ui/fetch.ts";

/** The account on this computer at the site, as the server says it (src/routes/api/site/account.ts). */
interface AccountNow {
  site: string | null;
  name: string | null;
  signing: { url: string; code: string } | null;
  ended: string | null;
}

const KEY = ["site-account"];

/** The site's name as the person reads it: its domain. */
export const siteName = () => brand().domain ?? "the site";

/**
 * The person's account at the site: who is signed in, and signing in and
 * out. Signing in opens the site's page to allow it at in their browser,
 * where they are signed in to the site already or sign in (the desktop
 * app's window hands it to the system's browser, packages/desktop/electron.ts),
 * and asks the server again every second and a half until it is allowed,
 * denied or runs out.
 */
export function useAccount() {
  const queryClient = useQueryClient();
  const now = useQuery({ queryKey: KEY, queryFn: () => getJson<AccountNow>("/api/site/account"), refetchInterval: (q) => (q.state.data?.signing ? 1500 : false) });
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const signIn = async () => {
    setError(null);
    setStarting(true);
    const r = await answered<{ ok: boolean; error?: string; url?: string }>(fetch("/api/site/account", { method: "POST" }), { ok: false, error: "The app's server could not be reached." });
    setStarting(false);
    if (!r.ok || !r.url) return setError(r.error ?? "The sign-in did not start.");
    window.open(r.url, "_blank", "noopener");
    void now.refetch();
  };
  const signOut = async () => {
    setError(null);
    const r = await answered<(AccountNow & { ok: boolean }) | null>(fetch("/api/site/account", { method: "DELETE" }), null);
    if (r?.ok) queryClient.setQueryData(KEY, r);
  };
  /** The site's host, as the server names the site; its brand's domain until it has answered. */
  const host = now.data?.site ? new URL(now.data.site).host : siteName();
  return { now: now.data, host, name: now.data?.name ?? null, signing: now.data?.signing ?? null, ended: now.data?.ended ?? null, error, starting, signIn, signOut };
}

export type Account = ReturnType<typeof useAccount>;

/**
 * A read the site gives an app signed in alone, from a dialog that signs in
 * where it was refused: the account, whether the read waits on signing in,
 * and whether it is being read. A refusal means the app forgot a token the
 * site no longer took (src/commands/site.ts), so the account is asked for
 * again; once the person signs in, the read is made again. Not on the name
 * shown before the refusal, which is the account the app just forgot.
 */
export function useSignedRead(read: { data?: { signIn?: boolean }; dataUpdatedAt: number; isPending: boolean; isFetching: boolean; refetch: () => unknown }) {
  const account = useAccount();
  const queryClient = useQueryClient();
  const signedOut = !!read.data?.signIn;
  const refusedAt = signedOut ? read.dataUpdatedAt : 0;
  useEffect(() => {
    if (refusedAt) void queryClient.invalidateQueries({ queryKey: KEY });
  }, [refusedAt, queryClient]);
  const was = useRef(account.name);
  const { refetch } = read;
  useEffect(() => {
    if (signedOut && account.name && !was.current) void refetch();
    was.current = account.name;
  }, [account.name, signedOut, refetch]);
  return { account, signedOut, reading: read.isPending || (signedOut && read.isFetching) };
}

/**
 * Signing in where a dialog needs it: a Sign in button, then, while the
 * person allows it in their browser, the code the site's page shows and a
 * way back to that page; how the last one ended, where it ended without an
 * account.
 */
export function SignIn({ account, why }: { account: Account; why: string }) {
  const { signing, ended, error, starting } = account;
  if (signing)
    return (
      <div className="flex gap-2 text-meta text-muted-foreground" aria-live="polite">
        <LoaderIcon className="mt-0.5 size-3.5 shrink-0 animate-spin" />
        <p>
          Allow it on {account.host} in your browser. The page shows <span className="font-mono text-foreground">{signing.code}</span>.{" "}
          <a href={signing.url} target="_blank" rel="noopener" className="inline-flex items-center gap-1 text-foreground underline underline-offset-2">
            Open the page again <ExternalLinkIcon className="size-3" />
          </a>
        </p>
      </div>
    );
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={starting} onClick={() => void account.signIn()}>
          {starting ? <LoaderIcon className="animate-spin" /> : <LogInIcon />}
          Sign in
        </Button>
        <span className="text-meta text-muted-foreground">{why}</span>
      </div>
      {(error ?? ended) && <p className="text-meta text-warning">{error ?? ended}</p>}
    </div>
  );
}

/** Settings' section of the account at the site: who this computer publishes as, signing out, or signing in. */
export default function SiteAccountSection() {
  const account = useAccount();
  const site = account.host;
  return (
    <section aria-label={`${site} account`} className="mt-3 space-y-3">
      {account.name ? (
        <div className="flex items-start gap-3 py-2">
          <div className="min-w-0 flex-1">
            <p className="font-medium text-body text-foreground">Signed in as {account.name}</p>
            <p className="text-meta text-muted-foreground">Parts and kits this computer publishes on {site} go under this name, and it uses this account to open shared parts and install kits. You change it on your account's page there.</p>
          </div>
          <Button size="sm" variant="outline" onClick={() => void account.signOut()}>
            Sign out
          </Button>
        </div>
      ) : (
        <>
          <p className="text-meta text-muted-foreground">To publish parts and kits on {site}, open shared parts, and install kits. You sign in in your browser, with Google, GitHub or X.</p>
          <SignIn account={account} why="" />
        </>
      )}
    </section>
  );
}
