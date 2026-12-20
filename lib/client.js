/**
 * dsh-ark-agent-plan 浏览器半边：输入行「◔ 额度」徽标 + 明细面板。
 *
 * - 徽标显示套餐档位与**近 5 小时**已用百分比（如「Medium · 12%」），点击打开面板。
 *   固定用 5 小时窗口而不是「三窗口最高」：用户要看的是「现在这波用了多少」。
 * - 面板列出 5 小时 / 周 / 月三条额度的 剩余/总量、已用百分比、重置倒计时。
 * - 数据来自宿主路由 GET /ark-agent-plan/quota（同源只读），30s 轮询 + 打开时强制刷新。
 * - 弹层用 createPortal 挂到 body 走 fixed 定位（宿主工具栏的 transform 会劫持包含块）。
 * - 样式经 <style data-plugin-css> 注入，重复挂载去重。
 */
window.__ModuleLoader__.load({
  id: "dsh-ark-agent-plan",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    const React = require("react");
    let createPortal = null;
    try {
      const ReactDOM = require("react-dom");
      if (typeof ReactDOM?.createPortal === "function") createPortal = ReactDOM.createPortal;
    } catch { /* 无 react-dom：内联回退 */ }

    const { useState, useEffect, useLayoutEffect, useRef, useCallback } = React;
    const h = React.createElement;

    const QUOTA = "/ark-agent-plan/quota";
    const REFRESH = "/ark-agent-plan/quota/refresh";
    const LOGIN = "/ark-agent-plan/quota/login";
    const LOGIN_CANCEL = "/ark-agent-plan/quota/login/cancel";
    const LOGOUT = "/ark-agent-plan/quota/logout";
    const CREDENTIALS = "/ark-agent-plan/credentials";
    const PACKAGE_NAME = "dsh-ark-agent-plan";
    const STYLE_ID = "dsh-ark-agent-plan-quota.css";
    const POLL_MS = 30_000;
    const MASK_DOTS = "••••••••••••";

    function catalogFooter(info, english, timestamps) {
      const labels = english
        ? { idle: "Idle", queued: "Queued", probing: "Probing", completed: "Complete", failed: "Failed" }
        : { idle: "空闲", queued: "已排队", probing: "探测中", completed: "已完成", failed: "同步失败" };
      const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
      if (typeof info?.state !== "string" || !Object.hasOwn(labels, info.state)) return null;
      const state = info.state;
      const done = count(info?.progress?.completed);
      const total = count(info?.progress?.total);
      const requests = count(info?.probeRequests);
      const summary = (english ? "Models · " : "模型目录 · ") + labels[state]
        + (total ? ` · ${done}/${total}` : "")
        + (english ? ` · ${requests} probe requests` : ` · 探测 ${requests} 次`);
      const download = () => {
        // 只导出固定枚举、计数和时间，不复制接口响应或错误文本。
        const report = { plugin: "dsh-ark-agent-plan", state, done, total, requests,
          syncTimes: Object.fromEntries(Object.entries(timestamps).map(([key, value]) => [key, count(value) || null])) };
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
        link.download = report.plugin + "-diagnostics.json";
        try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(link.href), 1000); }
      };
      return h("div", { className: "arkq-foot" },
        h("span", { role: "status" }, summary),
        h("button", { type: "button", className: "arkq-btn", onClick: download },
          english ? "Export diagnostics" : "导出脱敏诊断"));
    }

    const COPY = {
      zh: {
        badge: "额度", unknown: "额度 ?",
        title: "Agent Plan 额度",
        fiveHour: "近 5 小时", weekly: "近一周", monthly: "近一月",
        remaining: "剩余", used: "已用", quota: "总量", reset: "重置",
        resetIn: "后重置", resetDone: "已重置", staleQuota: "上次数据（缓存）", refreshed: "更新于", refresh: "刷新",
        estimated: "含本地估算", estimatedHint: "· 实时估算（下次同步校准）",
        planType: "套餐", noData: "尚未获取额度数据", fetchFail: "额度接口不可达",
        authWaiting: "等待浏览器完成火山授权…",
        authOpenUrl: "打开授权页",
        authCancel: "取消",
        authLogout: "退出授权",
        authModeAksk: "AK/SK 免浏览器直连",
        authModeOAuth: "火山 OAuth（自动续期）",
        detail: "查看控制台",
        relogin: "授权登录",
        reloginAgain: "重新授权",
        reloginHint: "用系统默认浏览器打开火山引擎官方 OAuth 授权页（无需 Chrome 扩展、无需 Cookie），授权后自动静默续期。",
        remainingLabel: "剩余", of: "/",
        cfgTitle: "API Key 配置",
        cfgLock: "保存后安全隔离",
        cfgSubtitle: "输入或粘贴 Key 后点击保存，密钥将隔离存入 DSH 凭据库并立即生效，保存后不再以明文展示。",
        cfgLoading: "正在读取凭据状态…",
        cfgLoadFail: "读取凭据状态失败",
        cfgRetry: "重试",
        cfgRequired: "必填",
        cfgOptional: "可选",
        cfgConfigured: "已配置",
        cfgNotConfigured: "未配置",
        cfgSrcFile: "DSH 凭据库",
        cfgSrcEnv: "环境变量",
        cfgSrcDotenv: ".env 文件",
        cfgSrcOther: "外部凭据",
        cfgReplace: "更换 Key",
        cfgClear: "清除",
        cfgClearConfirm: "确认清除",
        cfgSave: "保存",
        cfgSaving: "保存中…",
        cfgCancel: "取消",
        cfgSaved: "已安全保存至 DSH 凭据库，立即生效",
        cfgCleared: "已清除已保存的 API Key",
        cfgReadOnly: "当前 DSH 凭据存储为只读模式，无法在页面写入。",
        cfgEnvOverrideHint: "当前由环境变量提供；在此保存的新 Key 将优先覆盖生效。",
        cfgMaskLabel: "已隐藏的 API Key",
        cfgErrEmpty: "请输入 API Key",
        cfgErrTooLong: "API Key 长度超出允许范围",
        cfgErrQuotes: "请只粘贴 API Key 本身，不要包含引号",
        cfgErrBearer: "请只粘贴 API Key 本身，不要包含 Bearer 前缀",
        cfgErrEnvLine: "请只填写 API Key 值，不要包含变量名和等号",
        cfgErrChars: "API Key 仅允许可见 ASCII 字符，不能包含空格、换行或中文",
        cfgKinds: {
          "agent-plan": {
            label: "火山方舟 Agent Plan API Key",
            desc: "用于火山方舟 Agent Plan 模型对话、多模态模型、内置工具与外部 MCP",
            placeholder: "输入或粘贴 Ark Agent Plan API Key",
          },
          "ark-v3": {
            label: "标准方舟 v3 API Key（独立生图 / 生视频工具）",
            desc: "仅在配置开启独立生图或生视频工具时需要填写",
            placeholder: "输入或粘贴标准方舟 v3 API Key",
          },
          "ark-v3-video": {
            label: "独立生视频工具 API Key",
            desc: "用于自定义独立生视频工具的标准方舟 v3 凭据",
            placeholder: "输入或粘贴生视频工具 API Key",
          },
          tts: {
            label: "豆包语音合成（TTS）API Key",
            desc: "用于自定义独立语音合成（TTS）端点的凭据",
            placeholder: "输入或粘贴 TTS API Key",
          },
          "volc-ak": {
            label: "火山引擎 AccessKey ID（额度直连）",
            desc: "可选：与 Secret Key 配对即可零浏览器调用官方 GetAFPUsage OpenAPI 查额度（未配也可点面板「授权登录」走火山 OAuth）",
            placeholder: "输入或粘贴 AccessKey ID（AKLT…）",
          },
          "volc-sk": {
            label: "火山引擎 Secret Access Key（额度直连）",
            desc: "可选：与 AccessKey ID 配对，隔离保存至 DSH 凭据库，支持只读最小权限 IAM 子账号",
            placeholder: "输入或粘贴 Secret Access Key",
          },
        },
      },
      en: {
        badge: "Quota", unknown: "Quota ?",
        title: "Agent Plan Quota",
        fiveHour: "5-hour", weekly: "Weekly", monthly: "Monthly",
        remaining: "left", used: "used", quota: "total", reset: "resets",
        resetIn: "until reset", resetDone: "Reset", staleQuota: "Last known (cached)", refreshed: "updated", refresh: "Refresh",
        estimated: "estimated", estimatedHint: "· live estimate (recalibrated on next sync)",
        planType: "Plan", noData: "No quota data yet", fetchFail: "Quota endpoint unreachable",
        authWaiting: "Waiting for Volcengine OAuth in browser…",
        authOpenUrl: "Open auth page",
        authCancel: "Cancel",
        authLogout: "Sign out",
        authModeAksk: "AK/SK direct",
        authModeOAuth: "Volcengine OAuth (auto-renew)",
        detail: "Open console",
        relogin: "Sign in (OAuth)",
        reloginAgain: "Re-authorize",
        reloginHint: "Opens Volcengine official OAuth in your default browser (no Chrome extension or cookie required); tokens renew automatically.",
        remainingLabel: "left", of: "/",
        cfgTitle: "API Key Settings",
        cfgLock: "Isolated after save",
        cfgSubtitle: "Type or paste your key and click Save. It is stored isolated in DSH Credentials, takes effect immediately, and is never shown in plaintext again.",
        cfgLoading: "Loading credential status…",
        cfgLoadFail: "Failed to load credential status",
        cfgRetry: "Retry",
        cfgRequired: "Required",
        cfgOptional: "Optional",
        cfgConfigured: "Configured",
        cfgNotConfigured: "Not set",
        cfgSrcFile: "DSH Credentials",
        cfgSrcEnv: "Env var",
        cfgSrcDotenv: ".env file",
        cfgSrcOther: "External",
        cfgReplace: "Replace",
        cfgClear: "Clear",
        cfgClearConfirm: "Confirm clear",
        cfgSave: "Save",
        cfgSaving: "Saving…",
        cfgCancel: "Cancel",
        cfgSaved: "Saved securely to DSH Credentials (active immediately)",
        cfgCleared: "Saved API key cleared",
        cfgReadOnly: "DSH credential storage is read-only and cannot be modified here.",
        cfgEnvOverrideHint: "Currently provided via environment; saving a new key here overrides it.",
        cfgMaskLabel: "Hidden API key",
        cfgErrEmpty: "Please enter an API key",
        cfgErrTooLong: "API key is too long",
        cfgErrQuotes: "Paste only the API key without surrounding quotes",
        cfgErrBearer: "Paste only the API key without the Bearer prefix",
        cfgErrEnvLine: "Paste only the API key value, not NAME=VALUE",
        cfgErrChars: "API key must contain printable ASCII characters only (no spaces or line breaks)",
        cfgKinds: {
          "agent-plan": {
            label: "Volcengine Ark Agent Plan API Key",
            desc: "Used for Ark Agent Plan chat, multimodal models, built-in tools, and external MCP servers",
            placeholder: "Type or paste Ark Agent Plan API key",
          },
          "ark-v3": {
            label: "Standard Ark v3 API Key (Image / Video Tools)",
            desc: "Only required when opt-in standalone image or video generation tools are enabled",
            placeholder: "Type or paste standard Ark v3 API key",
          },
          "ark-v3-video": {
            label: "Video Generation Tool API Key",
            desc: "Credential for the standalone Ark v3 video generation tool",
            placeholder: "Type or paste video tool API key",
          },
          tts: {
            label: "Doubao TTS API Key",
            desc: "Credential for a custom standalone TTS endpoint",
            placeholder: "Type or paste TTS API key",
          },
          "volc-ak": {
            label: "Volcengine AccessKey ID (Headless Quota)",
            desc: "Optional: pair with Secret Key to query official GetAFPUsage OpenAPI without a browser (or use panel OAuth sign-in)",
            placeholder: "Type or paste AccessKey ID",
          },
          "volc-sk": {
            label: "Volcengine Secret Access Key (Headless Quota)",
            desc: "Optional: stored isolated in DSH Credentials; least-privilege read-only IAM user supported",
            placeholder: "Type or paste Secret Access Key",
          },
        },
      },
    };

    // DSH 宿主 locale 是异步写入的，且默认中文；只有明确英文才切 en。
    const lang = () => {
      const attr = (document.documentElement.getAttribute("lang") || "").toLowerCase();
      if (attr.startsWith("en")) return "en";
      if (attr.startsWith("zh")) return "zh";
      const nav = (navigator?.language || "").toLowerCase();
      return nav.startsWith("en") ? "en" : "zh";
    };
    const t = () => COPY[lang()];

    /** 剩余毫秒 → 「3小时25分钟」。 */
    function formatRemaining(ms) {
      const en = lang() === "en";
      if (!Number.isFinite(ms) || ms <= 0) return en ? "Reset" : "已重置";
      const totalMinutes = Math.floor(ms / 60_000);
      const days = Math.floor(totalMinutes / 1440);
      const hours = Math.floor((totalMinutes % 1440) / 60);
      const minutes = totalMinutes % 60;
      const d = en ? "d" : "天", hUnit = en ? "h" : "小时", mUnit = en ? "m" : "分钟";
      if (days > 0) return hours > 0 ? `${days}${d} ${hours}${hUnit}` : `${days}${d}`;
      if (hours > 0) return minutes > 0 ? `${hours}${hUnit} ${minutes}${mUnit}` : `${hours}${hUnit}`;
      if (minutes > 0) return `${minutes}${mUnit}`;
      return en ? "<1m" : "不到1分钟";
    }

    /** 格式化重置倒计时文案：到期后直接显示「已重置」/「Reset」，不拼接「后重置」。 */
    function formatResetText(remainingMs, labels) {
      if (!Number.isFinite(remainingMs) || remainingMs <= 0) return labels.resetDone;
      return `${formatRemaining(remainingMs)} ${labels.resetIn}`;
    }

    /** 额度数字 → 中文「1,199 / 1万」「3,091.92 / 3.5万」；英文「10K」「1.2M」。 */
    function formatCredits(value) {
      const number = Number(value);
      if (!Number.isFinite(number)) return "—";
      const isEn = lang() === "en";
      if (isEn) {
        if (number >= 1_000_000) {
          const m = number / 1_000_000;
          return `${m >= 10 ? Math.round(m) : Math.round(m * 100) / 100}M`;
        }
        if (number >= 10_000) {
          const k = number / 1_000;
          return `${k >= 100 ? Math.round(k) : Math.round(k * 10) / 10}K`;
        }
        if (number >= 1_000) {
          return (Math.round(number * 100) / 100).toLocaleString("en-US");
        }
        return String(Math.round(number * 1000) / 1000);
      }
      if (number >= 10_000) {
        const wan = number / 10_000;
        const text = wan >= 10 ? String(Math.round(wan)) : String(Math.round(wan * 100) / 100);
        return `${text}万`;
      }
      if (number >= 1_000) {
        const rounded = Math.round(number * 100) / 100;
        return rounded.toLocaleString("zh-CN");
      }
      return String(Math.round(number * 1000) / 1000);
    }

    function percentText(value) {
      const number = Number(value);
      if (!Number.isFinite(number)) return "—";
      return `${Math.round(number * 10) / 10}%`;
    }

    const STYLE = `
.arkq-badge{display:inline-flex;align-items:center;gap:5px;border:none;background:transparent;
  color:var(--dsw-alias-label-secondary,#6a6a7a);font-family:inherit;font-size:12px;line-height:1;
  padding:4px 7px;border-radius:var(--dsw-radius-sm,6px);cursor:pointer;white-space:nowrap;
  font-variant-numeric:lining-nums tabular-nums;transition:background .15s,color .15s}
.arkq-badge:hover,.arkq-badge[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover,rgba(120,120,140,.14));
  color:var(--dsw-alias-label-primary,#1c1c28)}
.arkq-badge[data-warn="1"]{color:var(--dsw-alias-state-warn-label,#c87810)}
.arkq-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-state-success-primary,#3fa34d)}
.arkq-badge[data-warn="1"] .arkq-dot{background:var(--dsw-alias-state-warn-primary,#f0a020)}
.arkq-overlay{position:fixed;inset:0;z-index:2147483000;background:transparent}
.arkq-panel{position:fixed;z-index:2147483001;box-sizing:border-box;width:320px;max-width:calc(100vw - 24px);
  max-height:75vh;overflow-y:auto;
  background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-2,var(--dsw-specific-menu,#ffffff)));
  backdrop-filter:var(--dsw-menu-backdrop-filter,none);
  color:var(--dsw-alias-label-primary,#1c1c28);
  border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1,rgba(120,120,140,.22)));
  border-radius:var(--dsw-radius-lg,12px);
  box-shadow:var(--dsw-elevation-prominent,0 12px 36px rgba(0,0,0,.18));
  padding:14px;font-family:var(--dsw-font-family,inherit);font-size:13px;line-height:1.45;font-variant-numeric:lining-nums tabular-nums}
.arkq-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}
.arkq-title{font-weight:600;font-size:14px;color:var(--dsw-alias-label-primary,inherit)}
.arkq-plan{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);text-transform:uppercase;letter-spacing:.5px}
.arkq-row{margin-bottom:13px}
.arkq-row:last-of-type{margin-bottom:0}
.arkq-rowhead{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:5px}
.arkq-label{font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}
.arkq-pct{font-size:12px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,inherit)}
.arkq-bar{height:4px;border-radius:2px;background:var(--dsw-alias-border-l3,rgba(120,120,140,.22));overflow:hidden}
.arkq-fill{height:100%;border-radius:2px;background:var(--dsw-alias-state-success-primary,#3fa34d);transition:width .3s}
.arkq-fill[data-high="1"]{background:var(--dsw-alias-state-warn-primary,#f0a020)}
.arkq-fill[data-high="2"]{background:var(--dsw-alias-state-error-primary,#e5484d)}
.arkq-meta{display:flex;align-items:baseline;justify-content:space-between;margin-top:5px;font-size:11px;color:var(--dsw-alias-label-tertiary,inherit)}
.arkq-remain{font-variant-numeric:tabular-nums}
.arkq-foot{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 8px;margin-top:13px;
  padding-top:10px;border-top:1px solid var(--dsw-alias-border-l3,rgba(120,120,140,.2));
  font-size:11px;color:var(--dsw-alias-label-tertiary,inherit)}
.arkq-btn{border:none;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font-family:inherit;font-size:11px;line-height:1.2;
  white-space:nowrap;cursor:pointer;padding:3px 6px;border-radius:4px;text-decoration:none}
.arkq-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(120,120,140,.14));color:var(--dsw-alias-label-primary,inherit)}
.arkq-panel a.arkq-btn,.arkq-panel a.arkq-btn:visited{color:var(--dsw-alias-label-secondary,inherit);text-decoration:none}
.arkq-panel a.arkq-btn:hover{color:var(--dsw-alias-label-primary,inherit)}
.arkq-empty{padding:8px 0;font-size:12px;line-height:1.7;color:var(--dsw-alias-label-secondary,inherit)}
.arkq-err{color:var(--dsw-alias-state-warn-label,#c87810);font-size:12px;line-height:1.6;margin-top:8px}
body[data-ds-dark-theme] .arkq-panel{background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-2,var(--dsw-specific-menu,#1f1f1f)));
  color:var(--dsw-alias-label-primary,#e8e8e8);
  border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.12));
  box-shadow:var(--dsw-elevation-prominent,0 12px 36px rgba(0,0,0,.45))}
body[data-ds-dark-theme] .arkq-panel a.arkq-btn,body[data-ds-dark-theme] .arkq-panel a.arkq-btn:visited{color:var(--dsw-alias-label-secondary,inherit);text-decoration:none}
body[data-ds-dark-theme] .arkq-panel a.arkq-btn:hover{color:var(--dsw-alias-label-primary,inherit)}
body[data-ds-dark-theme] .arkq-badge{color:var(--dsw-alias-label-secondary,#9a9aa8)}
body[data-ds-dark-theme] .arkq-badge:hover,body[data-ds-dark-theme] .arkq-badge[aria-expanded="true"]{color:var(--dsw-alias-label-primary,#e8e8e8)}
body[data-ds-dark-theme] .arkq-badge[data-warn="1"],body[data-ds-dark-theme] .arkq-err{color:var(--dsw-alias-state-warn-label,#f0a020)}
.arkq-cfg{display:flex;flex-direction:column;gap:12px;font-family:inherit;color:var(--dsw-alias-label-primary,inherit)}
.arkq-cfg-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.arkq-cfg h4.arkq-cfg-title{margin:0;font-size:14px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary,inherit)}
body[data-ds-dark-theme] .arkq-cfg h4.arkq-cfg-title{color:var(--dsw-alias-label-primary,inherit)}
.arkq-cfg-lock{display:inline-flex;align-items:center;gap:4px;font-size:11px;line-height:16px;padding:2px 8px;border-radius:999px;
  color:var(--dsw-alias-label-secondary,#5a5a6a);background:var(--dsw-alias-bg-module-platform,rgba(120,120,140,.1));
  border:1px solid var(--dsw-alias-border-l2,rgba(120,120,140,.22))}
.arkq-cfg-sub{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#6a6a7a)}
.arkq-cfg-list{display:flex;flex-direction:column;gap:10px}
.arkq-cfg-card{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:var(--dsw-radius-md,10px);
  border:1px solid var(--dsw-alias-border-l2,rgba(120,120,140,.22));
  background:var(--dsw-alias-bg-layer-1,rgba(120,120,140,.03))}
.arkq-cfg-card-top{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.arkq-cfg-name-wrap{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.arkq-cfg-name{font-size:13px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary,inherit)}
.arkq-cfg-tag{font-size:11px;line-height:16px;padding:1px 6px;border-radius:6px;font-weight:500;
  background:var(--dsw-alias-bg-module-platform,rgba(120,120,140,.12));color:var(--dsw-alias-label-secondary,#6a6a7a)}
.arkq-cfg-tag.req{color:var(--dsw-alias-state-business-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 12%,transparent)}
.arkq-cfg-status{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#7a7a8a)}
.arkq-cfg-status.ok{color:var(--dsw-alias-state-success-primary,#1f7a52)}
.arkq-cfg-dot{width:7px;height:7px;border-radius:50%;background:currentColor;flex:none}
.arkq-cfg-desc{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#6a6a7a)}
.arkq-cfg code.arkq-cfg-code{display:inline-block;margin-left:6px;padding:1px 5px;border-radius:4px;font-size:11px;
  font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);
  background:var(--dsw-alias-bg-module-platform,rgba(120,120,140,.12));color:var(--dsw-alias-label-secondary,inherit)}
body[data-ds-dark-theme] .arkq-cfg code.arkq-cfg-code{background:var(--dsw-alias-bg-module-platform,rgba(120,120,140,.12));color:var(--dsw-alias-label-secondary,inherit)}
.arkq-cfg-ctrl{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.arkq-cfg-mask{flex:1;min-width:180px;height:32px;display:flex;align-items:center;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);
  border:1px solid var(--dsw-alias-border-l2,rgba(120,120,140,.24));
  background:var(--dsw-alias-bg-module-platform,rgba(120,120,140,.08));
  font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:13px;letter-spacing:.12em;
  color:var(--dsw-alias-label-secondary,#6a6a7a);user-select:none;-webkit-user-select:none}
.arkq-cfg-input{flex:1;min-width:200px;height:32px;box-sizing:border-box;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);
  border:1px solid var(--dsw-alias-border-l2,rgba(120,120,140,.32));
  background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-primary,inherit);
  font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:13px;line-height:1;outline:none;transition:border-color .15s}
.arkq-cfg-input:focus{border-color:var(--dsw-alias-state-business-primary,#3b82f6)}
.arkq-cfg-input[aria-invalid="true"]{border-color:var(--dsw-alias-state-error-primary,#dc2626)}
.arkq-cfg-btn{height:32px;padding:0 12px;border-radius:var(--dsw-radius-sm,8px);cursor:pointer;white-space:nowrap;
  border:1px solid var(--dsw-alias-border-l2,rgba(120,120,140,.32));
  background:var(--dsw-alias-interactive-bg-hover,rgba(120,120,140,.08));
  color:var(--dsw-alias-label-primary,inherit);font-family:inherit;font-size:12px;font-weight:500;line-height:1;transition:background .15s,border-color .15s,opacity .15s}
.arkq-cfg-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-active,rgba(120,120,140,.16))}
.arkq-cfg-btn:disabled{opacity:.48;cursor:not-allowed}
.arkq-cfg-btn.primary{border-color:color-mix(in srgb,var(--dsw-alias-button-primary-fill,var(--dsw-alias-state-business-primary,#2563eb)) 60%,transparent);
  background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-state-business-primary,#2563eb));color:var(--dsw-alias-label-primary-foreground,#fff)}
.arkq-cfg-btn.primary:hover:not(:disabled){filter:brightness(1.06)}
.arkq-cfg-btn.danger{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 45%,transparent);
  color:var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 8%,transparent)}
.arkq-cfg-btn.danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 16%,transparent)}
.arkq-cfg-msg{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#6a6a7a)}
.arkq-cfg-msg.err{color:var(--dsw-alias-state-error-primary,#dc2626)}
.arkq-cfg-msg.ok{color:var(--dsw-alias-state-success-primary,#1f7a52)}
body[data-ds-dark-theme] .arkq-cfg-card{background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.03));border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.12))}
body[data-ds-dark-theme] .arkq-cfg-input{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.22));border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.16))}
body[data-ds-dark-theme] .arkq-cfg-status.ok,body[data-ds-dark-theme] .arkq-cfg-msg.ok{color:var(--dsw-alias-state-success-primary,#5ad69c)}
body[data-ds-dark-theme] .arkq-cfg-msg.err,body[data-ds-dark-theme] .arkq-cfg-btn.danger{color:var(--dsw-alias-state-error-primary,#f87171)}
`;

    function ensureStyle() {
      if (typeof document === "undefined") return () => {};
      let el = document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`);
      if (el) {
        el.textContent = STYLE;
        return () => {};
      }
      el = document.createElement("style");
      el.setAttribute("data-plugin-css", STYLE_ID);
      el.textContent = STYLE;
      document.head.appendChild(el);
      return () => { try { el.remove(); } catch { /* 幂等 */ } };
    }

    /** 拉取额度 / 发起或取消 OAuth 授权；自带超时防止按钮永久锁死。 */
    async function fetchQuota({ force = false, login = false, cancelLogin = false, logout = false, signal, progressOnly = false } = {}) {
      const url = progressOnly ? QUOTA + "/catalog" : cancelLogin ? LOGIN_CANCEL : logout ? LOGOUT : login ? LOGIN : force ? REFRESH : QUOTA;
      const timeoutMs = (login || cancelLogin || logout) ? 30_000 : 45_000;
      const timeout = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(timeoutMs)
        : null;
      const combined = signal && timeout && typeof AbortSignal.any === "function"
        ? AbortSignal.any([signal, timeout])
        : (signal || timeout);
      const response = await fetch(url, {
        method: (login || cancelLogin || logout || force) ? "POST" : "GET",
        credentials: "same-origin",
        headers: { accept: "application/json" },
        ...(combined ? { signal: combined } : {}),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        if (login && payload && typeof payload === "object") return payload;
        const detail = typeof payload?.error === "string" && payload.error.trim()
          ? payload.error.trim()
          : typeof payload?.message === "string" && payload.message.trim()
            ? payload.message.trim()
            : `HTTP ${response.status}`;
        throw new Error(detail);
      }
      if (!payload || typeof payload !== "object") throw new Error(`HTTP ${response.status}`);
      return payload;
    }

    async function requestCredentials(method, body, queryRef) {
      const url = queryRef ? `${CREDENTIALS}?ref=${encodeURIComponent(queryRef)}` : CREDENTIALS;
      const headers = { accept: "application/json" };
      const init = { method, credentials: "same-origin", cache: "no-store", headers };
      if (body !== undefined) {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        init.signal = AbortSignal.timeout(15_000);
      }
      const response = await fetch(url, init);
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload || payload.ok === false) {
        throw new Error(typeof payload?.error === "string" ? payload.error : `HTTP ${response.status}`);
      }
      return payload;
    }

    function validateKeyDraft(raw, labels) {
      const value = typeof raw === "string" ? raw.trim() : "";
      if (!value) return labels.cfgErrEmpty;
      if (value.length > 512) return labels.cfgErrTooLong;
      if (
        (value.startsWith("\"") && value.endsWith("\""))
        || (value.startsWith("'") && value.endsWith("'"))
        || (value.startsWith("`") && value.endsWith("`"))
      ) return labels.cfgErrQuotes;
      if (/^bearer\s+/i.test(value)) return labels.cfgErrBearer;
      if (/^[A-Za-z_][A-Za-z0-9_]*=(?!=*$)/.test(value)) return labels.cfgErrEnvLine;
      if (!/^[\x21-\x7E]+$/.test(value)) return labels.cfgErrChars;
      return null;
    }

    /**
     * 徽标示数固定取**近 5 小时**窗口的已用百分比（用户要求 2026-11-10）。
     *
     * 旧实现取三条窗口里占用比例最高的一项（topWindow），于是同一时刻可能显示
     * weekly 的 74% 而 5 小时窗口才用了 72% —— 用户想盯的是「现在这波用了多少」，
     * 而不是「哪个周期最紧」。所以改成固定 key=fiveHour：
     *   - 命中 fiveHour 就返回它；
     *   - 服务端窗口集合里没有 fiveHour（接口改版/降级）时退回占用最高的一项，
     *     宁可显示近似值也不要空着；
     *   - 完全没有 windows 返回 null（徽标显示「额度」占位，不显示残缺文案）。
     */
    function fiveHourWindow(data) {
      const windows = data?.windows ?? [];
      if (!windows.length) return null;
      const fiveHour = windows.find((item) => item?.key === "fiveHour");
      if (fiveHour) return fiveHour;
      return windows.reduce((best, item) => (item.percentUsed > (best?.percentUsed ?? -1) ? item : best), null);
    }

    function QuotaRow({ item, labels }) {
      const percent = Number.isFinite(item.percentUsed) ? item.percentUsed : 0;
      const high = percent >= 90 ? 2 : percent >= 70 ? 1 : 0;
      const remainingMs = item.resetAt ? item.resetAt - Date.now() : null;
      return h("div", { className: "arkq-row" },
        h("div", { className: "arkq-rowhead" },
          h("span", { className: "arkq-label" }, labels[item.key] || item.label),
          h("span", { className: "arkq-pct" }, percentText(percent)),
        ),
        h("div", { className: "arkq-bar" },
          h("div", { className: "arkq-fill", "data-high": String(high), style: { width: `${Math.min(100, percent)}%` } }),
        ),
        h("div", { className: "arkq-meta" },
          h("span", { className: "arkq-remain" },
            `${labels.remaining} ${formatCredits(item.remaining)} ${labels.of} ${formatCredits(item.quota)}${item.estimated ? ` ${labels.estimatedHint}` : ""}`),
          remainingMs !== null
            ? h("span", null, formatResetText(remainingMs, labels))
            : null,
        ),
      );
    }

    const PANEL_WIDTH = 320;
    const GAP = 8;

    /**
     * 把面板摆在徽标上方：面板底边留 GAP 贴住徽标顶边，右边缘与徽标右边缘对齐。
     * 上方空间不足时翻到下方，保证面板始终完整可见。
     */
    /**
     * 依据实测的面板外框尺寸计算落位：面板底边贴徽标顶边（留 GAP），右边缘与徽标右边缘对齐。
     * 上方放不下时翻到徽标下方，保证完整可见。
     */
    function computeLayout(badge, panel) {
      const margin = 12;
      const width = panel.width || PANEL_WIDTH;
      const height = panel.height || 0;
      const left = Math.min(
        Math.max(margin, badge.right - width),
        Math.max(margin, window.innerWidth - width - margin),
      );
      const above = badge.top - GAP - height;
      const below = badge.bottom + GAP;
      const fitsAbove = above >= margin;
      const fitsBelow = below + height <= window.innerHeight - margin;
      const top = height > 0 && !fitsAbove && fitsBelow ? below : Math.max(margin, above);
      return { top, left };
    }

    function Panel({ catalogRefresh, data, error, auth, onClose, onRefresh, onRelogin, onCancelLogin, onLogout, anchor, badgeRef, labels, HostPortal = null }) {
      const [busy, setBusy] = useState(false);
      const panelRef = useRef(null);
      const mountedRef = useRef(true);
      const [layout, setLayout] = useState(null);
      // 只更新打开面板的本地倒计时，不请求额度接口。
      const [, updateClock] = useState(0);
      useEffect(() => {
        if (!data?.windows?.some(item => item.resetAt > Date.now())) return;
        const timer = setInterval(() => updateClock(n => n + 1), 15_000);
        return () => clearInterval(timer);
      }, [data]);
      const waitingOAuth = auth?.login?.state === "waiting";
      const loginFailedMsg = auth?.login?.state === "failed" && auth?.login?.message ? auth.login.message : null;
      const displayError = error || loginFailedMsg;
      const authorizeUrl = auth?.login?.authorizeUrl || "";
      const authModeLabel = auth?.mode === "aksk"
        ? labels.authModeAksk
        : auth?.mode === "oauth"
          ? labels.authModeOAuth
          : "";

      useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
      }, []);

      // 按 Escape 关闭面板，避免键盘用户无法收起浮层。
      useEffect(() => {
        if (typeof window === "undefined") return undefined;
        const onKeyDown = (event) => { if (event?.key === "Escape") onClose?.(); };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
      }, [onClose]);

      // 先测量真实外框尺寸再落位，内容变化（加载/报错）、窗口 resize 或祖先容器 scroll 时重新量徽标与面板避免错位。
      useLayoutEffect(() => {
        const el = panelRef.current;
        if (!el) return;
        const reposition = () => {
          const box = el.getBoundingClientRect();
          const liveBadge = badgeRef?.current?.getBoundingClientRect?.();
          const targetAnchor = liveBadge && (liveBadge.width > 0 || liveBadge.height > 0) ? liveBadge : anchor;
          setLayout(computeLayout(targetAnchor, { width: box.width, height: box.height }));
        };
        reposition();
        // 内容行数变化会改变高度，用 ResizeObserver 跟随重排。
        let observer = null;
        if (typeof ResizeObserver === "function") {
          observer = new ResizeObserver(() => reposition());
          observer.observe(el);
        }
        window.addEventListener("resize", reposition);
        window.addEventListener("scroll", reposition, true);
        return () => {
          window.removeEventListener("resize", reposition);
          window.removeEventListener("scroll", reposition, true);
          try { observer?.disconnect(); } catch { /* 幂等 */ }
        };
      }, [anchor, badgeRef, data, displayError]);
      const panelStyle = layout
        ? { ...layout, visibility: "visible" }
        : { top: 0, left: 0, visibility: "hidden" };
      const windows = data?.windows ?? [];
      const overlayNode = h("div", { className: "arkq-overlay", onClick: onClose },
        h("div", { ref: panelRef, className: "arkq-panel", style: panelStyle, translate: "no", role: "dialog", "aria-label": labels.title, onClick: (event) => event.stopPropagation() },
          h("div", { className: "arkq-head" },
            h("div", null,
              h("div", { className: "arkq-title" }, labels.title),
              data?.planType || authModeLabel
                ? h("div", { className: "arkq-plan" },
                    [data?.planType ? `${labels.planType} ${data.planType}` : "", authModeLabel].filter(Boolean).join(" · "))
                : null,
            ),
            h("button", {
              type: "button",
              className: "arkq-btn",
              onClick: async () => { setBusy(true); try { await onRefresh(); } finally { if (mountedRef.current) setBusy(false); } },
              disabled: busy,
            }, busy ? "…" : labels.refresh),
          ),
          windows.length
            ? windows.map((item) => h(QuotaRow, { key: item.key, item, labels }))
            : h("div", { className: "arkq-empty" }, waitingOAuth ? `⏳ ${labels.authWaiting}` : (displayError || labels.noData)),
          displayError && windows.length && !waitingOAuth ? h("div", { className: "arkq-err" }, displayError) : null,
          catalogFooter(catalogRefresh, labels === COPY.en, { quota: data?.fetchedAt }),
          waitingOAuth
            ? h("div", { className: "arkq-foot" },
                h("span", null, windows.length ? `⏳ ${labels.authWaiting}` : ""),
                h("span", { style: { display: "flex", gap: 8, alignItems: "center" } },
                  authorizeUrl
                    ? h("a", { className: "arkq-btn", href: authorizeUrl, target: "_blank", rel: "noreferrer" }, labels.authOpenUrl)
                    : null,
                  h("button", {
                    type: "button",
                    className: "arkq-btn",
                    onClick: async () => { setBusy(true); try { await onCancelLogin(); } finally { if (mountedRef.current) setBusy(false); } },
                    disabled: busy,
                  }, labels.authCancel),
                ),
              )
            : h("div", { className: "arkq-foot" },
                h("span", null, data?.fetchedAt
                  ? `${error || data.stale ? labels.staleQuota : labels.refreshed} ${new Date(data.fetchedAt).toLocaleString()}`
                  : ""),
                h("span", { style: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" } },
                  auth?.mode !== "aksk"
                    ? h("button", {
                        type: "button",
                        className: "arkq-btn",
                        title: labels.reloginHint,
                        onClick: async () => { setBusy(true); try { await onRelogin(); } finally { if (mountedRef.current) setBusy(false); } },
                        disabled: busy,
                      }, auth?.mode === "oauth" ? labels.reloginAgain : `🔑 ${labels.relogin}`)
                    : null,
                  auth?.mode === "oauth" && typeof onLogout === "function"
                    ? h("button", {
                        type: "button",
                        className: "arkq-btn",
                        onClick: async () => { setBusy(true); try { await onLogout(); } finally { if (mountedRef.current) setBusy(false); } },
                        disabled: busy,
                      }, labels.authLogout)
                    : null,
                  h("a", {
                    className: "arkq-btn",
                    href: "https://console.volcengine.com/ark/region:cn-beijing/subscription/agent-plan",
                    target: "_blank", rel: "noreferrer",
                  }, labels.detail),
                ),
              ),
        ),
      );
      if (HostPortal) {
        return h(HostPortal, { onKeyDown: (event) => { if (event?.key === "Escape") onClose?.(); } }, overlayNode);
      }
      return createPortal
        ? createPortal(overlayNode, document.body)
        : h("div", { ref: panelRef, className: "arkq-panel", style: panelStyle }, windows.length ? windows.map((item) => h(QuotaRow, { key: item.key, item, labels })) : labels.noData);
    }

    /** 本插件 provider id 的兜底值（宿主路由返回后会以其为准）。 */
    const DEFAULT_PROVIDER_ID = "ark-agent-plan";

    /**
     * 从徽标容器向上走祖先，在最近的 composer 子树里找模型触发器，
     * 读出当前会话选中模型的 provider id。找不到（未选模型/占位文本）返回 null。
     * 菜单选项行挂在 body 门车里，不会被 composer 祖先的子树查询命中。
     */
    function readTriggerProvider(root) {
      if (typeof document === "undefined") return null;
      let node = root;
      while (node && node !== document.body && node.parentElement) {
        const span = node.querySelector?.('[class*="triggerLabel"] [data-provider-id]');
        if (span) return span.getAttribute("data-provider-id");
        node = node.parentElement;
      }
      return null;
    }

    function Badge(props = {}) {
      const [open, setOpen] = useState(false);
      const [data, setData] = useState(null);
      const [error, setError] = useState(null);
      const [anchor, setAnchor] = useState({ top: 0, left: 0, right: 0, bottom: 0, width: 0 });
      // 只有当前会话选中的模型属于本插件 provider 时才显示徽标。
      const [mine, setMine] = useState(false);
      const [auth, setAuth] = useState(null);
      const [catalogRefresh, setCatalogRefresh] = useState(null);
      // DSH 0.3+ 标准会话槽位 props：直接订阅 modelSelection 投影与宿主 Portal，
      // 有投影值时免去整棵 document.body 的 MutationObserver；新会话或 0.2.x 自动回退 DOM 探测。
      const hasProjection = typeof props?.useProjection === "function";
      const modelSelection = hasProjection ? props.useProjection("modelSelection") : undefined;
      const projectedProvider = (modelSelection?.next ?? modelSelection?.lastUsed)?.provider ?? null;
      const HostPortal = typeof props?.useDocumentPortal === "function" ? props.useDocumentPortal() : null;
      const ref = useRef(null);
      const containerRef = useRef(null);
      const providerIdRef = useRef(DEFAULT_PROVIDER_ID);
      const projectedProviderRef = useRef(projectedProvider);
      projectedProviderRef.current = projectedProvider;
      // A4（2026-11-24 审计）：请求序号守卫。慢 GET（轮询）晚于新 POST（手动刷新）
      // 到达时，旧响应不得覆盖新数据——与服务端 quota.js 的 #seq 守卫同款。
      const loadSeqRef = useRef(0);
      const openRef = useRef(false);
      const mountedRef = useRef(true);
      const abortRef = useRef(null);
      const inFlightRef = useRef(false);
      const userActionRef = useRef(false);
      openRef.current = open;
      const labels = t();

      const load = useCallback(async (force, login = false, cancelLogin = false, logout = false, opts = {}) => {
        const isUserAction = Boolean(force || login || cancelLogin || logout);
        const isBackground = Boolean(opts?.background && !isUserAction);
        if (isBackground && (inFlightRef.current || userActionRef.current)) return null;
        const seq = ++loadSeqRef.current;
        if (isUserAction || !isBackground) {
          try { abortRef.current?.abort(); } catch { /* ignore */ }
        }
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        abortRef.current = controller;
        inFlightRef.current = true;
        if (isUserAction) userActionRef.current = true;
        try {
          const progressOnly = isBackground && opts.progressOnly;
          const payload = await fetchQuota({ force, login, cancelLogin, logout, signal: controller?.signal, progressOnly });
          if (!mountedRef.current || seq !== loadSeqRef.current) return payload;
          if (payload?.catalogRefresh) setCatalogRefresh(payload.catalogRefresh);
          if (progressOnly) return payload;
          if (payload?.auth) setAuth(payload.auth);
          if (payload?.provider?.id) {
            const nextId = String(payload.provider.id);
            if (providerIdRef.current !== nextId) {
              providerIdRef.current = nextId;
              const active = projectedProviderRef.current ?? readTriggerProvider(containerRef.current);
              setMine(active === nextId);
            }
          }
          if (payload?.auth?.mode === "none") {
            setData(null);
            setError(payload.ok ? null : payload.error || t().noData);
            return payload;
          }
          if (logout) {
            if (payload?.ok) {
              setData(payload.data ?? null);
              setError(null);
            } else if (payload?.error) {
              setError(payload.error);
            }
            return payload;
          }
          if (login || cancelLogin) {
            if (payload?.data) setData(payload.data);
            if (!payload.ok && payload.error) setError(payload.error);
            else if (login) setError(null);
            return payload;
          }
          if (payload.ok) { setData(payload.data); setError(null); }
          else {
            // 服务端明确返回 null 表示缓存已清除。断网时保留旧值并标明来源。
            if (payload.data !== undefined) setData(payload.data);
            setError(payload.error || t().noData);
          }
          return payload;
        } catch (event) {
          if (!mountedRef.current || seq !== loadSeqRef.current || event?.name === "AbortError") return null;
          if (opts.progressOnly) return null;
          const sep = lang() === "en" ? ": " : "：";
          const detail = typeof event?.message === "string" && event.message ? event.message : String(event);
          setError(`${t().fetchFail}${sep}${detail}`);
          return null;
        } finally {
          if (seq === loadSeqRef.current) {
            inFlightRef.current = false;
            userActionRef.current = false;
          }
        }
      }, []);

      const onClose = useCallback(() => {
        openRef.current = false;
        setOpen(false);
      }, []);

      // OAuth 等待授权期间高频轮询（2.5s），一旦授权完成立即更新额度面板；有在途请求或用户动作时跳过不打断。
      const oauthWaiting = auth?.login?.state === "waiting";
      useEffect(() => {
        if (!oauthWaiting) return undefined;
        const timer = setInterval(() => { load(false, false, false, false, { background: true }); }, 2_500);
        return () => clearInterval(timer);
      }, [oauthWaiting, load]);

      // 优先读 DSH 0.3 modelSelection 投影；为空（新会话未切换/0.2.x）时退回 DOM 触发器探测。
      const probe = useCallback(() => {
        const active = projectedProviderRef.current ?? readTriggerProvider(containerRef.current);
        setMine(active === providerIdRef.current);
      }, []);

      useEffect(() => {
        if (projectedProvider !== null) probe();
      }, [projectedProvider, probe]);

      useEffect(() => {
        if (hasProjection && projectedProvider !== null) return undefined;
        if (typeof document === "undefined" || typeof MutationObserver === "undefined") return undefined;
        probe();
        let timer = null;
        // 节流 400ms：聊天流式输出会高频触发 DOM 变更，探测本身只是小范围查询。
        const schedule = () => {
          if (timer !== null) return;
          timer = setTimeout(() => { timer = null; probe(); }, 400);
        };
        const observer = new MutationObserver(schedule);
        observer.observe(document.body, {
          subtree: true, childList: true, attributes: true,
          attributeFilter: ["data-provider-id"],
        });
        window.addEventListener("focus", schedule);
        return () => {
          if (timer !== null) { clearTimeout(timer); timer = null; }
          observer.disconnect();
          window.removeEventListener("focus", schedule);
        };
      }, [hasProjection, projectedProvider, probe]);

      // 切到其他 provider（mine 变 false）时重置弹窗状态，避免切回后弹窗自动弹出或阻断轮询。
      useEffect(() => {
        if (!mine) {
          openRef.current = false;
          setOpen(false);
        }
      }, [mine]);

      // 挂载时拉取一次（发现自定义 provider.id），卸载时中止在途请求。
      useEffect(() => {
        mountedRef.current = true;
        ensureStyle();
        load(false);
        return () => {
          mountedRef.current = false;
          try { abortRef.current?.abort(); } catch { /* ignore */ }
          abortRef.current = null;
        };
      }, [load]);

      const tracking = open && !oauthWaiting && (["queued", "probing"].includes(catalogRefresh?.state) || catalogRefresh?.probing || catalogRefresh?.queued);
      // 仅在当前选中本插件 provider（mine === true）且页面可见时才每 30 秒后台轮询。
      useEffect(() => {
        if (!mine) return undefined;
        const timer = setInterval(() => {
          if (openRef.current && !tracking) return;
          if (typeof document !== "undefined" && document.hidden) return;
          load(false, false, false, false, { background: true, progressOnly: tracking });
        }, tracking ? 2500 : POLL_MS);
        const onVis = () => {
          if (typeof document !== "undefined" && !document.hidden && !openRef.current) {
            load(false, false, false, false, { background: true });
          }
        };
        if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
          document.addEventListener("visibilitychange", onVis);
        }
        return () => {
          clearInterval(timer);
          if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
            document.removeEventListener("visibilitychange", onVis);
          }
        };
      }, [mine, load, tracking]);

      const toggle = async () => {
        if (!open && ref.current) {
          // 传完整矩形：定位要用 right/bottom，裁剪字段会让面板落错位置。
          const rect = ref.current.getBoundingClientRect();
          setAnchor({ top: rect.top, left: rect.left, right: rect.right, bottom: rect.bottom, width: rect.width });
          openRef.current = true;
          setOpen(true);
          // 打开面板时强制回源，保证看到最新额度。
          await load(true);
          return;
        }
        openRef.current = false;
        setOpen(false);
      };

      // 徽标示数固定用近 5 小时窗口（见 fiveHourWindow 的注释）。
      const shown = fiveHourWindow(data);
      const warn = shown && shown.percentUsed >= 90;
      // 首屏数据未到时只显示「额度」，避免闪出「额度？」这种残缺文案。
      const text = shown
        ? `${data?.planType ? data.planType.replace(/^./, (c) => c.toUpperCase()) + " · " : ""}${percentText(shown.percentUsed)}`
        : labels.badge;

      // 当前模型不属于本插件 provider 时整块不渲染（连按钮都不占位）。
      // 注意：containerRef 必须挂在外层，否则探测拿不到祖先链、永远判为不匹配。
      if (!mine) {
        return h("span", { ref: containerRef, style: { display: "none" } });
      }

      return h(React.Fragment, null,
        h("button", {
          type: "button",
          ref: (node) => { ref.current = node; containerRef.current = node; },
          className: "arkq-badge",
          "data-warn": warn ? "1" : "0",
          "aria-expanded": open,
          translate: "no",
          onClick: toggle,
          title: labels.title,
        },
          h("span", { className: "arkq-dot" }),
          shown && (error || data?.stale) ? `${text} · ${labels.staleQuota}` : text,
        ),
        open
          ? h(Panel, {
              catalogRefresh, data, error, auth, labels, anchor, badgeRef: ref, HostPortal,
              onClose,
              onRefresh: () => load(true),
              onRelogin: () => load(false, true),
              onCancelLogin: () => load(false, false, true),
              onLogout: () => load(false, false, false, true),
            })
          : null,
      );
    }

    /** 插件页 API Key 配置窗口：通过 plugins.bundle.config 渲染，输入粘贴时可见，保存后收起并隔离存入 DSH 凭据库。 */
    function ApiKeyConfigSection() {
      const labels = t();
      const [items, setItems] = useState([]);
      const [loading, setLoading] = useState(true);
      const [loadError, setLoadError] = useState(null);
      const [editing, setEditing] = useState({});
      const [drafts, setDrafts] = useState({});
      const [busy, setBusy] = useState({});
      const [confirmClear, setConfirmClear] = useState({});
      const [feedback, setFeedback] = useState({});
      const mountedRef = useRef(true);
      const busyRef = useRef({});

      const load = useCallback(async () => {
        setLoading(true);
        setLoadError(null);
        try {
          const data = await requestCredentials("GET");
          if (!mountedRef.current) return;
          setItems(Array.isArray(data.items) ? data.items : []);
        } catch (error) {
          if (!mountedRef.current) return;
          setLoadError(error instanceof Error ? error.message : String(error));
        } finally {
          if (mountedRef.current) setLoading(false);
        }
      }, []);

      useEffect(() => {
        mountedRef.current = true;
        load();
        return () => {
          mountedRef.current = false;
        };
      }, [load]);

      const sourceLabel = (source) => {
        if (source === "file") return labels.cfgSrcFile;
        if (source === "env") return labels.cfgSrcEnv;
        if (source === "dotenv") return labels.cfgSrcDotenv;
        if (source === "other") return labels.cfgSrcOther;
        return null;
      };

      const startEdit = (ref) => {
        setDrafts((prev) => ({ ...prev, [ref]: "" }));
        setEditing((prev) => ({ ...prev, [ref]: true }));
        setConfirmClear((prev) => ({ ...prev, [ref]: false }));
        setFeedback((prev) => ({ ...prev, [ref]: null }));
      };

      const cancelEdit = (ref) => {
        setDrafts((prev) => ({ ...prev, [ref]: "" }));
        setEditing((prev) => ({ ...prev, [ref]: false }));
        setFeedback((prev) => ({ ...prev, [ref]: null }));
      };

      const onSave = async (item, event) => {
        if (event && typeof event.preventDefault === "function") event.preventDefault();
        const ref = item.ref;
        if (!item.writable || busy[ref] || busyRef.current[ref]) return;
        const raw = drafts[ref] ?? "";
        const err = validateKeyDraft(raw, labels);
        if (err) {
          setFeedback((prev) => ({ ...prev, [ref]: { kind: "err", text: err } }));
          return;
        }
        busyRef.current[ref] = true;
        setBusy((prev) => ({ ...prev, [ref]: true }));
        setFeedback((prev) => ({ ...prev, [ref]: null }));
        try {
          const data = await requestCredentials("POST", { ref, value: raw.trim() });
          if (!mountedRef.current) return;
          setDrafts((prev) => ({ ...prev, [ref]: "" }));
          setEditing((prev) => ({ ...prev, [ref]: false }));
          setConfirmClear((prev) => ({ ...prev, [ref]: false }));
          if (Array.isArray(data.items)) setItems(data.items);
          setFeedback((prev) => ({ ...prev, [ref]: { kind: "ok", text: labels.cfgSaved } }));
        } catch (error) {
          if (!mountedRef.current) return;
          setFeedback((prev) => ({ ...prev, [ref]: { kind: "err", text: error instanceof Error ? error.message : String(error) } }));
        } finally {
          delete busyRef.current[ref];
          if (mountedRef.current) setBusy((prev) => ({ ...prev, [ref]: false }));
        }
      };

      const onClear = async (item) => {
        const ref = item.ref;
        if (!item.writable || !item.canClear || busy[ref] || busyRef.current[ref]) return;
        busyRef.current[ref] = true;
        setBusy((prev) => ({ ...prev, [ref]: true }));
        setFeedback((prev) => ({ ...prev, [ref]: null }));
        try {
          const data = await requestCredentials("DELETE", undefined, ref);
          if (!mountedRef.current) return;
          setDrafts((prev) => ({ ...prev, [ref]: "" }));
          setEditing((prev) => ({ ...prev, [ref]: false }));
          setConfirmClear((prev) => ({ ...prev, [ref]: false }));
          if (Array.isArray(data.items)) setItems(data.items);
          setFeedback((prev) => ({ ...prev, [ref]: { kind: "ok", text: labels.cfgCleared } }));
        } catch (error) {
          if (!mountedRef.current) return;
          setFeedback((prev) => ({ ...prev, [ref]: { kind: "err", text: error instanceof Error ? error.message : String(error) } }));
        } finally {
          delete busyRef.current[ref];
          if (mountedRef.current) setBusy((prev) => ({ ...prev, [ref]: false }));
        }
      };

      return h("div", { className: "arkq-cfg", "data-plugin-api-key-config": PACKAGE_NAME },
        h("div", { className: "arkq-cfg-head" },
          h("h4", { className: "arkq-cfg-title" }, labels.cfgTitle),
          h("span", { className: "arkq-cfg-lock" }, `🔒 ${labels.cfgLock}`)),
        h("p", { className: "arkq-cfg-sub" }, labels.cfgSubtitle),
        loading
          ? h("p", { className: "arkq-cfg-msg" }, labels.cfgLoading)
          : loadError
            ? h("div", { className: "arkq-cfg-ctrl" },
                h("p", { className: "arkq-cfg-msg err", style: { flex: 1 } }, `${labels.cfgLoadFail}${lang() === "en" ? ": " : "："}${loadError}`),
                h("button", { type: "button", className: "arkq-cfg-btn", onClick: load }, labels.cfgRetry))
            : h("div", { className: "arkq-cfg-list" },
                ...items.map((item) => {
                  const meta = labels.cfgKinds[item.kind] ?? { label: item.ref, desc: "", placeholder: labels.cfgErrEmpty };
                  const isEditing = !item.configured || Boolean(editing[item.ref]);
                  const isBusy = Boolean(busy[item.ref]);
                  const draft = drafts[item.ref] ?? "";
                  const fb = feedback[item.ref];
                  const src = sourceLabel(item.source);
                  const confirming = Boolean(confirmClear[item.ref]);
                  return h("div", { key: item.ref, className: "arkq-cfg-card", "data-credential-ref": item.ref },
                    h("div", { className: "arkq-cfg-card-top" },
                      h("div", { className: "arkq-cfg-name-wrap" },
                        h("span", { className: "arkq-cfg-name" }, meta.label),
                        h("span", { className: `arkq-cfg-tag${item.required ? " req" : ""}` },
                          item.required ? labels.cfgRequired : labels.cfgOptional),
                        src ? h("span", { className: "arkq-cfg-tag" }, src) : null),
                      h("span", { className: `arkq-cfg-status${item.configured ? " ok" : ""}` },
                        h("i", { className: "arkq-cfg-dot", "aria-hidden": "true" }),
                        item.configured ? labels.cfgConfigured : labels.cfgNotConfigured)),
                    h("p", { className: "arkq-cfg-desc" },
                      meta.desc,
                      h("code", { className: "arkq-cfg-code" }, item.ref)),
                    item.configured && !isEditing
                      ? h("div", { className: "arkq-cfg-ctrl" },
                          h("div", { className: "arkq-cfg-mask", "aria-label": labels.cfgMaskLabel }, item.masked || MASK_DOTS),
                          h("button", {
                            type: "button",
                            className: "arkq-cfg-btn",
                            disabled: !item.writable || isBusy,
                            onClick: () => startEdit(item.ref),
                          }, labels.cfgReplace),
                          item.canClear
                            ? (confirming
                              ? h(React.Fragment, null,
                                  h("button", {
                                    type: "button",
                                    className: "arkq-cfg-btn danger",
                                    disabled: isBusy,
                                    onClick: () => onClear(item),
                                  }, labels.cfgClearConfirm),
                                  h("button", {
                                    type: "button",
                                    className: "arkq-cfg-btn",
                                    disabled: isBusy,
                                    onClick: () => setConfirmClear((prev) => ({ ...prev, [item.ref]: false })),
                                  }, labels.cfgCancel))
                              : h("button", {
                                  type: "button",
                                  className: "arkq-cfg-btn danger",
                                  disabled: isBusy,
                                  onClick: () => setConfirmClear((prev) => ({ ...prev, [item.ref]: true })),
                                }, labels.cfgClear))
                            : null)
                      : h("form", { className: "arkq-cfg-ctrl", onSubmit: (e) => onSave(item, e), autoComplete: "off" },
                          h("input", {
                            type: "text",
                            className: "arkq-cfg-input",
                            value: draft,
                            placeholder: meta.placeholder,
                            autoComplete: "off",
                            autoCapitalize: "off",
                            autoCorrect: "off",
                            spellCheck: false,
                            disabled: !item.writable || isBusy,
                            "aria-label": meta.label,
                            "aria-invalid": fb?.kind === "err" ? "true" : "false",
                            "data-isolated-after-save": "true",
                            onChange: (e) => {
                              const next = e?.target?.value ?? "";
                              setDrafts((prev) => ({ ...prev, [item.ref]: next }));
                              if (fb?.kind === "err") setFeedback((prev) => ({ ...prev, [item.ref]: null }));
                            },
                            onKeyDown: (e) => {
                              if (e?.key === "Escape" && item.configured) cancelEdit(item.ref);
                            },
                          }),
                          h("button", {
                            type: "submit",
                            className: "arkq-cfg-btn primary",
                            disabled: !item.writable || isBusy || !draft.trim(),
                          }, isBusy ? labels.cfgSaving : labels.cfgSave),
                          item.configured
                            ? h("button", {
                                type: "button",
                                className: "arkq-cfg-btn",
                                disabled: isBusy,
                                onClick: () => cancelEdit(item.ref),
                              }, labels.cfgCancel)
                            : null),
                    !item.writable
                      ? h("p", { className: "arkq-cfg-msg" }, labels.cfgReadOnly)
                      : (item.configured && !item.canClear && !isEditing
                        ? h("p", { className: "arkq-cfg-msg" }, labels.cfgEnvOverrideHint)
                        : null),
                    fb ? h("p", { className: `arkq-cfg-msg ${fb.kind}`, role: fb.kind === "err" ? "alert" : "status" }, fb.text) : null);
                })));
    }

    function apply(ctx) {
      ctx.effect(() => ensureStyle(), "dsh-ark-agent-plan: styles");
      const slots = ctx.get("slots");
      if (!slots || typeof slots.inject !== "function" || typeof slots.register !== "function") return;
      // 插件页配置窗口（DSH 0.3+ plugins.bundle.config 槽位）：先于输入栏徽标注册，
      // 既让插件页直接提供 API Key 录入（保存后收起隔离），也保持既有离线单测对输入栏注册的兼容。
      ctx.effect(() => {
        try {
          return slots.inject("plugins.bundle.config", () => {
            try {
              const dispose = slots.register(
                { name: "plugins.bundle.config", key: PACKAGE_NAME },
                (props) => h(ApiKeyConfigSection, props),
              );
              return typeof dispose === "function" ? dispose : () => {};
            } catch (error) {
              ctx.logger?.warn?.(new Error(`ark-agent-plan: 挂载插件页 API Key 配置失败 —— ${error instanceof Error ? error.message : String(error)}`));
              return () => {};
            }
          });
        } catch {
          return () => {};
        }
      }, "dsh-ark-agent-plan: bundle config");
      const seat = { name: "conversation.input.right", order: 42 };
      ctx.effect(() => slots.inject(seat.name, () => {
        try {
          const dispose = slots.register(
            { name: seat.name, id: "ark-agent-plan-quota", order: seat.order },
            (props) => h(Badge, props),
          );
          const release = typeof dispose === "function" ? dispose : () => {};
          return () => { try { release(); } catch { /* 幂等 */ } };
        } catch (error) {
          ctx.logger?.warn?.(new Error(`ark-agent-plan: 挂载额度徽标失败 —— ${error instanceof Error ? error.message : String(error)}`));
          return () => {};
        }
      }), "dsh-ark-agent-plan: quota badge");
    }

    exports.apply = apply;
    // 动态插件的 fiber 只看得见声明过的服务：slots 是徽标唯一硬依赖。
    exports.inject = ["slots"];
    // 纯函数导出：仅供离线测试断言「徽标示数取哪个窗口」这类规则，
    // 运行时不会用到（模块加载器只校验 apply 存在）。
    exports.fiveHourWindow = fiveHourWindow;
    exports.percentText = percentText;
    exports.formatResetText = formatResetText;

    return module.exports;
  },
});
