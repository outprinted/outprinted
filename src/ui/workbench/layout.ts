import { useEffect, useRef, useState } from "react";
import { brand } from "../../shared/built";

/**
 * How the workbench is laid out on this screen, kept in this browser and
 * never in the document: rail widths and which rails are open. Preferences
 * are stored per width class, so a layout arranged on a wide monitor is not
 * forced onto a laptop, and a phone never inherits either. What is kept is
 * what the person set — a rail dragged, a rail closed — and nothing else, so
 * a rail never dragged starts as the rails start now.
 */
export type WidthClass = "phone" | "laptop" | "wide";

export interface Layout {
  chatWidth: number;
  inspectorWidth: number;
  chatOpen: boolean;
  inspectorOpen: boolean;
}

/**
 * Rail widths in px. The rails start as narrow as what each holds at its
 * narrowest common use, so the model between them gets the room: the
 * conversation's messages, tables and cards at 300; the inspector's
 * Parameters rows, a slider beside its number field, at 420, where its
 * header holds the tabs (set close together, Inspector.tsx) with a
 * three-digit History count beside the render mode and the close button,
 * or a two-digit one beside Render while a change waits for it; past that
 * the tabs scroll sideways rather than push Render past the rail's edge.
 * At 1280 px the model gets 552 px between them, at 1440 px 712.
 */
export const RAIL = { min: 280, max: 560, chat: 300, inspector: 420 };

/**
 * The widths the rails started at in an earlier release, which a layout stored
 * then holds wherever a rail was closed or opened and never dragged: the
 * whole layout was stored at any change. Read as the rails' start, not as a
 * width the person chose.
 */
const BEFORE = { chatWidth: 320, inspectorWidth: 490 };

const defaults = (c: WidthClass): Layout => ({ chatWidth: RAIL.chat, inspectorWidth: RAIL.inspector, chatOpen: true, inspectorOpen: c !== "laptop" });

/** Phone and tablet switch views; a laptop starts with one rail closed; wide screens show both. */
function widthClass(width: number): WidthClass {
  return width < 1024 ? "phone" : width < 1280 ? "laptop" : "wide";
}

const key = (c: WidthClass) => `${brand().id}.layout.${c}`;

/** What the person set on this width class, as this browser keeps it. */
function kept(c: WidthClass): Partial<Layout> {
  try {
    const raw = localStorage.getItem(key(c));
    if (!raw) return {};
    const set = JSON.parse(raw) as Partial<Layout>;
    for (const k of ["chatWidth", "inspectorWidth"] as const) if (set[k] === BEFORE[k]) delete set[k];
    return set;
  } catch {
    // Storage blocked or the value unreadable: nothing set.
    return {};
  }
}

const read = (c: WidthClass): Layout => ({ ...defaults(c), ...kept(c) });

/** The layout on this screen (widthClass). */
export function useLayout(): [WidthClass, Layout, (patch: Partial<Layout>) => void] {
  const [cls, setCls] = useState<WidthClass>("wide");
  const [layout, setLayout] = useState<Layout>(defaults("wide"));
  const prevCls = useRef<WidthClass>("wide");
  useEffect(() => {
    const update = () => {
      const c = widthClass(window.innerWidth);
      if (prevCls.current !== c) {
        prevCls.current = c;
        setCls(c);
        setLayout(read(c));
      }
    };
    const initial = widthClass(window.innerWidth);
    prevCls.current = initial;
    setCls(initial);
    setLayout(read(initial));
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  const patch = (p: Partial<Layout>) => {
    setLayout((cur) => ({ ...cur, ...p }));
    try {
      localStorage.setItem(key(cls), JSON.stringify({ ...kept(cls), ...p }));
    } catch {
      // Not remembered; still applied.
    }
  };
  return [cls, layout, patch];
}
