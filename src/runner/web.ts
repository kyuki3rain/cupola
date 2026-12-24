import type { Browser, Locator, Page } from "playwright";
import { t } from "../say.ts";
import { asRecord } from "./compare.ts";
import { type Driver, type Session, SetupError } from "./driver.ts";
import { startServer } from "./process.ts";

// Playwright is an optional dependency: only a web component needs it.
async function launch(): Promise<Browser> {
  let pw: typeof import("playwright");
  try {
    pw = await import("playwright");
  } catch {
    throw new SetupError(
      t(
        "Running web behaviors needs playwright (npm i -D playwright)",
        "web のふるまいを流すには playwright が要ります（npm i -D playwright）",
      ),
    );
  }
  try {
    return await pw.chromium.launch();
  } catch (e) {
    const first = (e instanceof Error ? e.message : String(e)).split("\n")[0];
    throw new SetupError(
      t(
        `The browser does not start (npx playwright install chromium): ${first}`,
        `ブラウザを起動できません（npx playwright install chromium）: ${first}`,
      ),
    );
  }
}

type Role = Parameters<Page["getByRole"]>[0];

/** How long something may take to come up, such as after an animation or an answer from a server. */
const COMES_UP_MS = 5000;

/**
 * `nth` tells apart things of the same name that can be seen, counted from 1 in page order. What
 * can be seen is waited for; only then is something that is there but hidden taken.
 */
async function find(page: Page, text: string, kinds: string[], nth = 1): Promise<Locator> {
  const places = kinds.map((kind) =>
    kind === "label"
      ? page.getByLabel(text, { exact: true })
      : kind === "placeholder"
        ? page.getByPlaceholder(text, { exact: true })
        : kind === "text"
          ? page.getByText(text, { exact: true })
          : page.getByRole(kind as Role, { name: text, exact: true }),
  );
  const until = Date.now() + COMES_UP_MS;
  for (;;) {
    for (const loc of places) {
      // The same words may also be in something closed, such as a dialog.
      const seen = loc.filter({ visible: true });
      if ((await seen.count()) >= nth) return seen.nth(nth - 1);
    }
    if (Date.now() > until) break;
    await page.waitForTimeout(100);
  }
  for (const loc of places) if ((await loc.count()) >= nth) return loc.nth(nth - 1);
  throw new Error(
    t(
      `"${text}" is not on the screen${nth > 1 ? ` ${nth} times` : ""}`,
      `画面に「${text}」が${nth > 1 ? ` ${nth} 個` : ""}見つかりません`,
    ),
  );
}

/** The first place the words can be seen; hidden ones, such as in a closed dialog, do not count. */
const visible = (page: Page, text: unknown) =>
  page.getByText(String(text), { exact: true }).filter({ visible: true }).first();

async function act(page: Page, action: Record<string, unknown>): Promise<void> {
  const [verb, arg] = Object.entries(action)[0] ?? [];
  if (verb === "click") {
    const [name, nth] = Array.isArray(arg) ? arg : [arg];
    if (nth !== undefined && !(Number.isInteger(nth) && nth > 0))
      throw new Error(
        t(
          "In click: [name, which], which is a number from 1",
          "click: [名前, 何番目] の何番目は、1 からの数です",
        ),
      );
    return (await find(page, String(name), ["button", "link", "text"], nth)).click();
  }
  if (verb === "check") return (await find(page, String(arg), ["checkbox", "label"])).check();
  if (verb === "uncheck") return (await find(page, String(arg), ["checkbox", "label"])).uncheck();
  if (verb === "fill") {
    const [field, value] = Array.isArray(arg) ? arg : [];
    return (await find(page, String(field), ["label", "placeholder", "textbox"])).fill(
      String(value ?? ""),
    );
  }
  if (verb === "press") return page.keyboard.press(String(arg));
  throw new Error(
    t(
      `Unknown action ${verb} (click / fill / check / uncheck / press)`,
      `知らない操作 ${verb}（click / fill / check / uncheck / press）`,
    ),
  );
}

/**
 * A web page through a browser: input is where to go and what to do there, output what can and
 * cannot be seen afterwards. A session is one browser context, so storage carries over.
 */
export function webDriver(command: string, cwd: string): Driver {
  let browser: Browser | undefined;
  return {
    async open(): Promise<Session> {
      browser ??= await launch();
      const server = await startServer(command, cwd);
      const context = await browser.newContext();
      const page = await context.newPage();
      let opened = false;
      return {
        async send(input) {
          const x = asRecord(input, "input");
          if (typeof x.goto === "string" || !opened) {
            await page.goto(server.url + (typeof x.goto === "string" ? x.goto : "/"));
            opened = true;
          }
          for (const a of (x.do ?? []) as unknown[])
            await act(page, asRecord(a, t("an action of input.do", "input.do の操作")));
          return page;
        },
        async check(expected) {
          const want = asRecord(expected, "output");
          const unknown = Object.keys(want).filter((k) => !["see", "not_see"].includes(k));
          if (unknown.length > 0)
            return t(
              `unknown keys in output: ${unknown.join(", ")} (see / not_see)`,
              `output に知らない項目 ${unknown.join(", ")}（see / not_see）`,
            );
          const out: string[] = [];
          for (const word of (want.see ?? []) as string[]) {
            try {
              await visible(page, word).waitFor({ state: "visible", timeout: 3000 });
            } catch {
              out.push(
                t(`"${word}" should be seen and is not`, `見えるはずの「${word}」が見えません`),
              );
            }
          }
          for (const word of (want.not_see ?? []) as string[]) {
            try {
              await visible(page, word).waitFor({ state: "hidden", timeout: 3000 });
            } catch {
              out.push(
                t(`"${word}" should not be seen and is`, `見えないはずの「${word}」が見えています`),
              );
            }
          }
          return out.length > 0 ? out.join("\n") : undefined;
        },
        async close() {
          await context.close();
          await server.stop();
        },
      };
    },
    async dispose() {
      await browser?.close();
    },
  };
}
