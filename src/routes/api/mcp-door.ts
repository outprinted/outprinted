import { byCommand, connectTool, disconnectTool, toolStates } from "@platform/agent/connect.ts";
import { outsideToolsReach } from "../../account/account";
import { tellCounts } from "../../account/counts";
import { askDesktopTelemetry, desktopApp, isDesktop, moveDesktop, turnDesktopReports } from "../../account/desktop";
import type { DoorAnswer } from "../../shared/door";
import { json } from "@platform/shared/response.ts";
import { changeSetup, connections, setup } from "../../store/setup";
import { handled } from "./-guard";

/**
 * Desktop setup and MCP door endpoint (`/api/mcp-door`): reports whether
 * external coding agents may reach `/api/mcp` (`outside`), and on the desktop
 * app (`isDesktop`) manages the first-run setup switches, one-click coding
 * agent config connection, Windows/WSL backend switching (`runs`), and what
 * the desktop app sends of its use (`reports`, `telemetry`).
 */
async function answer(request: Request): Promise<DoorAnswer> {
  if (!isDesktop()) {
    const s = setup();
    return { outside: outsideToolsReach(), ...(!s.agent ? { setup: { asked: true, agent: false, tools: s.tools } } : {}), ...(s.labs ? { labs: true } : {}) };
  }
  const s = setup();
  const desktop = await desktopApp();
  const runs = desktop?.runs;
  return {
    outside: outsideToolsReach(),
    setup: { asked: s.asked, agent: s.agent, tools: s.tools, ...(s.starAsked ? { starAsked: s.starAsked } : {}) },
    ...(s.labs ? { labs: true } : {}),
    door: {
      address: mcpAt(request),
      tools: toolStates(connections),
    },
    ...(runs && runs.places.length > 1 ? { runs } : {}),
    ...(desktop?.reports ? { reports: desktop.reports.on } : {}),
    ...(desktop?.telemetry ? { telemetry: desktop.telemetry } : {}),
  };
}

/** The MCP server's address as the person's tools reach it: the one the desktop's launcher names (APP_ADDRESS, src/server.ts), else the page's. */
function mcpAt(request: Request): string {
  return `${process.env.APP_ADDRESS?.trim() || new URL(request.url).origin}/api/mcp`;
}

/** A POST's body, as far as it is one. */
type Asked = { do?: unknown; tool?: unknown; command?: unknown; asked?: unknown; agent?: unknown; tools?: unknown; starAsked?: unknown; on?: unknown; told?: unknown };

/** A version of the app's command, as npm has one. */
const VERSION = /^\d+\.\d+\.\d+$/;

async function act(body: Asked, request: Request): Promise<Response> {
  const off = async () => json({ ...(await answer(request)), error: 'Turn on "My own coding agents over MCP" first.' }, 409);
  const address = mcpAt(request);
  switch (body.do) {
    case "setup": {
      if ([body.agent, body.tools].some((v) => v !== undefined && typeof v !== "boolean") || [body.asked, body.starAsked].some((v) => v !== undefined && v !== true)) break;
      const { agent, tools, asked, starAsked } = body as { agent?: boolean; tools?: boolean; asked?: true; starAsked?: true };
      changeSetup((s) => ({ ...s, ...(asked ? { asked } : {}), ...(agent !== undefined ? { agent } : {}), ...(tools !== undefined ? { tools } : {}), ...(starAsked ? { starAsked } : {}) }));
      return json(await answer(request));
    }
    case "connect": {
      // The version alone is asked for, never what to run: a tool runs what its configuration says.
      if (typeof body.tool !== "string" || (body.command !== undefined && !(typeof body.command === "string" && VERSION.test(body.command)))) break;
      if (!setup().tools) return off();
      connectTool(body.tool, typeof body.command === "string" ? byCommand(body.command) : { url: address }, connections);
      return json(await answer(request));
    }
    case "disconnect": {
      if (typeof body.tool !== "string") break;
      const { left } = disconnectTool(body.tool, connections);
      return json({ ...(await answer(request)), ...(left ? { left } : {}) });
    }
    case "runs": {
      const runs = (await desktopApp())?.runs;
      const to = runs?.places.find((p) => p.id === body.on);
      if (!runs || !to) break;
      await moveDesktop(to.id);
      return json({ ...(await answer(request)), runs: { ...runs, on: to.id, title: to.title } });
    }
    case "reports": {
      if (typeof body.on !== "boolean" || !(await desktopApp())?.reports) break;
      await turnDesktopReports(body.on);
      return json(await answer(request));
    }
    case "telemetry": {
      const said = typeof body.on === "boolean" ? { on: body.on } : body.told === true ? { told: true as const } : undefined;
      if (!said || !(await desktopApp())?.telemetry) break;
      // What was done until now was under what the person had said before: uncounted, where they were not told.
      await tellCounts();
      await askDesktopTelemetry(said);
      return json(await answer(request));
    }
    case "labs": {
      if (typeof body.on !== "boolean") break;
      const on = body.on;
      changeSetup((s) => {
        const { labs: _, ...rest } = s;
        return on ? { ...rest, labs: true } : rest;
      });
      return json(await answer(request));
    }
  }
  return json({ error: "do is setup with asked, agent, tools or starAsked; connect or disconnect with a tool, to connect it by the app's command its version too; runs on a place; reports on true or false; telemetry on true or false, or told; or labs on true or false" }, 400);
}

export const HANDLERS = handled({
  GET: async ({ request }) => json(await answer(request)),
  POST: async ({ request }) => {
    const body = (await request.json().catch(() => null)) as Asked | null;
    if (!isDesktop()) {
      if (body?.do === "setup" && typeof body.agent === "boolean" && body.tools === undefined && body.asked === undefined) {
        changeSetup((s) => ({ ...s, agent: body.agent as boolean }));
        return json(await answer(request));
      }
      if (body?.do === "labs") {
        if (typeof body.on !== "boolean") return json({ error: "labs expects on: true or false" }, 400);
        const on = body.on;
        changeSetup((s) => {
          const { labs: _, ...rest } = s;
          return on ? { ...rest, labs: true } : rest;
        });
        return json(await answer(request));
      }
      return json({ error: "nothing is set up here" }, 404);
    }
    try {
      return await act(body ?? {}, request);
    } catch (e) {
      return json({ ...(await answer(request)), error: (e as Error).message }, 422);
    }
  },
});
