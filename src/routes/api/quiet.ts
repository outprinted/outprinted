import { quietRoutes } from "@platform/desktop/quiet.ts";
import { isDesktop } from "../../account/desktop";
import { handled } from "./-guard";

/** `/api/quiet` route for automatic desktop updates (`@platform/desktop/quiet.ts`). */
export const HANDLERS = handled(quietRoutes(isDesktop));
