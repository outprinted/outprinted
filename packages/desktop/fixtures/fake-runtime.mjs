// A runtime for the desktop's tests (runtime.test.ts, launcher.test.ts): answers /health with 200 (after
// HEALTH_DELAY_MS, as a slow first start does); while the file HEALTH_REFUSED_WHILE names is there, 503 with its words as
// the server's `errors`, as a server that cannot start its work does; /env with what it was started with, /stats with the health requests it
// took and those cut short; as an app's server answers the shell, what the person chose that goes with them
// (/chosen, fixtures/app.ts `carry`: read, and set by a POST of it); and ends drained as
// a server the shell stops does (sidecar.ts `stopTree`): on SIGTERM, and on Windows on its stdin's end, writing which into DRAINED_FILE
// where one is named. And ends as such a server ends with the launcher that started it:
// elsewhere once its parent is another, as a launcher killed outright leaves it, so a test
// that kills its launcher leaves nothing running. Its pid is written into FAKES_DIR where one is named, for the
// test file to tell that none outlived it. With OUTLIVES_PARENT, a runtime that does not end so (an earlier build's).
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

const stats = { health: 0, aborted: 0 };
let chosen = {};
const delay = Number(process.env.HEALTH_DELAY_MS ?? 0);

const server = NodeHttp.createServer((request, response) => {
  if (request.url === "/health") {
    const refused = process.env.HEALTH_REFUSED_WHILE;
    if (refused && NodeFS.existsSync(refused)) {
      return void response.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, errors: [NodeFS.readFileSync(refused, "utf8")] }));
    }
    stats.health += 1;
    response.on("close", () => {
      if (!response.writableFinished) stats.aborted += 1;
    });
    setTimeout(() => response.writeHead(200).end("ok"), delay);
  } else if (request.url === "/chosen") {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.method === "POST") chosen = JSON.parse(body);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(chosen));
    });
  } else if (request.url === "/env") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ env: process.env, cwd: process.cwd(), pid: process.pid }));
  } else if (request.url === "/stats") {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(stats));
  } else {
    response.writeHead(404).end();
  }
});
server.listen(Number(process.env.PORT), process.env.HOST);
const drained = (how) => {
  if (process.env.DRAINED_FILE) NodeFS.writeFileSync(process.env.DRAINED_FILE, how);
  server.close(() => process.exit(0));
};
process.on("SIGTERM", () => drained("SIGTERM"));
if (process.env.FAKES_DIR) NodeFS.writeFileSync(`${process.env.FAKES_DIR}/${process.pid}`, "");
if (process.platform !== "win32" && !process.env.OUTLIVES_PARENT) {
  const parent = process.ppid;
  setInterval(() => process.ppid !== parent && drained("parent gone"), 500).unref();
}
// On Windows alone, a pipe's end, not NUL's, which ends at once.
if (process.platform === "win32" && (NodeFS.fstatSync(0).mode & 0o170000) === 0o010000) {
  process.stdin.once("end", () => drained("stdin"));
  process.stdin.resume();
}
