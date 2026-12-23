import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleCheckIcon, ExternalLinkIcon, LoaderIcon, PackageIcon, SearchIcon, ShieldCheckIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { type KitFiles, type KitListed, type KitShown, kitNamed } from "../../shared/kits";
import { LICENSES } from "../../shared/published";
import { onlyDraws, type ReachKind, REACH_WORDS, type Reaches } from "../../shared/reaches";
import { Problem } from "@platform/ui/problem.tsx";
import { Button } from "@platform/ui/button.tsx";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@platform/ui/dialog.tsx";
import { Input } from "@platform/ui/input.tsx";
import { clock } from "@platform/shared/fmt.ts";
import { answered, getJson, sendJson } from "@platform/ui/fetch.ts";
import { WhatItUses, YourCall } from "./CodeRead";
import { CodeActs } from "./OpenShared";
import { openSiteDialog } from "./siteDialogs";
import { SignIn, siteName, useSignedRead } from "./SiteAccount";

/** A kit as read for its install (src/routes/api/kits/$slug.ts). */
interface Read {
  ok: boolean;
  error?: string;
  /** It was not read because the site gives a kit's files to an app signed in alone. */
  signIn?: boolean;
  kit: KitListed;
  version: number;
  files: KitFiles["files"];
  digest: string;
  reaches: Reaches;
  picture?: string;
  page: string;
}

/** What a card says a kit reaches beyond drawing, in a word each. */
const REACH_SHORT: Record<ReachKind, string> = { hidden: "code it makes as it runs", programs: "other programs", internet: "the internet", files: "files", missing: "packages it lacks" };

/** The kits installed in the part, by name, at the version each has. */
const useInstalled = (sessionId: string | null) =>
  useQuery({
    queryKey: ["kits-installed", sessionId],
    queryFn: () => getJson<{ installed: Array<{ slug: string; version: number }> }>(`/api/session/${sessionId}/kits`),
    enabled: !!sessionId,
  });

/**
 * Kits: Python packages people published that know one kind of part,
 * installed into the part open by copying their folder beside main.py
 * (src/commands/kits.ts). Searching reads this computer's copy of the
 * site's list, so what the person types never leaves it. A kit's card says
 * what its code reaches; installing it first shows that in full, with the
 * code to read, and installs only when the person clicks Install, or
 * Install anyway where the code does more than draw. An update is the
 * same, at the newer version; either is a version of the part, to undo.
 * A card says where the model may install a kit by itself, the version the
 * person installed or the site vetted, with Ask me first to take that back.
 */
