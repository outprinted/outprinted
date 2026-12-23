import { expect } from "@playwright/test";
import { block, py } from "../src/cad/build123d/programs.testing";
import { models, open, seed, test } from "./page";

/**
 * A question a coding agent asks mid-turn, through the real server to the
 * agent's process and back: opencode's here is the fake ACP agent
 * (playwright.config.ts), which asks as opencode's question tool does and
 * says what it heard.
 */

const PLATE = py(`show(${block("length", 40, 10)})`, "# A plate\nlength = 80  # [20:1:200]");
const OPENCODE = { id: "acp/opencode", name: "opencode", about: "opencode on this machine.", models: [{ id: "acp/opencode/m1", name: "m1", label: "Model One", levels: [] }] };

test("an agent's question shows as a card in the chat, and the person's answer goes back to the agent, whose turn carries on", async ({ page }) => {
  await models(page, { agents: [OPENCODE] });
  const id = await seed(page, PLATE);
  await open(page, id);

  await page.getByPlaceholder(/Describe a part/).fill("question");
  await page.getByRole("button", { name: "Build", exact: true }).click();

  const card = page.getByRole("region", { name: "Question: Which keyboard?" });
  await expect(card.getByText("Which Magic Keyboard is the board from?")).toBeVisible();
  const send = card.getByRole("button", { name: "Send answer" });
  await card.getByRole("radio", { name: /Numpad/ }).click();
  await expect(card.getByRole("radio", { name: /Numpad/ })).toHaveAttribute("aria-checked", "true");
  await card.getByRole("textbox", { name: "Donor keyboard (other)" }).fill("the 2021 one");
  await send.click();

  // The agent heard it, the pick in the box with the words as opencode reads them, and its turn went on to its reply; the card reads the answer back as given, nothing left to send.
  await expect(page.getByText('heard {"action":"accept","content":{"q0":"Numpad","q0_custom":"Numpad (the 2021 one)"}}')).toBeVisible();
  await expect(card.getByText("Numpad", { exact: true })).toBeVisible();
  await expect(card.getByText("the 2021 one", { exact: true })).toBeVisible();
  await expect(send).toHaveCount(0);
});
