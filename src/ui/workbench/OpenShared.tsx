import { useQuery } from "@tanstack/react-query";
import { ExternalLinkIcon, LoaderIcon } from "lucide-react";
import { useState } from "react";
import { brand } from "../../shared/built";
import { LICENSES, publishedIdOf, type PublishedPart } from "../../shared/published";
import { onlyDraws, type Reaches } from "../../shared/reaches";
import { Problem } from "@platform/ui/problem.tsx";
import { Button } from "@platform/ui/button.tsx";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@platform/ui/dialog.tsx";
import { Input } from "@platform/ui/input.tsx";
import { TheCode, WhatItUses, YourCall } from "./CodeRead";
import { SignIn, siteName, useSignedRead } from "./SiteAccount";
import { answered, sendJson } from "@platform/ui/fetch.ts";
import { plural } from "@platform/shared/fmt.ts";

/** A shared part as the server read it (src/routes/api/shared/$id.ts). */
interface Read {
  ok: boolean;
  error?: string;
  /** It was not read because the site gives a shared program to an app signed in alone. */
  signIn?: boolean;
  id: string;
  page: string;
  part: PublishedPart;
  author: string;
  reaches?: Reaches;
  picture?: string;
  program: { files: Array<{ path: string; text?: string; size?: number }> } | null;
  digest: string;
}

/** ", with its 8 pieces and 5 sliders", of what a part has more than one piece of or any slider at all. */
const withIts = (p: PublishedPart) => {
  const has = [...(p.pieces > 1 ? [plural(p.pieces, "piece")] : []), ...(p.sliders.length ? [plural(p.sliders.length, "slider")] : [])];
  return has.length ? `, with its ${has.join(" and ")}` : "";
};

/**
 * Open a shared part: a part someone published with its program shared,
 * made a new part here (src/commands/open.ts). Opened on a part's id, from
 * the site's "Open in outprinted" link (the desktop app's `?open=<id>`), or from the part's
 * menu on a box to paste its link in. It says who published it and what it
 * makes, and what its program's code reaches, which the person may read in
 * full; nothing is made and nothing runs until they click Open, or Open
 * anyway where the code does more than draw. The site hands a program to an
 * app signed in alone: signed out, the dialog signs in, then reads it.
 */
