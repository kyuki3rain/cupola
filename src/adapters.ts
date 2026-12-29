/**
 * ケースと PR の置き場所を差し替えるための約束。Cupola と Bessemer が同じファイルを使う（説明は shared/adapters.md）。
 * 道具の核は Cases と Pulls だけを知り、GitHub か、Notion か、ほかの人が書いたコマンドかを知らない。
 */
import { spawnSync } from "node:child_process";

/** 置き場所が断ったか、つながらない。message は、そのまま人に見せる。 */
export class Refused extends Error {}

/** 人が欲しいもの一つ。GitHub の Issue、Jira のチケット、Notion のページにあたる。 */
export interface Case {
  /** 英数字とハイフン。エピックの名前と枝の名前に入る。 */
  id: string;
  title: string;
  /** 人が開ける住所。どこのケースかも、これで見分ける。手元のファイルなら無い。 */
  url?: string;
}
export interface CaseText extends Case {
  /** `# 題名` から始まる中身。 */
  text: string;
  open: boolean;
  /** 後から書き足されたもの。古い順。 */
  comments?: { by: string; at: string; text: string }[];
}
export interface Cases {
  /** まだ終わっていないもの。 */
  list(): Case[];
  read(id: string): CaseText;
  add(text: string): Case;
  /** 解決したので閉じる。もう閉じていれば何もしない。 */
  close(id: string, note: string): void;
}

/** 枝をベースブランチに入れる頼み。GitHub の PR、GitLab の MR にあたる。一つの枝に一つ。 */
export interface Pull {
  state: "open" | "merged" | "closed";
  /** 相手の側で見えている、枝の先頭のコミット。 */
  head: string;
  url?: string;
  /** 今は入れられない訳（検査が終わっていない、レビューが要る、など）。 */
  blocked?: string;
}
export interface Pulls {
  /** その枝の頼み。無ければ undefined。 */
  read(branch: string): Pull | undefined;
  /** 作る。もう開いていれば、題名と本文を新しくする。 */
  open(ask: { branch: string; base: string; title: string; body: string }): Pull;
  /** `head` のまま変わっていなければ、ベースブランチに入れる。 */
  merge(ask: { branch: string; head: string; message: string }): void;
}

const CASE_ID = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
export const isCaseId = (id: string) => CASE_ID.test(id);
export const titleIn = (text: string) => /^#\s+(.+)$/m.exec(text.trimStart().split("\n")[0] ?? "")?.[1]?.trim();

// ---- 人が書いたコマンドを、アダプターとして使う

