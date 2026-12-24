import { type InterfaceTheme, LAMINA_PALETTE } from '../../shared/theme-colors'

function paletteCss(theme: InterfaceTheme): string {
  return Object.entries(LAMINA_PALETTE[theme])
    .map(([name, value]) => `--lc-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}:${value}`)
    .join(';')
}

/** Minimal continuation view. Models, tools and persistence remain in Desktop. */
export const LOCAL_CHAT_WEB_UI = `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="manifest" href="/manifest.webmanifest"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="viewport" content="width=device-width,initial-scale=1,interactive-widget=resizes-content"><meta name="theme-color" content="${LAMINA_PALETTE.light.background}" media="(prefers-color-scheme: light)"><meta name="theme-color" content="${LAMINA_PALETTE.dark.background}" media="(prefers-color-scheme: dark)"><title>Lumina Chat Web</title>
<style>
:root{${paletteCss('light')};color-scheme:light}
@media(prefers-color-scheme:dark){:root{${paletteCss('dark')};color-scheme:dark}}
:root[data-theme=light]{${paletteCss('light')};color-scheme:light}
:root[data-theme=dark]{${paletteCss('dark')};color-scheme:dark}
:root{font:16px system-ui,sans-serif;color:var(--lc-ink);background:var(--lc-background)}*{box-sizing:border-box}body{margin:0;height:100dvh;overflow-x:hidden}button,input,textarea,select{font:inherit}button{cursor:pointer;border:0;border-radius:999px;padding:.65rem .85rem;background:transparent;color:inherit}button:hover{background:var(--lc-raised)}button:disabled{cursor:default;opacity:.45}button:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid var(--lc-focus);outline-offset:2px}[hidden]{display:none!important}.app{display:grid;grid-template-columns:250px 1fr;height:100%;overflow:hidden}aside{background:var(--lc-raised);display:flex;flex-direction:column;min-height:0;padding:12px 10px}.brand{font-weight:650;font-size:19px;padding:2px 10px 10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.brand span{color:var(--lc-accent-text)}.aside-heading{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:0 6px 0 10px;color:var(--lc-muted);font-size:13px}.aside-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#refresh{flex:none;width:30px;height:30px;padding:0;display:grid;place-items:center;font-size:16px;line-height:1;border-radius:8px;color:var(--lc-muted)}#chats{overflow-y:auto;padding-top:4px;flex:1;min-height:0}.chat{display:flex;align-items:center;gap:8px;width:100%;text-align:left;margin:2px 0;padding:.42rem .6rem;font-size:14px;border-radius:6px}.chat .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1}
.chat .tm{flex:none;font-size:12px;color:var(--lc-muted);font-variant-numeric:tabular-nums}
.chat .tm.now{color:var(--lc-accent)}.gen-dot{width:8px;height:8px;border-radius:50%;background:var(--lc-accent);flex:none;animation:gen-pulse 1.4s ease-in-out infinite}.folder-head{display:flex;align-items:center;gap:7px;width:100%;margin:8px 0 2px;padding:.4rem .55rem;font-size:14px;font-weight:650;color:var(--lc-ink);text-align:left;background:color-mix(in srgb,var(--lc-border) 55%,transparent);border-radius:8px}.folder-head .chev{flex:none;transition:transform .15s ease}.folder-head[aria-expanded=false] .chev{transform:rotate(-90deg)}.folder-head .fld{flex:none;color:var(--lc-muted)}.folder-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}.folder-group{padding-left:15px}.chat[aria-current=true]{background:var(--lc-border);color:var(--lc-accent-text)}@keyframes gen-pulse{50%{opacity:.3}}main{display:flex;flex-direction:column;min-width:0;min-height:0}header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:15px 28px;border-bottom:1px solid var(--lc-border)}h1{font-size:17px;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}header p{margin:3px 0 0;font-size:12px;color:var(--lc-muted)}.header-text{flex:1;min-width:0}#messages{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding:28px max(24px,calc((100% - 850px)/2));scrollbar-gutter:stable}.message{display:flex;flex-direction:column;align-items:flex-start;margin:0 0 24px;line-height:1.7;letter-spacing:.1px;max-width:100%}.message>*{min-width:0;max-width:100%}.message-content{min-width:0}.assistant .bubble{white-space:normal;overflow-wrap:anywhere;word-break:normal;min-width:0;max-width:100%;background:transparent;border-radius:0;padding:0;color:color-mix(in srgb,var(--lc-ink) 92%,transparent)}.assistant .bubble strong{color:var(--lc-ink);font-weight:650}.user .bubble{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;background:var(--lc-message-fill);color:var(--lc-message-ink);border-radius:21px;padding:13px 16px;max-width:90%}.user .bubble .message-content{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}.message-error{font-size:13px;color:var(--lc-danger);margin-top:6px}footer{padding:0 max(24px,calc((100% - 850px)/2)) 14px}#status{font-size:13px;min-height:21px;margin:0 6px 7px;color:var(--lc-muted)}#status[data-error=true]{color:var(--lc-danger)}.composer{display:flex;align-items:flex-end;gap:12px;border:1px solid var(--lc-border);border-radius:23px;padding:14px;background:var(--lc-background);box-shadow:0 2px 5px #00000006}textarea{flex:1;min-width:0;resize:none;background:transparent;border:0;padding:4px 7px;line-height:1.5;min-height:48px;max-height:180px;color:inherit}textarea:focus{outline:none}#send{flex:none;width:42px;height:42px;border-radius:50%;background:var(--lc-accent);color:#fff;padding:0;display:grid;place-items:center}#send svg{display:block}.footnote{font-size:11px;text-align:center;margin:8px 0 0;color:var(--lc-muted)}.overlay{position:fixed;inset:0;display:grid;place-items:center;background:color-mix(in srgb,var(--lc-background) 96%,transparent);padding:24px}.login{width:min(440px,100%);padding:28px;border:1px solid var(--lc-border);border-radius:24px;background:var(--lc-background);box-shadow:0 12px 40px #00000009}.login h2{margin:0;font-size:23px}.login p{color:var(--lc-muted);line-height:1.6;font-size:14px}.login label{display:block;font-size:13px;margin:20px 0 7px}.login input{width:100%;padding:12px;border:1px solid var(--lc-border);border-radius:10px;background:var(--lc-surface)}.login button{background:var(--lc-accent);color:var(--lc-accent-ink);width:100%;margin-top:12px}
#picker-model{width:100%;padding:10px;margin:4px 0 8px;border:1px solid var(--lc-border);border-radius:10px;background:var(--lc-surface);color:var(--lc-ink)}.login #login-error{color:var(--lc-danger)}#device-sheet{background:rgba(0,0,0,.4);place-items:end center;padding:12px}#device-sheet .login{padding:22px}#device-token,#device-forget{background:transparent;color:var(--lc-soft-ink);border:1px solid var(--lc-border)}#device-forget{color:var(--lc-danger)}.message-meta{font-size:12px;color:var(--lc-muted);margin:5px 6px 0;line-height:1.4;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
#nav-toggle,#new-chat{flex:none;background:var(--lc-raised);color:var(--lc-soft-ink);width:38px;height:38px;font-size:17px;padding:0;line-height:1;border-radius:10px;display:grid;place-items:center}#new-chat{font-size:21px}.title-row{display:flex;align-items:center;gap:8px;min-width:0}.title-row h1{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.conn-dot{flex:none;width:9px;height:9px;border-radius:50%;background:#d64545}.conn-dot[data-state=ok]{background:#2e9e5b}.conn-dot[data-state=wait]{background:#d99a1e}.aside-foot{border-top:1px solid var(--lc-border);margin-top:8px;padding-top:6px;display:flex;flex-direction:column}.aside-row{display:flex;align-items:center;gap:10px;width:100%;background:transparent;color:var(--lc-soft-ink);padding:10px;border-radius:10px;font-size:14px;text-align:left;min-height:44px}.aside-row:hover{background:var(--lc-border)}.row-icon{width:22px;display:grid;place-items:center;flex:none}.row-label{flex:1}.row-value{font-size:13px;color:var(--lc-muted)}#nav-scrim{position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:20}
@media(min-width:681px){body.nav-collapsed .app{grid-template-columns:1fr}body.nav-collapsed aside{display:none}}
@media(max-width:680px){.app{grid-template-columns:1fr}aside{position:fixed;top:0;left:0;bottom:0;z-index:25;width:min(320px,82vw);transform:translateX(-105%);transition:transform .2s ease;box-shadow:8px 0 24px rgba(0,0,0,.25)}body.nav-open aside{transform:none}header{padding:9px 12px;gap:8px}header p{display:none}.header-text{flex:1;min-width:0}#nav-toggle,#new-chat{width:44px;height:44px;font-size:19px;border-radius:12px}.folder-head{min-height:40px}#messages{padding:20px 16px}footer{padding:0 16px 10px}.user .bubble{max-width:90%}}
/* Phone composer: the message field takes the full pill width and the action
buttons (web search, photo, voice, stop, send) move to their own right-aligned
row beneath it, so the soft keyboard can no longer squeeze the input to a few
characters. Combined with interactive-widget=resizes-content (Chrome/Edge) and
the visualViewport pin in the script below (iOS), the row stays visible above
the keyboard while typing. Desktop (above 640px) keeps the single-row layout. */
@media(max-width:640px){.composer{flex-wrap:wrap;gap:8px}textarea{flex:1 1 100%}#web{margin-left:auto}}
.bubble .wao-message-markdown> :first-child{margin-top:0}.bubble .wao-message-markdown> :last-child{margin-bottom:0}.assistant .bubble p{margin:1rem 0}.assistant .bubble> :first-child p{margin-top:.25rem}.assistant .bubble> :last-child p{margin-bottom:.25rem}.bubble ul,.bubble ol{margin:.75em 0 .8em;padding-left:1.5em}.bubble li{margin:.25em 0}.bubble li p{margin:.25em 0}.bubble h1,.bubble h2,.bubble h3,.bubble h4{white-space:normal;line-height:1.35;font-weight:650;color:var(--lc-ink);letter-spacing:normal}.assistant .bubble h1{font-size:1.35em;margin:1.25rem 0 .5rem}.assistant .bubble h2{font-size:1.2em;margin:1.1rem 0 .45rem}.assistant .bubble h3{font-size:1.1em;font-weight:600;margin:1rem 0 .4rem}.assistant .bubble h4{font-size:1em;font-weight:600;margin:.9rem 0 .35rem}.assistant .bubble h1:first-child,.assistant .bubble h2:first-child,.assistant .bubble h3:first-child,.assistant .bubble h4:first-child{margin-top:.25rem}.assistant .bubble h1+p,.assistant .bubble h2+p,.assistant .bubble h3+p,.assistant .bubble h4+p,.assistant .bubble ul+p,.assistant .bubble ol+p,.assistant .bubble table+p{margin-top:.5rem}.bubble code{font: .88em ui-monospace,Consolas,monospace;background:var(--lc-border);border-radius:5px;padding:.1em .3em}.bubble pre{white-space:pre;overflow-x:auto;max-width:100%;padding:14px;border-radius:10px;background:var(--lc-raised);line-height:1.5}.assistant .bubble pre code{background:transparent;padding:0}.bubble blockquote{border-left:3px solid var(--lc-border);margin:.9em 0;padding-left:1em;color:var(--lc-muted)}.assistant .bubble table{border-collapse:separate;border-spacing:0;display:block;max-width:100%;overflow-x:auto;margin:.75rem 0 1rem;border:1px solid var(--lc-border);border-radius:10px;line-height:1.45}.assistant .bubble th,.assistant .bubble td{border:1px solid var(--lc-border);padding:.45em 1.1em;text-align:left}.assistant .bubble th{background:var(--lc-raised);font-weight:600}.bubble a{color:var(--lc-accent-text);text-decoration:underline}.bubble hr{border:0;border-top:1px solid var(--lc-border);margin:1.25em 0}.image-placeholder{color:var(--lc-muted);font-style:italic}.msg-images{display:flex;flex-direction:column;gap:6px;margin-top:6px}.bubble img,.bubble video,.bubble canvas,.bubble svg{max-width:100%;height:auto}.bubble p,.bubble li,.bubble th,.bubble td,.bubble a{overflow-wrap:anywhere;min-width:0}.bubble pre,.bubble table{min-width:0}
.message-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:5px;max-width:100%}.message-actions button{font-size:13px;color:var(--lc-accent-text);padding:6px 10px}.message-actions svg{display:none}.message-actions .act-label{line-height:1.2}.message-actions button[data-playing=true],.message-actions button[data-copied=true]{color:var(--lc-accent-text)}.message-actions button[data-busy=true]{opacity:.6}.message-actions audio{max-width:100%;width:300px;height:38px}.reply-dots{display:inline-flex;align-items:center;gap:5px;min-height:20px;margin-top:5px;color:var(--lc-accent-text)}.reply-dots span{width:6px;height:6px;border-radius:50%;background:currentColor;animation:reply-dot 1.2s ease-in-out infinite}.reply-dots span:nth-child(2){animation-delay:.15s}.reply-dots span:nth-child(3){animation-delay:.3s}@keyframes reply-dot{0%,60%,100%{opacity:.3;transform:translateY(0)}30%{opacity:1;transform:translateY(-3px)}}@media(prefers-reduced-motion:reduce){.reply-dots span{animation:none;opacity:.7}}
/* Phone action controls: this block must stay BELOW the .message-actions base
rules above, or those win on equal specificity and the icon-only 44x44 buttons
come out blank (measured at 320px on 2026-12-04). */
@media(max-width:680px){.message-actions{gap:6px}.message-actions .act-label{display:none}.message-actions svg{display:block}.message-actions button{width:44px;height:44px;min-width:44px;min-height:44px;padding:0;display:grid;place-items:center;border-radius:12px;background:var(--lc-raised);color:var(--lc-soft-ink);line-height:1}.message-actions button[data-copied=true],.message-actions button[data-playing=true]{background:var(--lc-accent-tint);color:var(--lc-accent-text)}.message-actions audio{width:100%;flex-basis:100%;height:44px}}
.judge{display:flex;flex-direction:column;gap:5px;margin-top:6px}.judge-row{display:flex;flex-direction:column;gap:3px;border:1px solid var(--lc-border);border-radius:10px;padding:7px 11px;background:var(--lc-raised)}.judge-status{font-size:12.5px;font-weight:600;color:var(--lc-soft-ink)}.judge-row[data-status=pass] .judge-status{color:var(--lc-accent-text)}.judge-row[data-status=judge_error] .judge-status,.judge-row[data-status=invalid] .judge-status,.judge-row[data-status=max_cycles] .judge-status{color:var(--lc-danger)}.judge-row ul{margin:2px 0 0;padding-left:1.2em;font-size:12.5px;color:var(--lc-muted)}.judge-row li{margin:1px 0}.judge-summary{font-size:12.5px;color:var(--lc-muted)}.judge-error{font-size:12.5px;color:var(--lc-danger)}.judge-actions{display:flex;gap:8px;margin-top:3px}.judge-actions button{font-size:13px;color:var(--lc-accent-text);padding:5px 12px}.approvals-bar{display:flex;flex-direction:column;gap:6px;margin:6px 0}.approval-card{display:flex;flex-direction:column;gap:4px;border:1px solid var(--lc-border);border-radius:10px;padding:8px 11px;background:var(--lc-raised)}.approval-title{font-size:12.5px;font-weight:600;color:var(--lc-soft-ink)}.approval-command{font-size:12.5px;color:var(--lc-muted);white-space:pre-wrap;word-break:break-word;max-height:7em;overflow:auto}.approval-detail{margin:6px 0 2px;font-size:13px;color:var(--lc-muted)}.approval-detail summary{cursor:pointer;padding:4px 0}.approval-detail pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:40vh;overflow:auto;margin:6px 0 0;padding:10px;border-radius:8px;background:var(--lc-surface);color:var(--lc-ink);font-size:12px}.approval-actions{display:flex;gap:8px}.approval-actions button{font-size:13px;color:var(--lc-accent-text);padding:5px 12px}#mic,#snap{flex:none;width:42px;height:42px;border-radius:50%;background:var(--lc-raised);color:var(--lc-soft-ink);font-size:20px;padding:0;display:grid;place-items:center;line-height:1}#mic.live{background:var(--lc-accent);color:var(--lc-accent-ink)}#mic:disabled,#snap:disabled,#stop:disabled{background:var(--lc-raised);opacity:.45}#stop{background:var(--lc-accent);color:var(--lc-accent-ink)}#stop[hidden]{display:none}#queue-bar{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 0}#queue-bar[hidden]{display:none}.qchip{display:inline-flex;align-items:center;gap:8px;border:1px solid var(--lc-border);background:var(--lc-surface);border-radius:12px;padding:5px 10px;font-size:14px;color:var(--lc-soft-ink);max-width:100%}.qchip b{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:42vw}.qchip button{border:0;background:var(--lc-raised);color:var(--lc-soft-ink);border-radius:8px;padding:3px 8px;font-size:12px}#snap-chip{display:flex;align-items:center;gap:10px;margin:10px 0 0;padding:6px 10px;border:1px solid var(--lc-border);border-radius:12px;background:var(--lc-surface)}#snap-chip[hidden]{display:none}#snap-thumb{width:46px;height:46px;object-fit:cover;border-radius:8px;display:block}#snap-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;color:var(--lc-soft-ink)}#snap-clear{flex:none;width:28px;height:28px;border-radius:50%;background:var(--lc-raised);color:var(--lc-soft-ink);padding:0;font-size:13px}
#voice{position:fixed;inset:0;display:flex;flex-direction:column;background:var(--lc-background);z-index:20;padding:24px 20px 0;touch-action:manipulation}
#voice-top{flex:none;text-align:center;padding-top:min(12dvh,80px)}
#voice-status{font-size:30px;font-weight:700;color:var(--lc-ink);min-height:1.3em;letter-spacing:-.02em}
#voice-dots{display:flex;gap:9px;justify-content:center;margin-top:14px}
#voice-dots i{width:11px;height:11px;border-radius:50%;background:var(--lc-accent);opacity:.3;animation:vdot 1.2s infinite}
#voice-dots i:nth-child(2){animation-delay:.18s;opacity:.55}
#voice-dots i:nth-child(3){animation-delay:.36s;opacity:.8}
@keyframes vdot{0%,60%,100%{opacity:.25;transform:scale(1)}30%{opacity:1;transform:scale(1.15)}}
#voice-stage{flex:1;display:flex;align-items:center;justify-content:center}
#voice-orb{width:min(200px,46vw);height:min(200px,46vw);border-radius:50%;background:var(--lc-raised);color:var(--lc-soft-ink);display:grid;place-items:center;border:0;padding:0;box-shadow:0 0 0 18px color-mix(in srgb,var(--lc-accent) 12%,transparent);transition:transform .09s linear,background .2s,opacity .2s;will-change:transform}
#voice-orb.armed{background:var(--lc-accent);color:var(--lc-accent-ink);animation:voice-pulse 1.6s ease-out infinite}
#voice-orb.speaking{background:var(--lc-accent);color:var(--lc-accent-ink);box-shadow:0 0 0 18px color-mix(in srgb,var(--lc-accent) 8%,transparent);animation:voice-pulse 2.4s ease-out infinite}
@keyframes voice-pulse{0%{box-shadow:0 0 0 6px color-mix(in srgb,var(--lc-accent) 33%,transparent)}70%{box-shadow:0 0 0 34px transparent}100%{box-shadow:0 0 0 34px transparent}}
#voice-orb.muted{background:var(--lc-raised);color:var(--lc-soft-ink);animation:none;opacity:.75}
#voice-caption{margin:18px auto 0;max-width:min(520px,92%);min-height:4.4em;text-align:center;font-size:16px;line-height:1.45;color:var(--lc-soft-ink);overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
#voice-caption .you{color:var(--lc-ink)}
#voice-caption .you::before{content:"You: ";color:var(--lc-soft-ink)}
#voice-caption .hint{font-size:14px}
#voice-level{display:none;width:min(340px,80%);height:6px;border-radius:3px;background:var(--lc-raised);overflow:hidden;margin:18px auto 0}
#voice-level i{display:block;height:100%;width:0;background:var(--lc-accent);border-radius:3px;transition:width .08s}
#voice-reason{flex:none;margin-bottom:14px}
#voice-reason h3{margin:0 4px 8px;font-size:14px;font-weight:600;color:var(--lc-ink)}
.seg{display:flex;border-radius:16px;background:var(--lc-raised);overflow:hidden;width:100%}
.seg button{flex:1;min-height:52px;padding:10px 4px;font-size:16px;font-weight:500;color:var(--lc-soft-ink);border-radius:999px;margin:5px;border:0}
.seg button.on{background:var(--lc-surface);color:var(--lc-ink);font-weight:700;box-shadow:0 1px 4px #00000022}
#voice-bar{flex:none;display:flex;justify-content:space-between;align-items:center;border-top:1px solid var(--lc-border);padding:8px 4px 18px;margin:0 -20px;padding-left:24px;padding-right:24px;background:var(--lc-background)}
#voice-bar button{display:flex;align-items:center;gap:10px;min-height:48px;font-size:16px;color:var(--lc-ink)}
#voice-bar svg{flex:none}
#voice-drawer{flex:none;display:none;margin-bottom:10px;border:1px solid var(--lc-border);border-radius:16px;background:var(--lc-surface);padding:4px 16px}
#voice-drawer.open{display:block}
#voice-drawer label{display:flex;justify-content:space-between;align-items:center;gap:16px;min-height:56px;font-size:16px;color:var(--lc-ink);border-bottom:1px solid var(--lc-subtle-border)}
#voice-drawer label:last-child{border-bottom:0}
#voice-drawer .seg{width:auto;flex:none;background:transparent}
#voice-drawer .seg button{min-width:64px;min-height:44px;font-size:14px;margin:3px}
@media(prefers-reduced-motion:reduce){#voice-dots i{animation:none;opacity:.7}#voice-orb{transition:none}}
</style></head><body>
<div id="nav-scrim" hidden></div>
<div class="app"><aside><div class="brand">Lumina Chat</div><div class="aside-heading"><span class="aside-title">Conversations</span><button id="refresh" aria-label="Refresh conversations" title="Refresh conversations">&#8635;</button></div><nav id="chats" aria-label="Conversations"></nav><button id="more" hidden>More conversations</button><div class="aside-foot"><button id="push-toggle" class="aside-row" type="button" hidden><span class="row-icon" aria-hidden="true">&#128276;</span><span class="row-label">Notifications</span><span class="row-value" id="push-state"></span></button><button id="theme-toggle" class="aside-row" type="button"><span class="row-icon" id="theme-icon" aria-hidden="true"></span><span class="row-label">Theme</span><span class="row-value" id="theme-state"></span></button><button id="credentials" class="aside-row" type="button" aria-label="This device: connection" title="Connection"><span class="row-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.785 6l8.215 8.215l-2.054 2.054a5.81 5.81 0 1 1 -8.215 -8.215l2.054 -2.054"/><path d="M4 20l3.5 -3.5"/><path d="M15 4l-3.5 3.5"/><path d="M20 9l-3.5 3.5"/></svg></span><span class="row-label">This device</span><span class="row-value" id="conn-state">Not connected</span></button></div></aside>
<main><header><button id="nav-toggle" type="button" aria-label="Show or hide conversations" aria-expanded="true" title="Show or hide conversations">&#9776;</button><div class="header-text"><div class="title-row"><h1 id="title">Continue a conversation</h1><span id="conn-dot" class="conn-dot" data-state="off" role="img" aria-label="Not connected" title="Not connected"></span></div><p>Models, files and tools stay on Desktop</p></div><button id="new-chat" type="button" aria-label="New chat" title="New chat">+</button></header>
<div id="messages" role="log" aria-label="Conversation messages"></div><footer><p id="status" role="status">Connect to your running desktop app.</p><form id="composer" class="composer"><textarea id="content" aria-label="Message" placeholder="Type your message..." rows="2" disabled></textarea><button id="snap" type="button" aria-label="Attach photo" title="Attach photo" disabled><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7h3l2 -3h4l2 3h3a2 2 0 0 1 2 2v9a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-9a2 2 0 0 1 2 -2"/><circle cx="12" cy="13" r="3.5"/></svg></button><input id="snap-file" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden><button id="mic" type="button" aria-label="Voice mode" title="Voice mode" disabled><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5a3 3 0 0 1 3 -3a3 3 0 0 1 3 3v5a3 3 0 0 1 -3 3a3 3 0 0 1 -3 -3l0 -5"/><path d="M5 10a7 7 0 0 0 14 0"/><path d="M8 21l8 0"/><path d="M12 17l0 4"/></svg></button><button id="stop" type="button" aria-label="Stop reply" title="Stop reply" disabled hidden>&#9632;</button><button id="send" aria-label="Send message" title="Send message" disabled><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19l0 -14"/><path d="M5 12l7 -7"/><path d="M19 12l-7 -7"/></svg></button></form><div id="approvals-bar" hidden></div><div id="queue-bar" hidden></div><div id="snap-chip" hidden><img id="snap-thumb" alt=""><span id="snap-name"></span><button id="snap-clear" type="button" aria-label="Remove image">&#10005;</button></div><p class="footnote">Uses the same saved conversation in Lumina Chat Desktop.</p></footer></main></div>
<div id="login" class="overlay"><form id="connect-form" class="login"><h2>Lumina Chat Web</h2><p>Continue your desktop chats here. Keep Lumina Chat open on this computer.</p><p>Easiest: in Desktop, open <strong>Settings &rarr; Advanced &rarr; Local chat API</strong> and scan the phone QR code with this phone. Or click <strong>Copy token</strong> there and paste it below.</p><label for="token">API token</label><input id="token" type="password" autocomplete="off" spellcheck="false" required><label style="display:flex;align-items:center;gap:8px"><input id="remember" type="checkbox" style="width:auto" checked> Remember this device for 30 days</label><button id="connect">Connect</button><button id="forget" type="button">Forget this device</button><p id="login-error" role="alert"></p></form></div>
<div id="device-sheet" class="overlay" hidden><div class="login"><h2>This device</h2><p id="device-status">Connected to Lumina Chat on your computer.</p><p>If this phone ever loses its connection, open <strong>Settings &rarr; Advanced &rarr; Local chat API</strong> on Desktop and scan the phone QR code. No key to remember.</p><button id="device-close" type="button">Done</button><button id="device-token" type="button">Use a token instead</button><button id="device-forget" type="button">Disconnect this phone</button></div></div>
<div id="new-chat-picker" class="overlay" hidden><form id="picker-form" class="login"><h2>New chat</h2><label for="picker-model">Model</label><select id="picker-model"></select><p>Choose a project to file it under, or start unfiled. Projects are created on Desktop.</p><div id="picker-list"></div><button id="picker-cancel" type="button">Cancel</button></form></div>
<div id="voice" hidden>
<div id="voice-top"><p id="voice-status">Listening</p><div id="voice-dots" aria-hidden="true"><i></i><i></i><i></i></div><p id="voice-caption" aria-live="polite"></p></div>
<div id="voice-stage"><button id="voice-orb" type="button" aria-label="Mute microphone" title="Mute microphone"><span id="orb-mic"><svg viewBox="0 0 24 24" width="72" height="72" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5a3 3 0 0 1 3 -3a3 3 0 0 1 3 3v5a3 3 0 0 1 -3 3a3 3 0 0 1 -3 -3l0 -5"/><path d="M5 10a7 7 0 0 0 14 0"/><path d="M8 21l8 0"/><path d="M12 17l0 4"/></svg></span></button></div>
<div id="voice-level"><i></i></div>
<div id="voice-drawer">
<label>Interrupt me while speaking<span class="seg" id="voice-barge" role="group" aria-label="Interrupt while speaking"><button type="button" data-v="on">on</button><button type="button" data-v="off">off</button></span></label>
<label>Sound cues<span class="seg" id="voice-cues" role="group" aria-label="Sound cues"><button type="button" data-v="on">on</button><button type="button" data-v="off">off</button></span></label>
<label>Turn responsiveness<span class="seg" id="voice-timing" role="group" aria-label="Turn responsiveness"><button type="button" data-v="700">quick</button><button type="button" data-v="1200">normal</button><button type="button" data-v="2000">patient</button></span></label>
</div>
<div id="voice-reason"><h3>Reasoning</h3><div class="seg" id="voice-think" role="group" aria-label="Thinking level"><button type="button" data-v="off">Off</button><button type="button" data-v="low">Low</button><button type="button" data-v="med">Medium</button><button type="button" data-v="high">High</button></div></div>
<audio id="voice-audio" playsinline webkit-playsinline hidden style="width:min(420px,90%);margin:0 auto"></audio>
<div id="voice-bar"><button id="voice-settings" type="button"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M4 6h10"/><path d="M18 6h2"/><circle cx="16" cy="6" r="2"/><path d="M4 12h4"/><path d="M12 12h8"/><circle cx="10" cy="12" r="2"/><path d="M4 18h12"/><path d="M20 18h0"/><circle cx="18" cy="18" r="2"/></svg>Voice settings</button><button id="voice-exit" type="button"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12"/><path d="M18 6l-12 12"/></svg>Exit voice</button></div>

</div>
<script>
const el=id=>document.getElementById(id);
try{const hashChat=new URLSearchParams(location.hash.slice(1)).get('chat');if(hashChat){localStorage.setItem('wao.chat',hashChat);history.replaceState(null,'',location.pathname+location.search)}}catch(e){}
let pendingPair = new URLSearchParams(location.hash.slice(1)).get('pair') || '';if(pendingPair)history.replaceState(null,'',location.pathname+location.search);
let token='',selected='',socket,version=0,sending=false,generating=false,waitingApproval=false,stopping=false,loading=false,nextCursor=null,chatList=[],nodes=new Map(),retryTimer,progressTimer,retryCount=0,reconnecting=false,activitySince=0,lastChat,lastReadStatus=0,chatsDirty=true,reconcilePending=false,speechController,speechAudio,speechURL,speechButton,copyTimer;
const status=(text,error=false)=>{el('status').textContent=text;el('status').dataset.error=String(error)};
const SEND_SVG='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19l0 -14"/><path d="M5 12l7 -7"/><path d="M19 12l-7 -7"/></svg>';
function buttons(){el('content').disabled=!selected||loading;el('send').disabled=!selected||loading||sending||(!el('content').value.trim()&&!snapData);el('send').innerHTML=generating?'+':SEND_SVG;el('send').title=generating?'Queue message':'Send message';el('send').ariaLabel=generating?'Queue message':'Send message';el('stop').disabled=!selected||loading||stopping;el('stop').hidden=!(generating||waitingApproval)&&!stopping;el('mic').disabled=!selected||loading;el('snap').disabled=!selected||loading||Boolean(snapData)}
// Pending photo for the next send: base64 + mime captured locally, shipped
// inside the messages POST body (no upload route, no multipart). Desktop
// validates and stores it; the transcript bubble shows the thumbnail until
// the first snapshot replaces the optimistic node, then the server's
// [image] placeholder text takes over - the actual photo is on Desktop and
// in the model's view either way.
var snapData=null,snapMime='';
function clearSnap(){snapData=null;snapMime='';el('snap-chip').hidden=true;el('snap-thumb').removeAttribute('src');el('snap-name').textContent='';el('snap-file').value='';buttons()}
el('snap').onclick=function(){el('snap-file').click()};
// Web search is automatic on Desktop for every chat (no per-chat toggle).
function setSnapFromFile(f){
  if(/heic|heif/i.test(f.type)||/\\.(heic|heif)$/i.test(f.name||'')){status('Pasted photo is HEIC (iPhone format). Use the camera button, or Copy as PDF/PNG from Photos.',true);return}if(!/^image[/](png|jpeg|webp|gif)$/.test(f.type)){status('Photo must be PNG, JPEG, WebP or GIF.',true);return}
  if(f.size>6*1024*1024){status('Photo is too large (max 6 MB).',true);return}
  var reader=new FileReader();
  reader.onload=function(){var u=String(reader.result||'');var c=u.indexOf(',');snapData=u.slice(c+1);snapMime=f.type;el('snap-thumb').src=u;el('snap-name').textContent=f.name||'pasted image';el('snap-chip').hidden=false;buttons()};
  reader.onerror=function(){status('Could not read the photo.',true)};
  reader.readAsDataURL(f)}
el('snap-file').onchange=function(){var f=el('snap-file').files&&el('snap-file').files[0];if(!f){clearSnap();return}setSnapFromFile(f);el('snap-file').value=''};
// Paste a photo straight into the message box (iOS: Share > Copy from Photos,
// or a screenshot crop; desktop browsers too). The paste event carries the
// image as a file - no clipboard permission prompt, unlike navigator.clipboard.
// Text pastes fall through untouched.
el('content').onpaste=function(event){var items=event.clipboardData&&event.clipboardData.items;if(!items||snapData)return;for(var i=0;i<items.length;i++){var item=items[i];if(item.kind==='file'&&/^image[/]/.test(item.type)){var f=item.getAsFile();if(f){event.preventDefault();setSnapFromFile(f)}return}}};
el('snap-clear').onclick=clearSnap;
async function api(path,options={}){const response=await fetch(path,{...options,cache:'no-store',credentials:'same-origin',headers:{...(token?{Authorization:'Bearer '+token}:{}),...(options.body?{'Content-Type':'application/json'}:{})}});const body=await response.json();if(!response.ok){const error=Error(body.error||'Request failed ('+response.status+')');error.status=response.status;throw error}return body}
// Reply action buttons: one inline SVG per state, drawn in the same 24x24
// stroke-currentColor style as the header and composer icons, plus a text
// label. Desktop shows the label (unchanged text link); the phone hides it
// and draws the icon inside a 44x44 tap target (see the max-width:680px block).
const ICO={speak:'<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9.5h3l4.5 -4.5v14l-4.5 -4.5h-3a1 1 0 0 1 -1 -1v-3a1 1 0 0 1 1 -1"/><path d="M15.5 9a4.4 4.4 0 0 1 0 6"/><path d="M18 6.4a8 8 0 0 1 0 11.2"/></svg>',stop:'<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><rect x="7.5" y="7.5" width="9" height="9" rx="1.5"/></svg>',copy:'<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8v-2a2 2 0 0 0 -2 -2h-6a2 2 0 0 0 -2 2v6a2 2 0 0 0 2 2h2"/></svg>',done:'<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5l9.5 -10"/></svg>'};
function setAct(button,icon,label){button.innerHTML=icon+'<span class="act-label">'+label+'</span>';button.setAttribute('aria-label',label);button.title=label;button.dataset.playing=String(icon===ICO.stop);button.dataset.busy=String(label.indexOf('Preparing')===0)}
// The page is served over plain http on the LAN, so navigator.clipboard is
// often unavailable (insecure context on Android/iOS browsers). Fall back to
// the off-screen textarea + execCommand path, which still works there.
function legacyCopy(text){try{const area=document.createElement('textarea');area.value=text;area.readOnly=true;area.setAttribute('aria-hidden','true');area.style.position='fixed';area.style.top='-9999px';area.style.opacity='0';document.body.append(area);area.focus();area.select();area.setSelectionRange(0,area.value.length);let ok=false;try{ok=document.execCommand('copy')}catch(error){}area.remove();return ok}catch(error){return false}}
function writeClipboard(text){if(navigator.clipboard&&navigator.clipboard.writeText)return navigator.clipboard.writeText(text).then(()=>true,()=>legacyCopy(text));return Promise.resolve(legacyCopy(text))}
async function copyReply(button,text){const body=String(text||'').trim();if(!body){status('Nothing to copy in that reply.',true);return}const ok=await writeClipboard(body);if(!ok){status('This browser blocked the copy. Select the reply text and copy it by hand.',true);return}setAct(button,ICO.done,'Copied');button.dataset.copied='true';status('Copied the full reply to the clipboard.');clearTimeout(copyTimer);copyTimer=setTimeout(()=>{setAct(button,ICO.copy,'Copy');delete button.dataset.copied},1800)}
function stopSpeech(){if(speechController)speechController.abort();speechController=undefined;if(speechAudio){speechAudio.onended=null;speechAudio.onerror=null;speechAudio.pause();speechAudio.removeAttribute('src');speechAudio.hidden=true}if(speechURL)URL.revokeObjectURL(speechURL);if(speechButton)setAct(speechButton,ICO.speak,'Read aloud');speechAudio=undefined;speechURL=undefined;speechButton=undefined}
async function readReply(chatId,messageId,button,audio){if(speechButton===button){stopSpeech();return}stopSpeech();const controller=new AbortController();speechController=controller;speechButton=button;speechAudio=audio;setAct(button,ICO.speak,'Preparing audio...');try{const response=await fetch('/api/chats/'+encodeURIComponent(chatId)+'/messages/'+encodeURIComponent(messageId)+'/speech',{method:'POST',credentials:'same-origin',cache:'no-store',signal:controller.signal,headers:{...(token?{Authorization:'Bearer '+token}:{}),'Content-Type':'application/json'},body:'{}'});if(!response.ok){const error=await response.json();throw Error(error.error||'Speech request failed')}const blob=await response.blob();if(controller.signal.aborted)return;if(!blob.size||!blob.type.startsWith('audio/'))throw Error('Desktop did not return playable audio');speechURL=URL.createObjectURL(blob);audio.src=speechURL;audio.hidden=false;setAct(button,ICO.stop,'Stop reading');audio.onended=stopSpeech;audio.onerror=()=>{stopSpeech();status('Could not play the speech audio.',true)};try{await audio.play()}catch{if(!controller.signal.aborted)status('Audio is ready. Tap Play to listen on this device.')}}catch(error){if(!controller.signal.aborted){stopSpeech();status(error.message,true)}}}
function makeDots(){const dots=document.createElement('span');dots.className='reply-dots';dots.setAttribute('role','status');dots.setAttribute('aria-label','Responding');for(let i=0;i<3;i++)dots.append(document.createElement('span'));return dots}
function stopTyping(){for(const dots of document.querySelectorAll('.reply-dots'))dots.hidden=true;const pending=el('pending-reply');if(pending)pending.hidden=true}
let snapshotOrder=0, appliedOrder=0, appliedRevision=-1;
function applyChat(chat, current, order) {
  if (current!==version || !chat || chat.id!==selected) return false;
  const revision=Number.isFinite(chat.revision)?chat.revision:-1;
  if (revision<appliedRevision || (revision===appliedRevision && order<=appliedOrder)) return false;
  appliedRevision=revision;
  appliedOrder=order;
  draw(chat);
  return true;
}
async function readChat(id, current) {
  // A read that started before a live update can finish after it at the same revision.
  const order=++snapshotOrder;
  const chat=await api('/api/chats/'+encodeURIComponent(id)+'?view=web&limit=100');
  return applyChat(chat,current,order)?chat:null;
}
function draw(chat){saveAnchor();lastSnapshotAt=Date.now();chatsDirty=false;reconcilePending=false;const area=el('messages'),follow=area.scrollHeight-area.scrollTop-area.clientHeight<80||pendingBottomRestore;if(pendingBottomRestore)pendingBottomRestore=false;const ids=new Set();let nextNode=area.firstChild;for(const message of chat.messages||[]){ids.add(message.id);let node=nodes.get(message.id);if(!node){node=document.createElement('article');node.className='message '+(message.role==='user'?'user':'assistant');node.dataset.mid=message.id;const bubble=document.createElement('div');bubble.className='bubble';const body=document.createElement('div');body.className='message-content';const dots=makeDots();dots.hidden=true;bubble.append(body,dots);const error=document.createElement('div');error.className='message-error';const meta=document.createElement('div');meta.className='message-meta';const actions=document.createElement('div');actions.className='message-actions';const play=document.createElement('button');play.type='button';setAct(play,ICO.speak,'Read aloud');const copy=document.createElement('button');copy.type='button';setAct(copy,ICO.copy,'Copy');const audio=document.createElement('audio');audio.controls=true;audio.preload='none';audio.hidden=true;actions.append(play,copy,audio);const judge=document.createElement('div');judge.className='judge';judge.hidden=true;node.append(bubble,error,meta,actions,judge);nodes.set(message.id,node)}if(node===nextNode)nextNode=node.nextSibling;else area.insertBefore(node,nextNode);const content=node.children[0].children[0],html=message.role==='assistant'&&typeof message.renderedHtml==='string',next=html?message.renderedHtml:message.text||'';if(content.dataset.source!==next||content.dataset.rendered!==String(html)){if(html)content.innerHTML=next;else content.textContent=next;content.dataset.source=next;content.dataset.rendered=String(html)}const imgs=Array.isArray(message.images)?message.images:[];let imgHolder=null;for(const child of node.children[0].children){if(child.className==='msg-images'){imgHolder=child;break}}if(imgs.length&&!imgHolder){imgHolder=document.createElement('div');imgHolder.className='msg-images';node.children[0].insertBefore(imgHolder,node.children[0].children[1])}if(imgHolder&&imgHolder.dataset.srcs!==imgs.join('|')){imgHolder.dataset.srcs=imgs.join('|');imgHolder.replaceChildren();for(const url of imgs){const im=document.createElement('img');im.className='chat-image';im.loading='lazy';im.alt='Image';im.src=url;imgHolder.append(im)}}const dots=node.children[0].children[1];dots.hidden=!(chat.generating&&message.role==='assistant'&&message.generating&&!message.error&&!chat.error&&!chat.waitingForApproval);dots.setAttribute('aria-label',message.thinking?'Thinking':'Responding');node.children[1].textContent=message.error?'Error: '+message.error:'';node.children[2].textContent=message.role==='assistant'?(message.model?message.model+' · ':'')+(window.matchMedia&&matchMedia('(max-width:680px)').matches?metrics(message,false):metrics(message,true))+(message.role==='assistant'&&message.timestamp?' · '+new Date(message.timestamp).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'}):''):'';const actions=node.children[3],play=actions.children[0],copy=actions.children[1],audio=actions.children[2];const replyable=message.role==='assistant'&&!message.generating&&!message.error&&Boolean(String(message.text||'').trim());play.hidden=copy.hidden=!replyable;if(replyable){play.onclick=()=>readReply(chat.id,message.id,play,audio);const full=message.text||content.textContent||'';copy.onclick=()=>copyReply(copy,full)}paintJudge(node.children[4],chat,message)}for(const [id,node]of nodes)if(!ids.has(id)){node.remove();nodes.delete(id)}// Optimistic send bubbles are transient placeholders: the real message
// arrives keyed on the next snapshot, so any still-standing placeholder is
// stale and must go (field: "it responded then at the bottom it shows
// sync prob ok again" - the unkeyed bubble sat below the real one).
for(const stray of area.querySelectorAll('article[data-pending]'))stray.remove();let pending=el('pending-reply');if(!pending){pending=document.createElement('article');pending.id='pending-reply';pending.className='message assistant';const bubble=document.createElement('div');bubble.className='bubble';bubble.append(makeDots());pending.append(bubble)}const pendingActive=chat.generating&&!chat.error&&!chat.waitingForApproval&&!(chat.messages||[]).some(m=>m.role==='assistant'&&m.generating);pending.hidden=!pendingActive;pending.children[0].children[0].hidden=!pendingActive;area.append(pending);generating=Boolean(chat.generating);waitingApproval=Boolean(chat.waitingForApproval);renderApprovals(chat.approvals);renderQueue(chat.queued,chat);showActivity(chat);buttons();if(follow)requestAnimationFrame(()=>{area.scrollTop=area.scrollHeight})}
const JUDGE_LABELS={running:'Review running',awaiting_approval:'Review waiting for your decision',pass:'Judge: passed',unverified:'Judge: unverified',max_cycles:'Judge: max cycles reached',stopped_by_user:'Judge: stopped by user',cancelled:'Judge: cancelled',judge_limit:'Judge: limit reached',judge_error:'Judge: error',invalid:'Judge: invalid output'};
// Executor-Judge verdicts under the reply they reviewed. Parts ride the
// snapshot's judge projection; a remote approve/reject posts to the
// desktop's /judge route and re-reads so the badge reflects the new status.
function paintJudge(box,chat,message){
  const parts=Array.isArray(message.judge)?message.judge:[];
  if(message.role!=='assistant'||!parts.length){box.hidden=true;box.replaceChildren();return}
  box.hidden=false;box.replaceChildren();
  for(const part of parts){
    const row=document.createElement('div');row.className='judge-row';row.dataset.status=String(part.status||'');
    const head=document.createElement('span');head.className='judge-status';
    head.textContent=(JUDGE_LABELS[part.status]||'Judge: '+part.status)+(part.status==='running'&&part.maxCycles?' · cycle '+(part.cycle||1)+'/'+part.maxCycles:'');
    row.append(head);
    if(Array.isArray(part.issues)&&part.issues.length){
      const list=document.createElement('ul');
      for(const issue of part.issues.slice(0,8)){const li=document.createElement('li');li.textContent=String(issue);list.append(li)}
      if(part.issues.length>8){const li=document.createElement('li');li.textContent='+ '+(part.issues.length-8)+' more';list.append(li)}
      row.append(list);
    }
    if(typeof part.summary==='string'&&part.summary){const sum=document.createElement('span');sum.className='judge-summary';sum.textContent=part.summary;row.append(sum)}
    if(typeof part.error==='string'&&part.error){const err=document.createElement('span');err.className='judge-error';err.textContent=part.error;row.append(err)}
    if(part.status==='awaiting_approval'){
      const wrap=document.createElement('span');wrap.className='judge-actions';
      const decide=(action,btn)=>{btn.disabled=true;api('/api/chats/'+encodeURIComponent(chat.id)+'/judge',{method:'POST',body:JSON.stringify({judge:{action}})}).then(function(){status(action==='approve'?'Review approved':'Review rejected');freshChat()}).catch(function(error){status('Judge action failed: '+error.message,true);btn.disabled=false})};
      const approve=document.createElement('button');approve.type='button';approve.textContent='Approve';approve.onclick=()=>decide('approve',approve);
      const reject=document.createElement('button');reject.type='button';reject.textContent='Reject';reject.onclick=()=>decide('reject',reject);
      wrap.append(approve,reject);row.append(wrap);
    }
    box.append(row);
  }
}
function approvalLabel(payload){if(!payload)return 'Approval required';if(payload.type==='user_exec_approval'||payload.type==='command_escalation_approval')return String(payload.command||'Command');if(payload.type==='file_mutation_approval'||payload.type==='app_action_approval')return String(payload.title||'File change');if(payload.type==='mcp_tool_approval')return String((payload.serverName||'MCP')+' / '+(payload.toolName||'tool'));return 'Approval required'}
function approvalKind(payload){var t=payload&&payload.type;if(t==='user_exec_approval')return 'Run a command';if(t==='command_escalation_approval')return 'Run a command outside the sandbox';if(t==='file_mutation_approval')return 'Change a file';if(t==='mcp_tool_approval')return 'Use an MCP tool';if(t==='app_action_approval'){if(payload.action==='scheduled_tasks.save')return 'Save a scheduled task';if(payload.action==='browser.script')return 'Run a script in the browser';return 'Allow an app action'}return 'Approval required'}
function approvalDetail(payload){if(!payload)return '';var parts=[];if(payload.justification)parts.push('Why: '+payload.justification);if(payload.workdir)parts.push('Folder: '+payload.workdir);if(payload.preview)parts.push(String(payload.preview));if(payload.argsPreview&&payload.argsPreview!=='{}')parts.push('Arguments: '+payload.argsPreview);var text=parts.join('\\n\\n');return text.length>4000?text.slice(0,4000)+'\\u2026':text}
function renderApprovals(approvals){var bar=el('approvals-bar');var list=Array.isArray(approvals)?approvals:[];bar.replaceChildren();bar.hidden=!list.length;for(const request of list){var card=document.createElement('div');card.className='approval-card';card.dataset.rid=String(request.requestId||'');var title=document.createElement('span');title.className='approval-title';title.textContent=approvalKind(request.uiPayload);card.append(title);var cmd=document.createElement('span');cmd.className='approval-command';cmd.textContent=approvalLabel(request.uiPayload);card.append(cmd);var detailText=approvalDetail(request.uiPayload);if(detailText){var more=document.createElement('details');more.className='approval-detail';var sum=document.createElement('summary');sum.textContent='Details';var pre=document.createElement('pre');pre.textContent=detailText;more.append(sum,pre);card.append(more)}var actions=document.createElement('div');actions.className='approval-actions';var decide=function(decision,btn){if(approvalBusy||!selected)return;approvalBusy=true;btn.disabled=true;api('/api/chats/'+encodeURIComponent(selected)+'/approvals/'+encodeURIComponent(request.requestId),{method:'POST',body:JSON.stringify({decision:decision})}).then(function(){status(decision==='approve'?'Approval sent':'Denial sent');return freshChat()}).catch(function(error){status(error.status===409||error.status===410?'This approval was already answered or expired.':('Approval answer failed: '+error.message),true);return freshChat()}).finally(function(){approvalBusy=false;buttons()})};var approve=document.createElement('button');approve.type='button';approve.textContent='Approve';approve.onclick=function(){decide('approve',approve)};var deny=document.createElement('button');deny.type='button';deny.textContent='Deny';deny.onclick=function(){decide('deny',deny)};actions.append(approve,deny);card.append(actions);bar.append(card)}}
function renderQueue(queued,chat){var bar=el('queue-bar');var items=Array.isArray(queued)?queued:[];bar.replaceChildren();bar.hidden=!items.length;for(const item of items){var chip=document.createElement('span');chip.className='qchip';var label=document.createElement('b');label.textContent=item.text||'(photo)';chip.append(label);if(generating&&chat&&chat.steerable){var btn=document.createElement('button');btn.type='button';btn.textContent='Steer';btn.onclick=function(){if(stopping)return;stopping=true;buttons();api('/api/chats/'+encodeURIComponent(selected)+'/steer',{method:'POST'}).then(function(){status('Steering into the current reply...')}).catch(function(error){status('Steer failed: '+error.message,true)}).finally(function(){stopping=false;buttons()})};chip.append(btn)}bar.append(chip)}}
function metrics(message,full){const p=message.performance||{},parts=[];const fmt=(v)=>v>=1000000?(v/1000000).toFixed(1)+"M":v>=1000?(v/1000).toFixed(0)+"K":String(v);const secs=(ms)=>ms<60000?(ms/1000).toFixed(1)+"s":Math.floor(ms/60000)+":"+String(Math.round((ms%60000)/1000)).padStart(2,"0");if(full){if(message.id)parts.push(String(message.id).slice(0,8));if(Number.isFinite(p.totalTokens)&&p.totalTokens>0)parts.push(fmt(p.totalTokens)+" tokens");if(Number.isFinite(p.cachedTokens)&&p.cachedTokens>0){const cd=Number.isFinite(p.inputTokens)&&p.inputTokens>0?p.inputTokens:p.totalTokens;if(cd>0)parts.push("~"+Math.round(p.cachedTokens/cd*100)+"% cached")}}if(Number.isFinite(p.stepCount)&&p.stepCount>1)parts.push(p.stepCount+" steps");if(full&&message.thinkingEffort)parts.push({default:"d",off:"o",low:"l",medium:"m",high:"h"}[message.thinkingEffort]||"d");if(Number.isFinite(p.generationTokensPerSecond)&&p.generationTokensPerSecond>0)parts.push(Math.round(p.generationTokensPerSecond)+" t/s");if(full){const words=String(message.text||"").trim().split(/\\s+/).filter(Boolean).length;if(words>0)parts.push(words+" words")}if(p.durationMs>0){if(full&&p.toolMs>0&&p.modelMs!==undefined)parts.push(secs(p.durationMs)+" ("+secs(p.modelMs)+" model / "+secs(p.toolMs)+" tools)");else parts.push(secs(p.durationMs));}return parts.join(" · ")}
function showActivity(chat){lastChat=chat;clearTimeout(progressTimer);const active=chat.generating||chat.waitingForApproval||chat.compacting;if(active&&!activitySince)activitySince=Date.now();if(!active)activitySince=0;let label=chat.compacting?'Preparing conversation in Desktop...':chat.waitingForApproval?'Approval needed':chat.generating?((chat.messages||[]).some(m=>m.role==='assistant'&&m.generating&&m.text)?'Responding in Desktop...':(chat.messages||[]).some(m=>m.generating&&m.thinking)?'Thinking in Desktop...':'Processing in Desktop...'):'Connected to Desktop';if(active)label+=' · '+Math.floor((Date.now()-activitySince)/1000)+'s';status(chat.error||label,Boolean(chat.error));if(active)progressTimer=setTimeout(()=>showActivity(lastChat),1000)}
let lastSnapshotAt=0,lastSeq,approvalBusy=false;
function freshChat(){return readChat(selected,version).then(function(chat){if(chat)lastReadStatus=200;return chat}).catch(function(){return null})}
setInterval(function(){if(!selected||document.hidden)return;var age=Date.now()-lastSnapshotAt;if(age>10000){freshChat();if(lastReadStatus!==200&&socket&&socket.readyState>1){try{socket.close()}catch(e){}}}if(chatsDirty)list(true).catch(function(){})},8000);
document.addEventListener("visibilitychange",function(){if(!document.hidden&&selected){freshChat();}});
// Rotation keeps the reading position (field: turning the phone sideways
// jumped the transcript and the user had to scroll bigly to get back). The
// anchor is the first visible message node plus its offset from the viewport
// top; after the reflow that exact node goes back to that exact offset.
// Bottom-following is deliberately not anchored: pinning to the new bottom
// is the right behavior there.
var anchorId='',anchorTop=0,wasBottom=true,curOrient='';
function orientNow(){return window.innerWidth>window.innerHeight?'landscape':'portrait'}
function saveAnchor(){var area=el('messages');wasBottom=area.scrollHeight-area.scrollTop-area.clientHeight<80;anchorId='';anchorTop=0;if(wasBottom)return;var kids=area.children,a=area.getBoundingClientRect();for(var i=0;i<kids.length;i++){var k=kids[i];if(!k.offsetHeight||!k.dataset||!k.dataset.mid)continue;var r=k.getBoundingClientRect();if(r.bottom>a.top+4){anchorId=k.dataset.mid;anchorTop=r.top-a.top;break}}}
function restoreAnchor(){var area=el('messages');if(wasBottom){area.scrollTop=area.scrollHeight;return}if(!anchorId)return;var node=area.querySelector('article[data-mid="'+anchorId.replace(/[^0-9a-f-]/g,'')+'"]');if(!node)return;var a=area.getBoundingClientRect();area.scrollTop+=node.getBoundingClientRect().top-a.top-anchorTop}
function onReorient(){if(!selected||document.hidden)return;saveAnchor();requestAnimationFrame(function(){restoreAnchor();requestAnimationFrame(restoreAnchor)})}
// Scroll memory (field: the phone lost its place whenever the app was left
// mid-chat): the reading position rides the selected chat, so returning to the
// page or re-opening the conversation lands where the reader stopped. Near the
// bottom (or nothing stored) the transcript opens at the newest message.
var scrollMemory={id:'',frac:1,pending:false},pendingBottomRestore=false;
function saveScroll(){if(!selected)return;var area=el('messages');var frac=area.scrollHeight>area.clientHeight+4?(area.scrollTop+area.clientHeight)/area.scrollHeight:1;scrollMemory={id:selected,frac:frac,pending:false}}
function restoreScroll(){if(!selected||scrollMemory.id!==selected||scrollMemory.frac>=0.985){var area=el('messages');area.scrollTop=area.scrollHeight;return}var target=el('messages');target.scrollTop=Math.max(0,scrollMemory.frac*target.scrollHeight-target.clientHeight);requestAnimationFrame(function(){if(scrollMemory.id===selected&&scrollMemory.frac<0.985)target.scrollTop=Math.max(0,scrollMemory.frac*target.scrollHeight-target.clientHeight)})}
function armScrollRestore(){scrollMemory.pending=true}
document.addEventListener('visibilitychange',function(){if(document.hidden)saveScroll();else if(selected&&scrollMemory.pending){scrollMemory.pending=false;armScrollRestore();requestAnimationFrame(function(){requestAnimationFrame(function(){restoreScroll()})})}});
window.addEventListener('pagehide',saveScroll);
curOrient=orientNow();
window.addEventListener('orientationchange',onReorient);
var resizeTimer=null;window.addEventListener('resize',function(){var o=orientNow();if(o===curOrient)return;curOrient=o;clearTimeout(resizeTimer);resizeTimer=setTimeout(onReorient,150)});
function conn(state){const dot=el('conn-dot'),text=state==='ok'?'Connected':state==='wait'?'Reconnecting':'Not connected';dot.dataset.state=state;dot.setAttribute('aria-label',text);dot.title=text;el('conn-state').textContent=text}
function trackSeq(ev){if(ev&&typeof ev.seq==='number'&&(lastSeq===undefined||ev.seq>lastSeq))lastSeq=ev.seq}
function events(id,current){if(current!==version)return;const ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/api/events',token?['wao-api',token]:['wao-api']);socket=ws;ws.onopen=()=>{if(current===version){retryCount=0;conn('ok');ws.send(JSON.stringify({type:'subscribe',chatId:id,view:'web',visible:!document.hidden,...(lastSeq!==undefined?{sinceSeq:lastSeq}:{})}))}};let pushRevision=-1,pushAt=0;ws.onmessage=event=>{if(current!==version)return;try{const data=JSON.parse(event.data);if(data.type==='events.event'&&data.event){trackSeq(data.event);freshChat()}else if(data.type==='events.replay'){if(Array.isArray(data.events))for(const ev of data.events)trackSeq(ev);freshChat()}else if(data.type==='events.resync'){lastSeq=undefined;freshChat()}else if(data.type==='chat.snapshot'&&data.status===200&&data.chat.id===id){const rev=Number(data.chat.revision);if(Number.isFinite(rev)&&data.chat.generating&&Date.now()-pushAt<1500&&rev!==pushRevision+1)return;if(applyChat(data.chat,current,++snapshotOrder)){pushRevision=rev;pushAt=Date.now()}}else if(data.type==='chat.list'){applyList(data.chats,data.folders)}else if(data.type==='error'||data.status>=400){stopTyping();status(data.error||data.chat?.error||'Desktop unavailable',true)}}catch{status('Could not read a desktop update.',true)}};ws.onclose=()=>{if(current!==version)return;conn('wait');chatsDirty=true;clearTimeout(progressTimer);stopTyping();status('Connection interrupted. Reconnecting with this device...',true);clearTimeout(retryTimer);retryTimer=setTimeout(()=>reconnect(id,current),Math.min(1000*Math.pow(2,retryCount++),10000))}}
async function reconnect(id,current){if(current!==version||reconnecting)return;reconnecting=true;try{await readChat(id,current);if(current!==version)return;events(id,current)}catch(error){if(current!==version)return;if(error.status===401||error.status===403){conn('off');status('Device connection expired. Scan a new QR code from Desktop.',true);el('login-error').textContent='Pair this device again using a new QR code in Desktop.';return}status('Desktop unavailable. Reconnecting...',true);clearTimeout(retryTimer);retryTimer=setTimeout(()=>reconnect(id,current),Math.min(1000*Math.pow(2,retryCount++),10000))}finally{reconnecting=false}}
async function choose(id){stopSpeech();if(navNarrow())closeNav();try{if(id){localStorage.setItem('wao.chat',id);api('/api/chats/'+encodeURIComponent(id)+'/touch',{method:'POST',body:'{}'}).catch(function(){})}}catch(e){}const current=++version;appliedOrder=0;appliedRevision=-1;lastSeq=undefined;clearTimeout(retryTimer);clearTimeout(progressTimer);activitySince=0;lastChat=undefined;if(socket)socket.close();selected=id;generating=false;loading=true;nodes.clear();el('messages').replaceChildren();el('title').textContent=(chatList.find(c=>c.id===id)||{}).name||'Continue a conversation';expandFolderOf(id);for(const button of el('chats').querySelectorAll('.chat'))button.setAttribute('aria-current',String(button.dataset.id===id));buttons();if(!id){loading=false;status('No conversations yet. Use New chat to start one.');return}status('Reading conversation...');try{await readChat(id,current);if(current!==version)return;loading=false;buttons();if(scrollMemory.id===id&&scrollMemory.frac<0.985&&!scrollMemory.pending)restoreScroll();else{scrollMemory={id:'',frac:1,pending:false};el('messages').scrollTop=el('messages').scrollHeight}events(id,current);reconcilePending=true;setTimeout(function(){if(reconcilePending&&selected===id&&version===current)freshChat()},800)}catch(error){if(current===version){loading=false;status(error.message,true);buttons();throw error}}}
let folderList=[];
// Folder collapse state persists per browser: a collapsed folder stays collapsed
// across refreshes, and restoring a chat expands its parent again.
let collapsedFolders=new Set();try{const saved=JSON.parse(localStorage.getItem('wao.folders')||'[]');if(Array.isArray(saved))collapsedFolders=new Set(saved.filter((id)=>typeof id==='string'))}catch(e){}
function saveFolders(){try{localStorage.setItem('wao.folders',JSON.stringify([...collapsedFolders]))}catch(e){}}
function expandFolderOf(id){const chat=chatList.find((c)=>c.id===id);if(!chat||!chat.folderId||!collapsedFolders.has(chat.folderId))return;collapsedFolders.delete(chat.folderId);saveFolders();renderChats()}
function applyList(chats,folders){if(!Array.isArray(chats)||!chats.length)return;const nextFolders=Array.isArray(folders)?folders:folderList;if(chats.length!==chatList.length||chats.some((c,i)=>!chatList[i]||chatList[i].id!==c.id||chatList[i].name!==c.name||Boolean(chatList[i].generating)!==Boolean(c.generating)||(chatList[i].folderId||'')!==(c.folderId||'')||(chatList[i].lastActivity||0)!==(c.lastActivity||0))||JSON.stringify(nextFolders)!==JSON.stringify(folderList)){chatList=chats;folderList=nextFolders;renderChats();const me=chatList.find((c)=>c.id===selected);if(me&&me.name&&el('title').textContent!==me.name)el('title').textContent=me.name}}
const FOLDER_CHEVRON='<svg class="chev" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6l6 -6"/></svg>';
const FOLDER_ICON='<svg class="fld" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8a2 2 0 0 1 2 -2h4l2 2h8a2 2 0 0 1 2 2v7a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2z"/></svg>';
// Rows carry no visible hash: the id still rides dataset.id (selection, Lamina's
// cache key) and the full title, so hiding the chip removes only the pixels.
const WEEKDAYS=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
function fmtTime(at){if(!at)return '';const now=Date.now(),e=Math.max(0,now-at);if(e<60000)return 'Now';if(e<3600000)return Math.floor(e/60000)+'m';const t=new Date(at),n=new Date(now);const same=(a,b)=>a.getFullYear()===b.getFullYear()&&a.getMonth()===b.getMonth()&&a.getDate()===b.getDate();if(same(t,n))return Math.floor(e/3600000)+'h';const y=new Date(now);y.setDate(n.getDate()-1);if(same(t,y))return 'Yesterday';if(e<604800000)return WEEKDAYS[t.getDay()];const p=(v)=>String(v).padStart(2,'0');if(t.getFullYear()===n.getFullYear())return p(t.getMonth()+1)+'/'+p(t.getDate());return p(t.getFullYear()%100)+'/'+p(t.getMonth()+1)+'/'+p(t.getDate())}
function setTime(span){const label=fmtTime(Number(span.dataset.at));span.textContent=label;span.classList.toggle('now',label==='Now')}
setInterval(()=>{for(const span of document.querySelectorAll('#chats .tm'))setTime(span)},60000);
function renderChats(){chatsDirty=false;el('chats').replaceChildren();const addChat=(chat,group)=>{const button=document.createElement('button');button.className='chat';const nm=document.createElement('span');nm.className='nm';nm.textContent=chat.name;button.append(nm);if(chat.lastActivity){const tm=document.createElement('span');tm.className='tm';tm.dataset.at=String(chat.lastActivity);setTime(tm);button.append(tm)}if(chat.generating){const dot=document.createElement('i');dot.className='gen-dot';dot.setAttribute('aria-label','Generating');button.prepend(dot)}button.dataset.id=chat.id;button.title=chat.name;button.setAttribute('aria-current',String(chat.id===selected));button.onclick=()=>choose(chat.id).catch(()=>{});group.append(button)};const byFolder=new Map();for(const chat of chatList){const key=chat.folderId&&folderList.some((f)=>f.id===chat.folderId)?chat.folderId:'';if(!byFolder.has(key))byFolder.set(key,[]);byFolder.get(key).push(chat)}const unfiled=byFolder.get('')||[];if(unfiled.length){const group=document.createElement('div');el('chats').append(group);for(const chat of unfiled)addChat(chat,group)}for(const folder of folderList){const chats=byFolder.get(folder.id);if(!chats||!chats.length)continue;const collapsed=collapsedFolders.has(folder.id);const head=document.createElement('button');head.type='button';head.className='folder-head';head.setAttribute('aria-expanded',String(!collapsed));head.setAttribute('aria-label',folder.name);head.innerHTML=FOLDER_CHEVRON+FOLDER_ICON;const label=document.createElement('span');label.className='folder-name';label.textContent=folder.name;head.append(label);head.onclick=()=>{if(collapsedFolders.has(folder.id))collapsedFolders.delete(folder.id);else collapsedFolders.add(folder.id);saveFolders();renderChats()};const group=document.createElement('div');group.className='folder-group';group.hidden=collapsed;el('chats').append(head);el('chats').append(group);for(const chat of chats)addChat(chat,group)}el('more').hidden=nextCursor===null}
async function list(more=false){const data=await api('/api/chats?limit=100'+(more&&nextCursor!==null?'&cursor='+encodeURIComponent(nextCursor):''));chatList=more?[...chatList,...data.items]:data.items;folderList=Array.isArray(data.folders)?data.folders:[];nextCursor=data.nextCursor??null;renderChats()}
// Launch and pairing land here: the last active conversation is restored (its
// parent folder expanded with it). With no valid memory in this browser, the
// most recently used chat is reopened instead of silently creating a new one;
// only an account with no chats at all gets a fresh New chat.
async function restoreSelection(){const remembered=(()=>{try{return localStorage.getItem('wao.chat')||''}catch(e){return ''}})();if(chatList.some((c)=>c.id===selected))return choose(selected);if(chatList.some((c)=>c.id===remembered))return choose(remembered);if(!chatList.length)return newChat();const mostRecent=chatList.reduce((best,c)=>((c.lastUsed||0)>(best.lastUsed||0)?c:best),chatList[0]);return choose(mostRecent.id)}
el('connect-form').onsubmit=async event=>{event.preventDefault();token=pendingPair?'':el('token').value.trim();el('connect').disabled=true;el('login-error').textContent='';try{if(pendingPair){await api('/api/pair',{method:'POST',body:JSON.stringify({code:pendingPair,remember:el('remember').checked})});pendingPair=''}else if(el('remember').checked){await api('/api/session',{method:'POST',body:JSON.stringify({remember:true})});token='';el('token').value=''}await list();await restoreSelection();el('login').hidden=true;el('content').focus()}catch(error){el('login-error').textContent=error.message}finally{el('connect').disabled=false}};
function showLogin(){if(!pendingPair){el('token').hidden=false;el('token').required=true;document.querySelector('label[for=token]').hidden=false;el('connect').textContent='Connect'}el('login').hidden=false;el('token').focus()} el('credentials').onclick=()=>{el('device-status').textContent=el('conn-state').textContent==='Connected'?'Connected to Lumina Chat on your computer.':'Not connected right now. '+el('conn-state').textContent+'.';el('device-sheet').hidden=false}; el('device-close').onclick=()=>{el('device-sheet').hidden=true}; el('device-sheet').onclick=event=>{if(event.target===el('device-sheet'))el('device-sheet').hidden=true}; el('device-token').onclick=()=>{el('device-sheet').hidden=true;showLogin()}; el('device-forget').onclick=()=>{el('device-sheet').hidden=true;el('forget').click()};el('refresh').onclick=()=>{stopSpeech();list().catch(error=>status(error.message,true))};el('more').onclick=()=>list(true).catch(error=>status(error.message,true));
async function newChat(folderId,model){el('new-chat').disabled=true;try{const body=Object.assign({},folderId?{folderId}:{},model?{provider:model.provider,modelId:model.modelId}:{});const chat=await api('/api/chats',{method:'POST',body:JSON.stringify(body)});selected=chat.id;await list();await choose(chat.id);el('content').focus()}catch(error){status(error.message,true)}finally{el('new-chat').disabled=false}}
// The header + button opens a project picker first: the new chat is filed
// under the chosen project, or unfiled when no project is picked. Folders
// themselves stay a Desktop operation (same read-only grouping as the list).
var modelChoices=null,lastModel=null;try{lastModel=JSON.parse(localStorage.getItem('lc-new-chat-model')||'null')}catch{}
async function loadModels(){var select=el('picker-model');if(!modelChoices){try{modelChoices=await api('/api/models')}catch{modelChoices=null}if(!modelChoices||!Array.isArray(modelChoices.items))modelChoices={items:[],default:null}}select.replaceChildren();var keyOf=function(m){return JSON.stringify([m.provider,m.modelId])};var groups=new Map();for(const m of modelChoices.items){if(!groups.has(m.providerName))groups.set(m.providerName,[]);groups.get(m.providerName).push(m)}var def=document.createElement('option');def.value='';def.textContent='Default model';select.append(def);for(const [name,models] of groups){var group=document.createElement('optgroup');group.label=name;for(const m of models){var o=document.createElement('option');o.value=keyOf(m);o.textContent=m.name;group.append(o)}select.append(group)}var want=lastModel&&modelChoices.items.some(function(m){return keyOf(m)===keyOf(lastModel)})?keyOf(lastModel):'';select.value=want}
function chosenModel(){var value=el('picker-model').value;if(!value)return null;var parts=JSON.parse(value);return{provider:parts[0],modelId:parts[1]}}
function openNewChatPicker(){void loadModels();var box=el('picker-list');box.replaceChildren();var add=function(label,folderId){var b=document.createElement('button');b.type='button';b.textContent=label;if(folderId)b.dataset.folder=folderId;b.onclick=function(){el('new-chat-picker').hidden=true;var model=chosenModel();lastModel=model;try{localStorage.setItem('lc-new-chat-model',JSON.stringify(model))}catch{}void newChat(folderId||undefined,model)};box.append(b)};add('No project (unfiled)','');for(const f of folderList)add(f.name,f.id);el('new-chat-picker').hidden=false}
el('picker-cancel').onclick=function(){el('new-chat-picker').hidden=true};
el('new-chat').onclick=openNewChatPicker;
// Conversation-nav toggle (field: the sidebar was unopenable on phones and
// non-collapsible on laptop remotes). Wide: the button collapses/expands the
// grid column. Narrow: it opens the aside as an overlay drawer with a scrim;
// picking a chat or tapping the scrim closes it. CSS keys off body classes.
function navNarrow(){return window.matchMedia&&matchMedia('(max-width:680px)').matches}
function closeNav(){document.body.classList.remove('nav-open');el('nav-scrim').hidden=true;el('nav-toggle').setAttribute('aria-expanded','false')}
function openNav(){document.body.classList.add('nav-open');el('nav-scrim').hidden=false;el('nav-toggle').setAttribute('aria-expanded','true')}
el('nav-toggle').onclick=()=>{if(navNarrow()){document.body.classList.contains('nav-open')?closeNav():openNav()}else{const collapsed=document.body.classList.toggle('nav-collapsed');el('nav-toggle').setAttribute('aria-expanded',String(!collapsed))}};
el('nav-scrim').onclick=closeNav;
// Light/dark switch (field: the phone page had no theme control of its own).
// Same two-state icon language as Desktop's sidebar toggle: moon while dark,
// sun while light; the choice rides this browser, defaulting to the OS scheme.
const THEME_SUN='<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 3l0 2"/><path d="M12 19l0 2"/><path d="M3 12l2 0"/><path d="M19 12l2 0"/><path d="M5.6 5.6l1.4 1.4"/><path d="M17 17l1.4 1.4"/><path d="M18.4 5.6l-1.4 1.4"/><path d="M7 17l-1.4 1.4"/></svg>';
const THEME_MOON='<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6.4 6.4 0 0 0 9 9a9 9 0 1 1 -9 -9"/></svg>';
let themePreference='';try{themePreference=localStorage.getItem('wao.theme')||''}catch(e){}
const themeMedia=window.matchMedia?matchMedia('(prefers-color-scheme: dark)'):undefined;
function currentThemeDark(){if(themePreference)return themePreference==='dark';return themeMedia?themeMedia.matches:true}
// The attribute rules outrank the OS media query, so a stored choice repaints
// the whole page; with no choice stored the attribute is removed and the OS
// scheme drives the palette again.
function paintTheme(){const dark=currentThemeDark();if(themePreference)document.documentElement.dataset.theme=dark?'dark':'light';else delete document.documentElement.dataset.theme;el('theme-icon').innerHTML=dark?THEME_MOON:THEME_SUN;el('theme-state').textContent=dark?'Dark':'Light';el('theme-toggle').setAttribute('aria-label',dark?'Switch to light mode':'Switch to dark mode');el('theme-toggle').title=dark?'Switch to light mode':'Switch to dark mode'}
el('theme-toggle').onclick=function(){themePreference=currentThemeDark()?'light':'dark';try{localStorage.setItem('wao.theme',themePreference)}catch(e){}paintTheme()};
if(themeMedia&&themeMedia.addEventListener)themeMedia.addEventListener('change',function(){if(!themePreference)paintTheme()});
paintTheme();
window.addEventListener('resize',()=>{document.body.classList.remove(navNarrow()?'nav-collapsed':'nav-open');el('nav-scrim').hidden=true;el('nav-toggle').setAttribute('aria-expanded','true')});
// Soft keyboard: Chrome/Edge resize the page via interactive-widget=resizes-content,
// but iOS Safari keeps the layout viewport under the keyboard, which would hide the
// composer row. Pin the page height to the visible viewport whenever the keyboard
// shrinks it, so the send button stays reachable while typing.
if(window.visualViewport){const fitPageToVisible=()=>{const vv=window.visualViewport;const shrunk=vv&&vv.scale>=0.99&&vv.height<window.innerHeight;document.body.style.height=shrunk?vv.height+'px':''};window.visualViewport.addEventListener('resize',fitPageToVisible);window.visualViewport.addEventListener('scroll',fitPageToVisible);fitPageToVisible()}
window.addEventListener('online',()=>{if(selected&&(!socket||socket.readyState>1)){clearTimeout(retryTimer);void reconnect(selected,version)}});
el('content').oninput=buttons;el('stop').onclick=function(){if(stopping||!selected)return;stopping=true;buttons();api('/api/chats/'+encodeURIComponent(selected)+'/stop',{method:'POST'}).then(function(){status('Stopping...')}).catch(function(error){status('Stop failed: '+error.message,true)}).finally(function(){stopping=false;freshChat();buttons()})};
el('content').onkeydown=event=>{if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing){event.preventDefault();if(!el('send').disabled)el('composer').requestSubmit()}};
el('composer').onsubmit=async event=>{event.preventDefault();const chatId=selected,content=el('content').value;if(!chatId||(!content.trim()&&!snapData)||sending||loading)return;sending=true;buttons();const snapBody={content,...(snapData?{image:{data:snapData,mime:snapMime}}:{})};const snapPreview=snapData?'data:'+snapMime+';base64,'+snapData:'';snapData=null;snapMime='';el('snap-chip').hidden=true;el('snap-thumb').removeAttribute('src');el('snap-file').value='';try{var sent=await api('/api/chats/'+encodeURIComponent(chatId)+'/messages',{method:'POST',body:JSON.stringify(snapBody)});if(selected===chatId){if(el('content').value===content)el('content').value='';status(sent&&sent.status==='queued'?'Queued - Desktop will answer after the current reply':'Sent - Desktop is responding...');const area=el('messages');const mine=document.createElement('article');mine.className='message user';mine.dataset.pending=content;const bubble=document.createElement('div');bubble.className='bubble';const body=document.createElement('div');body.className='message-content';body.textContent=content;bubble.append(body);if(snapPreview){const im=document.createElement('img');im.className='chat-image';im.alt='Photo';im.src=snapPreview;bubble.append(im)}mine.append(bubble);area.append(mine);area.scrollTop=area.scrollHeight;const fallback=setTimeout(function(){freshChat().then(function(c){if(c&&(c.generating||(c.messages||[]).some(function(m){return m.role==='user'&&m.text===content})))return;setTimeout(function(){freshChat()},2000)})},4000);if(socket)socket.addEventListener('message',function once(){clearTimeout(fallback);socket.removeEventListener('message',once)},{once:true})}}catch(error){if(selected===chatId)status(error.message,true)}finally{sending=false;buttons()}};
el('forget').onclick=async()=>{stopSpeech();try{await api('/api/logout',{method:'POST'})}catch{}version++;clearTimeout(retryTimer);clearTimeout(progressTimer);if(socket)socket.close();selected='';chatList=[];nodes.clear();el('messages').replaceChildren();el('chats').replaceChildren();buttons();token='';pendingPair='';el('token').value='';el('token').required=true;el('token').hidden=false;document.querySelector('label[for=token]').hidden=false;el('connect').textContent='Connect';el('login').hidden=false;status('Disconnected from this browser.')};
if(pendingPair){el('token').required=false;el('token').hidden=true;document.querySelector('label[for=token]').hidden=true;el('connect').textContent='Pair with Desktop';el('login-error').textContent='Scan received. Tap Pair with Desktop to connect.'}else{list().then(()=>restoreSelection()).then(()=>{el('login').hidden=true}).catch(()=>{});el('token').focus()}
// Voice mode engine for the web page: capture -> /api/voice/asr -> send ->
// poll reply -> sentence-pipelined /api/voice/speak. Energy VAD with a
// calibration floor and preroll ring, mirroring the wao-voice sidecar that
// pioneered it; knobs deliberately few (ChatGPT voice mode shape).
(function(){
var RATE=16000,WINDOW=24,HOT=14;
function prerollMax(){return calStart?400:110}
var on=false,ctx,stream,proc,cancelAudio,resumeAudio,cal=[],silRms=0.012,calStart=0;
var ring=[],ringLen=0,sampling=false,chunks=[],chunkLen=0,silTimer=null,maxTimer=null;var voicedFrames=0,captureDuringPlayback=false,captureSentence="";
// Streaming voice: the page is a dumb mic pipe. An AudioWorklet frames the
// raw 16 kHz mono signal as Int16 chunks; the desktop endpointer segments
// and transcribes (main/local-chat-api/asr-endpoint.ts). streamWs stays
// null when the desktop has no WAO_ASR_STREAM engine, and then the legacy
// browser-VAD path below (startLegacy) keeps voice working, degraded.
var streamWs=null,work=null,source=null,buf=[],bufLen=0,onbuffer=false,streamFails=0,stage='',streamOpened=false,offlineCued=false;
var PAGE_BUILD='#33';
// The capture worklet is served same-origin at /api/voice/worklet.js (the
// page CSP pins script-src to 'unsafe-inline', so a data: module URL would
// be blocked by Safari; see main/local-chat-api/voice-worklet.ts).
function bargeOn(){return segv("voice-barge")==="on"}
function openStream(){
  var proto=location.protocol==="https:"?"wss://":"ws://";
  var ws=new WebSocket(proto+location.host+"/api/voice/stream",token?["wao-api",token]:["wao-api"]);
  streamWs=ws;
  ws.onopen=function(){
    streamFails=0;streamOpened=true;
    if(offlineCued){offlineCued=false;cue('ready');if(!playing&&!sending)vstatus('Listening')}
    ws.send(JSON.stringify({t:"cfg",silenceMs:Number(segv("voice-timing"))||2000}));
    if(bufLen){for(var i=0;i<buf.length;i++)ws.send(buf[i]);buf=[];bufLen=0;onbuffer=false}
  };
  ws.onmessage=function(event){
    try{
      var d=JSON.parse(event.data);
      if(d.t==="state"){
        if(muted)return;
        if(d.s==="calibrating")vstatus("Calibrating, stay quiet...");
        else if(d.s==="listening"&&!readyCued){readyCued=true;cue('ready');if(!sending)vstatus("Listening")}
        else if(d.s==="listening"){if(playing)vstatus("Speaking");else if(!sending)vstatus("Listening")}
        else if(d.s==="recording"){if(!playing)vstatus("Hearing you...")}
        else if(d.s==="transcribing"){if(!playing){vstatus("Thinking...");cue('heard')}}
      }else if(d.t==="final"){
        // Barge-in off: the endpointer still hears the speaker playing the
        // reply. Only an explicit stop may act; anything else is echo and
        // must not become a new turn.
        if(playing&&!bargeOn()){if(COMMANDS.has(normCmd(d.text))){stopSpeaking();vstatus("Go ahead")}return}
        routeFinal(d.text,playing&&bargeOn(),captureInterrupted,spokenNow,voiceSession,version);
      }else if(d.t==="rejected"){
        if(!playing&&!sending)vflash("Nothing heard");
      }else if(d.t==="error"){
        status("Voice: "+(d.error||"transcription failed"),true);
        if(!playing)vstatus("Listening");
      }
    }catch(e){}
  };
  ws.onclose=function(){
    if(streamWs===ws)streamWs=null;
    if(!on)return;
    ++streamFails;
    // Never connected: this desktop has no streaming engine, use local VAD.
    if(!streamOpened&&streamFails>=2){vstatus("Voice: local mode");startLegacy();return}
    // Connected before: a cellular dead spot. Keep retrying with backoff
    // instead of degrading for the rest of the drive; cue once so the driver
    // knows without looking.
    if(streamOpened&&streamFails>=2&&!offlineCued){offlineCued=true;cue('error');if(!playing)vstatus('Reconnecting...')}
    setTimeout(function(){if(on&&streamWs===null)openStream()},Math.min(8000,1200*Math.pow(1.6,Math.max(0,streamFails-1))));
  };
  ws.onerror=function(){try{ws.close()}catch(e){}};
}
var queue=[],playing=false,armedBits=[],captureInterrupted=false,playbackId=0,voiceSession=0;
function orb(){return el('voice-orb')}
function vstatus(t){if(muted&&(t==='Listening'||t==='Go ahead'))t='Muted';clearTimeout(flashTimer);el('voice-status').textContent=t;var d=el('voice-dots');if(d)d.style.visibility=(t==='Thinking...')?'visible':'hidden'}
var flashTimer=null,muted=false,wakeLock=null,lvl=0;
// Transient notices ("Nothing heard") fall back to the live state instead of
// sticking until the next event.
function vflash(t){vstatus(t);flashTimer=setTimeout(function(){if(on&&el('voice-status').textContent===t)vstatus(playing?'Speaking':sending?'Thinking...':'Listening')},1600)}
function caption(kind,text){var c=el('voice-caption');if(!c)return;c.textContent='';if(!text)return;var s=document.createElement('span');s.className=kind;s.textContent=text;c.appendChild(s)}
// The orb breathes with the mic level (replaces the thin level bar), so it is
// obvious the phone hears you without a separate meter.
function level(r){var b=document.querySelector('#voice-level i');var v=Math.min(1,(r||0)*8);if(b)b.style.width=(v*100)+'%';lvl=lvl*0.55+v*0.45;var o=orb();if(o)o.style.transform=(playing||muted||!on)?'':'scale('+(1+lvl*0.22).toFixed(3)+')'}
function setMuted(m){muted=!!m;var o=orb();o.classList.toggle('muted',muted);o.style.transform='';var label=muted?'Unmute microphone':'Mute microphone';o.setAttribute('aria-label',label);o.title=label;if(muted){if(sampling){sampling=false;clearTimeout(silTimer);clearTimeout(maxTimer);chunks=[];chunkLen=0}if(streamWs&&streamWs.readyState===1)streamWs.send(JSON.stringify({t:'cancel'}));buf=[];bufLen=0;onbuffer=false;caption('hint','Microphone muted. Tap the orb to unmute.')}else caption('hint','');vstatus(playing?'Speaking':sending?'Thinking...':muted?'Muted':'Listening')}
// Keep the phone awake while voice mode is open: a sleeping screen kills the
// mic mid-conversation. Re-acquired when the page becomes visible again.
function lockWake(){try{if(navigator.wakeLock&&document.visibilityState==='visible'&&!wakeLock)navigator.wakeLock.request('screen').then(function(l){wakeLock=l;l.addEventListener('release',function(){if(wakeLock===l)wakeLock=null})}).catch(function(){})}catch(e){}}
function unlockWake(){var l=wakeLock;wakeLock=null;try{if(l)l.release()}catch(e){}}
// Eyes-free sound cues (driving): short sine tones on the capture context.
// All tones sit at or above 600 Hz so the endpointer's voiced gate (fewer
// than 8 zero-crossings per 10 ms, i.e. below ~400 Hz) never mistakes a cue
// leaking back into the mic for speech.
var readyCued=false;
function cue(kind){
  if(!on||!ctx||segv('voice-cues')==='off')return;
  var notes=kind==='heard'?[[660,0,.09],[880,.1,.11]]:kind==='ready'?[[880,0,.12]]:[[740,0,.12],[600,.15,.18]];
  try{
    if(ctx.state!=='running')ctx.resume().catch(function(){});
    var t0=ctx.currentTime+0.02;
    notes.forEach(function(n){var o=ctx.createOscillator(),g=ctx.createGain();o.type='sine';o.frequency.value=n[0];var a=t0+n[1],e=a+n[2];g.gain.setValueAtTime(0.0001,a);g.gain.exponentialRampToValueAtTime(0.18,a+0.015);g.gain.exponentialRampToValueAtTime(0.0001,e);o.connect(g);g.connect(ctx.destination);o.start(a);o.stop(e+0.02)});
  }catch(e){}
}
// iOS 17+: declare a two-way voice session so replies route to the car's
// Bluetooth audio (or the loudspeaker) instead of the quiet earpiece.
function audioSession(type){try{if(navigator.audioSession)navigator.audioSession.type=type}catch(e){}}
// Retry transient failures (no HTTP status = network; 5xx = upstream hiccup).
function retryable(error){return !error||!error.status||error.status>=500}
function withRetry(fn,delays){return fn().catch(function(error){if(!delays.length||!retryable(error)||!on)throw error;return new Promise(function(r){setTimeout(r,delays[0])}).then(function(){return withRetry(fn,delays.slice(1))})})}
function segv(id){var on=document.querySelector('#'+id+' button.on');return on?on.getAttribute('data-v'):''}
function cfg(){return {barge:segv('voice-barge')==='on',win:Number(segv('voice-timing')),effort:segv('voice-think')}}
function segSet(id,v){var hit=null;document.querySelectorAll('#'+id+' button').forEach(function(b){var m=b.getAttribute('data-v')===v;b.classList.toggle('on',m);if(m)hit=b});return !!hit}
try{var saved=JSON.parse(localStorage.getItem('wao.voice')||'{}');if(saved.effort)segSet('voice-think',saved.effort);if(saved.barge)segSet('voice-barge',saved.barge);if(saved.win)segSet('voice-timing',String(saved.win));if(saved.cues)segSet('voice-cues',saved.cues)}catch(e){}
if(!document.querySelector('#voice-think button.on'))segSet('voice-think','off');
if(!document.querySelector('#voice-barge button.on'))segSet('voice-barge','on');
if(!document.querySelector('#voice-timing button.on'))segSet('voice-timing','2000');
if(!document.querySelector('#voice-cues button.on'))segSet('voice-cues','on');
['voice-think','voice-barge','voice-timing','voice-cues'].forEach(function(id){document.querySelectorAll('#'+id+' button').forEach(function(b){b.onclick=function(){segSet(id,b.getAttribute('data-v'));try{localStorage.setItem('wao.voice',JSON.stringify({effort:segv('voice-think'),barge:segv('voice-barge'),win:segv('voice-timing'),cues:segv('voice-cues')}))}catch(e){}if(id==='voice-timing'&&streamWs&&streamWs.readyState===1)streamWs.send(JSON.stringify({t:'cfg',silenceMs:Number(segv('voice-timing'))}))}})})
function wav16(samples){var n=samples.length,buf=new DataView(new ArrayBuffer(44+n*2));function w(o,s){for(var i=0;i<s.length;i++)buf.setUint8(o+i,s.charCodeAt(i))}w(0,'RIFF');buf.setUint32(4,36+n*2,true);w(8,'WAVE');w(12,'fmt ');buf.setUint16(16,1,true);buf.setUint16(20,1,true);buf.setUint32(24,RATE,true);buf.setUint32(28,RATE*2,true);buf.setUint16(32,2,true);buf.setUint16(34,16,true);w(36,'data');buf.setUint32(40,n*2,true);for(var i=0;i<n;i++)buf.setInt16(44+i*2,Math.max(-32768,Math.min(32767,samples[i]*32767)),true);return buf.buffer}
function b64(buf){var bytes=new Uint8Array(buf),s='';for(var i=0;i<bytes.length;i+=32768)s+=String.fromCharCode.apply(null,bytes.subarray(i,i+32768));return btoa(s)}
function stats(frame){var sum=0,zc=0;for(var i=0;i<frame.length;i++){var v=frame[i];sum+=v*v;if(i&&(v>=0)!==(frame[i-1]>=0))zc++}return {rms:Math.sqrt(sum/frame.length),zc:zc}}
function pushRing(frame){ring.push(frame);ringLen+=frame.length;while(ringLen>prerollMax()*160)ringLen-=ring.shift().length}
function ringJoin(){var out=new Float32Array(ringLen),o=0;ring.forEach(function(f){out.set(f,o);o+=f.length});return out}
function beginCapture(){sampling=true;chunks=[];chunkLen=0;voicedFrames=0;captureDuringPlayback=playing;captureSentence=playing?spokenNow:"";captureInterrupted=false;var pre=ringJoin();chunks.push(pre);chunkLen+=pre.length;clearTimeout(silTimer);clearTimeout(maxTimer);maxTimer=setTimeout(function(){if(sampling)endTurn()},30000)}
function endTurn(){if(!sampling)return;sampling=false;clearTimeout(silTimer);clearTimeout(maxTimer);var total=new Float32Array(chunkLen),o=0;chunks.forEach(function(c){total.set(c,o);o+=c.length});chunks=[];transcribe(total,captureDuringPlayback,captureInterrupted,captureSentence,voicedFrames)}
var voiceOutWords=[],lastVoiceOutTs=0,resumeTail=[],spokenNow="",sending=false;
function pushVoiceOut(t){var ws=String(t||"").toLowerCase().match(/[a-z']+/g)||[];for(var i=0;i<ws.length;i++)voiceOutWords.push(ws[i]);if(voiceOutWords.length>90)voiceOutWords=voiceOutWords.slice(-90);lastVoiceOutTs=Date.now()}
function inEchoWindow(){return voiceOutWords.length>0&&(playing||Date.now()-lastVoiceOutTs<1500)}
function echoSubtract(text){var ws=String(text||"").toLowerCase().match(/[a-z']+/g)||[];if(!ws.length||ws.length>12)return {core:ws.join(" "),removed:0};if(!inEchoWindow())return {core:ws.join(" "),removed:0};var spoken=voiceOutWords.slice(-30);var kept=ws.filter(function(w){return spoken.indexOf(w)<0});return {core:kept.join(" "),removed:ws.length-kept.length}}
function normCmd(t){return String(t||"").trim().toLowerCase().replace(/[.!?,;:]+/g," ").replace(/\\s+/g," ").trim()}
var COMMANDS=new Set(["stop","stop talking","stop it","stop that","stop this","stop reading","stop working","stop thinking","stop taking","stop stop","stop stop stop","cancel","quiet","be quiet","hush","shush","silence","pause","quit","quit it","shut up","shutup","shut-up","enough","that's enough","thats enough","never mind","nevermind","forget it"]);
var RESUMES=new Set(["go on","continue","keep going","keep talking","carry on","go ahead","start talking","say more","keep reading"]);
function bargeDisposition(core){if(!core)return "echo";if(RESUMES.has(core))return "resume";if(COMMANDS.has(core))return "drop";return "send"}
function idleDisposition(core,active,hasStash){if(COMMANDS.has(core))return active?"stop":"noop";if(RESUMES.has(core)&&hasStash)return "resume";return "send"}
async function transcribe(samples,duringPlayback,interrupted,sentence,voiced){
  var session=voiceSession,current=version;
  var voicedS=voiced/100,durS=samples.length/RATE;
  var minimumVoice=duringPlayback?0.08:0.25;
  if(durS<0.35||voicedS<minimumVoice){
    if(!playing)vflash(interrupted?"Go ahead":"Nothing heard");
    api("/api/voice/note",{method:"POST",body:JSON.stringify({msg:"capture too short: voiced "+voicedS.toFixed(2)+"s dur "+durS.toFixed(2)+"s"})}).catch(function(){});
    return;
  }
  if(!playing){vstatus("Thinking...");cue('heard')}
  try{
    var j=await api("/api/voice/asr",{method:"POST",body:JSON.stringify({audio:b64(wav16(samples))})});
    routeFinal(String(j.text||""),duringPlayback,interrupted,sentence,session,current);
  }catch(error){
    if(on&&session===voiceSession&&current===version){
      status("Voice: "+error.message,true);
      if(!playing)vstatus("Listening");
    }
  }
}
// Route a finalized transcript: stop/go-on commands act locally, anything
// else becomes a chat turn. Shared by the streaming 'final' event and the
// legacy whole-utterance HTTP fallback. Echo subtraction keeps a phone
// speaker's own voice from being heard back as a new command.
function routeFinal(text,duringPlayback,interrupted,sentence,session,current){
  if(!on||session!==voiceSession||current!==version)return;
  text=String(text||"").trim();
  if(!text){
    if(!playing)vstatus(interrupted?"Go ahead":"Listening");
    return;
  }
  // A short, explicit control should survive the word-level echo filter.
  var raw=normCmd(text),sub=echoSubtract(text);
  var core=COMMANDS.has(raw)||RESUMES.has(raw)?raw:normCmd(sub.core);
  if(!core){
    if(!playing)vstatus(interrupted?"Go ahead":"Listening");
    return;
  }
  var act=duringPlayback?bargeDisposition(core):idleDisposition(core,sending||playing,resumeTail.length>0);
  if(act==="drop"||act==="stop"){
    stopSpeaking();
    vstatus("Go ahead");
    api("/api/voice/note",{method:"POST",body:JSON.stringify({msg:"voice stop command recognized"})}).catch(function(){});
    return;
  }
  if(act==="noop"){
    vstatus("Listening");
    return;
  }
  if(act==="resume"){
    if(resumeTail.length){
      stopSpeaking();
      replyParked=false;
      queue=resumeTail.slice();
      playQueue();
    }else if(!playing)vstatus("Listening");
    return;
  }
  if(duringPlayback)stopSpeaking();
  turn(sub.remainder||text,interrupted?sentence:"");
}

// Spoken replies stream: completed sentences are synthesized while the model
// is still generating, so the first words play seconds sooner instead of after
// the whole reply. A stop/barge parks the reply (sentences keep accumulating
// for "go on"); a new turn or Exit voice abandons it.
var replyToken=0,replyPending=false,replyParked=false,prefetched=[];
var ABBR=/(?:^|[\\s(])(?:mr|mrs|ms|dr|prof|st|vs|etc|e\\.g|i\\.e|a\\.m|p\\.m|no|jr|sr|inc|approx|fig|[a-z])\\.["')\\]]*$/i;
function cleanSpeech(t){return String(t||'').replace(/\\x60{3}[\\s\\S]*?(?:\\x60{3}|$)/g,' ').replace(/!?\\[([^\\]]*)\\]\\([^)]*\\)/g,'$1').replace(/^[ \\t]{0,3}(?:#{1,6}[ \\t]+|>[ \\t]*|[-*+][ \\t]+|\\d+[.)][ \\t]+)/gm,'').replace(/[*_\\x60~]/g,'').replace(/[ \\t]+/g,' ')}
// Split at sentence ends (punctuation followed by whitespace) and line breaks.
// Decimals, versions and common abbreviations do not split; the old regex
// silently dropped any sentence containing "3.5" or "e.g.". When not done the
// unfinished tail is held back; the very first chunk may end at a clause
// boundary so speech starts sooner on long opening sentences.
function takeSentences(text,done,first){
  var out=[],start=0,n=text.length,i=0;
  while(i<n){
    var c=text.charAt(i);
    if(c==='\\n'){var line=text.slice(start,i).trim();if(line)out.push(line);start=i+1;i++;continue}
    if(c==='.'||c==='!'||c==='?'){
      var j=i+1;while(j<n&&/[.!?"')\\]]/.test(text.charAt(j)))j++;
      if(j<n&&/\\s/.test(text.charAt(j))){
        var seg=text.slice(start,j).trim();
        if(!(c==='.'&&ABBR.test(seg))){if(seg)out.push(seg);start=j}
      }
      i=j;continue;
    }
    i++;
  }
  if(done){var rest=text.slice(start).trim();if(rest)out.push(rest);start=n}
  else if(first&&!out.length){var tail=text.slice(start);for(var k=40;k<tail.length-1;k++){if(/[,;:—–]/.test(tail.charAt(k))&&/\\s/.test(tail.charAt(k+1))){out.push(tail.slice(0,k+1).trim());start+=k+1;break}}}
  return {parts:out,used:start};
}
function turn(text,interruptedSentence){
  var chatId=selected,current=version;
  if(!chatId)return;
  var tok=++replyToken;
  replyParked=false;resumeTail=[];
  sending=true;replyPending=true;
  caption('you',text);vstatus('Thinking...');
  try{if(navigator.vibrate)navigator.vibrate(12)}catch(e){}
  var content=interruptedSentence?'(Heads up: you were interrupted while saying: "'+interruptedSentence.slice(0,160)+'")\\n'+text:text;
  var probe=text.slice(0,60),attempt=0;
  function landed(){return api('/api/chats/'+encodeURIComponent(chatId)+'?view=web&limit=6').then(function(chat){var msgs=(chat&&chat.messages)||[];for(var i=msgs.length-1;i>=0;i--){if(msgs[i].role==='user')return String(msgs[i].text||'').indexOf(probe)>=0}return false}).catch(function(){return false})}
  function post(){return api('/api/chats/'+encodeURIComponent(chatId)+'/messages',{method:'POST',body:JSON.stringify({content:content,thinkingEffort:cfg().effort,voice:true})})}
  // Cellular: retry a failed send, but first check whether the desktop got
  // it anyway (lost response), so a retry never duplicates the turn.
  function trySend(){return post().catch(function(error){if(!retryable(error)||++attempt>3||tok!==replyToken||!on)throw error;return new Promise(function(r){setTimeout(r,1000*attempt)}).then(landed).then(function(got){return got?null:trySend()})})}
  trySend()
    .then(function(){if(tok===replyToken)pollReply(chatId,current,text,tok)})
    .catch(function(error){if(tok!==replyToken)return;sending=false;replyPending=false;cue('error');status('Voice send failed: '+error.message,true);vstatus("Couldn't reach your desktop")});
}
function pollReply(chatId,current,sent,tok){
  var started=Date.now(),consumed=0,count=0,replyId='',probe=sent.slice(0,60);
  function alive(){return on&&current===version&&tok===replyToken}
  function give(parts){for(var i=0;i<parts.length;i++){resumeTail.push(parts[i]);count++;if(!replyParked)queue.push(parts[i])}if(!replyParked)playQueue()}
  function settle(){replyPending=false;if(!playing)finishSpeaking()}
  (function step(){
    if(!alive())return;
    if(Date.now()-started>300000){settle();cue('error');status('Voice: the reply took too long to arrive.',true);return}
    readChat(chatId,current).then(function(chat){
      if(!alive())return;
      if(!chat){setTimeout(step,600);return}
      var msgs=chat.messages||[],u=-1,reply=null;
      for(var i=msgs.length-1;i>=0;i--){if(msgs[i].role==='user'){u=i;break}}
      // Only the reply to THIS turn: the user message must already be in the
      // snapshot, else the previous answer would be spoken again.
      if(u>=0&&String(msgs[u].text||'').indexOf(probe)>=0){for(var k=u+1;k<msgs.length;k++){if(msgs[k].role==='assistant')reply=msgs[k]}}
      if(reply&&reply.error&&!reply.generating){settle();cue('error');status('Voice: the reply failed.',true);return}
      var done=!!reply&&!reply.generating&&!chat.generating;
      if(reply){
        if(reply.id!==replyId){replyId=reply.id;consumed=0}
        var clean=cleanSpeech(reply.text);if(consumed>clean.length)consumed=clean.length;
        var r=takeSentences(clean.slice(consumed),done,count===0);consumed+=r.used;
        if(r.parts.length)give(r.parts);
      }
      if(done){settle();return}
      setTimeout(step,450);
    }).catch(function(){if(alive())setTimeout(step,1500)});
  })();
}
function fetchSpeak(sentence){return withRetry(function(){return api("/api/voice/speak",{method:"POST",body:JSON.stringify({text:sentence})})},[700,1800]).then(function(j){if(!j.audioBase64)throw Error(j.error||"No audio");var bytes=atob(j.audioBase64),buf=new Uint8Array(bytes.length);for(var i=0;i<bytes.length;i++)buf[i]=bytes.charCodeAt(i);return new Blob([buf],{type:j.contentType||"audio/mpeg"})})}
function playBlob(blob,sentence){
  return new Promise(function(resolve){
    var audio=el("voice-audio"),url=URL.createObjectURL(blob),started=false;
    function finish(completed){
      audio.onended=null;
      audio.onerror=null;
      audio.onplaying=null;
      audio.hidden=true;
      URL.revokeObjectURL(url);
      if(started)lastVoiceOutTs=Date.now();
      cancelAudio=null;
      resumeAudio=null;
      resolve(completed);
    }
    cancelAudio=function(){audio.pause();finish(false)};
    // No native controls (iOS drew them over the voice UI): if autoplay is
    // blocked despite the mic gesture, the next orb tap retries playback.
    resumeAudio=function(){audio.play().catch(function(){if(audio.src===url&&resumeAudio)vstatus("Tap the orb to start speaking")})};
    audio.onended=function(){finish(true)};
    audio.onerror=function(){finish(false)};
    audio.onplaying=function(){
      if(started)return;
      started=true;
      // Playing for real: the orb goes back to being the interrupt control.
      resumeAudio=null;
      spokenNow=sentence;
      pushVoiceOut(sentence);
    };
    audio.src=url;
    audio.play().catch(function(){
      if(audio.src===url&&cancelAudio)vstatus("Tap the orb to start speaking");
    });
  });
}
function finishSpeaking(){
  sending=false;playing=false;armedBits=[];
  orb().classList.remove("speaking");
  orb().classList.add("armed");
  el("orb-mic").hidden=false;
  vstatus("Listening");
}
function ensurePrefetch(){while(prefetched.length<Math.min(queue.length,3))prefetched.push(fetchSpeak(queue[prefetched.length]).catch(function(){return null}))}
async function playQueue(){
  if(playing||!queue.length)return;
  var id=++playbackId;
  playing=true;
  if(!orb().classList.contains('speaking'))vstatus("Thinking...");
  while(on&&id===playbackId&&queue.length){
    // Up to three sentences synthesize ahead so playback has no gaps.
    ensurePrefetch();
    var sentence=queue.shift(),pending=prefetched.shift();
    ensurePrefetch();
    var blob=await pending;
    if(!on||id!==playbackId)return;
    if(!blob){resumeTail.shift();continue}
    orb().classList.add("speaking");
    orb().classList.remove("armed");
    orb().style.transform='';
    el("orb-mic").hidden=true;
    vstatus("Speaking");
    caption('ai',sentence);
    await playBlob(blob,sentence);
    if(!on||id!==playbackId)return;
    resumeTail.shift();
  }
  if(id!==playbackId)return;
  queue=[];prefetched=[];
  if(replyPending&&on){
    // Caught up with generation: wait for the next sentence.
    playing=false;
    orb().classList.remove("speaking");
    orb().classList.add("armed");
    el("orb-mic").hidden=false;
    vstatus("Thinking...");
  }else finishSpeaking();
}
function stopSpeaking(){
  // A pause does not emit ended. Settle playback and invalidate pending synthesis.
  playbackId++;
  if(cancelAudio)cancelAudio();
  queue=[];prefetched=[];
  if(replyPending)replyParked=true;
  playing=false;
  armedBits=[];
  orb().classList.remove("speaking");
  orb().classList.add("armed");
  el("orb-mic").hidden=false;
}
function onframe(frame){
  var st=stats(frame),rms=st.rms,zc=st.zc;
  level(muted?0:rms);
  if(!on||muted)return;
  if(calStart&&Date.now()-calStart<=1200){
    cal.push(rms);
    pushRing(frame);
    return;
  }
  if(calStart){
    var sorted=cal.slice().sort(function(a,b){return a-b});
    var half=sorted.slice(0,Math.max(1,Math.floor(sorted.length/2)));
    silRms=Math.max(0.012,Math.min(0.06,half.reduce(function(a,b){return a+b},0)/half.length*4.5));
    cal=[];calStart=0;
    vstatus("Listening");cue('ready');
    api("/api/voice/note",{method:"POST",body:JSON.stringify({msg:"voice on, floor "+silRms.toFixed(4)})}).catch(function(){});
  }
  pushRing(frame);
  var voiced=zc<8,barge=playing&&cfg().barge;
  var hit=voiced&&rms>silRms*(barge?1.8:2);
  if(!sampling){
    if(playing&&!barge)return;
    if(hit){beginCapture();voicedFrames=1}
  }else if(hit||(rms>silRms&&voiced)||rms>silRms*2){
    voicedFrames++;
    if(silTimer){clearTimeout(silTimer);silTimer=null}
  }else if(!silTimer)silTimer=setTimeout(endTurn,cfg().win);

  if(barge){
    armedBits.push(voiced&&rms>silRms*3?1:0);
    if(armedBits.length>WINDOW)armedBits.shift();
    var hot=armedBits.reduce(function(sum,bit){return sum+bit},0);
    if(hot>=HOT){
      if(!captureDuringPlayback)captureSentence=spokenNow;
      captureDuringPlayback=true;
      captureInterrupted=true;
      stopSpeaking();
      vstatus("Go ahead");
      api("/api/voice/note",{method:"POST",body:JSON.stringify({msg:"barge kill on energy"})}).catch(function(){});
    }
  }
}

function start(){if(on)return;if(!navigator.mediaDevices||!navigator.mediaDevices.getUserMedia){status('Microphone needs HTTPS or localhost (secure context).',true);return}try{var a=el('voice-audio');a.src='data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';a.play().catch(function(){})}catch(e){}audioSession('play-and-record');readyCued=false;offlineCued=false;streamOpened=false;stage='permission';navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true,channelCount:1}}).then(function(s){stream=s;stage='audioctx';var AC=window.AudioContext||window.webkitAudioContext;try{ctx=new AC({sampleRate:RATE})}catch(e){ctx=new AC()}return ctx.resume()}).then(function(){stage='worklet';return ctx.audioWorklet.addModule('/api/voice/worklet.js')}).then(function(){source=ctx.createMediaStreamSource(stream);work=new AudioWorkletNode(ctx,'wao-capture');work.port.onmessage=function(e){if(!on)return;var d=e.data;if(muted){level(0);return}level(d.r);if(streamWs&&streamWs.readyState===1){streamWs.send(d.b);return}if(!onbuffer){onbuffer=true;buf=[];bufLen=0}buf.push(d.b);bufLen+=d.b.byteLength;if(bufLen>96000){var drop=buf.shift();if(drop)bufLen-=drop.byteLength}};source.connect(work);work.connect(ctx.destination);stage='';openStream();on=true;api('/api/voice/note',{method:'POST',body:JSON.stringify({msg:'mic start ok, page '+PAGE_BUILD})}).catch(function(){});cal=[0.0];calStart=Date.now();ring=[];ringLen=0;armedBits=[];el('voice').hidden=false;el('mic').classList.add('live');vstatus('Calibrating, stay quiet...');orb().classList.add('armed');muted=false;orb().classList.remove('muted');lockWake();caption('hint','Speak naturally. Tap the orb to mute, or to cut a reply short.')}).catch(function(error){var m=String(error&&((error.name||'')+' '+(error.message||''))||error);if(stage==='worklet'||/worklet|AudioWorkletNode|csp|content security|insecure|SecurityError/i.test(m)){vstatus('Voice: local mode');startLegacy();return}status('Microphone unavailable ('+stage+'): '+m,true);api('/api/voice/note',{method:'POST',body:JSON.stringify({msg:'mic fail ['+stage+']: '+m+' | ctx='+(ctx?'y':'n')+' stream='+(stream?'y':'n')})}).catch(function(){});stop()})}
function startLegacy(){/* Browser-VAD fallback when the desktop stream engine is off. */
  source=ctx.createMediaStreamSource(stream);proc=ctx.createScriptProcessor(256,1,1);var ratio=ctx.sampleRate/RATE;var pending=new Float32Array(160),pendLen=0;proc.onaudioprocess=function(e){var input=e.inputBuffer.getChannelData(0);var outLen=input.length/ratio|0;var out=new Float32Array(outLen);for(var i=0;i<outLen;i++){var pos=i*ratio,p0=pos|0,p1=Math.min(input.length-1,p0+1),fr=pos-p0;out[i]=input[p0]*(1-fr)+input[p1]*fr}e.outputBuffer.getChannelData(0).fill(0);var p=0;while(p<out.length){var take=Math.min(160-pendLen,out.length-p);pending.set(out.subarray(p,p+take),pendLen);pendLen+=take;p+=take;if(pendLen===160){var frame=pending;pending=new Float32Array(160);pendLen=0;if(sampling){chunks.push(frame);chunkLen+=frame.length}onframe(frame)}}};var sink=ctx.createGain();source.connect(proc);proc.connect(sink);sink.connect(ctx.destination);on=true;cal=[0.0];calStart=Date.now();ring=[];ringLen=0;armedBits=[];el('voice').hidden=false;el('mic').classList.add('live');vstatus('Calibrating, stay quiet...');orb().classList.add('armed')}
function stop(){voiceSession++;on=false;sampling=false;clearTimeout(silTimer);clearTimeout(maxTimer);stopSpeaking();if(work){try{work.port.close();work.disconnect()}catch(e){}work=null}if(source){try{source.disconnect()}catch(e){}source=null}if(streamWs){var dying=streamWs;streamWs=null;try{dying.close()}catch(e){}}buf=[];bufLen=0;onbuffer=false;streamFails=0;if(stream){stream.getTracks().forEach(function(t){t.stop()});stream=null}if(ctx){ctx.close().catch(function(){});ctx=null}el('voice').hidden=true;el('mic').classList.remove('live');orb().classList.remove('armed');replyToken++;replyPending=false;replyParked=false;sending=false;resumeTail=[];muted=false;orb().classList.remove('muted');orb().style.transform='';caption('','');unlockWake();audioSession('auto')}
el('mic').onclick=function(){on?stop():start()};
el('voice-settings').onclick=function(){el('voice-drawer').classList.toggle('open')};
el('voice-exit').onclick=stop;
// Orb: while a reply plays, tap interrupts (or starts blocked audio);
// otherwise it mutes and unmutes the microphone.
orb().onclick=function(){if(ctx&&ctx.state!=='running')ctx.resume().catch(function(){});if(playing){if(resumeAudio){resumeAudio();return}stopSpeaking();vstatus('Go ahead');return}if(on)setMuted(!muted)};
document.addEventListener('visibilitychange',function(){if(!on||document.visibilityState!=='visible')return;lockWake();if(ctx&&ctx.state!=='running')ctx.resume().catch(function(){})});
document.addEventListener('keydown',function(event){if(event.key==='Escape'&&on)stop()});
})();
// Phone notifications (Web Push): needs HTTPS (Tailscale), and on iPhone the page added to the Home Screen.
document.addEventListener('visibilitychange',function(){try{if(socket&&socket.readyState===1)socket.send(JSON.stringify({type:'visibility',visible:!document.hidden}))}catch(e){}});
(function(){const btn=el('push-toggle');if(!window.isSecureContext||!('serviceWorker' in navigator))return;
navigator.serviceWorker.register('/sw.js').catch(function(){});
navigator.serviceWorker.addEventListener('message',function(e){const d=e.data||{};if(d.type==='open-chat'&&d.chat&&chatList.some(function(c){return c.id===d.chat}))choose(d.chat)});
const supported=('PushManager' in window)&&('Notification' in window);
function key(s){s=s.replace(/-/g,'+').replace(/_/g,'/');while(s.length%4)s+='=';const r=atob(s),a=new Uint8Array(r.length);for(let i=0;i<r.length;i++)a[i]=r.charCodeAt(i);return a}
async function current(){const reg=await navigator.serviceWorker.ready;return reg.pushManager.getSubscription()}
function label(text,on){btn.title=text;btn.setAttribute('aria-label',text);btn.setAttribute('aria-pressed',String(on));el('push-state').textContent=!supported?'Add to Home Screen':on?'On':'Turn on';btn.hidden=false}
async function paint(){if(!supported){label('Add this page to your Home Screen to get notifications',false);return}let sub=null;try{sub=await current()}catch(e){}const on=!!sub&&Notification.permission==='granted';label(on?'Phone notifications are on. Tap to turn off':'Turn on phone notifications',on);if(on)api('/api/push/subscribe',{method:'POST',body:JSON.stringify(sub.toJSON())}).catch(function(){})}
btn.onclick=async function(){if(!supported){status('To get notifications on iPhone: Share, then Add to Home Screen, and open Lumina from there.');return}
try{let sub=await current();if(sub){await api('/api/push/unsubscribe',{method:'POST',body:JSON.stringify({endpoint:sub.endpoint})}).catch(function(){});await sub.unsubscribe();status('Phone notifications are off.');return paint()}
const permission=await Notification.requestPermission();if(permission!=='granted'){status('Notifications are blocked for this page in your phone settings.',true);return paint()}
const vapid=await api('/api/push/key');const reg=await navigator.serviceWorker.ready;sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key(vapid.publicKey)});await api('/api/push/subscribe',{method:'POST',body:JSON.stringify(sub.toJSON())});status('Phone notifications are on.')}catch(e){status('Could not turn on notifications: '+((e&&e.message)||e),true)}paint()};
paint()})();
</script></body></html>`
