import { t } from "../say.ts";
import { asRecord, differences } from "./compare.ts";
import type { Driver, Session } from "./driver.ts";
import { startServer } from "./process.ts";

interface Request {
  method?: string;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
}

/** HTTP: input is a request, output the response's status, body and headers. */
export function httpDriver(command: string, cwd: string): Driver {
  return {
    async open(): Promise<Session> {
      const server = await startServer(command, cwd);
      return {
        async send(input) {
          const req = asRecord(input, "input") as unknown as Request;
          if (typeof req.path !== "string")
            throw new Error(t("input.path is missing", "input.path がありません"));
          const headers: Record<string, string> = { ...req.headers };
          let body: string | undefined;
          if (req.body !== undefined) {
            body = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
            if (typeof req.body !== "string") headers["content-type"] ??= "application/json";
          }
          const res = await fetch(server.url + req.path, {
            method: req.method ?? "GET",
            headers,
            ...(body === undefined ? {} : { body }),
          });
          const text = await res.text();
          let parsed: unknown = text;
          try {
            parsed = text === "" ? undefined : JSON.parse(text);
          } catch {}
          return { status: res.status, body: parsed, headers: Object.fromEntries(res.headers) };
        },
        async check(expected, actual) {
          const want = asRecord(expected, "output");
          const got = { ...(actual as Record<string, unknown>) };
          if (want.headers) {
            // Only the headers the example names, looked up the way HTTP compares them.
            const all = got.headers as Record<string, string>;
            const named = Object.keys(asRecord(want.headers, "output.headers"));
            got.headers = Object.fromEntries(named.map((k) => [k, all[k.toLowerCase()]]));
          }
          return differences(want, got, ["status", "body", "headers"]);
        },
        close: () => server.stop(),
      };
    },
    async dispose() {},
  };
}