export function Kits({ sessionId, slug, busy, onClose, onChanged }: { sessionId: string | null; slug?: string; busy: boolean; onClose: () => void; onChanged: () => void }) {
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string | undefined>(slug);
  /** The install was chosen from the list, which Cancel goes back to. */
  const [fromList, setFromList] = useState(false);
  const q = query.trim();
  const list = useQuery({ queryKey: ["kits", q], queryFn: () => getJson<{ kits: KitShown[]; at: number | null; site: string | null; error?: string }>(`/api/kits/?q=${encodeURIComponent(q)}`), placeholderData: keepPreviousData, enabled: !picked });
  const installed = useInstalled(sessionId);
  const has = new Map((installed.data?.installed ?? []).map((k) => [k.slug, k.version]));
  const site = list.data?.site ? new URL(list.data.site).host : siteName();
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const queryClient = useQueryClient();

  const changed = () => {
    void queryClient.invalidateQueries({ queryKey: ["kits-installed", sessionId] });
    void queryClient.invalidateQueries({ queryKey: ["files", sessionId] });
    // An install is the person's trust in that version, which its card says.
    void queryClient.invalidateQueries({ queryKey: ["kits"] });
    onChanged();
  };

  const remove = async (k: KitListed) => {
    if (!window.confirm(`Take the ${kitNamed(k.name)} out of this part? Its folder goes, as a version of the part, so Undo brings it back.`)) return;
    setWorking(k.slug);
    setError(null);
    const r = await answered<{ ok: boolean; error?: string }>(fetch(`/api/session/${sessionId}/kits?slug=${encodeURIComponent(k.slug)}`, { method: "DELETE" }), { ok: false, error: "The app's server could not be reached." });
    setWorking(null);
    if (!r.ok) return setError(r.error ?? "It was not removed.");
    changed();
  };

  const ask = async (k: KitListed, askFirst: boolean) => {
    setWorking(k.slug);
    setError(null);
    const r = await answered<{ ok: boolean; error?: string }>(sendJson(`/api/kits/${encodeURIComponent(k.slug)}`, { askFirst }, { method: "PUT" }), { ok: false, error: "The app's server could not be reached." });
    setWorking(null);
    if (!r.ok) return setError(r.error ?? "It was not changed.");
    void queryClient.invalidateQueries({ queryKey: ["kits"] });
  };

  if (picked)
    return (
      <Install
        sessionId={sessionId}
        slug={picked}
        has={has.get(picked)}
        busy={busy}
        onCancel={() => (fromList ? setPicked(undefined) : onClose())}
        onClose={onClose}
        onInstalled={() => {
          changed();
          if (fromList) setPicked(undefined);
          else onClose();
        }}
      />
    );

  const kits = list.data?.kits ?? [];
  return (
    <Dialog open onOpenChange={(now) => !now && onClose()}>
      <DialogContent className="top-[8vh] flex max-h-[84vh] max-w-xl flex-col p-0" aria-describedby={undefined} data-testid="kits">
        <div className="shrink-0 space-y-3 p-5 pb-3">
          <DialogTitle className="pr-8 font-semibold text-foreground text-title">Kits</DialogTitle>
          <DialogClose />
          <p className="text-body text-muted-foreground">Code people published that knows one kind of part, for the model to build with. A kit is copied into this part, so the part still builds wherever it goes.</p>
          <div className="relative">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-dim" />
            <Input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="What are you making?" aria-label="What are you making?" className="pl-8" />
          </div>
        </div>
        <div className="thin-scrollbar min-h-0 flex-1 space-y-2 overflow-y-auto px-5 pb-3">
          {error && <Problem>{error}</Problem>}
          {list.isPending ? (
            <p className="flex items-center gap-2 text-body text-muted-foreground">
              <LoaderIcon className="size-4 animate-spin" />
              Getting the list of kits…
            </p>
          ) : !kits.length ? (
            <p className="py-4 text-center text-body text-muted-foreground">{q ? "No kit knows that yet." : list.data?.error ? "No list of kits yet." : `No one has published a kit on ${site} yet.`}</p>
          ) : (
            kits.map((k) => (
              <Card
                key={k.slug}
                kit={k}
                site={site}
                has={has.get(k.slug)}
                working={working === k.slug}
                disabled={!sessionId || busy || !!working}
                onInstall={() => (setFromList(true), setPicked(k.slug))}
                onRemove={() => void remove(k)}
                onAsk={(askFirst) => void ask(k, askFirst)}
              />
            ))
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-border border-t px-5 py-3 text-meta text-muted-foreground">
          <span className="min-w-0 flex-1">
            {list.data?.error ? list.data.error : list.data?.at ? `The list as of ${clock(list.data.at)}. Searching it asks ${site} nothing.` : ""}
          </span>
          <button type="button" className="text-foreground underline underline-offset-2" onClick={() => openSiteDialog({ kind: "publish-kit" })}>
            Publish a kit
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Card({ kit, site, has, working, disabled, onInstall, onRemove, onAsk }: { kit: KitShown; site: string; has: number | undefined; working: boolean; disabled: boolean; onInstall: () => void; onRemove: () => void; onAsk: (askFirst: boolean) => void }) {
  const beyond = (Object.keys(REACH_WORDS) as ReachKind[]).filter((r) => kit.reaches[r].length);
  return (
    <div className="space-y-1.5 rounded-lg border border-border bg-surface px-3 py-2.5" data-testid="kit-card" data-slug={kit.slug}>
      <div className="flex items-start gap-2">
        <PackageIcon className="mt-0.5 size-4 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <p className="font-medium text-body text-foreground">{kit.name}</p>
          <p className="text-meta text-muted-foreground">
            by {kit.author} · version {kit.version} · {LICENSES[kit.license].name}
          </p>
        </div>
        {has !== undefined && (
          <Button size="xs" variant="ghost" disabled={disabled} onClick={onRemove}>
            {working && <LoaderIcon className="animate-spin" />}
            Remove
          </Button>
        )}
        {has === kit.version ? (
          <span className="flex h-6 items-center gap-1 text-meta text-success">
            <CircleCheckIcon className="size-3.5" />
            Installed
          </span>
        ) : (
          <Button size="xs" variant={has === undefined ? "default" : "outline"} disabled={disabled} onClick={onInstall}>
            {has === undefined ? "Install" : `Update to ${kit.version}`}
          </Button>
        )}
      </div>
      <p className="text-body text-muted-foreground">{kit.summary}</p>
      {kit.asks.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {kit.asks.map((a) => (
            <span key={a} className="rounded-md bg-surface-3 px-2 py-0.5 text-meta text-foreground">
              "{a}"
            </span>
          ))}
        </div>
      )}
      <p className={beyond.length ? "flex items-center gap-1.5 text-meta text-warning" : "flex items-center gap-1.5 text-meta text-success"}>
        {beyond.length ? <TriangleAlertIcon className="size-3.5" /> : <CircleCheckIcon className="size-3.5" />}
        {beyond.length ? `Reaches ${beyond.map((r) => REACH_SHORT[r]).join(", ")}` : "Only draws shapes"}
      </p>
      {(kit.leave || kit.askFirst) && (
        <p className="flex items-center gap-1.5 text-meta text-muted-foreground" data-testid="kit-trust">
          <ShieldCheckIcon className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">
            {kit.askFirst
              ? "The model asks you before it installs this kit."
              : kit.leave === "installed"
                ? `The model may install version ${kit.version} into other parts by itself: you installed it.`
                : `The model may install version ${kit.version} by itself: ${site} vetted its code.`}
          </span>
          <button type="button" disabled={working} className="shrink-0 text-foreground underline underline-offset-2 disabled:opacity-50" onClick={() => onAsk(!kit.askFirst)}>
            {kit.askFirst ? "Let it" : "Ask me first"}
          </button>
        </p>
      )}
    </div>
  );
}

/**
 * A kit the model offered or installed, as the conversation shows it
 * (src/agent/ui/cards.tsx): for the person to install from Kits, which one
 * click opens on it, or installed in the part.
 */
export function KitCard({ slug, text }: { slug: string; text: string }) {
  const installed = text.startsWith("installed ");
  return (
    <div className="my-1 space-y-1.5 rounded-lg border border-border bg-surface px-3 py-2.5" data-testid="kit-chat-card">
      <div className="flex items-center gap-2">
        <PackageIcon className="size-4 shrink-0 text-primary" />
        <span className="min-w-0 flex-1 truncate font-medium font-mono text-body text-foreground">{slug}</span>
        {installed ? (
          <span className="flex items-center gap-1 text-meta text-success">
            <CircleCheckIcon className="size-3.5" />
            Installed
          </span>
        ) : (
          <Button size="xs" variant="outline" onClick={() => openSiteDialog({ kind: "kits", slug })}>
            Install from Kits…
          </Button>
        )}
      </div>
      <p className="text-meta text-muted-foreground">{text.split("\n")[0]}</p>
    </div>
  );
}

/** Installing or updating one kit: what it is, what its code reaches, the code itself to read, and Install; signing in first, where the app is not, since the site gives a kit's code to an account alone. */
function Install({ sessionId, slug, has, busy, onCancel, onClose, onInstalled }: { sessionId: string | null; slug: string; has: number | undefined; busy: boolean; onCancel: () => void; onClose: () => void; onInstalled: () => void }) {
  const read = useQuery({
    queryKey: ["kit", slug],
    queryFn: () =>
      fetch(`/api/kits/${encodeURIComponent(slug)}`)
        .then((res) => res.json() as Promise<Read>)
        .catch(() => ({ ok: false, error: "The app's server could not be reached." }) as Read),
    staleTime: 0,
    gcTime: 0,
  });
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const r = read.data?.ok ? read.data : null;
  const update = has !== undefined;
  const { account, signedOut, reading } = useSignedRead(read);

  const install = async () => {
    if (!r || !sessionId) return;
    setWorking(true);
    setError(null);
    const made = await answered<{ ok: boolean; error?: string }>(sendJson(`/api/session/${sessionId}/kits`, { slug, version: r.version, digest: r.digest }), { ok: false, error: "The app's server could not be reached." });
    setWorking(false);
    if (!made.ok) return setError(made.error ?? "It was not installed.");
    onInstalled();
  };

  const anyway = r ? !onlyDraws(r.reaches) : false;
  const verb = update ? "Update" : "Install";
  const same = !!r && has === r.version;
  return (
    <Dialog open onOpenChange={(now) => !now && !working && onClose()}>
      <DialogContent className="top-[8vh] max-h-[84vh] max-w-lg overflow-y-auto p-5" aria-describedby={undefined} data-testid="kit-install">
        <DialogTitle className="pr-8 font-semibold text-foreground text-title">{r ? (same ? `The ${kitNamed(r.kit.name)}` : update ? `Update the ${kitNamed(r.kit.name)} to version ${r.version}?` : `Install the ${kitNamed(r.kit.name)}?`) : `${verb} a kit`}</DialogTitle>
        {!working && <DialogClose />}
        <div className="mt-3 space-y-3 text-body text-muted-foreground">
          {reading ? (
            <p className="flex items-center gap-2">
              <LoaderIcon className="size-4 animate-spin" />
              Reading the kit…
            </p>
          ) : !r && signedOut ? (
            <>
              <p>Installing a kit takes an account on {siteName()}, free with Google, GitHub or X. Sign in, and its code is read here for you to look over before you install it.</p>
              <SignIn account={account} why="to install it" />
              <div className="flex justify-end">
                <Button variant="ghost" onClick={onCancel}>
                  Back
                </Button>
              </div>
            </>
          ) : !r ? (
            <>
              <Problem>{read.data?.error ?? "The kit could not be read."}</Problem>
              <div className="flex justify-end">
                <Button variant="ghost" onClick={onCancel}>
                  Back
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="flex items-center gap-3">
                {r.picture && <img src={r.picture} alt="" className="size-16 shrink-0 rounded-md border border-border bg-surface object-cover" />}
                <div className="min-w-0">
                  <p className="font-medium text-foreground">
                    {r.kit.name}, version {r.version}
                  </p>
                  <p className="text-meta">
                    by {r.kit.author} · {LICENSES[r.kit.license].name} ·{" "}
                    <a href={r.page} target="_blank" rel="noopener" className="inline-flex items-center gap-1 underline-offset-2 hover:underline">
                      from {r.page.replace(/^https?:\/\//, "")} <ExternalLinkIcon className="size-3" />
                    </a>
                  </p>
                </div>
              </div>
              <p>{r.kit.summary}</p>
              <p>
                {same
                  ? "This part has this version installed."
                  : update
                  ? `This part has version ${has}. Updating makes a new version of the part with the kit's new files, so you can compare and undo.`
                  : "Once it's installed, the model can build with it in this part, here and in any coding agent you've connected. It's copied into the part as a new version, so Undo takes it out again."}
              </p>
              <WhatItUses reaches={r.reaches} />
              <YourCall reaches={r.reaches} what="kit" who={r.kit.author} />
              {busy && <p className="text-meta text-warning">The model is changing this part: install the kit once it has finished.</p>}
              {error && <Problem>{error}</Problem>}
              <CodeActs files={r.files} busy={working} act={same ? undefined : anyway ? `${verb} anyway` : verb} acting={update ? "Updating…" : "Installing…"} anyway={anyway} onCancel={onCancel} onAct={() => !busy && void install()} />
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
