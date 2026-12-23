/** Every environment variable of the app's own that its code reads, and what it is (src/rules.test.ts holds the list to the code). A new one needs a user today: else it is a constant. */
declare namespace NodeJS {
  interface ProcessEnv {
    /** The app's address as the person's tools reach it, when a launcher holds another in front of the server. Set by the desktop app. */
    APP_ADDRESS?: string;
    /** `off` makes nothing ahead of an ask: the tests set it. */
    APP_AHEAD?: string;
    /** The commit a build is made from, written into it. Set by the runtime pack's build. */
    APP_COMMIT?: string;
    /** Where the server asks its desktop launcher for its version and update. Set by the desktop app. */
    APP_DESKTOP?: string;
    /** The documents' folder (default `.cad`, whatever the app is called). */
    APP_DOCS?: string;
    /** Set, the dev server shows no error overlay and keeps idle connections: the browser tests set it. */
    APP_E2E?: string;
    /** The port of the browser tests' second server. */
    APP_E2E_OWN_PORT?: string;
    /** The port of the browser tests' server. */
    APP_E2E_PORT?: string;
    /** The port of the browser tests' stand-in for the site (e2e/site.ts). */
    APP_E2E_SITE_PORT?: string;
    /** The engine's folder, where it keeps its socket and, for an hour after it was last used, its cached geometry. Set by the desktop app. */
    APP_ENGINE_FOLDER?: string;
    /** More host names the server answers to, comma-separated, a leading dot for a name and every name under it (a tailnet's). Set in .env. */
    APP_HOSTS?: string;
    /** The address the links an outside agent is given open the app at, where it reached the server at this machine's own (a tailnet's, for a phone). Set in .env. */
    APP_LINKS?: string;
    /** The largest project a document may save, in MiB (default 128; a runtime pack's is 1024). */
    APP_MAX_PROJECT_MB?: string;
    /** The folder the server takes for its checkout, whose `.cache` holds the engine, build123d and OrcaSlicer. Set by a runtime pack. */
    APP_ROOT?: string;
    /** The site the app signs in to, publishes on and finds kits on (default `https://` and the brand's domain): the tests set a stand-in's. */
    APP_SITE?: string;
    /** `win-64` sets up and packs Windows' build on Linux. */
    APP_SYSTEM?: string;
    /** The home network behind Windows' NAT, for reading the printer: each network's address and prefix, comma-separated. Set by scripts/printer-env.sh. */
    BAMBU_LAN?: string;
    /** Bambu Studio's settings file, for reading the printer. Set by scripts/printer-env.sh. */
    BAMBU_STUDIO?: string;
  }
}
