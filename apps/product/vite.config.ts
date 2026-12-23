import { workbench } from "../../scripts/vite.ts";

/** The product app, built and served from its folder: the framework's config, handed this folder (scripts/vite.ts). */
export default workbench(import.meta.dirname);
