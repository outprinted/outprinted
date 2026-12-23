import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLinkIcon, LoaderIcon } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";
import { brand } from "../../shared/built";
import { clock, plural } from "@platform/shared/fmt.ts";
import { CATEGORIES, type Category, DEFAULT_LICENSE, LICENSES, type License } from "../../shared/published";
import { Problem } from "@platform/ui/problem.tsx";
import { Button } from "@platform/ui/button.tsx";
import { CopyButton } from "@platform/ui/copy.tsx";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@platform/ui/dialog.tsx";
import { Textarea } from "@platform/ui/textarea.tsx";
import { answered, getJson, sendJson } from "@platform/ui/fetch.ts";
import { SignIn, useAccount } from "./SiteAccount";

/** What was chosen for a page, as src/commands/publish.ts keeps it. */
interface Chosen {
  listed: boolean;
  program: boolean;
  request?: string;
  license: License;
  category?: Category;
}

/** The document's page as the server tells of it (src/routes/api/session/$id/published.ts), the site a page would go to, and what Publish offers. */
interface Said {
  published: { url: string; version: number; at: number; chose: Chosen } | null;
  site: string | null;
  offer: { request: string; sliders: number };
}

/** "today 14:02", or the day and time it was. */
const when = (at: number) => `${new Date(at).toDateString() === new Date().toDateString() ? "today" : new Date(at).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })} ${clock(at)}`;

/** Every license, as the "Others may" list words it: what others may do, then its name. */
const LICENSE_CHOICES = (Object.keys(LICENSES) as License[]).map((id) => ({ id, label: `${LICENSES[id].short} (${LICENSES[id].name})` }));

/** A published page's URL bar with copy and open actions, shared by Publish and Publish a kit. */
export function PublishedLink({ url, publishedLink }: { url: string; publishedLink?: boolean }) {
  return (
    <div className="flex items-center gap-1 rounded-md border border-border bg-surface px-2.5 py-1">
      <a href={url} target="_blank" rel="noopener" data-published-link={publishedLink ? "true" : undefined} className="min-w-0 flex-1 truncate text-foreground underline-offset-2 hover:underline">
        {url}
      </a>
      <CopyButton text={url} size="xs" variant="ghost" />
      <Button size="xs" variant="ghost" onClick={() => window.open(url, "_blank", "noopener")}>
        <ExternalLinkIcon />
        Open
      </Button>
    </div>
  );
}

/** The "Others may" list, shared by Publish and Publish a kit. */
export function LicensePick({ value, onChange }: { value: License; onChange: (l: License) => void }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value as License)} aria-label="Others may" className="h-control w-full rounded-md border border-border bg-surface px-2 text-body text-foreground outline-none focus:border-border-strong">
      {LICENSE_CHOICES.map((c) => (
        <option key={c.id} value={c.id}>
          {c.label}
        </option>
      ))}
    </select>
  );
}

/** What the part is for, from the site's fixed list, which /parts filters by: none until the person picks one. */
function CategoryPick({ value, onChange }: { value: Category | undefined; onChange: (c: Category) => void }) {
  return (
    <select value={value ?? ""} onChange={(e) => onChange(e.target.value as Category)} aria-label="It is for" className="h-control w-full rounded-md border border-border bg-surface px-2 text-body text-foreground outline-none focus:border-border-strong">
      {!value && (
        <option value="" disabled>
          Pick what it is for
        </option>
      )}
      {(Object.keys(CATEGORIES) as Category[]).map((c) => (
        <option key={c} value={c}>
          {CATEGORIES[c]}
        </option>
      ))}
    </select>
  );
}

/** A box ticked or not, its name, and what ticking it does. */
function Tick({ checked, onChange, name, children }: { checked: boolean; onChange: (on: boolean) => void; name: string; children?: ReactNode }) {
  const id = useId();
  return (
    <div className="flex gap-2.5">
      <input id={id} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 size-4 shrink-0 cursor-pointer [accent-color:var(--accent)]" />
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="cursor-pointer font-medium text-body text-foreground">
          {name}
        </label>
        {children}
      </div>
    </div>
  );
}

/**
 * Publish: the part as it is built now, on a page of the site anyone with
 * its link can open, view only (src/commands/publish.ts). Opened from the
 * part's menu or /publish, it says first what leaves the computer and what
 * stays, offers three boxes, each unticked until the person ticks it —
 * listing it in Parts, sharing its program, showing the request it started
 * from as they edit it — what it is for, which they pick, and what others
 * may do with it, and nothing leaves until they click Publish, signed in. Once published it holds the link,
 * which version the page shows, the boxes as chosen to change, Publish
 * again, and Unpublish.
 */
