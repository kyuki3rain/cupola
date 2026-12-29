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
  /** その訳が、待てば済むものか。検査の途中など。 */
  wait?: boolean;
}
export interface Pulls {
  /** その枝を、そのベースブランチに入れる頼み。無ければ undefined。 */
  read(ask: { branch: string; base: string }): Pull | undefined;
  /** 作る。もう開いていれば、題名と本文を新しくする。その `head` でもう入っていれば、それを返す。`head` は、今送った先頭。 */
  open(ask: { branch: string; base: string; head: string; title: string; body: string }): Pull;
  /** 先頭が `head` のままなら、ベースブランチに入れる。変わっていれば断る。 */
  merge(ask: { branch: string; base: string; head: string; message: string }): void;
}

const originOf = (repo: string) => (spawnSync("git", ["config", "--get", "remote.origin.url"], { cwd: repo, encoding: "utf8" }).stdout ?? "").trim();
const CASE_ID = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
export const isCaseId = (id: string) => CASE_ID.test(id);
export const titleIn = (text: string) => /^#\s+(.+)$/m.exec(text.trimStart().split("\n")[0] ?? "")?.[1]?.trim();

// ---- 人が書いたコマンドを、アダプターとして使う

type Json = Record<string, unknown>;
/**
 * `<コマンド> <操作>` を、設定のあるフォルダ `cwd` で動かす。渡すものは標準入力の JSON、答えは標準出力の JSON。
 * 断る時は 0 以外で終わり、訳を標準エラーに書く。どのリポジトリの話かは、`repo` と `origin` で渡す。
 */
function ask(command: string, cwd: string, repo: string, op: string, input: Json): unknown {
  const all = { ...input, repo, origin: originOf(repo) || null };
  const r = spawnSync("sh", ["-c", `${command} "$@"`, "sh", op], { cwd, encoding: "utf8", input: JSON.stringify(all), maxBuffer: 1 << 28 });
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
      const all = ask(command, cwd, cwd, "cases.list", {});
      return Array.isArray(all) ? all.map((x) => checked<Case>("cases.list", x)) : bad(command, "cases.list", "並びではありません");
    },
    read: (id) => {
      const c = checked<CaseText>("cases.read", ask(command, cwd, cwd, "cases.read", { id }));
      if (typeof c.text !== "string" || typeof c.open !== "boolean") bad(command, "cases.read", "text と open が要ります");
      return c;
    },
    add: (text) => checked("cases.add", ask(command, cwd, cwd, "cases.add", { title: titleIn(text) ?? "", text })),
    close: (id, note) => void ask(command, cwd, cwd, "cases.close", { id, note }),
  };
}

/** `repo` は、PR を作るリポジトリ。 */
export function commandPulls(command: string, cwd: string, repo: string): Pulls {
  const checked = (op: string, x: unknown): Pull => {
    const p = (x ?? {}) as Partial<Pull>;
    if (!["open", "merged", "closed"].includes(p.state ?? "")) bad(command, op, "state は open、merged、closed のどれかです");
    if (typeof p.head !== "string") bad(command, op, "head（先頭のコミット）がありません");
    return p as Pull;
  };
  return {
    read: (a) => {
      const p = ask(command, cwd, repo, "pulls.read", a);
      return p === null ? undefined : checked("pulls.read", p);
    },
    open: (a) => checked("pulls.open", ask(command, cwd, repo, "pulls.open", a)),
    merge: (a) => void ask(command, cwd, repo, "pulls.merge", a),
  };
}

// ---- GitHub（gh を使う）

