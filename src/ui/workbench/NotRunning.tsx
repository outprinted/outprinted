import { DesktopOverlay } from "@platform/desktop/NotRunning.tsx";
import { useDoor } from "../account/door";
import { CountsNotice } from "../account/Privacy";
import { setUpdate, UpdateNotice } from "../account/Updates";

/** The page's address parameter of the Settings section open (`src/ui/account/settingsOpen.ts`), which goes with it to the other side. */
const SETTINGS = "settings";

/** The page loaded on the other side, once moved: the same part where it is there, else the part changed last, Settings open again on its section where it was. */
async function goThere() {
  const address = new URLSearchParams(window.location.search);
  const here = address.get("session");
  const settings = address.get(SETTINGS);
  const parts = (await fetch("/api/sessions").then((r) => r.json(), () => [])) as unknown;
  const there = Array.isArray(parts) ? (parts as Array<{ id?: string; updatedAt?: number }>) : [];
  const to = there.find((p) => p.id === here)?.id ?? [...there].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]?.id;
  const next = new URLSearchParams(to ? { session: to } : {});
  if (settings !== null) next.set(SETTINGS, settings);
  window.location.assign(`/${next.size ? `?${next}` : ""}`);
}

/** Desktop disconnect/updating/moving overlay wired to `/api/mcp-door` and part navigation (`@platform/desktop/NotRunning.tsx`), over what there is to say of the app's updates (`../account/Updates.tsx`), or of what it counts (`../account/Privacy.tsx`). */
export function NotRunning({ lost }: { lost: boolean }) {
  const door = useDoor().data;
  // A server whose door answered with no setup is none the desktop app started; null (unreachable, e.g. mid-move) is treated as desktop so the launcher overlay still listens.
  const desktop = door === null || !!door?.setup;
  return (
    <>
      <UpdateNotice otherwise={<CountsNotice />} />
      <DesktopOverlay lost={lost} desktop={desktop} currentPlace={door?.runs?.title} onMoved={goThere} onUpdate={setUpdate} />
    </>
  );
}
