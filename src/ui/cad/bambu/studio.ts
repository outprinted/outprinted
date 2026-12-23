import { PrinterIcon } from "lucide-react";
import { BAMBU_EXPORT } from "../../../cad/print/formats";
import { BAMBU_LAB } from "../../../cad/print/printers";
import type { PageOpener } from "../../workbench/exports";

const onMac = () => /Macintosh|Mac OS X/.test(navigator.userAgent);

/**
 * "Open in Bambu Studio" opener, for a Bambu Lab printer: builds the platform-specific URL scheme
 * (`bambustudioopen://` on macOS, `bambustudio://open?file=` elsewhere)
 * with double-encoded download URL and `.3mf` filename.
 */
export const OPEN_IN_BAMBU_STUDIO: PageOpener = {
  name: "Open in Bambu Studio",
  icon: PrinterIcon,
  explain: "Bambu Studio downloads the Bambu 3MF and opens it as a project. It asks first, as for any file not from MakerWorld.",
  export: BAMBU_EXPORT.id,
  link: (address, name) => `${onMac() ? "bambustudioopen://" : "bambustudio://open?file="}${encodeURIComponent(address)}&name=${encodeURIComponent(name)}`,
  needs: () => ({
    app: "Bambu Studio",
    from: "https://bambulab.com/en/download/studio",
    ...(onMac() ? {} : { unless: "While it is open, its “Keep only one Bambu Studio instance” setting, if on, ignores the link." }),
  }),
  command: { name: "bambu", description: "Open in Bambu Studio, as Export does" },
  opens: (make) => make === BAMBU_LAB,
};
