/**
 * 小助理的工具扩展（pi extension）。
 *
 * - meeting_api：调用应用的本机内部接口 /internal/assistant/*（一次性凭证，只能访问这位用户的数据）。
 *   接口清单和用法写在 skill「meeting-api」里，小助理需要时自己用 read 读。
 * - web_search：联网搜索。由应用服务器去搜（密钥在服务器上，不进沙箱），返回带引用的回答和来源网页。
 * - parse_document：用 MinerU 把工作区里的文档解析成 Markdown（服务器代调，token 不进沙箱）。
 * - attach_file：把工作区里的文件作为成果文件附在回复上，交给用户下载。
 * - bash / write / edit：只在这位用户的小助理工作区里（见 docs/adr/0003）。
 *   真正的边界是外面的 srt 沙箱（只能读写工作区、外网只通 PyPI 镜像）；这里再做一层路径检查，
 *   并让脚本在干净的环境变量里运行（读不到模型密钥）。
 * - read 能读 skills 目录和工作区；其他工具一律拦截。
 *
 * 运行参数在 MEETING_COMPANION_RUN 指向的 JSON 里（由 Python 写入）。
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { createBashToolDefinition, type ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "typebox";

type RunConfig = {
  apiBase: string;
  token: string;
  skillsDir: string;
  maxOutputTokens?: number;
  workspace: string;
  shell: { venv: string; pipIndex: string; tmp: string };
};

const MAX_RESULT_CHARS = 120_000;
const DEFAULT_TIMEOUT = 120;
const MAX_TIMEOUT = 600;

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel === "" || !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

/** 解析出真实路径（文件还不存在时解析最近一层已存在的上级目录）。 */
function realish(path: string): string {
  let current = path;
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    tail.unshift(current.slice(parent.length).replace(/^[/\\]/, ""));
    current = parent;
  }
  const base = existsSync(current) ? realpathSync(current) : current;
  return tail.length ? resolve(base, ...tail) : base;
}