export function Publish({ sessionId, version, onClose }: { sessionId: string; version: number | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const key = ["published", sessionId];
  const said = useQuery({ queryKey: key, queryFn: () => getJson<Said>(`/api/session/${sessionId}/published`) });
  const account = useAccount();
  const [working, setWorking] = useState<"publishing" | "unpublishing" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [listed, setListed] = useState(false);
  const [program, setProgram] = useState(false);
  const [showRequest, setShowRequest] = useState(false);
  const [request, setRequest] = useState("");
  const [license, setLicense] = useState<License>(DEFAULT_LICENSE);
  const [category, setCategory] = useState<Category | undefined>(undefined);
  const page = said.data?.published ?? null;
  const site = said.data?.site ?? null;
  const offer = said.data?.offer;
  const host = site ? new URL(site).host : null;
  const { name } = brand();

  // The boxes start as the page was published, or unticked with the request as it was asked, as the server says.
  const loaded = said.data;
  useEffect(() => {
    if (!loaded) return;
    const chose = loaded.published?.chose;
    setListed(chose?.listed ?? false);
    setProgram(chose?.program ?? false);
    setShowRequest(!!chose?.request);
    setRequest(chose?.request ?? loaded.offer.request);
    setLicense(chose?.license ?? DEFAULT_LICENSE);
    setCategory(chose?.category);
  }, [loaded]);

  const act = async (method: "POST" | "DELETE") => {
    if (method === "DELETE" && !window.confirm("Take the page down? Its link stops working for everyone; publishing again makes a new one.")) return;
    setWorking(method === "POST" ? "publishing" : "unpublishing");
    setError(null);
    const body: Chosen = { listed, program, license, category, ...(showRequest && request.trim() ? { request: request.trim() } : {}) };
    const r = await answered<{ ok: boolean; error?: string; signIn?: boolean; published?: Said["published"] }>(
      method === "POST" ? sendJson(`/api/session/${sessionId}/published`, body) : fetch(`/api/session/${sessionId}/published`, { method }),
      { ok: false, error: "The app's server could not be reached." },
    );
    setWorking(null);
    if (r.signIn) void queryClient.invalidateQueries({ queryKey: ["site-account"] });
    if (!r.ok) return setError(r.error ?? "It did not work.");
    queryClient.setQueryData<Said>(key, (now) => now && { ...now, published: r.published ?? null });
  };

  const sliders = offer?.sliders ?? 0;
  return (
    <Dialog open onOpenChange={(now) => !now && onClose()}>
      <DialogContent className="top-[8vh] max-h-[84vh] max-w-lg overflow-y-auto p-5" aria-describedby={undefined} data-testid="publish">
        <DialogTitle className="pr-8 font-semibold text-foreground text-title">{page ? "Published" : "Publish this part"}</DialogTitle>
        <DialogClose />
        {said.isPending ? (
          <p className="mt-3 text-body text-muted-foreground">Loading…</p>
        ) : !site || !host ? (
          <Problem>This app names no site to publish to.</Problem>
        ) : (
          <div className="mt-3 space-y-3 text-body text-muted-foreground">
            {page ? (
              <>
                <PublishedLink url={page.url} publishedLink />
                <p>
                  Anyone with the link can see version {page.version} of this part, published {when(page.at)}
                  {version === null || page.version === version ? "." : `. Version ${version} is on screen now: publish again to show it at the same link.`}
                </p>
              </>
            ) : (
              <p>This puts the part on a page at {host} that anyone with its link can open, to turn it around, see its size and download its STL with no account needed — or sign in for its 3MF and (when within the size limit) STEP. You see how often it's looked at, downloaded, read and opened on your account's page.</p>
            )}
            <div className="space-y-3 rounded-lg border border-border bg-surface px-3 py-3">
              <Tick checked={listed} onChange={setListed} name="List it in Parts">
                <p className="text-meta">So people can find it at {host}/parts. If you don't, it opens only by its link.</p>
              </Tick>
              <Tick checked={program} onChange={setProgram} name="Share its program">
                <p className="text-meta">
                  So people can open it in {name} and change it{sliders ? ` with its ${plural(sliders, "slider")}` : ""}.
                </p>
              </Tick>
              <Tick checked={showRequest} onChange={setShowRequest} name="Show the request it started from">
                <p className="text-meta">Edit it first if you like.</p>
                {showRequest && (
                  <Textarea value={request} onChange={(e) => setRequest(e.target.value)} aria-label="The request to show" placeholder="What you asked for" className="mt-1.5 max-h-40 text-meta" />
                )}
              </Tick>
            </div>
            <div className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2">
              <span className="text-meta">Published as</span>
              {account.name ? (
                <p>
                  <span className="text-foreground">{account.name}</span> <span className="text-meta">on everything this computer publishes</span>
                </p>
              ) : (
                <SignIn account={account} why="to publish" />
              )}
              <span className="text-meta">It is for</span>
              <CategoryPick value={category} onChange={setCategory} />
              <span className="text-meta">Others may</span>
              <LicensePick value={license} onChange={setLicense} />
            </div>
            <p className="text-meta">
              Your conversation, versions and measurements stay here. Only you can change the page or take it down, from here or your account on {host}.{" "}
              <a href={`${site}/publishing-terms`} target="_blank" rel="noopener" className="text-foreground underline underline-offset-2">
                Terms of publishing
              </a>
            </p>
            {error && <Problem>{error}</Problem>}
            <div className="flex items-center gap-2 pt-1">
              {page && (
                <Button variant="ghost" className="text-destructive" disabled={!!working} onClick={() => void act("DELETE")}>
                  {working === "unpublishing" && <LoaderIcon className="animate-spin" />}
                  Unpublish
                </Button>
              )}
              <span className="flex-1" />
              <Button variant="ghost" onClick={onClose}>
                Cancel
              </Button>
              <Button disabled={!!working || !account.name || !category} onClick={() => void act("POST")}>
                {working === "publishing" && <LoaderIcon className="animate-spin" />}
                {working === "publishing" ? "Publishing…" : page ? "Publish again" : "Publish"}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