type Json = Record<string, unknown>;
/** `<コマンド> <操作>` を動かす。渡すものは標準入力の JSON、答えは標準出力の JSON。断る時は 0 以外で終わり、訳を標準エラーに書く。 */
function ask(command: string, cwd: string, op: string, input: Json): unknown {
  const r = spawnSync("sh", ["-c", `${command} "$@"`, "sh", op], { cwd, encoding: "utf8", input: JSON.stringify(input), maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Refused(`${command} の ${op} が失敗しました\n${(r.stderr || r.stdout || String(r.error ?? "")).trim()}`);
  try {
    return r.stdout.trim() === "" ? null : JSON.parse(r.stdout);
  } catch {
    throw new Refused(`${command} の ${op} の答えが JSON ではありません: ${r.stdout.trim().slice(0, 200)}`);
  }
}
const bad = (command: string, op: string, what: string): never => {
  throw new Refused(`${command} の ${op} の答えが約束と違います: ${what}`);
};

export function commandCases(command: string, cwd: string): Cases {
  const checked = <T extends Case>(op: string, x: unknown): T => {
    const c = (x ?? {}) as Partial<T>;
    if (typeof c.id !== "string" || !isCaseId(c.id)) bad(command, op, `id は英数字とハイフンの文字列にしてください（${JSON.stringify(c.id)}）`);
    if (typeof c.title !== "string") bad(command, op, "title がありません");
    if (typeof c.url !== "string" || !/^\S+$/.test(c.url)) bad(command, op, "url がありません");
    return c as T;
  };
  return {
    list: () => {
      const all = ask(command, cwd, "cases.list", {});
      return Array.isArray(all) ? all.map((x) => checked<Case>("cases.list", x)) : bad(command, "cases.list", "並びではありません");
    },
    read: (id) => {
      const c = checked<CaseText>("cases.read", ask(command, cwd, "cases.read", { id }));
      if (typeof c.text !== "string" || typeof c.open !== "boolean") bad(command, "cases.read", "text と open が要ります");
      return c;
    },
    add: (text) => checked("cases.add", ask(command, cwd, "cases.add", { title: titleIn(text) ?? "", text })),
    close: (id, note) => void ask(command, cwd, "cases.close", { id, note }),
  };
}

export function commandPulls(command: string, cwd: string): Pulls {
  const checked = (op: string, x: unknown): Pull => {
    const p = (x ?? {}) as Partial<Pull>;
    if (!["open", "merged", "closed"].includes(p.state ?? "")) bad(command, op, "state は open、merged、closed のどれかです");
    if (typeof p.head !== "string") bad(command, op, "head（先頭のコミット）がありません");
    return p as Pull;
  };
  return {
    read: (branch) => {
      const p = ask(command, cwd, "pulls.read", { branch });
      return p === null ? undefined : checked("pulls.read", p);
    },
    open: (a) => checked("pulls.open", ask(command, cwd, "pulls.open", a)),
    merge: (a) => void ask(command, cwd, "pulls.merge", a),
  };
}

// ---- GitHub（gh を使う）

/** https、ssh、`host:owner/name` のどれからでも、owner/name を取る。 */
export const slugOf = (url: string) => /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1];

function github(cwd: string) {
  const origin = spawnSync("git", ["config", "--get", "remote.origin.url"], { cwd, encoding: "utf8" }).stdout.trim();
  const slug = slugOf(origin);
  if (!slug) throw new Refused(`${cwd} の origin から、GitHub のリポジトリが分かりません`);
  const api = <T>(method: string, path: string, body?: Json): T => {
    const args = ["api", "--method", method, `repos/${slug}${path}`, ...(body ? ["--input", "-"] : [])];
    const r = spawnSync("gh", args, { cwd, encoding: "utf8", input: body ? JSON.stringify(body) : "", maxBuffer: 1 << 28 });
    if (r.error) throw new Refused("GitHub を使うには gh が要ります（gh auth login まで）");
    if (r.status !== 0) {
      let why = r.stderr.trim();
      try {
        const j = JSON.parse(r.stdout) as { message?: string; errors?: { message?: string }[] };
        why = [j.message, ...(j.errors ?? []).map((e) => e.message)].filter(Boolean).join(": ") || why;
      } catch {}
      throw new Refused(`GitHub（${slug}）: ${why}`);
    }
    return (r.stdout.trim() ? JSON.parse(r.stdout) : undefined) as T;
  };
  const all = <T>(path: string): T[] => {
    const out: T[] = [];
    for (let page = 1; ; page++) {
      const some = api<T[]>("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      out.push(...some);
      if (some.length < 100) return out;
    }
  };
  return { slug, api, all };
}

interface Issue {
  number: number;
  title: string;
  body: string | null;
  state: string;
  html_url: string;
  pull_request?: unknown;
}
export function githubCases(cwd: string): Cases {
  const { api, all } = github(cwd);
  const told = (i: Issue): Case => ({ id: String(i.number), title: i.title, url: i.html_url });
  const issue = (id: string) => {
    if (!/^\d+$/.test(id)) throw new Refused(`GitHub のケースは番号です: ${id}`);
    const i = api<Issue>("GET", `/issues/${id}`);
    if (i.pull_request) throw new Refused(`#${id} は Issue ではなく PR です`);
    return i;
  };
  return {
    list: () => all<Issue>("/issues?state=open&direction=asc").filter((i) => !i.pull_request).map(told),
    read: (id) => {
      const i = issue(id);
      const body = (i.body ?? "").replaceAll("\r\n", "\n").trim();
      const comments = all<{ user: { login: string } | null; created_at: string; body: string }>(`/issues/${id}/comments`);
      return {
        ...told(i),
        open: i.state === "open",
        text: titleIn(body) === i.title ? body : `# ${i.title}\n\n${body}`.trim(),
        comments: comments.map((c) => ({ by: c.user?.login ?? "?", at: c.created_at, text: c.body })),
      };
    },
    add: (text) => {
      const title = titleIn(text);
      if (!title) throw new Refused("ケースの1行目は「# 題名」にしてください");
      return told(api<Issue>("POST", "/issues", { title, body: text.trimStart().split("\n").slice(1).join("\n").trim() }));
    },
    close: (id, note) => {
      if (issue(id).state !== "open") return;
      api("POST", `/issues/${id}/comments`, { body: note });
      api("PATCH", `/issues/${id}`, { state: "closed", state_reason: "completed" });
    },
  };
}

interface PullJson {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  state: string;
  draft?: boolean;
  merged_at: string | null;
  mergeable_state?: string;
  updated_at?: string;
  head: { sha: string };
}
/** 道具が書く所。この外に人が書いたものは残す。 */
const PART = /<!-- cupola -->[\s\S]*<!-- \/cupola -->/;
export function githubPulls(cwd: string): Pulls {
  const { slug, api, all } = github(cwd);
  const find = (branch: string): PullJson | undefined => {
    const some = api<PullJson[]>("GET", `/pulls?state=all&head=${encodeURIComponent(`${slug.split("/")[0]}:${branch}`)}`);
    const one = some.find((p) => p.state === "open") ?? some.find((p) => p.merged_at) ?? some[0];
    return one && api<PullJson>("GET", `/pulls/${one.number}`);
  };
  const blockedBy = (p: PullJson): string | undefined => {
    const runs = api<{ check_runs: { name: string; status: string; conclusion: string | null }[] }>("GET", `/commits/${p.head.sha}/check-runs?per_page=100`).check_runs;
    const old = api<{ statuses: { context: string; state: string }[] }>("GET", `/commits/${p.head.sha}/status`).statuses;
    const wait = [...runs.filter((r) => r.status !== "completed").map((r) => r.name), ...old.filter((s) => s.state === "pending").map((s) => s.context)];
    const fell = [...runs.filter((r) => ["failure", "timed_out", "cancelled", "action_required"].includes(r.conclusion ?? "")).map((r) => r.name), ...old.filter((s) => ["failure", "error"].includes(s.state)).map((s) => s.context)];
    if (fell.length) return `検査が通っていません: ${fell.join("、")}`;
    if (wait.length) return `検査が終わっていません: ${wait.join("、")}`;
    // 送った直後は、検査がまだ一つも並んでいない。
    const checks = () => spawnSync("git", ["ls-tree", "--name-only", p.head.sha, ".github/workflows/"], { cwd, encoding: "utf8" }).stdout.trim() !== "";
    if (runs.length + old.length === 0 && Date.now() - Date.parse(p.updated_at ?? "") < 60_000 && checks()) return "検査が始まるのを待っています";
    if (p.draft) return "下書きのままです";
    if (p.mergeable_state === "dirty") return "ベースブランチとぶつかっています";
    if (p.mergeable_state === "behind") return "ベースブランチが先へ進んでいます";
    if (p.mergeable_state === "blocked") return "リポジトリの決まりで止まっています（必須のレビューや検査など）";
    if (p.mergeable_state === "unknown") return "GitHub が、入れられるかをまだ調べています";
    return undefined;
  };
  const told = (p: PullJson): Pull => {
    const state = p.merged_at ? "merged" : p.state === "open" ? "open" : "closed";
    // push の直後は、入れられるかを GitHub が調べ終わるまで少しかかる。
    for (let n = 0; state === "open" && p.mergeable_state === "unknown" && n < 5; n++) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      p = api<PullJson>("GET", `/pulls/${p.number}`);
    }
    const blocked = state === "open" ? blockedBy(p) : undefined;
    return { state, head: p.head.sha, url: p.html_url, ...(blocked ? { blocked } : {}) };
  };
  return {
    read: (branch) => {
      const p = find(branch);
      return p && told(p);
    },
    open: ({ branch, base, title, body }) => {
      const part = `<!-- cupola -->\n${body.trim()}\n<!-- /cupola -->`;
      const p = find(branch);
      if (p?.state !== "open") return told(api<PullJson>("POST", "/pulls", { title, head: branch, base, body: part }));
      const was = (p.body ?? "").replaceAll("\r\n", "\n");
      const now = PART.test(was) ? was.replace(PART, () => part) : `${part}\n\n${was}`.trim();
      return told(now === was && p.title === title ? p : api<PullJson>("PATCH", `/pulls/${p.number}`, { title, body: now }));
    },
    merge: ({ branch, head, message }) => {
      const p = find(branch);
      if (!p) throw new Refused(`${branch} の PR がありません`);
      // 決まりで merge commit を作れないリポジトリでは、許されているやり方で入れる。
      const can = api<{ allow_merge_commit?: boolean; allow_squash_merge?: boolean }>("GET", "");
      const how = can.allow_merge_commit !== false ? "merge" : can.allow_squash_merge !== false ? "squash" : "rebase";
      const [title, ...rest] = message.split("\n");
      api("PUT", `/pulls/${p.number}/merge`, { sha: head, merge_method: how, ...(how === "rebase" ? {} : { commit_title: `${title} (#${p.number})`, commit_message: rest.join("\n").trim() }) });
    },
  };
}