export function OpenShared({ id, onId, onOpened, onClose }: { id: string | null; onId: (id: string) => void; onOpened: (document: string) => void; onClose: () => void }) {
  const [pasted, setPasted] = useState("");
  const [wrong, setWrong] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const read = useQuery({
    queryKey: ["shared", id],
    queryFn: () =>
      fetch(`/api/shared/${id}`)
        .then((res) => res.json() as Promise<Read>)
        .catch(() => ({ ok: false, error: "The app's server could not be reached." }) as Read),
    enabled: !!id,
    staleTime: 0,
    gcTime: 0,
  });
  const r = read.data?.ok ? read.data : null;
  const site = siteName();
  const { name } = brand();
  const { account, signedOut, reading } = useSignedRead(read);

  const look = () => {
    const found = publishedIdOf(pasted);
    if (!found) return setWrong(`That is not a link to a part on ${site}: it looks like ${site}/p/ and ten letters and digits.`);
    setWrong(null);
    onId(found);
  };

  const open = async () => {
    if (!r) return;
    setWorking(true);
    setError(null);
    const made = await answered<{ ok: boolean; id?: string; error?: string }>(sendJson(`/api/shared/${r.id}`, { digest: r.digest }), { ok: false, error: "The app's server could not be reached." });
    setWorking(false);
    if (!made.ok || !made.id) return setError(made.error ?? "It was not opened.");
    onOpened(made.id);
  };

  const anyway = r?.reaches ? !onlyDraws(r.reaches) : false;
  const title = !id ? "Open a shared part" : r ? (r.program ? `Open "${r.part.name}"?` : `"${r.part.name}"`) : "Open a shared part";
  return (
    <Dialog open onOpenChange={(now) => !now && !working && onClose()}>
      <DialogContent className="top-[8vh] max-h-[84vh] max-w-lg overflow-y-auto p-5" aria-describedby={undefined} data-testid="open-shared">
        <DialogTitle className="pr-8 font-semibold text-foreground text-title">{title}</DialogTitle>
        {!working && <DialogClose />}
        <div className="mt-3 space-y-3 text-body text-muted-foreground">
          {!id ? (
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                look();
              }}
            >
              <p>Paste the link of a part someone published on {site}. If they shared its program, it opens here as a new part of yours, to change however you like.</p>
              <Input autoFocus value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder={`${site}/p/…`} aria-label="The part's link" />
              {wrong && <p className="text-meta text-warning">{wrong}</p>}
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={onClose}>
                  Cancel
                </Button>
                <Button type="submit" disabled={!pasted.trim()}>
                  Read it
                </Button>
              </div>
            </form>
          ) : reading ? (
            <p className="flex items-center gap-2">
              <LoaderIcon className="size-4 animate-spin" />
              Reading the part…
            </p>
          ) : !r && signedOut ? (
            <>
              <p>Opening a part someone shared takes an account on {site}, free with Google, GitHub or X. Sign in, and it's read here for you to look over before anything runs.</p>
              <SignIn account={account} why="to open it" />
              <div className="flex justify-end">
                <Button variant="ghost" onClick={onClose}>
                  Cancel
                </Button>
              </div>
            </>
          ) : !r ? (
            <>
              <Problem>{read.data?.error ?? "The part could not be read."}</Problem>
              <div className="flex justify-end">
                <Button variant="ghost" onClick={onClose}>
                  Close
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="flex items-center gap-3">
                {r.picture && <img src={r.picture} alt="" className="size-16 shrink-0 rounded-md border border-border bg-surface object-cover" />}
                <div className="min-w-0">
                  <p className="truncate font-medium text-foreground">{r.part.name}</p>
                  <p className="text-meta">
                    by {r.author} · {LICENSES[r.part.license].name} ·{" "}
                    <a href={r.page} target="_blank" rel="noopener" className="underline-offset-2 hover:underline">
                      from {r.page.replace(/^https?:\/\//, "")}
                    </a>
                  </p>
                </div>
              </div>
              {r.program && r.reaches ? (
                <>
                  <p>
                    This makes a new part on your computer from {r.author}'s program{withIts(r.part)}. Change it however you like: their page stays as it is, and your copy credits them in SOURCES.md.
                  </p>
                  <WhatItUses reaches={r.reaches} />
                  <YourCall reaches={r.reaches} what="part" who={r.author} />
                  {error && <Problem>{error}</Problem>}
                  <CodeActs files={r.program.files} busy={working} act={anyway ? "Open anyway" : "Open"} acting="Opening…" anyway={anyway} onCancel={onClose} onAct={() => void open()} />
                </>
              ) : (
                <>
                  <p>{r.author} did not share its program, so it can't be opened in {name}. Its page shows it, with its files to download.</p>
                  <div className="flex justify-end gap-2">
                    <Button variant="ghost" onClick={onClose}>
                      Close
                    </Button>
                    <Button onClick={() => window.open(r.page, "_blank", "noopener")}>
                      <ExternalLinkIcon />
                      Open its page
                    </Button>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The foot of a dialog over code to run: Read the code, which shows it all, Cancel, and the act — "anyway" where the code does more than draw, and then not the primary button; Close alone where there is nothing to do. */
export function CodeActs({ files, busy, act, acting, anyway, onCancel, onAct }: { files: Array<{ path: string; text?: string; size?: number }>; busy: boolean; act?: string; acting: string; anyway: boolean; onCancel: () => void; onAct: () => void }) {
  const [reading, setReading] = useState(false);
  return (
    <>
      {reading && <TheCode files={files} />}
      <div className="flex items-center gap-2 pt-1">
        <Button variant="ghost" className="px-1 text-foreground underline underline-offset-2" onClick={() => setReading(!reading)} aria-expanded={reading}>
          {reading ? "Hide the code" : "Read the code"}
        </Button>
        <span className="flex-1" />
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          {act ? "Cancel" : "Close"}
        </Button>
        {act && (
          <Button variant={anyway ? "outline" : "default"} disabled={busy} onClick={onAct}>
            {busy && <LoaderIcon className="animate-spin" />}
            {busy ? acting : act}
          </Button>
        )}
      </div>
    </>
  );
}
