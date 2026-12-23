/**
 * Minimal ambient type definitions for the Electron main-process APIs used by
 * `electron.ts`, avoiding a heavy npm `electron` dependency in `pnpm-lock.yaml`
 * while preserving strict TypeScript checking.
 */
declare namespace NodeJS {
  interface ProcessVersions {
    readonly electron?: string;
  }
  interface Process {
    readonly resourcesPath?: string;
  }
}

declare module "electron" {
  export interface Rectangle {
    x: number;
    y: number;
    width: number;
    height: number;
  }

  export interface Display {
    workArea: Rectangle;
  }

  export interface NativeImage {
    setTemplateImage(option: boolean): void;
  }

  export const nativeImage: {
    createFromPath(path: string): NativeImage;
    createEmpty(): NativeImage;
  };

  export interface WebPreferences {
    contextIsolation?: boolean;
    nodeIntegration?: boolean;
    sandbox?: boolean;
  }

  export interface BrowserWindowConstructorOptions {
    width?: number;
    height?: number;
    x?: number;
    y?: number;
    minWidth?: number;
    minHeight?: number;
    title?: string;
    backgroundColor?: string;
    icon?: string | NativeImage;
    show?: boolean;
    titleBarStyle?: "default" | "hidden";
    titleBarOverlay?: boolean | { color?: string; symbolColor?: string; height?: number };
    trafficLightPosition?: { x: number; y: number };
    webPreferences?: WebPreferences;
  }

  export interface ShortcutDetails {
    target: string;
    cwd?: string;
    icon?: string;
    iconIndex?: number;
    appUserModelId?: string;
  }

  export interface HandlerDetails {
    url: string;
  }

  export type WindowOpenHandlerResponse =
    | { action: "deny" }
    | { action: "allow"; overrideBrowserWindowOptions?: BrowserWindowConstructorOptions };

  export interface Event {
    preventDefault(): void;
  }

  export interface WebContents {
    getURL(): string;
    setWindowOpenHandler(handler: (details: HandlerDetails) => WindowOpenHandlerResponse): void;
    on(event: "will-navigate", listener: (event: Event, url: string) => void): this;
    on(event: "did-create-window", listener: (window: BrowserWindow) => void): this;
    on(event: string, listener: (...args: unknown[]) => void): this;
  }

  export class BrowserWindow {
    static getFocusedWindow(): BrowserWindow | null;
    constructor(options?: BrowserWindowConstructorOptions);
    readonly webContents: WebContents;
    loadURL(url: string): Promise<void>;
    show(): void;
    focus(): void;
    restore(): void;
    destroy(): void;
    maximize(): void;
    isDestroyed(): boolean;
    isMinimized(): boolean;
    isMaximized(): boolean;
    getBounds(): Rectangle;
    getNormalBounds(): Rectangle;
    on(event: "closed" | "resize" | "move" | "maximize" | "unmaximize", listener: () => void): this;
    on(event: "close", listener: (event: Event) => void): this;
    once(event: "ready-to-show", listener: () => void): this;
  }

  export interface MenuItemConstructorOptions {
    label?: string;
    role?:
      | "undo"
      | "redo"
      | "cut"
      | "copy"
      | "paste"
      | "selectAll"
      | "reload"
      | "forceReload"
      | "toggleDevTools"
      | "resetZoom"
      | "zoomIn"
      | "zoomOut"
      | "togglefullscreen"
      | "minimize"
      | "zoom"
      | "close"
      | "front"
      | "services"
      | "hide"
      | "hideOthers"
      | "unhide";
    type?: "normal" | "separator" | "submenu" | "checkbox" | "radio";
    accelerator?: string;
    checked?: boolean;
    enabled?: boolean;
    visible?: boolean;
    submenu?: MenuItemConstructorOptions[];
    click?: () => void;
  }

  export class Menu {
    static buildFromTemplate(template: MenuItemConstructorOptions[]): Menu;
    static setApplicationMenu(menu: Menu | null): void;
  }

  export class Tray {
    constructor(image: NativeImage | string);
    setToolTip(toolTip: string): void;
    setContextMenu(menu: Menu | null): void;
    destroy(): void;
    isDestroyed(): boolean;
    on(event: "click", listener: () => void): this;
  }

  export class Notification {
    static isSupported(): boolean;
    constructor(options: { title: string; body: string });
    show(): void;
  }

  export const shell: {
    openExternal(url: string): Promise<void>;
    readShortcutLink(path: string): ShortcutDetails;
    writeShortcutLink(path: string, options: ShortcutDetails): boolean;
  };

  export const screen: {
    getAllDisplays(): Display[];
  };

  export const app: {
    setName(name: string): void;
    setAppUserModelId(id: string): void;
    setPath(name: "userData", path: string): void;
    getPath(name: "exe" | "userData"): string;
    readonly isPackaged: boolean;
    requestSingleInstanceLock(): boolean;
    setAsDefaultProtocolClient(protocol: string, path?: string, args?: string[]): boolean;
    whenReady(): Promise<void>;
    exit(exitCode?: number): void;
    on(event: "web-contents-created", listener: (event: Event, contents: WebContents) => void): void;
    on(event: "second-instance", listener: (event: Event, argv: string[], workingDirectory: string) => void): void;
    on(event: "open-url", listener: (event: Event, url: string) => void): void;
    on(event: "activate", listener: () => void): void;
    on(event: "window-all-closed", listener: () => void): void;
    on(event: "before-quit", listener: (event: Event) => void): void;
  };
}
