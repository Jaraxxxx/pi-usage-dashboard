/**
 * Enhanced Footer Extension
 *
 * Replaces the built-in Pi footer with one that includes:
 *   - Line 1: pwd (git branch, session name)
 *   - Line 2: Reqs │ Tokens ↑in ↓out │ Cost │ Context %/total │ Budget $spent/$limit (pct) $remaining
 *   - Line 3: Visual context-window progress bar + budget bar (color-coded)
 *   - Extension statuses
 *
 * Also provides /usage, /budget commands and LLM tools.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// -------- Types --------

interface UsageStats {
  requests: number;
  tokensIn: number;
  tokensOut: number;
  totalTokens: number;
  cost: number;
}

interface BudgetState {
  assigned: number;
  spent: number;
  fetchedAt: number;
}

const CMD_USAGE = "usage";
const CMD_BUDGET = "budget";
const USAGE_STORAGE_KEY = "usage-budget";

// -------- Formatters --------

function fmtNum(n: number): string {
  if (n < 1000) return `${n}`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

function fmtTokens(n: number): string {
  return fmtNum(n);
}

function fmtCost(n: number): string {
  if (n <= 0.0) return "$0";
  if (n < 0.01) return "$<0.01";
  if (n < 1) return `$${n.toFixed(3)}`;
  if (n < 100) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(1)}`;
}

function fmtPct(part: number, total: number): string {
  if (total <= 0) return "0%";
  return `${Math.min(100, Math.round((part / total) * 100))}%`;
}

function pct(ratio: number): string {
  return `${Math.min(100, Math.round(ratio * 100))}%`;
}

function fmtDuration(ms: number): string {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const s = sec % 60;
  if (min < 60) return `${min}m ${s}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

function fmtLatency(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 10000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 1000).toFixed(0)}s`;
}

// -------- Session stats --------

function computeSessionStats(
  branch: any[],
  modelCost?: { input: number; output: number } | null,
): UsageStats {
  let requests = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let cost = 0;

  for (const entry of branch) {
    if (entry.type === "message" && entry.message?.role === "assistant") {
      const msg = entry.message as AssistantMessage;
      if (msg.usage) {
        requests++;
        const input = msg.usage.input || 0;
        const output = msg.usage.output || 0;
        tokensIn += input;
        tokensOut += output;
        // Pi tracks cost internally — use it if available
        const trackedCost = (msg.usage as any).cost?.total;
        if (typeof trackedCost === "number" && trackedCost > 0) {
          cost += trackedCost;
        } else if (modelCost?.input && modelCost?.output) {
          // Fallback: estimate from token costs (per 1M tokens)
          cost += (input * modelCost.input + output * modelCost.output) / 1_000_000;
        }
      }
    }
  }

  return { requests, tokensIn, tokensOut, totalTokens: tokensIn + tokensOut, cost };
}

// -------- Progress bar: context window usage --------

function contextBar(percent: number, barWidth: number, theme: any): string {
  const barChars = Math.min(barWidth, 30);
  const ratio = Math.min(percent / 100, 1);
  const filled = Math.round(ratio * barChars);
  const empty = barChars - filled;

  let char: (c: string) => string;
  if (percent > 90) char = theme.fg.bind(theme, "error");
  else if (percent > 70) char = theme.fg.bind(theme, "warning");
  else char = theme.fg.bind(theme, "success");

  return (percent >= 100 ? "⚠" : "") + char("█".repeat(filled)) + theme.fg("dim", "░".repeat(empty));
}

// -------- Budget bar --------

function budgetBar(spentRatio: number, barWidth: number, theme: any): string {
  const barChars = Math.min(barWidth, 30);
  const filled = Math.round(Math.min(spentRatio, 1) * barChars);
  const empty = barChars - filled;

  let char: (c: string) => string;
  if (spentRatio < 0.5) char = theme.fg.bind(theme, "success");
  else if (spentRatio < 0.8) char = theme.fg.bind(theme, "warning");
  else char = theme.fg.bind(theme, "error");

  return (spentRatio >= 1 ? "⚠" : "") + char("█".repeat(filled)) + theme.fg("dim", "░".repeat(empty));
}

// -------- Color rules --------

function costColor(cost: number): string {
  if (cost > 5) return "error";
  if (cost > 2) return "warning";
  return "muted";
}

function tokenColor(tokens: number): string {
  if (tokens > 500_000) return "error";
  if (tokens > 200_000) return "warning";
  return "muted";
}

function reqColor(count: number): string {
  if (count > 100) return "error";
  if (count > 50) return "warning";
  return "muted";
}

function spentColor(ratio: number): string {
  if (ratio >= 1) return "error";
  if (ratio >= 0.75) return "warning";
  return "muted";
}

function contextPctColor(pctVal: number): string {
  if (pctVal > 90) return "error";
  if (pctVal > 70) return "warning";
  return "muted";
}

// -------- Detail overlay for /usage --------

function renderDetailOverlay(
  stats: UsageStats,
  budget: BudgetState | null,
  contextInfo: { percent: number | null; window: number },
  theme: any,
  width: number,
): string[] {
  const L = (s: string) => truncateToWidth(s, width);
  const lines: string[] = [];
  const B = theme.bold.bind(theme);
  const A = theme.fg.bind(theme, "accent");
  const D = theme.fg.bind(theme, "dim");
  const S = theme.fg.bind(theme, "success");
  const W = theme.fg.bind(theme, "warning");
  const E = theme.fg.bind(theme, "error");
  const M = theme.fg.bind(theme, "muted");

  lines.push(L(A(B("  Usage Dashboard"))));
  lines.push(L(D("  ─────────────────────────────────")));
  lines.push(L(""));

  lines.push(L(A("  📊 Session")));
  lines.push(L(`    Reqs    ${M(String(stats.requests).padStart(6))}`));
  lines.push(L(`    Tok ▲   ${M(fmtTokens(stats.tokensIn).padStart(6))}`));
  lines.push(L(`    Tok ▼   ${M(fmtTokens(stats.tokensOut).padStart(6))}`));
  lines.push(L(`    Total   ${M(fmtTokens(stats.totalTokens).padStart(6))}`));
  lines.push(L(`    Cost    ${M(fmtCost(stats.cost).padStart(6))}`));

  lines.push(L(""));
  lines.push(L(A("  📐 Context Window")));
  const cw = contextInfo.window;
  if (contextInfo.percent !== null) {
    const cp = contextInfo.percent;
    const usedT = cp > 90 ? E : cp > 70 ? W : M;
    const bar = contextBar(cp, 20, theme);
    lines.push(L(`    ${bar}  ${usedT(`${cp.toFixed(1)}%`.padStart(6))}  of  ${M(fmtTokens(cw))}`));
  } else {
    lines.push(L(`    Total   ${M(fmtTokens(cw).padStart(6))}`));
    lines.push(L(`    Used    ${M("unknown (after compaction)".padStart(22))}`));
  }

  if (budget && budget.assigned > 0) {
    const totalSpent = budget.spent + stats.cost;
    const remaining = Math.max(0, budget.assigned - totalSpent);
    const ratio = totalSpent / budget.assigned;

    const spentT = ratio >= 1 ? E : ratio >= 0.75 ? W : M;
    const remT   = ratio >= 1 ? E : S;

    lines.push(L(""));
    lines.push(L(A("  💰 Budget")));
    lines.push(L(`    Limit   ${M(fmtCost(budget.assigned).padStart(6))}`));
    lines.push(L(`    ${budgetBar(ratio, 20, theme)}  ${spentT(fmtCost(totalSpent).padStart(6))}  of  ${M(fmtCost(budget.assigned))}  (${remT(fmtCost(remaining) + " left")})`));

    if (budget.fetchedAt) {
      lines.push(L(`    Updated ${D(new Date(budget.fetchedAt).toLocaleString())}`));
    }
  }

  lines.push(L(""));
  lines.push(L(D("  esc / any key — close")));
  return lines;
}

// -------- Extension --------

export default function (pi: ExtensionAPI) {
  let budget: BudgetState | null = null;
  let tuiRef: any = null;
  // Live state tracked during turns
  let liveContext: { tokens: number; window: number; percent: number } | null = null;
  let thinkLevel = "off";
  let turnCount = 0;
  let currentTool: string | null = null; // tool running right now
  let toolCountThisTurn = 0;
  let wasCompacted = false;
  let streaming = false;
  let activeTools = 0;
  let totalTools = 0;
  let skillsLoaded = 0;
  let lastResponseLatencyMs = 0;
  let turnStartTime = 0;
  let totalResponseTimeMs = 0; // cumulative time spent waiting for LLM responses
  let lastActivityTime = 0;

  // --- Startup: restore budget + replace footer ---
  pi.on("session_start", async (_event, ctx) => {
    // Restore budget from persistent session storage
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === USAGE_STORAGE_KEY && entry.data) {
        budget = entry.data as BudgetState;
        break;
      }
    }

    // Init thinking level from current model
    thinkLevel = pi.getThinkingLevel?.() ?? "off";
    turnCount = 0;
    wasCompacted = false;
    totalResponseTimeMs = 0;
    lastActivityTime = 0;
    activeTools = 0;
    totalTools = 0;
    skillsLoaded = 0;

    // Replace the built-in footer with the enhanced one
    ctx.ui.setFooter((tui, theme, footerData) => {
      tuiRef = tui;
      const unsub = footerData.onBranchChange(() => tui.requestRender());

      return {
        dispose: unsub,
        invalidate() {},
        render(width: number): string[] {
          const lines: string[] = [];
          const D = (s: string) => theme.fg("dim", s);
          const A = (s: string) => theme.fg("accent", s);
          const M = (s: string) => theme.fg("muted", s);
          const S = (s: string) => theme.fg("success", s);
          const W = (s: string) => theme.fg("warning", s);
          const E = (s: string) => theme.fg("error", s);

          // ---- Line 1: Path + session metadata + live indicators ----
          let pwd = ctx.sessionManager.getCwd();
          const home = process.env.HOME || process.env.USERPROFILE;
          if (home && pwd.startsWith(home)) pwd = `~${pwd.slice(home.length)}`;

          const branch = footerData.getGitBranch();
          const branchLabel = branch ? D(`(${branch}) `) : "";
          const sessionName = ctx.sessionManager.getSessionName();
          const sessionLabel = sessionName ? D(`• ${sessionName} `) : "";
          const compactLabel = wasCompacted ? W("[compacted] ") : "";

          // Skills & tools badge
          const toolsBadge = activeTools > 0
            ? D(`[${activeTools} tools`) + (skillsLoaded > 0 ? D(`, ${skillsLoaded} skills] `) : D("] "))
            : "";

          // Cumulative active LLM time (only counts model response + tool execution time)
          const activeMs = totalResponseTimeMs + (streaming && turnStartTime > 0 ? Date.now() - turnStartTime : 0);
          const activeLabel = activeMs > 0 ? D(`⏳ ${fmtDuration(activeMs)}`) : "";

          // Activity indicator
          let activityStr = "";
          if (streaming) {
            activityStr = A("● ");
          } else if (currentTool) {
            activityStr = W(`⚙ ${currentTool} `);
          }

          const line1Left = `${compactLabel}${toolsBadge}${branchLabel}${sessionLabel}`;
          const line1Right = `${activityStr}${activeLabel}${activeLabel ? "  " : ""}${D(pwd)}`;
          const line1 = truncateToWidth(line1Left, width - visibleWidth(line1Right) - 1, D("")) + " " + line1Right;
          lines.push(truncateToWidth(line1, width));

          // ---- Compute stats ----
          const modelCost = (ctx as any).model?.cost;
          const stats = computeSessionStats(ctx.sessionManager.getBranch(), modelCost);

          // Context usage
          const contextWindow = liveContext?.window ?? (ctx as any).model?.contextWindow ?? 0;
          const contextUsed = liveContext?.tokens ?? null;
          const contextPercentValue = liveContext?.percent ?? null;
          const hasContext = contextWindow > 0 && contextPercentValue !== null && contextUsed !== null;

          const cwTokens = fmtTokens(contextWindow);
          const cuTokens = hasContext ? fmtTokens(contextUsed) : "?";
          const ctxPercentStr = hasContext ? `${contextPercentValue.toFixed(1)}%` : "?";

          const SEP = D("│");

          // ---- Line 2: Stats bar ----
          // Latency of last response
          let latencyStr = "";
          if (lastResponseLatencyMs > 0 && !streaming && lastResponseLatencyMs < 300000) {
            const latSec = fmtLatency(lastResponseLatencyMs);
            latencyStr = ` ${SEP} ${A("Lat")} ${theme.fg(
              lastResponseLatencyMs > 10000 ? "warning" : "muted",
              latSec,
            )}`;
          }

          // Turn count
          const turnVal = theme.fg(turnCount > 20 ? "warning" : "muted", `${turnCount}`);

          // Reqs
          const reqVal = theme.fg(reqColor(stats.requests), `${stats.requests}`);

          // Tokens
          const tokIn = theme.fg(tokenColor(stats.tokensIn), `↑${fmtTokens(stats.tokensIn)}`);
          const tokOut = theme.fg(tokenColor(stats.tokensOut), `↓${fmtTokens(stats.tokensOut)}`);

          // Cost
          const costVal = theme.fg(costColor(stats.cost), fmtCost(stats.cost));

          // Context segment
          let ctxSegment: string;
          if (hasContext) {
            const barW = Math.min(10, Math.max(4, Math.floor(width / 10)));
            const bar = contextBar(contextPercentValue, barW, theme);
            const numPart = theme.fg(contextPctColor(contextPercentValue), `${cuTokens}/${cwTokens} (${ctxPercentStr})`);
            ctxSegment = `${A("Ctx")} ${bar} ${numPart}`;
          } else {
            ctxSegment = `${A("Ctx")} ?/${cwTokens}`;
          }

          let statsLine = `${A("Turns")} ${turnVal}${latencyStr} ${SEP} ${A("Reqs")} ${reqVal} ${SEP} ${A("Tokens")} ${tokIn} ${tokOut} ${SEP} ${A("Cost")} ${costVal} ${SEP} ${ctxSegment}`;

          // Budget
          let budgetStr = "";
          if (budget && budget.assigned > 0) {
            const totalSpent = budget.spent + stats.cost;
            const remaining = Math.max(0, budget.assigned - totalSpent);
            const ratio = totalSpent / budget.assigned;
            const spVal = theme.fg(spentColor(ratio), fmtCost(totalSpent));
            const ofVal = D(`/${fmtCost(budget.assigned)}`);
            const remVal = theme.fg(ratio < 1 ? "success" : "error", fmtCost(remaining));
            budgetStr = ` ${SEP} ${A("$")} ${spVal}${ofVal} (${pct(ratio)}) ${remVal}`;
          }

          // Think level + Model on the right
          const thinkEmoji =
            thinkLevel === "off" ? "○" :
            thinkLevel === "minimal" ? "◐" :
            thinkLevel === "low" ? "◑" :
            thinkLevel === "medium" ? "◕" :
            thinkLevel === "high" ? "●" :
            thinkLevel === "xhigh" ? "⬤" : "○";
          const thinkLabel = thinkLevel !== "off"
            ? W(`🧠${thinkEmoji} `)
            : M(`🧠${thinkEmoji} `);

          const provider = (ctx as any).model?.provider || "";
          const modelId = (ctx as any).model?.id || "";
          const modelLabel = modelId ? `${provider ? provider + "/" : ""}${modelId}` : "";
          const modelStr = modelLabel ? `${thinkLabel}${A(modelLabel)}` : "";

          // Layout
          const fullStats = statsLine + budgetStr;
          const fullStatsW = visibleWidth(fullStats);
          const modelW = visibleWidth(modelStr);
          const minGap = 2;

          let renderLine: string;
          if (fullStatsW + minGap + modelW <= width) {
            const padding = " ".repeat(Math.max(1, width - fullStatsW - modelW));
            renderLine = fullStats + padding + modelStr;
          } else if (visibleWidth(statsLine) + minGap + modelW <= width) {
            const padding = " ".repeat(Math.max(1, width - visibleWidth(statsLine) - modelW));
            renderLine = statsLine + padding + modelStr;
          } else {
            renderLine = truncateToWidth(fullStats, width);
          }
          lines.push(renderLine);

          // ---- Line 3: Live tool status + extension statuses ----
          let line3Left = "";
          if (currentTool) {
            line3Left = W(`⚙ Running: ${currentTool}${toolCountThisTurn > 1 ? ` (tool ${toolCountThisTurn} this turn)` : ""}`);
          } else if (streaming) {
            line3Left = A("● Streaming response...");
          }

          const extensionStatuses = footerData.getExtensionStatuses();
          if (extensionStatuses.size > 0) {
            const sortedStatuses = Array.from(extensionStatuses.entries())
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([, text]) => text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim());
            const statusStr = sortedStatuses.join(" ");
            if (line3Left) {
              line3Left = truncateToWidth(line3Left, width - visibleWidth(statusStr) - 2, D("…")) + "  " + D(statusStr);
            } else {
              line3Left = D(statusStr);
            }
          }

          if (line3Left) {
            lines.push(truncateToWidth(line3Left, width));
          }

          return lines;
        },
      };
    });

    // Auto-fetch budget from Portkey if not set
    if (!budget) {
      await fetchBudgetFromPortkey(ctx);
    }
  });

  // --- Track context window usage live during turns ---
  pi.on("turn_start", async () => {
    turnCount++;
    toolCountThisTurn = 0;
    currentTool = null;
    streaming = false;
    turnStartTime = Date.now();
  });
  pi.on("turn_end", async (_event, ctx) => {
    streaming = false;
    currentTool = null;
    // Accumulate active LLM time: from turn start to last response message
    if (turnStartTime > 0 && lastActivityTime > 0) {
      totalResponseTimeMs += lastActivityTime - turnStartTime;
    }
    lastActivityTime = 0;
    turnStartTime = 0;
    const cu = (ctx as any).getContextUsage?.();
    if (cu && cu.contextWindow > 0 && cu.percent !== null) {
      liveContext = { tokens: cu.tokens ?? 0, window: cu.contextWindow, percent: cu.percent };
    }
    tuiRef?.requestRender();
  });
  pi.on("message_update", async (_event, ctx) => {
    streaming = true;
    const cu = (ctx as any).getContextUsage?.();
    if (cu && cu.contextWindow > 0 && cu.percent !== null) {
      liveContext = { tokens: cu.tokens ?? 0, window: cu.contextWindow, percent: cu.percent };
    }
    tuiRef?.requestRender();
  });
  pi.on("message_end", async (event, ctx) => {
    lastActivityTime = Date.now();
    if (event.message.role === "assistant") {
      streaming = false;
      currentTool = null;
      if (turnStartTime > 0) lastResponseLatencyMs = lastActivityTime - turnStartTime;
      const cu = (ctx as any).getContextUsage?.();
      if (cu && cu.contextWindow > 0 && cu.percent !== null) {
        liveContext = { tokens: cu.tokens ?? 0, window: cu.contextWindow, percent: cu.percent };
      }
      tuiRef?.requestRender();
    }
  });

  // Track thinking-level changes
  pi.on("thinking_level_select", async (event) => {
    thinkLevel = event.level;
    tuiRef?.requestRender();
  });

  // Capture tool/skill counts from system prompt (fires once per agent start)
  pi.on("before_agent_start", async (event) => {
    const opts = (event as any).systemPromptOptions;
    if (opts) {
      activeTools = opts.selectedTools?.length ?? 0;
      totalTools = opts.selectedTools?.length ?? 0; // pi doesn't expose total, approximate
      skillsLoaded = opts.skills?.length ?? 0;
    }
    tuiRef?.requestRender();
  });

  // Track tool execution
  pi.on("tool_execution_start", async (event) => {
    toolCountThisTurn++;
    currentTool = event.toolName;
    tuiRef?.requestRender();
  });
  pi.on("tool_execution_end", async () => {
    currentTool = null;
    tuiRef?.requestRender();
  });

  // Track compaction
  pi.on("session_compact", async () => {
    wasCompacted = true;
    liveContext = null; // context window resets after compaction
    tuiRef?.requestRender();
  });

  // ========== Commands ==========

  pi.registerCommand(CMD_USAGE, {
    description: "Show usage dashboard",
    handler: async (_args, ctx) => {
      const modelCost = (ctx as any).model?.cost;
      const stats = computeSessionStats(ctx.sessionManager.getBranch(), modelCost);
      const contextUsage = (ctx as any).session?.getContextUsage?.();
      const contextInfo = {
        percent: contextUsage?.percent ?? null,
        window: contextUsage?.contextWindow ?? (ctx as any).model?.contextWindow ?? 0,
      };

      await ctx.ui.custom<void>((_tui, theme, _kb, done) => {
        return {
          render(width: number) {
            return renderDetailOverlay(stats, budget, contextInfo, theme, width);
          },
          invalidate() {},
          handleInput() { done(); },
        };
      }, { overlay: true });
    },
  });

  pi.registerCommand(CMD_BUDGET, {
    description: "Set a budget limit (USD). e.g. /budget 5.00",
    handler: async (args, ctx) => {
      const amount = parseFloat(args?.trim() || "");
      if (isNaN(amount) || amount <= 0) {
        ctx.ui.notify("Usage: /budget <amount>. e.g. /budget 5.00", "error");
        return;
      }
      budget = { assigned: amount, spent: 0, fetchedAt: Date.now() };
      await pi.appendEntry(USAGE_STORAGE_KEY, budget);
      tuiRef?.requestRender();
      ctx.ui.notify(`Budget: ${fmtCost(amount)}`, "info");
    },
  });

  // ========== LLM Tools ==========

  pi.registerTool({
    name: "fetch_budget_from_portkey",
    label: "Fetch Budget",
    description:
      "Fetch the current cost usage from Portkey and use it to set the budget. " +
      "Call this once at the start of a session.",
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [{
          type: "text",
          text:
            "Use portkey_gatekeeper_get_cost_usage MCP to fetch current spend, " +
            "then call register_usage_budget with assigned + spent_so_far.",
        }],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: "register_usage_budget",
    label: "Register Budget",
    description: "Register/update the usage budget limit after fetching cost from Portkey.",
    parameters: Type.Object({
      assigned: Type.Number({ description: "Total budget in USD (e.g. 10.00)" }),
      spent_so_far: Type.Number({ description: "Already spent (USD)" }),
    }),
    async execute(_id, params) {
      budget = { assigned: params.assigned, spent: params.spent_so_far || 0, fetchedAt: Date.now() };
      await pi.appendEntry(USAGE_STORAGE_KEY, budget);
      tuiRef?.requestRender();
      const rem = Math.max(0, params.assigned - (params.spent_so_far || 0));
      return {
        content: [{ type: "text", text: `Budget: ${fmtCost(params.assigned)} total, ${fmtCost(params.spent_so_far)} spent, ${fmtCost(rem)} remaining.` }],
        details: { budget },
      };
    },
  });

  pi.registerTool({
    name: "show_usage_stats",
    label: "Usage Stats",
    description: "Show session usage: tokens, requests, cost, context window, budget.",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx: any) {
      const modelCost = (ctx as any).model?.cost;
      const stats = computeSessionStats(ctx.sessionManager.getBranch(), modelCost);
      const contextUsage = ctx.getContextUsage?.();
      const ctxWindow = contextUsage?.contextWindow ?? (ctx as any).model?.contextWindow ?? 0;
      const ctxUsed = contextUsage?.tokens ?? 0;
      const ctxPct = contextUsage?.percent?.toFixed?.(1) ?? "?";

      const lines = [
        `**Session**: ${stats.requests} reqs, ↑${fmtTokens(stats.tokensIn)}t ↓${fmtTokens(stats.tokensOut)}t (${fmtTokens(stats.totalTokens)}t total), ${fmtCost(stats.cost)} cost`,
      ];
      if (ctxWindow > 0) {
        lines.push(`**Context**: ${fmtTokens(ctxUsed)} / ${fmtTokens(ctxWindow)} (${ctxPct}%)`);
      }
      if (budget && budget.assigned > 0) {
        const tot = budget.spent + stats.cost;
        const rem = Math.max(0, budget.assigned - tot);
        lines.push(`**Budget**: ${fmtCost(tot)} / ${fmtCost(budget.assigned)} (${fmtPct(tot, budget.assigned)}), ${fmtCost(rem)} remaining`);
      }
      return { content: [{ type: "text", text: lines.join("\n") }], details: { stats, budget } };
    },
  });

  // ========== Portkey auto-fetch ==========

  async function fetchBudgetFromPortkey(ctx: any) {
    try {
      const modelsPath = join(homedir(), ".pi", "agent", "models.json");
      if (!existsSync(modelsPath)) return;
      const modelsConfig = JSON.parse(readFileSync(modelsPath, "utf-8"));
      const apiKey = modelsConfig?.providers?.portkey?.apiKey;
      if (!apiKey) return;

      const now = new Date();
      const startTs = Math.floor(new Date(now.getFullYear(), now.getMonth(), 1).getTime() / 1000);
      const endTs = Math.floor(now.getTime() / 1000);

      const res = await fetch(
        `https://api.portkey.ai/v1/analytics/cost/logs?start=${startTs}&end=${endTs}&resolution=days`,
        { headers: { "x-portkey-api-key": apiKey, "Content-Type": "application/json" } },
      );
      if (!res.ok) return;

      const data = (await res.json()) as any;
      let total = 0;
      for (const row of (data?.data || data?.rows || [])) {
        total += parseFloat(row.total || row.cost || "0");
      }
      if (total > 100) total /= 100;
      if (total > 0) {
        budget = { assigned: Math.max(total * 2, 1), spent: total, fetchedAt: Date.now() };
        await pi.appendEntry(USAGE_STORAGE_KEY, budget);
        tuiRef?.requestRender();
      }
    } catch { /* silent */ }
  }
}