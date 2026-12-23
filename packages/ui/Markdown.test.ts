import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown";
import { LinkedFiles } from "./Response";

/** What a page with the project's main.py and one picture draws of `text`. */
const drawn = (text: string) => {
  const asked: string[] = [];
  const page = (address: string) => {
    asked.push(address);
    return /main\.py|fit\.png/.test(address) ? { url: `/file/${address.split("/").pop()}`, open: () => {} } : undefined;
  };
  const html = renderToStaticMarkup(createElement(LinkedFiles.Provider, { value: page, children: createElement(Markdown, { text }) }));
  return { html, asked: asked.filter(Boolean) };
};

describe("links and pictures in a text", () => {
  it("lead to the page's own file where one names it, as an agent writes where it left it", () => {
    const { html, asked } = drawn("I changed [main.py](file:///home/me/docs/workspaces/a%20b/main.py) and [`fit`](<assets/my main.py:12>).");
    expect(asked).toEqual(["file:///home/me/docs/workspaces/a%20b/main.py", "assets/my%20main.py:12"]);
    expect(html).toMatch(/<a href="\/file\/main\.py"[^>]*>main\.py<\/a>/);
    expect(html).toContain("<code");
    expect(html).not.toContain("blocked");
  });

  it("show the page's own picture", () => {
    const { html, asked } = drawn('![The fit](images/fit.png "Fit")');
    expect(asked).toEqual(["images/fit.png"]);
    expect(html).toMatch(/<img src="\/file\/fit\.png" alt="The fit" title="Fit"/);
  });

  it("are their words alone where the page has no such file, or the address is still being written", () => {
    for (const text of ["See [the notes](file:///etc/hosts).", "See [the notes](../other.md).", "See ![the notes](other.png).", "See [the notes](https://exam"]) {
      const { html } = drawn(text);
      expect(html, text).toContain("the notes");
      expect(html, text).not.toMatch(/<a |<img|blocked/);
    }
  });

  it("go where they say on the web and on this site, and nowhere a script would run", () => {
    expect(drawn("[docs](https://example.com/docs)").html).toContain('<a href="https://example.com/docs" target="_blank"');
    expect(drawn("[mail](mailto:me@example.com)").html).toContain('<a href="mailto:me@example.com" target="_blank"');
    expect(drawn("[report](/reports/1)").html).toContain('<a href="/reports/1" target="_blank"');
    expect(drawn("![plate](https://example.com/plate.png)").html).toContain('<img src="https://example.com/plate.png"');
    for (const address of ["javascript:alert(1)", "data:text/html,<b>x</b>", "//example.com/x", "vbscript:x"]) {
      expect(drawn(`[x](<${address}>)`).html, address).not.toMatch(/<a /);
    }
  });
});
