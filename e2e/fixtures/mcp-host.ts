import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";

/**
 * Test MCP Apps host (`AppBridge`) for `e2e/mcpapp.spec.ts`: renders the view
 * in an opaque-origin iframe (`sandbox="allow-scripts"`) under a strict
 * inline-only CSP matching T3 Code, forwarding tool calls to `callServer` and
 * recording host/view interactions on `window.chat` and `window.viewTools`.
 */

declare global {
  interface Window {
    callServer(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
    chat: { told: string[]; opened: string[]; modes: string[]; asking: number };
    drawCall(html: string, input: Record<string, unknown>, result: Record<string, unknown>, width?: number): Promise<void>;
    viewTools: { list(): Promise<string[]>; call(name: string, args: Record<string, unknown>): Promise<{ content: Array<{ type: string; text?: string; mimeType?: string; data?: string }>; isError?: boolean }> };
  }
}

const POLICY = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src blob:; object-src 'none'; base-uri 'none'; form-action 'none'";

window.chat = { told: [], opened: [], modes: [], asking: 0 };

window.drawCall = async (html, input, result, width = 760) => {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts allow-forms");
  frame.style.cssText = `display:block;width:${width}px;height:600px;border:0`;
  document.body.append(frame);
  const bridge = new AppBridge(null, { name: "e2e chat", version: "0" }, { serverTools: {}, openLinks: {}, updateModelContext: { text: {} } }, { hostContext: { displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"], theme: "dark", platform: "web" } });
  bridge.oncalltool = async (params) => {
    window.chat.asking++;
    try {
      return (await window.callServer(params.name, params.arguments ?? {})) as never;
    } finally {
      window.chat.asking--;
    }
  };
  bridge.onupdatemodelcontext = async ({ content }) => {
    window.chat.told.push(...(content ?? []).flatMap((c) => (c.type === "text" ? [c.text] : [])));
    return {};
  };
  bridge.onopenlink = async ({ url }) => {
    window.chat.opened.push(url);
    return {};
  };
  bridge.onrequestdisplaymode = async ({ mode }) => {
    window.chat.modes.push(mode);
    if (mode === "fullscreen") frame.style.height = "700px";
    bridge.setHostContext({ displayMode: mode, availableDisplayModes: ["inline", "fullscreen"], theme: "dark", platform: "web" });
    return { mode };
  };
  window.viewTools = {
    list: async () => (await bridge.listTools({})).tools.map((t) => t.name),
    call: async (name, args) => (await bridge.callTool({ name, arguments: args })) as never,
  };
  bridge.onsizechange = ({ height }) => {
    if (height && !window.chat.modes.includes("fullscreen")) frame.style.height = `${height}px`;
  };
  bridge.oninitialized = () => {
    void bridge.sendToolInput({ arguments: input });
    void bridge.sendToolResult(result as never);
  };
  await bridge.connect(new PostMessageTransport(frame.contentWindow!, frame.contentWindow!));
  frame.srcdoc = html.replace(/^<!doctype html>/i, `$&<meta http-equiv="Content-Security-Policy" content="${POLICY}">`);
};
