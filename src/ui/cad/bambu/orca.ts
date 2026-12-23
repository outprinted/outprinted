import { PrinterIcon } from "lucide-react";
import { BAMBU_EXPORT } from "../../../cad/print/formats";
import { BAMBU_LAB } from "../../../cad/print/printers";
import type { PageOpener } from "../../workbench/exports";

/**
 * "Open in OrcaSlicer" opener, for a printer of any make but Bambu Lab's:
 * `orcaslicer://open?file=` and the download's address, encoded once, which
 * OrcaSlicer downloads from any site (its Downloader.cpp) and names by the
 * download's Content-Disposition, the address naming no file of its own.
 */
export const OPEN_IN_ORCASLICER: PageOpener = {
  name: "Open in OrcaSlicer",
  icon: PrinterIcon,
  explain: "OrcaSlicer downloads the 3MF into its downloads folder and opens it as a project, with your printer's settings.",
  export: BAMBU_EXPORT.id,
  link: (address) => `orcaslicer://open?file=${encodeURIComponent(address)}`,
  needs: () => ({
    app: "OrcaSlicer",
    from: "https://github.com/OrcaSlicer/OrcaSlicer/releases",
    unless: "On Linux the link reaches OrcaSlicer only where a desktop entry hands it orcaslicer:// links, which its AppImage adds none of.",
  }),
  command: { name: "orca", description: "Open in OrcaSlicer, as Export does" },
  opens: (make) => make !== BAMBU_LAB,
};