export default function companionTools(pi: ExtensionAPI) {
  const configPath = process.env.MEETING_COMPANION_RUN;
  if (!configPath) throw new Error("MEETING_COMPANION_RUN is not set");
  const config: RunConfig = JSON.parse(readFileSync(configPath, "utf8"));
  const skillsRoot = realpathSync(config.skillsDir);
  const workspace = realpathSync(config.workspace);

  if (config.maxOutputTokens) {
    pi.on("before_provider_request", (event) => {
      const payload = event.payload as Record<string, unknown>;
      if (payload && typeof payload === "object" && "max_tokens" in payload) {
        return { ...payload, max_tokens: config.maxOutputTokens };
      }
      return undefined;
    });
  }

  const PASS = new Set(["meeting_api", "web_search", "parse_document", "attach_file"]);

  pi.on("tool_call", async (event) => {
    if (PASS.has(event.toolName)) return;
    if (event.toolName === "bash") {
      const input = event.input as { timeout?: number };
      const asked = Number(input.timeout) || DEFAULT_TIMEOUT;
      input.timeout = Math.min(Math.max(asked, 1), MAX_TIMEOUT);
      return;
    }
    if (event.toolName === "read" || event.toolName === "write" || event.toolName === "edit") {
      const input = event.input as { path?: string };
      const real = realish(resolve(workspace, input.path ?? ""));
      const ok = inside(workspace, real) || (event.toolName === "read" && inside(skillsRoot, real));
      if (!ok) {
        return {
          block: true,
          reason: event.toolName === "read"
            ? "read 只能读工作区和 skill 文件；会议数据请用 meeting_api 查询。"
            : "只能在工作区里写文件。",
        };
      }
      input.path = real;
      return;
    }
    return { block: true, reason: `小助理不能使用 ${event.toolName}。` };
  });

  // 脚本在干净的环境变量里运行：只留路径、语言、Python 和沙箱的网络代理设置，读不到模型密钥等
  const venvBin = `${config.shell.venv}/bin`;
  const bash = createBashToolDefinition(workspace, {
    spawnHook: ({ command, cwd, env }) => {
      const clean: NodeJS.ProcessEnv = {
        PATH: `${venvBin}:/usr/local/bin:/usr/bin:/bin`,
        HOME: env.HOME,
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        TMPDIR: config.shell.tmp,
        VIRTUAL_ENV: config.shell.venv,
        PYTHONIOENCODING: "utf-8",
        PYTHONDONTWRITEBYTECODE: "1",
        PIP_INDEX_URL: config.shell.pipIndex,
        PIP_DISABLE_PIP_VERSION_CHECK: "1",
        // 用 pip 自带的证书，不依赖系统证书服务（沙箱里可能调不到）
        PIP_USE_DEPRECATED: "legacy-certs",
        PIP_CACHE_DIR: `${workspace}/.cache/pip`,
        MPLCONFIGDIR: `${workspace}/.cache/matplotlib`,
        WORKSPACE: workspace,
      };
      for (const [key, value] of Object.entries(env)) {
        if (/proxy|^SSL_CERT|^REQUESTS_CA|^CURL_CA|^NODE_EXTRA_CA/i.test(key) && value !== undefined) clean[key] = value;
      }
      return { command, cwd, env: clean };
    },
  });
  pi.registerTool({
    ...bash,
    description:
      "在你的工作区里运行 bash 命令（当前目录就是工作区）。python 是这位用户自己的 Python 环境，" +
      "预装了常用的文档处理库，缺的可以 `python -m pip install 包名` 自己装。不能上网（只能连 PyPI 镜像装库）。" +
      `每条命令默认最多跑 ${DEFAULT_TIMEOUT} 秒，可以用 timeout 参数放宽到 ${MAX_TIMEOUT} 秒。输出太长会被截断，大结果请写到文件里再分段读。`,
  });

  async function post(path: string, body: unknown, signal?: AbortSignal) {
    const response = await fetch(`${config.apiBase}/internal/assistant${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Assistant-Token": config.token },
      body: JSON.stringify(body),
      signal,
    });
    const text = await response.text();
    if (!response.ok) {
      let message = text;
      try { message = JSON.parse(text).error || text; } catch { /* 原样返回 */ }
      throw new Error(message);
    }
    return JSON.parse(text);
  }

  pi.registerTool({
    name: "meeting_api",
    label: "会议数据接口",
    description:
      "调用会议应用的内部接口，查询这位用户的会议、摘要、原文、待办，维护长期记忆和提醒，主动发消息。" +
      "接口清单和用法见 skill「meeting-api」，不确定时先 read 它。",
    promptSnippet: "meeting_api：查询会议、维护长期记忆和提醒（用法见 skill meeting-api）",
    parameters: Type.Object({
      method: Type.Union([Type.Literal("GET"), Type.Literal("POST"), Type.Literal("PATCH"), Type.Literal("DELETE")]),
      path: Type.String({ description: "以 / 开头的接口路径，例如 /meetings?before=20 或 /memory/m12" }),
      body: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "POST / PATCH 的 JSON 请求体" })),
    }),
    async execute(_id, params, signal) {
      const path = params.path.trim();
      // 路径部分只允许字母数字和 - _ /（%2e%2e、反斜杠都会被 URL 解析成 ..）；查询参数里不许有 # 和反斜杠
      const [route, ...rest] = path.split("?");
      const query = rest.join("?");
      if (!/^\/[A-Za-z0-9_\-]+(\/[A-Za-z0-9_\-]+)*\/?$/.test(route) || /[#\\]/.test(query)) {
        throw new Error("path 必须是以 / 开头的接口路径，例如 /meetings 或 /search?q=回款");
      }
      if (/^\/(parse|files|web-search)\/?$/.test(route)) {
        throw new Error("这个接口请用对应的工具（parse_document、attach_file、web_search）调用。");
      }
      const url = new URL(`${config.apiBase}/internal/assistant${route}${query ? `?${query}` : ""}`);
      if (!url.pathname.startsWith("/internal/assistant/")) throw new Error("path 不在接口范围内");
      const response = await fetch(url, {
        method: params.method,
        headers: { "Content-Type": "application/json", "X-Assistant-Token": config.token },
        body: params.body && params.method !== "GET" ? JSON.stringify(params.body) : undefined,
        signal,
      });
      let text = await response.text();
      if (text.length > MAX_RESULT_CHARS) {
        text = text.slice(0, MAX_RESULT_CHARS) + "\n…（结果过长，后面的内容没有显示；请用分页参数缩小范围）";
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`);
      return { content: [{ type: "text" as const, text }], details: { status: response.status, path, method: params.method } };
    },
  });

  pi.registerTool({
    name: "web_search",
    label: "联网搜索",
    description:
      "联网搜索会议以外的最新公开信息（新闻、政策、天气、公司或产品的公开资料、行业数据等），" +
      "返回一段带引用编号的回答和来源网页。一次只问一个明确的问题；不要把内部会议信息写进搜索词。",
    promptSnippet: "web_search：联网搜索公开信息，返回带来源的回答",
    parameters: Type.Object({
      query: Type.String({ description: "要搜索的问题，例如「2026 年深圳最低工资标准」", maxLength: 200 }),
    }),
    async execute(_id, params, signal) {
      const data = (await post("/web-search", { query: params.query }, signal)) as {
        answer: string; sources: { n?: number; title?: string; url: string; site?: string }[];
      };
      const sources = data.sources.map((s) => `[${s.n ?? "-"}] ${s.title ?? ""}（${s.site ?? ""}）${s.url}`).join("\n");
      return {
        content: [{ type: "text" as const, text: `${data.answer}\n\n来源：\n${sources || "（没有返回来源）"}` }],
        details: { query: params.query, sources: data.sources.length },
      };
    },
  });

  pi.registerTool({
    name: "parse_document",
    label: "解析文档",
    description:
      "用 MinerU 把工作区里的 PDF、Word、PPT、Excel 或图片解析成 Markdown（表格、公式、扫描件都能识别），" +
      "结果写到工作区 parsed/<文件名>/full.md，返回路径、字数和开头一段。文件会上传到 MinerU 解析，可能要等几十秒到几分钟。" +
      "失败时返回原因，这时再自己写脚本读。",
    promptSnippet: "parse_document：用 MinerU 把文档解析成 Markdown",
    parameters: Type.Object({
      path: Type.String({ description: "工作区里的文件路径，例如 attachments/3f2a…/合同.pdf" }),
    }),
    async execute(_id, params, signal) {
      const data = (await post("/parse", { path: params.path }, signal)) as {
        engine: string; note?: string; markdown: string; chars: number; images: number; preview: string;
      };
      const lines = [
        `已用${data.engine}解析，结果在 ${data.markdown}（${data.chars} 字${data.images ? `，另有 ${data.images} 张图片在同目录 images/ 下` : ""}）。`,
        data.note ? `（${data.note}）` : "",
        "开头一段：",
        data.preview,
        data.chars > data.preview.length ? "\n…后面的内容用 read 分段读。" : "",
      ];
      return { content: [{ type: "text" as const, text: lines.filter(Boolean).join("\n") }], details: { path: params.path, chars: data.chars } };
    },
  });

  pi.registerTool({
    name: "attach_file",
    label: "交出文件",
    description:
      "把工作区里做好的文件作为成果文件附在这条回复上，用户可以点开下载。先把文件写好（一般放在 outputs/ 下），再调用它；" +
      "一次交一个文件，要交几个就调几次。",
    promptSnippet: "attach_file：把工作区里的文件交给用户下载",
    parameters: Type.Object({
      path: Type.String({ description: "工作区里的文件路径，例如 outputs/回款汇总.xlsx" }),
    }),
    async execute(_id, params, signal) {
      const real = realish(resolve(workspace, params.path));
      if (!inside(workspace, real)) throw new Error("只能交出工作区里的文件。");
      const data = (await post("/files", { path: real }, signal)) as { name: string; size: number };
      return {
        content: [{ type: "text" as const, text: `已附上 ${data.name}（${data.size} 字节），用户能在回复里点开下载。` }],
        details: { path: params.path },
      };
    },
  });
}
