import { memo, useContext, type ComponentProps, type MouseEvent, type ReactNode } from "react";
import { defaultRehypePlugins, Streamdown } from "streamdown";
import { CodeBlock } from "./code-block";
import { defaultLanguage } from "./highlight";
import { LinkedFiles } from "./Response";
import { cn } from "./utils";

/**
 * The model answers in Markdown whether or not anyone asked it to — headings,
 * lists, tables, `code` — so the chat renders it: AI Elements' MessageResponse,
 * which is Streamdown, without its plugins, with the panel's own type and
 * spacing below. Text arrives a token at a time, and Streamdown renders a
 * half-written table or an unclosed fence as whatever it is so far. Fenced
 * code goes to our CodeBlock, highlighted by highlight.ts; a fence without a
 * tag uses `defaultLanguage()` (plain text unless the app configures one).
 *
 * Loaded by Response.tsx when there is something to render: Streamdown and
 * the Markdown parsers under it are a page of script of their own.
 */
const heading = (Tag: "h3" | "h4" | "h5" | "h6", cls: string) => ({ children }: { children?: ReactNode }) => <Tag className={cls}>{children}</Tag>;
const h3 = heading("h3", "mt-2 text-body font-semibold text-foreground");
const h4 = heading("h4", "mt-2 text-body font-semibold text-foreground");
const h5 = heading("h5", "mt-2 text-meta font-semibold uppercase tracking-wider text-muted-foreground");

/**
 * Streamdown's own rules let a web address through and put "[blocked]" in
 * place of any other, a file's among them, which is all an agent can link
 * what it wrote by. Such an address goes past them as the fragment of this
 * page's, which `Link` and `Picture` read back to ask the page what it names
 * (Response.tsx LinkedFiles).
 */