/** https、ssh、`host:owner/name` のどれからでも、owner/name を取る。 */
export const slugOf = (url: string) => /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1];
/** 社内の GitHub なら、その住所。github.com なら undefined、手元のフォルダなら空。ssh の設定で付けた短い名前は、元の名前に戻す。 */
export function hostOf(url: string): string | undefined {
  let host = /^(?:\w+:\/\/)?(?:[^@/]+@)?([^:/]+)/.exec(url.trim())?.[1]?.toLowerCase() ?? "";
  if (/^[\w-]+$/.test(host)) host = /^hostname (.+)$/m.exec(spawnSync("ssh", ["-G", "--", host], { encoding: "utf8" }).stdout ?? "")?.[1]?.toLowerCase() ?? host;
  return /(^|\.)github\.com$/.test(host) ? undefined : host;
}
/** 番号の付いた断り。 */
class Said extends Refused {
  status?: number;
}

function github(cwd: string) {
  const origin = originOf(cwd);
  const slug = slugOf(origin);
  const host = hostOf(origin);
  if (!slug || host === "") throw new Refused(`${cwd} の origin から、GitHub のリポジトリが分かりません`);
  const api = <T>(method: string, path: string, body?: Json): T => {
    const args = ["api", "--method", method, `repos/${slug}${path}`, ...(host ? ["--hostname", host] : []), ...(body ? ["--input", "-"] : [])];
    const r = spawnSync("gh", args, { cwd, encoding: "utf8", input: body ? JSON.stringify(body) : "", maxBuffer: 1 << 28 });
    if (r.error) throw new Refused("GitHub を使うには gh が要ります（gh auth login まで）");
    if (r.status !== 0) {
      let why = r.stderr.trim();
      try {
        const j = JSON.parse(r.stdout) as { message?: string; errors?: { message?: string }[] };
        why = [j.message, ...(j.errors ?? []).map((e) => e.message)].filter(Boolean).join(": ") || why;
      } catch {}
      throw Object.assign(new Said(`GitHub（${slug}）: ${why}`), { status: Number(/HTTP (\d{3})/.exec(r.stderr)?.[1]) || undefined });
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
  base: { sha: string };
}
/** 道具が書く所。この外に人が書いたものは残す。 */
const PART = /<!-- cupola -->[\s\S]*<!-- \/cupola -->/;
export function githubPulls(cwd: string): Pulls {
  const { slug, api } = github(cwd);
  const find = (branch: string, base: string): PullJson | undefined => {
    const some = api<PullJson[]>("GET", `/pulls?state=all&base=${encodeURIComponent(base)}&head=${encodeURIComponent(`${slug.split("/")[0]}:${branch}`)}`);
    // 新しい順に返る。
    const one = some.find((p) => p.state === "open") ?? some[0];
    return one && api<PullJson>("GET", `/pulls/${one.number}`);
  };
  /** 流れを読む権限が無いトークンもある。その時は、見えている検査だけで決める。 */
  const flowsAt = (at: string): { name: string; status: string }[] => {
    try {
      return api<{ workflow_runs: { name: string; status: string }[] }>("GET", `/actions/runs?head_sha=${at}&per_page=100`).workflow_runs;
    } catch (e) {
      if (e instanceof Said && (e.status === 403 || e.status === 404)) return [];
      throw e;
    }
  };
  const blockedBy = (p: PullJson): Pick<Pull, "blocked" | "wait"> => {
    const at = p.head.sha;
    const runs = api<{ check_runs: { name: string; status: string; conclusion: string | null }[] }>("GET", `/commits/${at}/check-runs?per_page=100`).check_runs;
    const old = api<{ statuses: { context: string; state: string }[] }>("GET", `/commits/${at}/status`).statuses;
    // 前の仕事を待つ仕事は、始まるまで check run に出ない。流れ全体で見る。
    const flows = flowsAt(at);
    const fell = [...runs.filter((r) => ["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"].includes(r.conclusion ?? "")).map((r) => r.name), ...old.filter((s) => ["failure", "error"].includes(s.state)).map((s) => s.context)];
    if (fell.length) return { blocked: `検査が通っていません: ${fell.join("、")}` };
    const going = [...runs.filter((r) => r.status !== "completed").map((r) => r.name), ...old.filter((s) => s.state === "pending").map((s) => s.context), ...flows.filter((f) => f.status !== "completed").map((f) => f.name)];
    if (going.length) return { blocked: `検査が終わっていません: ${[...new Set(going)].join("、")}`, wait: true };
    // 送った直後は、検査がまだ並んでいない。Actions の設定があるか、ベースブランチで何か流れていれば、少し待つ。
    const checks = () =>
      spawnSync("git", ["ls-tree", "--name-only", at, ".github/workflows/"], { cwd, encoding: "utf8" }).stdout.trim() !== "" ||
      (runs.length + old.length === 0 && api<{ total_count: number }>("GET", `/commits/${p.base.sha}/check-runs?per_page=1`).total_count + api<{ statuses: unknown[] }>("GET", `/commits/${p.base.sha}/status`).statuses.length > 0);
    if (flows.length === 0 && Date.now() - Date.parse(p.updated_at ?? "") < 60_000 && checks()) return { blocked: "検査が始まるのを待っています", wait: true };
    if (p.draft) return { blocked: "下書きのままです" };
    if (p.mergeable_state === "dirty") return { blocked: "ベースブランチとぶつかっています" };
    if (p.mergeable_state === "behind") return { blocked: "ベースブランチが先へ進んでいます" };
    if (p.mergeable_state === "blocked") return { blocked: "リポジトリの決まりで止まっています（必須のレビューや検査など）", wait: true };
    if (p.mergeable_state === "unknown") return { blocked: "GitHub が、入れられるかをまだ調べています", wait: true };
    return {};
  };
  /** 送った直後は、先頭が古いままだったり、入れられるかが分からなかったりするので、少し待つ。 */
  const told = (p: PullJson, head?: string): Pull => {
    const state = p.merged_at ? "merged" : p.state === "open" ? "open" : "closed";
    for (let n = 0; state === "open" && n < 5 && (p.mergeable_state === "unknown" || (head && p.head.sha !== head)); n++) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      p = api<PullJson>("GET", `/pulls/${p.number}`);
    }
    return { state, head: p.head.sha, url: p.html_url, ...(state === "open" ? blockedBy(p) : {}) };
  };
  return {
    read: ({ branch, base }) => {
      const p = find(branch, base);
      return p && told(p);
    },
    open: ({ branch, base, head, title, body }) => {
      const part = `<!-- cupola -->\n${body.trim()}\n<!-- /cupola -->`;
      const p = find(branch, base);
      // 見ている間に入ったなら、もう一つ作らない。
      if (p?.merged_at && p.head.sha === head) return told(p);
      if (p?.state !== "open") return told(api<PullJson>("POST", "/pulls", { title, head: branch, base, body: part }), head);
      const was = (p.body ?? "").replaceAll("\r\n", "\n");
      const now = PART.test(was) ? was.replace(PART, () => part) : `${part}\n\n${was}`.trim();
      return told(now === was && p.title === title ? p : api<PullJson>("PATCH", `/pulls/${p.number}`, { title, body: now }), head);
    },
    merge: ({ branch, base, head, message }) => {
      const p = find(branch, base);
      if (p?.state !== "open") throw new Refused(`${branch} の開いている PR がありません`);
      const can = api<{ allow_merge_commit?: boolean; allow_squash_merge?: boolean; allow_rebase_merge?: boolean }>("GET", "");
      const ways = [...(can.allow_merge_commit !== false ? ["merge"] : []), ...(can.allow_squash_merge !== false ? ["squash"] : []), ...(can.allow_rebase_merge !== false ? ["rebase"] : [])];
      const [title, ...rest] = message.split("\n");
      for (const [n, how] of ways.entries())
        try {
          return void api("PUT", `/pulls/${p.number}/merge`, { sha: head, merge_method: how, ...(how === "rebase" ? {} : { commit_title: `${title} (#${p.number})`, commit_message: rest.join("\n").trim() }) });
        } catch (e) {
          // ブランチの決まりで、そのやり方だけが禁じられていることがある。
          if (!(e instanceof Said && e.status === 405 && /merge commit|squash|rebase|linear/i.test(e.message)) || n === ways.length - 1) throw e;
        }
    },
  };
}
