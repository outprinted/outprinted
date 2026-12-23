import { ExternalLinkIcon } from "lucide-react";
import type { ReactNode } from "react";
import { whatsNew } from "./built.ts";
import type { AboutInfo } from "./protocol.ts";

/**
 * Presentational About section backed by `/api/about` (`about.ts`): shows
 * app and server versions, system, the app's own lines on its updates where
 * it takes any, and the links to its legal pages, notices and source.
 */

const SYSTEMS: Record<string, string> = { "win32-x64": "Windows x64", "darwin-arm64": "macOS on Apple Silicon", "linux-x64": "Linux x64" };

export function AboutView({ about, error, serverLabel = "Server", updates }: { about?: AboutInfo; error?: Error | null; serverLabel?: string; updates?: ReactNode }) {
  return (
    <div className="mt-3 flex flex-col gap-4 text-body text-foreground">
      {error && <p role="alert" className="text-destructive">This page could not be read: {error.message}</p>}
      {!about && !error && <p className="text-muted-foreground">Loading…</p>}
      {about && (
        <>
          <Section title="Version">
            {about.desktop?.app && (
              <Line
                label="App"
                value={
                  <span className="flex flex-wrap items-center gap-x-3">
                    {about.desktop.app}
                    <WhatsNew />
                  </span>
                }
              />
            )}
            <Line label={about.desktop ? serverLabel : "Build"} value={shortCommit(about.version) || "not known"} title={about.version} mono />
            {about.desktop?.system && <Line label="System" value={SYSTEMS[about.desktop.system] ?? about.desktop.system} />}
            {about.desktop?.runs && <Line label="Runs on" value={about.desktop.runs} />}
          </Section>
          {updates && <Section title="Updates">{updates}</Section>}
          {(about.links || about.source) && (
            <nav aria-label="Legal and notices" className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-meta text-muted-foreground">
              {about.links && (
                <>
                  <FooterLink href={about.links.terms}>Terms</FooterLink>
                  <FooterLink href={about.links.privacy}>Privacy</FooterLink>
                  <FooterLink href={about.links.notices}>Open-source notices</FooterLink>
                </>
              )}
              {about.source && <FooterLink href={about.source}>Source code</FooterLink>}
            </nav>
          )}
        </>
      )}
    </div>
  );
}

/** The way to what each release changed, where the app has a page that says it. */
export function WhatsNew() {
  const news = whatsNew();
  if (!news) return null;
  return (
    <a href={news} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">
      What's new <ExternalLinkIcon className="size-3" />
    </a>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="overflow-hidden rounded-lg border border-border bg-surface-2">
      <h2 className="border-border border-b bg-surface-3/60 px-3 py-1.5 font-medium text-meta text-muted-foreground">{title}</h2>
      {children}
    </section>
  );
}

function FooterLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 transition-colors hover:text-foreground hover:underline">
      {children} <ExternalLinkIcon className="size-3" />
    </a>
  );
}

/** A commit as git shows it short, its first 12 characters; a version as it is. */
const shortCommit = (version: string) => (/^[0-9a-f]{40}$/.test(version) ? version.slice(0, 12) : version);

function Line({ label, value, title, mono }: { label: string; value: ReactNode; title?: string; mono?: boolean }) {
  return (
    <div className="flex flex-col gap-0.5 border-border/70 border-t px-3 py-2 first-of-type:border-t-0 sm:flex-row sm:gap-3">
      <span className="shrink-0 text-muted-foreground sm:w-44">{label}</span>
      <span className={mono ? "min-w-0 break-words font-mono text-meta" : "min-w-0 break-words"} title={title}>{value}</span>
    </div>
  );
}
