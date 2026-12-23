import { type ClassNameValue, extendTailwindMerge } from "tailwind-merge";

/**
 * The class-name joiner the UI primitives are written against: falsy inputs
 * dropped, and a later Tailwind class overrides an earlier one, which is how
 * the primitives in kit/ and ai/ are restyled where they are used.
 * The app's own type scale and control height are named, or tailwind-merge
 * would read `text-body` as a color and drop it next to `text-foreground`.
 */
const merge = extendTailwindMerge({ extend: { theme: { text: ["meta", "body", "title", "doc"], spacing: ["control"] } } });

export const cn = (...inputs: ClassNameValue[]) => merge(...inputs);
