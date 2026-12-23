import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { KIT_ASK_LONGEST, KIT_ASKS_MOST, KIT_NAME_LONGEST, KIT_SUMMARY_LONGEST } from "../../shared/kits";
import { DEFAULT_LICENSE, type License } from "../../shared/published";
import { Problem } from "@platform/ui/problem.tsx";
import { Button } from "@platform/ui/button.tsx";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@platform/ui/dialog.tsx";
import { Input } from "@platform/ui/input.tsx";
import { Textarea } from "@platform/ui/textarea.tsx";
import { answered, getJson, sendJson } from "@platform/ui/fetch.ts";
import { LicensePick, PublishedLink } from "./Publish";
import { SignIn, useAccount } from "./SiteAccount";

/** A labeled field of the form. */
function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="font-medium text-foreground text-meta">{label}</span>
      {children}
      {hint && <span className="block text-dim text-meta">{hint}</span>}
    </label>
  );
}

/**
 * Publish a kit: a package folder of the part open — beside main.py, with
 * an `__init__.py` and a README.md — on the site for anyone to install
 * (src/commands/kits.ts `publishKit`). The person names it, says in a line
 * what it makes, suggests one to three things to ask for with it, and what
 * others may do with it; the part itself is its example, its request and
 * main.py and a picture of it. Nothing leaves until they click Publish,
 * signed in; the same folder again is the kit's next version.
 */
export function PublishKit({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const offer = useQuery({ queryKey: ["kits-installed", sessionId], queryFn: () => getJson<{ folders: string[]; request: string }>(`/api/session/${sessionId}/kits`) });
  const account = useAccount();
  const queryClient = useQueryClient();
  const [folder, setFolder] = useState("");
  const [name, setName] = useState("");
  const [summary, setSummary] = useState("");
  const [asks, setAsks] = useState<string[]>([""]);
  const [license, setLicense] = useState<License>(DEFAULT_LICENSE);
  const [request, setRequest] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<{ url: string; version: number } | null>(null);
  const site = account.host;

  const loaded = offer.data;
  useEffect(() => {
    if (!loaded) return;
    setFolder((f) => f || (loaded.folders[0] ?? ""));
    setRequest((r) => r || loaded.request);
  }, [loaded]);

  const publish = async () => {
    setWorking(true);
    setError(null);
    const r = await answered<{ ok: boolean; error?: string; signIn?: boolean; url?: string; version?: number }>(sendJson(`/api/session/${sessionId}/kits`, { folder, name, summary, asks: asks.filter((a) => a.trim()), license, request }, { method: "PUT" }), { ok: false, error: "The app's server could not be reached." });
    setWorking(false);
    if (r.signIn) void queryClient.invalidateQueries({ queryKey: ["site-account"] });
    if (!r.ok || !r.url) return setError(r.error ?? "It was not published.");
    setMade({ url: r.url, version: r.version ?? 1 });
  };

  const ready = folder && name.trim() && summary.trim() && asks.some((a) => a.trim()) && request.trim() && account.name;
  return (
    <Dialog open onOpenChange={(now) => !now && !working && onClose()}>
      <DialogContent className="top-[8vh] max-h-[84vh] max-w-lg overflow-y-auto p-5" aria-describedby={undefined} data-testid="publish-kit">
        <DialogTitle className="pr-8 font-semibold text-foreground text-title">{made ? "Published" : "Publish a kit"}</DialogTitle>
        {!working && <DialogClose />}
        <div className="mt-3 space-y-3 text-body text-muted-foreground">
          {made ? (
            <>
              <PublishedLink url={made.url} />
              <p>Version {made.version} of the {folder} kit is on {site}, for anyone to install. Publishing the same folder again makes its next version.</p>
              <div className="flex justify-end">
                <Button onClick={onClose}>Done</Button>
              </div>
            </>
          ) : offer.isPending ? (
            <p>Loading…</p>
          ) : !offer.data?.folders.length ? (
            <>
              <p>A kit is a package folder of this part, beside main.py: a folder with an __init__.py, and a README.md that says what it makes and how its calls are used. This part has none yet. Ask the model to move the code you'd share into one, then publish it from here.</p>
              <div className="flex justify-end">
                <Button variant="ghost" onClick={onClose}>
                  Close
                </Button>
              </div>
            </>
          ) : (
            <>
              <p>Its code goes on {site} for anyone to install into their parts, with this part as its example: the request it was made from, its main.py and a picture of it.</p>
              <Field label="Folder" hint="Its name is how parts import it.">
                <select value={folder} onChange={(e) => setFolder(e.target.value)} className="h-control w-full rounded-md border border-border bg-surface px-2 font-mono text-body text-foreground outline-none focus:border-border-strong">
                  {offer.data.folders.map((f) => (
                    <option key={f} value={f}>
                      {f}/
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Name">
                <Input value={name} maxLength={KIT_NAME_LONGEST} onChange={(e) => setName(e.target.value)} placeholder="Gridfinity" />
              </Field>
              <Field label="What it makes">
                <Textarea value={summary} maxLength={KIT_SUMMARY_LONGEST} onChange={(e) => setSummary(e.target.value)} placeholder="Bins, baseplates and lids on the 42 mm grid." className="min-h-12 text-body" />
              </Field>
              <Field label="Things to ask for with it" hint={`One to ${KIT_ASKS_MOST}, as a person would ask the model.`}>
                <div className="space-y-1.5">
                  {asks.map((a, i) => (
                    <Input
                      key={i}
                      value={a}
                      maxLength={KIT_ASK_LONGEST}
                      aria-label={`Thing to ask for ${i + 1}`}
                      onChange={(e) => setAsks((now) => now.map((x, j) => (j === i ? e.target.value : x)))}
                      placeholder={i === 0 ? "a 3×2 baseplate with magnet holes" : "another"}
                    />
                  ))}
                  {asks.length < KIT_ASKS_MOST && (
                    <Button size="xs" variant="ghost" onClick={() => setAsks((now) => [...now, ""])}>
                      Add another
                    </Button>
                  )}
                </div>
              </Field>
              <Field label="Its example's request" hint="What this part was made from, as the kit's page shows it. Edit it first if you like.">
                <Textarea value={request} onChange={(e) => setRequest(e.target.value)} className="max-h-40 min-h-12 text-meta" />
              </Field>
              <div className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2">
                <span className="text-meta">Published as</span>
                {account.name ? <p className="text-foreground">{account.name}</p> : <SignIn account={account} why="to publish" />}
                <span className="text-meta">Others may</span>
                <LicensePick value={license} onChange={setLicense} />
              </div>
              {error && <Problem>{error}</Problem>}
              <div className="flex items-center justify-end gap-2 pt-1">
                <Button variant="ghost" disabled={working} onClick={onClose}>
                  Cancel
                </Button>
                <Button disabled={!ready || working} onClick={() => void publish()}>
                  {working && <LoaderIcon className="animate-spin" />}
                  {working ? "Publishing…" : "Publish"}
                </Button>
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