const FILE = "/#file=";
/** A scheme other than file: (one letter and a colon is a disk), or a place on this page. */
const WEB = /^(?!file:)(?:[a-z][a-z\d+.-]+:|#|\?)/i;
interface Tree {
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: Tree[];
}
const fileAddresses = () =>
  function past(node: Tree): void {
    node.children?.forEach(past);
    const named = node.tagName === "a" ? "href" : node.tagName === "img" ? "src" : undefined;
    const address = named && node.properties?.[named];
    if (named && typeof address === "string" && address && !WEB.test(address)) node.properties![named] = FILE + address;
  };
const RULES = [defaultRehypePlugins.raw, fileAddresses, defaultRehypePlugins.sanitize, defaultRehypePlugins.harden];
const addressed = (address: string | undefined) => (address?.startsWith(FILE) ? address.slice(FILE.length) : undefined);
/** What Streamdown gives a link or a picture whose address is still being written. */
const UNWRITTEN = /^streamdown:/;

const LINK = "text-info underline decoration-info/40 hover:text-foreground";

function Link({ children, href }: { children?: ReactNode; href?: string }) {
  const named = addressed(href);
  const file = useContext(LinkedFiles)(named ?? "");
  if (named !== undefined && file) {
    const open = (e: MouseEvent) => {
      // Held, they ask the browser for a tab or a window of its own, as on any link.
      if (e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.preventDefault();
      file.open();
    };
    return (
      <a href={file.url} onClick={open} className={LINK}>
        {children}
      </a>
    );
  }
  // An address on this site, `/reports/…`, is written as a file's on this computer is.
  if (named === undefined ? UNWRITTEN.test(href ?? "") : !/^\/(?![/\\])/.test(named)) return <>{children}</>;
  return (
    <a href={named ?? href} target="_blank" rel="noreferrer" className={LINK}>
      {children}
    </a>
  );
}

function Picture({ src, alt, title }: { src?: string; alt?: string; title?: string }) {
  const named = addressed(src);
  const file = useContext(LinkedFiles)(named ?? "");
  if (named === undefined ? UNWRITTEN.test(src ?? "") : !file) return <span className="text-muted-foreground">{alt}</span>;
  return <img src={file?.url ?? src} alt={alt ?? ""} title={title} className="my-1 max-w-full rounded-md border border-border" />;
}

const components = {
  p: ({ children }: { children?: ReactNode }) => <p className="whitespace-pre-wrap">{children}</p>,
  h1: h3,
  h2: h3,
  h3: h4,
  h4: h4,
  h5: h5,
  h6: h5,
  ul: ({ children }: { children?: ReactNode }) => <ul className="my-1 list-disc space-y-0.5 pl-5">{children}</ul>,
  ol: ({ children, start }: { children?: ReactNode; start?: number }) => (
    <ol start={start ?? undefined} className="my-1 list-decimal space-y-0.5 pl-5">
      {children}
    </ol>
  ),
  li: ({ children }: { children?: ReactNode }) => <li className="marker:text-dim">{children}</li>,
  strong: ({ children }: { children?: ReactNode }) => <strong className="font-semibold text-foreground">{children}</strong>,
  em: ({ children }: { children?: ReactNode }) => <em className="italic">{children}</em>,
  del: ({ children }: { children?: ReactNode }) => <del className="text-dim">{children}</del>,
  hr: () => <hr className="my-2 border-border" />,
  blockquote: ({ children }: { children?: ReactNode }) => <blockquote className="my-1 border-l-2 border-border-strong pl-2 text-muted-foreground">{children}</blockquote>,
  a: Link,
  img: Picture,
  table: ({ children }: { children?: ReactNode }) => (
    <div className="my-1.5 overflow-x-auto">
      <table className="w-full border-collapse text-meta">{children}</table>
    </div>
  ),
  th: ({ children }: { children?: ReactNode }) => <th className="border border-border bg-surface-2 px-1.5 py-0.5 text-left font-medium text-foreground">{children}</th>,
  td: ({ children }: { children?: ReactNode }) => <td className="border border-border px-1.5 py-0.5 align-top">{children}</td>,
  code: ({ children }: { children?: ReactNode }) => <code className="rounded bg-surface-3 px-1 py-0.5 font-mono text-meta text-foreground">{children}</code>,
  // A fence arrives as <pre><code class="language-…">; the block is rendered
  // from the code element's own props, so `code` above is only inline code.
  pre: function Pre({ children }: { children?: ReactNode }) {
    const code = (Array.isArray(children) ? children[0] : children) as { props?: { className?: string; children?: ReactNode } } | undefined;
    const lang = /language-([\w+-]+)/.exec(code?.props?.className ?? "")?.[1];
    return <CodeBlock className="my-1.5" code={String(code?.props?.children ?? "").replace(/\n$/, "")} language={lang ?? defaultLanguage()} />;
  },
};

/** AI Elements' MessageResponse (elements.ai-sdk.dev/components/message): Streamdown, rendered again only when its text or its streaming changes. */
type MessageResponseProps = ComponentProps<typeof Streamdown>;

const MessageResponse = memo(
  ({ className, ...props }: MessageResponseProps) => (
    <Streamdown
      className={cn(
        "size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
        className
      )}
      {...props}
    />
  ),
  (prevProps, nextProps) =>
    prevProps.children === nextProps.children &&
    nextProps.isAnimating === prevProps.isAnimating
);

MessageResponse.displayName = "MessageResponse";

/** The elements a response may replace (Response.tsx `own`). */
export type Elements = Partial<typeof components>;

/**
 * `own` replaces some of the elements, kept the same from render to render:
 * the response renders again only when its text does, so what an element
 * shows of anything else it reads from a context.
 */
export function Markdown({ text, className, own }: { text: string; className?: string; own?: Elements }) {
  return (
    <MessageResponse className={cn("min-w-0 space-y-1.5 break-words", className)} components={own ? { ...components, ...own } : components} rehypePlugins={RULES} controls={false}>
      {text}
    </MessageResponse>
  );
}
