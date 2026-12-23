import { brand } from "@platform/shared/built.ts";

/**
 * The wordmark: the app's logo in the accent color, with its name in the
 * display typeface. Reads the build-injected `brand()` (`@platform/shared/built.ts`),
 * drawing the logo SVG inline with `currentColor` and `.foreground` paths in
 * the page's text color.
 */
export function Brand() {
  const { name, logo } = brand();
  return (
    <>
      <svg viewBox={logo.viewBox} className="size-[22px] shrink-0 text-primary [&_.foreground]:fill-foreground" aria-hidden="true" focusable="false" dangerouslySetInnerHTML={{ __html: logo.body }} />
      <span className="hidden font-brand font-semibold text-[17px] text-foreground tracking-tight sm:inline">{name}</span>
    </>
  );
}
