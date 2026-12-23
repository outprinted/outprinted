import { aboutRoute } from "@platform/desktop/about.ts";
import { appCommit } from "../shared/env";
import { desktopApp } from "./desktop";

/** About's server half (`/api/about`), delegating to `@platform/desktop/about.ts`. */
export const ABOUT = aboutRoute({ version: appCommit, desktop: desktopApp });
