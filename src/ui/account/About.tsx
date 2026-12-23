import { AboutView } from "@platform/desktop/AboutView.tsx";
import type { AboutInfo } from "@platform/desktop/protocol.ts";
import { getJson } from "@platform/ui/fetch.ts";
import { useQuery } from "@tanstack/react-query";
import { UpdateLines, useUpdate } from "./Updates";

/** Settings' About (`?settings=about`), backed by `/api/about` and rendered by `@platform/desktop/AboutView.tsx`. */
export default function AboutSection() {
  const asked = useQuery({ queryKey: ["about"], queryFn: () => getJson<AboutInfo>("/api/about") });
  const update = useUpdate();
  return <AboutView about={asked.data} error={asked.error} serverLabel="Engine" updates={update && <UpdateLines update={update} />} />;
}
