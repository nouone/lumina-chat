import { type InterfaceTheme, LAMINA_PALETTE } from '../../shared/theme-colors'

function paletteCss(theme: InterfaceTheme): string {
  return Object.entries(LAMINA_PALETTE[theme])
    .map(([name, value]) => `--lc-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}:${value}`)
    .join(';')
}

/** Minimal continuation view. Models, tools and persistence remain in Desktop. */
export const LOCAL_CHAT_WEB_UI = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="${LAMINA_PALETTE.light.background}" media="(prefers-color-scheme: light)"><meta name="theme-color" content="${LAMINA_PALETTE.dark.background}" media="(prefers-color-scheme: dark)"><title>Lumina Chat Web</title>
<style>
:root{${paletteCss('light')};color-scheme:light}
@media(prefers-color-scheme:dark){:root{${paletteCss('dark')};color-scheme:dark}}
:root{font:16px system-ui,sans-serif;color:var(--lc-ink);background:var(--lc-background)}*{box-sizing:border-box}body{margin:0;height:100dvh}button,input,textarea,select{font:inherit}button{cursor:pointer;border:0;border-radius:999px;padding:.65rem .85rem;background:transparent;color:inherit}button:hover{background:var(--lc-raised)}button:disabled{cursor:default;opacity:.45}button:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid var(--lc-focus);outline-offset:2px}[hidden]{display:none!important}.app{display:grid;grid-template-columns:250px 1fr;height:100%;overflow:hidden}aside{background:var(--lc-raised);display:flex;flex-direction:column;min-height:0;padding:20px 12px}.brand{font-weight:650;font-size:19px;padding:0 10px 20px}.brand span{color:var(--lc-accent-text)}.aside-heading{display:flex;align-items:center;justify-content:space-between;padding:0 10px;color:var(--lc-muted);font-size:13px}#chats{overflow-y:auto;padding-top:8px;flex:1;min-height:0}.chat{display:flex;align-items:center;gap:8px;width:100%;text-align:left;margin:5px 0;padding:.42rem .6rem;font-size:14px;border-radius:6px}.chat .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}.chat .chat-id{margin-left:auto}.chat-id{font:11px ui-monospace,Consolas,monospace;color:var(--lc-muted);flex:none}.gen-dot{width:8px;height:8px;border-radius:50%;background:var(--lc-accent);flex:none;animation:gen-pulse 1.4s ease-in-out infinite}.folder-head{margin:12px 10px 2px;font-size:11px;font-weight:650;color:var(--lc-muted);text-transform:uppercase;letter-spacing:.04em}.chat[aria-current=true]{background:var(--lc-border);color:var(--lc-accent-text)}@keyframes gen-pulse{50%{opacity:.3}}main{display:flex;flex-direction:column;min-width:0;min-height:0}header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:15px 28px;border-bottom:1px solid var(--lc-border)}h1{font-size:17px;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}header p{margin:3px 0 0;font-size:12px;color:var(--lc-muted)}.header-text{min-width:0}#messages{flex:1;min-height:0;overflow-y:auto;padding:28px max(24px,calc((100% - 860px)/2));scrollbar-gutter:stable}.message{display:flex;flex-direction:column;align-items:flex-start;margin:0 0 24px;line-height:1.65}.message.user{align-items:flex-end}.bubble{white-space:normal;overflow-wrap:anywhere;max-width:100%;background:var(--lc-raised);border-radius:21px;padding:15px 20px}.user .bubble{white-space:pre-wrap;background:var(--lc-message-fill);color:var(--lc-message-ink);max-width:82%}.message-error{font-size:13px;color:var(--lc-danger);margin-top:6px}footer{padding:0 max(24px,calc((100% - 860px)/2)) 14px}#status{font-size:13px;min-height:21px;margin:0 6px 7px;color:var(--lc-muted)}#status[data-error=true]{color:var(--lc-danger)}.composer{display:flex;align-items:flex-end;gap:12px;border:1px solid var(--lc-border);border-radius:23px;padding:14px;background:var(--lc-background);box-shadow:0 2px 5px #00000006}textarea{flex:1;min-width:0;resize:none;background:transparent;border:0;padding:4px 7px;line-height:1.5;min-height:48px;max-height:180px;color:inherit}textarea:focus{outline:none}#send{flex:none;width:42px;height:42px;border-radius:50%;background:var(--lc-accent);color:var(--lc-accent-ink);font-size:25px;padding:0;display:grid;place-items:center;line-height:1}#send:disabled{background:var(--lc-border)}.footnote{font-size:11px;text-align:center;margin:8px 0 0;color:var(--lc-muted)}.overlay{position:fixed;inset:0;display:grid;place-items:center;background:color-mix(in srgb,var(--lc-background) 96%,transparent);padding:24px}.login{width:min(440px,100%);padding:28px;border:1px solid var(--lc-border);border-radius:24px;background:var(--lc-background);box-shadow:0 12px 40px #00000009}.login h2{margin:0;font-size:23px}.login p{color:var(--lc-muted);line-height:1.6;font-size:14px}.login label{display:block;font-size:13px;margin:20px 0 7px}.login input{width:100%;padding:12px;border:1px solid var(--lc-border);border-radius:10px;background:var(--lc-surface)}.login button{background:var(--lc-accent);color:var(--lc-accent-ink);width:100%;margin-top:12px}.login #login-error{color:var(--lc-danger)}#mobile-chats,#new-chat-mobile{display:none}.message-meta{font-size:12px;color:var(--lc-muted);margin:5px 6px 0;line-height:1.4;overflow-wrap:anywhere}
#nav-toggle{position:absolute;top:12px;left:12px;z-index:5;background:var(--lc-raised);color:var(--lc-soft-ink);width:38px;height:38px;font-size:17px;padding:0;line-height:1}#nav-scrim{position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:20}#chat-id{display:block;margin-top:2px}
@media(min-width:681px){body.nav-collapsed .app{grid-template-columns:1fr}body.nav-collapsed aside{display:none}}
@media(max-width:680px){#new-chat-mobile{display:block;font-size:13px;padding:6px}.app{grid-template-columns:1fr}aside{position:fixed;top:0;left:0;bottom:0;z-index:25;width:min(320px,82vw);transform:translateX(-105%);transition:transform .2s ease;box-shadow:8px 0 24px rgba(0,0,0,.25)}body.nav-open aside{transform:none}header{padding:14px 18px 14px 58px}header p{display:none}#mobile-chats{display:block;max-width:45%;border:1px solid var(--lc-border);border-radius:8px;padding:7px;background:transparent;font-size:13px}#messages{padding:20px 16px}footer{padding:0 16px 10px}.bubble{padding:13px 16px}.user .bubble{max-width:90%}}
.bubble .wao-message-markdown> :first-child{margin-top:0}.bubble .wao-message-markdown> :last-child{margin-bottom:0}.bubble p{margin:0 0 .7em}.bubble ul,.bubble ol{margin:.5em 0 .8em;padding-left:1.5em}.bubble li{margin:.25em 0}.bubble li p{margin:.2em 0}.bubble h1,.bubble h2,.bubble h3,.bubble h4{white-space:normal;margin:.9em 0 .45em;line-height:1.3;font-weight:650}.bubble h1{font-size:1.4em}.bubble h2{font-size:1.25em}.bubble h3{font-size:1.1em}.bubble code{font: .88em ui-monospace,Consolas,monospace;background:var(--lc-border);border-radius:5px;padding:.1em .3em}.bubble pre{white-space:pre;overflow-x:auto;max-width:100%;padding:14px;border-radius:10px;background:var(--lc-border);line-height:1.5}.bubble pre code{background:transparent;padding:0}.bubble blockquote{border-left:3px solid var(--lc-border);margin:.7em 0;padding-left:1em;color:var(--lc-muted)}.bubble table{border-collapse:collapse;display:block;max-width:100%;overflow-x:auto;margin:.8em 0}.bubble th,.bubble td{border:1px solid var(--lc-border);padding:.4em .65em;text-align:left}.bubble a{color:var(--lc-accent-text);text-decoration:underline}.bubble hr{border:0;border-top:1px solid var(--lc-border);margin:1em 0}.image-placeholder{color:var(--lc-muted);font-style:italic}
.message-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:5px;max-width:100%}.message-actions button{font-size:13px;color:var(--lc-accent-text);padding:6px 10px}.message-actions audio{max-width:100%;width:300px;height:38px}.reply-dots{display:inline-flex;align-items:center;gap:5px;min-height:20px;margin-top:5px;color:var(--lc-accent-text)}.reply-dots span{width:6px;height:6px;border-radius:50%;background:currentColor;animation:reply-dot 1.2s ease-in-out infinite}.reply-dots span:nth-child(2){animation-delay:.15s}.reply-dots span:nth-child(3){animation-delay:.3s}@keyframes reply-dot{0%,60%,100%{opacity:.3;transform:translateY(0)}30%{opacity:1;transform:translateY(-3px)}}@media(prefers-reduced-motion:reduce){.reply-dots span{animation:none;opacity:.7}}
#mic,#snap{flex:none;width:42px;height:42px;border-radius:50%;background:var(--lc-raised);color:var(--lc-soft-ink);font-size:20px;padding:0;display:grid;place-items:center;line-height:1}#mic.live{background:var(--lc-accent);color:var(--lc-accent-ink)}#mic:disabled,#snap:disabled,#stop:disabled{background:var(--lc-raised);opacity:.45}#stop{background:var(--lc-accent);color:var(--lc-accent-ink)}#stop[hidden]{display:none}#queue-bar{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 0}#queue-bar[hidden]{display:none}.qchip{display:inline-flex;align-items:center;gap:8px;border:1px solid var(--lc-border);background:var(--lc-surface);border-radius:12px;padding:5px 10px;font-size:14px;color:var(--lc-soft-ink);max-width:100%}.qchip b{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:42vw}.qchip button{border:0;background:var(--lc-raised);color:var(--lc-soft-ink);border-radius:8px;padding:3px 8px;font-size:12px}#snap-chip{display:flex;align-items:center;gap:10px;margin:10px 0 0;padding:6px 10px;border:1px solid var(--lc-border);border-radius:12px;background:var(--lc-surface)}#snap-chip[hidden]{display:none}#snap-thumb{width:46px;height:46px;object-fit:cover;border-radius:8px;display:block}#snap-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;color:var(--lc-soft-ink)}#snap-clear{flex:none;width:28px;height:28px;border-radius:50%;background:var(--lc-raised);color:var(--lc-soft-ink);padding:0;font-size:13px}
#voice{position:fixed;inset:0;display:flex;flex-direction:column;background:var(--lc-background);z-index:20;padding:24px 20px 0;touch-action:manipulation}
#voice-top{flex:none;text-align:center;padding-top:min(12dvh,80px)}
#voice-status{font-size:30px;font-weight:700;color:var(--lc-ink);min-height:1.3em;letter-spacing:-.02em}
#voice-dots{display:flex;gap:9px;justify-content:center;margin-top:14px}
#voice-dots i{width:11px;height:11px;border-radius:50%;background:var(--lc-accent);opacity:.3;animation:vdot 1.2s infinite}
#voice-dots i:nth-child(2){animation-delay:.18s;opacity:.55}
#voice-dots i:nth-child(3){animation-delay:.36s;opacity:.8}
@keyframes vdot{0%,60%,100%{opacity:.25;transform:scale(1)}30%{opacity:1;transform:scale(1.15)}}
#voice-stage{flex:1;display:flex;align-items:center;justify-content:center}
#voice-orb{width:min(200px,46vw);height:min(200px,46vw);border-radius:50%;background:var(--lc-raised);color:var(--lc-soft-ink);display:grid;place-items:center;border:0;padding:0;box-shadow:0 0 0 18px color-mix(in srgb,var(--lc-accent) 12%,transparent)}
#voice-orb.armed{background:var(--lc-accent);color:var(--lc-accent-ink);animation:voice-pulse 1.6s ease-out infinite}
#voice-orb.speaking{background:var(--lc-accent);color:var(--lc-accent-ink);box-shadow:0 0 0 18px color-mix(in srgb,var(--lc-accent) 8%,transparent);animation:voice-pulse 2.4s ease-out infinite}
@keyframes voice-pulse{0%{box-shadow:0 0 0 6px color-mix(in srgb,var(--lc-accent) 33%,transparent)}70%{box-shadow:0 0 0 34px transparent}100%{box-shadow:0 0 0 34px transparent}}
#voice-level{width:min(340px,80%);height:6px;border-radius:3px;background:var(--lc-raised);overflow:hidden;margin:18px auto 0}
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
@media(prefers-reduced-motion:reduce){#voice-dots i{animation:none;opacity:.7}}
</style></head><body>
<button id="nav-toggle" aria-label="Show or hide conversations" aria-expanded="true">&#9776;</button><div id="nav-scrim" hidden></div>
<div class="app"><aside><div class="brand">Lumina Chat</div><div class="aside-heading">Conversations<button id="refresh" aria-label="Refresh conversations" title="Refresh conversations">&#8635;</button></div><button id="new-chat" style="text-align:left;color:var(--lc-accent-text)">+ New chat</button><nav id="chats" aria-label="Conversations"></nav><button id="more" hidden>More conversations</button></aside>
<main><header><div class="header-text"><h1 id="title">Continue a conversation</h1><span class="chat-id" id="chat-id" hidden></span><p>Models, files and tools stay on Desktop</p></div><select id="mobile-chats" aria-label="Conversation"></select><button id="new-chat-mobile">+ New chat</button><button id="credentials">Connection</button></header>
<div id="messages" role="log" aria-label="Conversation messages"></div><footer><p id="status" role="status">Connect to your running desktop app.</p><form id="composer" class="composer"><textarea id="content" aria-label="Message" placeholder="Type your message..." rows="2" disabled></textarea><button id="snap" type="button" aria-label="Attach photo" title="Attach photo" disabled><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7h3l2 -3h4l2 3h3a2 2 0 0 1 2 2v9a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-9a2 2 0 0 1 2 -2"/><circle cx="12" cy="13" r="3.5"/></svg></button><input id="snap-file" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden><button id="mic" type="button" aria-label="Voice mode" title="Voice mode" disabled><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5a3 3 0 0 1 3 -3a3 3 0 0 1 3 3v5a3 3 0 0 1 -3 3a3 3 0 0 1 -3 -3l0 -5"/><path d="M5 10a7 7 0 0 0 14 0"/><path d="M8 21l8 0"/><path d="M12 17l0 4"/></svg></button><button id="stop" type="button" aria-label="Stop reply" title="Stop reply" disabled hidden>&#9632;</button><button id="send" aria-label="Send message" title="Send message" disabled>&#8593;</button></form><div id="queue-bar" hidden></div><div id="snap-chip" hidden><img id="snap-thumb" alt=""><span id="snap-name"></span><button id="snap-clear" type="button" aria-label="Remove image">&#10005;</button></div><p class="footnote">Uses the same saved conversation in Lumina Chat Desktop.</p></footer></main></div>
<div id="login" class="overlay"><form id="connect-form" class="login"><h2>Lumina Chat Web</h2><p>Continue your desktop chats here. Keep Lumina Chat open on this computer.</p><p>In Desktop, open <strong>Settings &rarr; Advanced &rarr; Local chat API</strong> and click <strong>Copy token</strong>.</p><label for="token">API token</label><input id="token" type="password" autocomplete="off" spellcheck="false" required><label style="display:flex;align-items:center;gap:8px"><input id="remember" type="checkbox" style="width:auto" checked> Remember this device for 30 days</label><button id="connect">Connect</button><button id="forget" type="button">Forget this device</button><p id="login-error" role="alert"></p></form></div>
<div id="voice" hidden>
<div id="voice-top"><p id="voice-status">Listening</p><div id="voice-dots" aria-hidden="true"><i></i><i></i><i></i></div></div>
<div id="voice-stage"><button id="voice-orb" type="button" aria-label="Talk" title="Talk"><span id="orb-mic"><svg viewBox="0 0 24 24" width="72" height="72" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5a3 3 0 0 1 3 -3a3 3 0 0 1 3 3v5a3 3 0 0 1 -3 3a3 3 0 0 1 -3 -3l0 -5"/><path d="M5 10a7 7 0 0 0 14 0"/><path d="M8 21l8 0"/><path d="M12 17l0 4"/></svg></span></button></div>
<div id="voice-level"><i></i></div>
<div id="voice-drawer">
<label>Interrupt me while speaking<span class="seg" id="voice-barge" role="group" aria-label="Interrupt while speaking"><button type="button" data-v="on">on</button><button type="button" data-v="off">off</button></span></label>
<label>Turn responsiveness<span class="seg" id="voice-timing" role="group" aria-label="Turn responsiveness"><button type="button" data-v="700">quick</button><button type="button" data-v="1200">normal</button><button type="button" data-v="2000">patient</button></span></label>
</div>
<div id="voice-reason"><h3>Reasoning</h3><div class="seg" id="voice-think" role="group" aria-label="Thinking level"><button type="button" data-v="off">Off</button><button type="button" data-v="low">Low</button><button type="button" data-v="med">Medium</button><button type="button" data-v="high">High</button></div></div>
<audio id="voice-audio" playsinline webkit-playsinline hidden style="width:min(420px,90%);margin:0 auto"></audio>
<div id="voice-bar"><button id="voice-settings" type="button"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M4 6h10"/><path d="M18 6h2"/><circle cx="16" cy="6" r="2"/><path d="M4 12h4"/><path d="M12 12h8"/><circle cx="10" cy="12" r="2"/><path d="M4 18h12"/><path d="M20 18h0"/><circle cx="18" cy="18" r="2"/></svg>Voice settings</button><button id="voice-exit" type="button"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12"/><path d="M18 6l-12 12"/></svg>Exit voice</button></div>

</div>
<script>
const el=id=>document.getElementById(id);
let pendingPair = new URLSearchParams(location.hash.slice(1)).get('pair') || '';if(pendingPair)history.replaceState(null,'',location.pathname+location.search);
let token='',selected='',socket,version=0,sending=false,generating=false,waitingApproval=false,stopping=false,loading=false,nextCursor=null,chatList=[],nodes=new Map(),retryTimer,progressTimer,retryCount=0,reconnecting=false,activitySince=0,lastChat,lastReadStatus=0,chatsDirty=true,reconcilePending=false,speechController,speechAudio,speechURL,speechButton;
const status=(text,error=false)=>{el('status').textContent=text;el('status').dataset.error=String(error)};
function buttons(){el('content').disabled=!selected||loading;el('send').disabled=!selected||loading||sending||(!el('content').value.trim()&&!snapData);el('send').textContent=generating?'+':'↑';el('send').title=generating?'Queue message':'Send message';el('send').ariaLabel=generating?'Queue message':'Send message';el('stop').disabled=!selected||loading||stopping;el('stop').hidden=!(generating||waitingApproval)&&!stopping;el('mic').disabled=!selected||loading;el('snap').disabled=!selected||loading||Boolean(snapData)}
// Pending photo for the next send: base64 + mime captured locally, shipped
// inside the messages POST body (no upload route, no multipart). Desktop
// validates and stores it; the transcript bubble shows the thumbnail until
// the first snapshot replaces the optimistic node, then the server's
// [image] placeholder text takes over - the actual photo is on Desktop and
// in the model's view either way.
var snapData=null,snapMime='';
function clearSnap(){snapData=null;snapMime='';el('snap-chip').hidden=true;el('snap-thumb').removeAttribute('src');el('snap-name').textContent='';el('snap-file').value='';buttons()}
el('snap').onclick=function(){el('snap-file').click()};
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
function stopSpeech(){if(speechController)speechController.abort();speechController=undefined;if(speechAudio){speechAudio.onended=null;speechAudio.onerror=null;speechAudio.pause();speechAudio.removeAttribute('src');speechAudio.hidden=true}if(speechURL)URL.revokeObjectURL(speechURL);if(speechButton)speechButton.textContent='Read aloud';speechAudio=undefined;speechURL=undefined;speechButton=undefined}
async function readReply(chatId,messageId,button,audio){if(speechButton===button){stopSpeech();return}stopSpeech();const controller=new AbortController();speechController=controller;speechButton=button;speechAudio=audio;button.textContent='Preparing audio...';try{const response=await fetch('/api/chats/'+encodeURIComponent(chatId)+'/messages/'+encodeURIComponent(messageId)+'/speech',{method:'POST',credentials:'same-origin',cache:'no-store',signal:controller.signal,headers:{...(token?{Authorization:'Bearer '+token}:{}),'Content-Type':'application/json'},body:'{}'});if(!response.ok){const error=await response.json();throw Error(error.error||'Speech request failed')}const blob=await response.blob();if(controller.signal.aborted)return;if(!blob.size||!blob.type.startsWith('audio/'))throw Error('Desktop did not return playable audio');speechURL=URL.createObjectURL(blob);audio.src=speechURL;audio.hidden=false;button.textContent='Stop reading';audio.onended=stopSpeech;audio.onerror=()=>{stopSpeech();status('Could not play the speech audio.',true)};try{await audio.play()}catch{if(!controller.signal.aborted)status('Audio is ready. Tap Play to listen on this device.')}}catch(error){if(!controller.signal.aborted){stopSpeech();status(error.message,true)}}}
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
function draw(chat){saveAnchor();lastSnapshotAt=Date.now();chatsDirty=false;reconcilePending=false;const area=el('messages'),follow=area.scrollHeight-area.scrollTop-area.clientHeight<80,ids=new Set();let nextNode=area.firstChild;for(const message of chat.messages||[]){ids.add(message.id);let node=nodes.get(message.id);if(!node){node=document.createElement('article');node.className='message '+(message.role==='user'?'user':'assistant');node.dataset.mid=message.id;const bubble=document.createElement('div');bubble.className='bubble';const body=document.createElement('div');body.className='message-content';const dots=makeDots();dots.hidden=true;bubble.append(body,dots);const error=document.createElement('div');error.className='message-error';const meta=document.createElement('div');meta.className='message-meta';const actions=document.createElement('div');actions.className='message-actions';const play=document.createElement('button');play.type='button';play.textContent='Read aloud';const audio=document.createElement('audio');audio.controls=true;audio.preload='none';audio.hidden=true;actions.append(play,audio);node.append(bubble,error,meta,actions);nodes.set(message.id,node)}if(node===nextNode)nextNode=node.nextSibling;else area.insertBefore(node,nextNode);const content=node.children[0].children[0],html=message.role==='assistant'&&typeof message.renderedHtml==='string',next=html?message.renderedHtml:message.text||'';if(content.dataset.source!==next||content.dataset.rendered!==String(html)){if(html)content.innerHTML=next;else content.textContent=next;content.dataset.source=next;content.dataset.rendered=String(html)}const dots=node.children[0].children[1];dots.hidden=!(chat.generating&&message.role==='assistant'&&message.generating&&!message.error&&!chat.error&&!chat.waitingForApproval);dots.setAttribute('aria-label',message.thinking?'Thinking':'Responding');node.children[1].textContent=message.error?'Error: '+message.error:'';node.children[2].textContent=message.role==='assistant'?(message.model?message.model+' · ':'')+(window.matchMedia&&matchMedia('(max-width:680px)').matches?metrics(message,false):metrics(message,true))+(message.role==='assistant'&&message.timestamp?' · '+new Date(message.timestamp).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'}):''):'';const play=node.children[3].children[0];play.hidden=message.role!=='assistant'||message.generating||Boolean(message.error)||!String(message.text||'').trim();play.onclick=()=>readReply(chat.id,message.id,play,node.children[3].children[1])}for(const [id,node]of nodes)if(!ids.has(id)){node.remove();nodes.delete(id)}// Optimistic send bubbles are transient placeholders: the real message
// arrives keyed on the next snapshot, so any still-standing placeholder is
// stale and must go (field: "it responded then at the bottom it shows
// sync prob ok again" - the unkeyed bubble sat below the real one).
for(const stray of area.querySelectorAll('article[data-pending]'))stray.remove();let pending=el('pending-reply');if(!pending){pending=document.createElement('article');pending.id='pending-reply';pending.className='message assistant';const bubble=document.createElement('div');bubble.className='bubble';bubble.append(makeDots());pending.append(bubble)}const pendingActive=chat.generating&&!chat.error&&!chat.waitingForApproval&&!(chat.messages||[]).some(m=>m.role==='assistant'&&m.generating);pending.hidden=!pendingActive;pending.children[0].children[0].hidden=!pendingActive;area.append(pending);generating=Boolean(chat.generating);waitingApproval=Boolean(chat.waitingForApproval);renderQueue(chat.queued,chat);showActivity(chat);buttons();if(follow)requestAnimationFrame(()=>{area.scrollTop=area.scrollHeight})}
function renderQueue(queued,chat){var bar=el('queue-bar');var items=Array.isArray(queued)?queued:[];bar.replaceChildren();bar.hidden=!items.length;for(const item of items){var chip=document.createElement('span');chip.className='qchip';var label=document.createElement('b');label.textContent=item.text||'(photo)';chip.append(label);if(generating&&chat&&chat.steerable){var btn=document.createElement('button');btn.type='button';btn.textContent='Steer';btn.onclick=function(){if(stopping)return;stopping=true;buttons();api('/api/chats/'+encodeURIComponent(selected)+'/steer',{method:'POST'}).then(function(){status('Steering into the current reply...')}).catch(function(error){status('Steer failed: '+error.message,true)}).finally(function(){stopping=false;buttons()})};chip.append(btn)}bar.append(chip)}}
function metrics(message,full){const p=message.performance||{},parts=[];const fmt=(v)=>v>=1000000?(v/1000000).toFixed(1)+"M":v>=1000?(v/1000).toFixed(0)+"K":String(v);const secs=(ms)=>ms<60000?(ms/1000).toFixed(1)+"s":Math.floor(ms/60000)+":"+String(Math.round((ms%60000)/1000)).padStart(2,"0");if(full){if(message.id)parts.push(String(message.id).slice(0,8));if(Number.isFinite(p.totalTokens)&&p.totalTokens>0)parts.push(fmt(p.totalTokens)+" tokens");if(Number.isFinite(p.cachedTokens)&&p.cachedTokens>0){const cd=Number.isFinite(p.inputTokens)&&p.inputTokens>0?p.inputTokens:p.totalTokens;if(cd>0)parts.push("~"+Math.round(p.cachedTokens/cd*100)+"% cached")}}if(Number.isFinite(p.stepCount)&&p.stepCount>1)parts.push(p.stepCount+" steps");if(full&&message.thinkingEffort)parts.push({default:"d",off:"o",low:"l",medium:"m",high:"h"}[message.thinkingEffort]||"d");if(Number.isFinite(p.generationTokensPerSecond)&&p.generationTokensPerSecond>0)parts.push(Math.round(p.generationTokensPerSecond)+" t/s");if(full){const words=String(message.text||"").trim().split(/\\s+/).filter(Boolean).length;if(words>0)parts.push(words+" words")}if(p.durationMs>0){if(full&&p.toolMs>0&&p.modelMs!==undefined)parts.push(secs(p.durationMs)+" ("+secs(p.modelMs)+" model / "+secs(p.toolMs)+" tools)");else parts.push(secs(p.durationMs));}return parts.join(" · ")}
function showActivity(chat){lastChat=chat;clearTimeout(progressTimer);const active=chat.generating||chat.waitingForApproval||chat.compacting;if(active&&!activitySince)activitySince=Date.now();if(!active)activitySince=0;let label=chat.compacting?'Preparing conversation in Desktop...':chat.waitingForApproval?'Approval needed in Desktop':chat.generating?((chat.messages||[]).some(m=>m.role==='assistant'&&m.generating&&m.text)?'Responding in Desktop...':(chat.messages||[]).some(m=>m.generating&&m.thinking)?'Thinking in Desktop...':'Processing in Desktop...'):'Connected to Desktop';if(active)label+=' · '+Math.floor((Date.now()-activitySince)/1000)+'s';status(chat.error||label,Boolean(chat.error));if(active)progressTimer=setTimeout(()=>showActivity(lastChat),1000)}
let lastSnapshotAt=0;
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
curOrient=orientNow();
window.addEventListener('orientationchange',onReorient);
var resizeTimer=null;window.addEventListener('resize',function(){var o=orientNow();if(o===curOrient)return;curOrient=o;clearTimeout(resizeTimer);resizeTimer=setTimeout(onReorient,150)});
function events(id,current){if(current!==version)return;const ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/api/events',token?['wao-api',token]:['wao-api']);socket=ws;ws.onopen=()=>{if(current===version){retryCount=0;ws.send(JSON.stringify({type:'subscribe',chatId:id,view:'web'}))}};let pushRevision=-1,pushAt=0;ws.onmessage=event=>{if(current!==version)return;try{const data=JSON.parse(event.data);if(data.type==='chat.snapshot'&&data.status===200&&data.chat.id===id){const rev=Number(data.chat.revision);if(Number.isFinite(rev)&&data.chat.generating&&Date.now()-pushAt<1500&&rev!==pushRevision+1)return;if(applyChat(data.chat,current,++snapshotOrder)){pushRevision=rev;pushAt=Date.now()}}else if(data.type==='chat.list'){applyList(data.chats,data.folders)}else if(data.type==='error'||data.status>=400){stopTyping();status(data.error||data.chat?.error||'Desktop unavailable',true)}}catch{status('Could not read a desktop update.',true)}};ws.onclose=()=>{if(current!==version)return;chatsDirty=true;clearTimeout(progressTimer);stopTyping();status('Connection interrupted. Reconnecting with this device...',true);clearTimeout(retryTimer);retryTimer=setTimeout(()=>reconnect(id,current),Math.min(1000*Math.pow(2,retryCount++),10000))}}
async function reconnect(id,current){if(current!==version||reconnecting)return;reconnecting=true;try{await readChat(id,current);if(current!==version)return;events(id,current)}catch(error){if(current!==version)return;if(error.status===401||error.status===403){status('Device connection expired. Scan a new QR code from Desktop.',true);el('login-error').textContent='Pair this device again using a new QR code in Desktop.';return}status('Desktop unavailable. Reconnecting...',true);clearTimeout(retryTimer);retryTimer=setTimeout(()=>reconnect(id,current),Math.min(1000*Math.pow(2,retryCount++),10000))}finally{reconnecting=false}}
async function choose(id){stopSpeech();if(navNarrow())closeNav();try{if(id)localStorage.setItem('wao.chat',id)}catch(e){}const current=++version;appliedOrder=0;appliedRevision=-1;clearTimeout(retryTimer);clearTimeout(progressTimer);activitySince=0;lastChat=undefined;if(socket)socket.close();selected=id;generating=false;loading=true;nodes.clear();el('messages').replaceChildren();el('title').textContent=(chatList.find(c=>c.id===id)||{}).name||'Continue a conversation';const hdr=el('chat-id'),found=chatList.find(c=>c.id===id);if(found){hdr.hidden=false;hdr.textContent=found.id.slice(0,8);hdr.title='Full conversation ID: '+found.id}else hdr.hidden=true;for(const button of el('chats').children)button.setAttribute('aria-current',String(button.dataset.id===id));el('mobile-chats').value=id;buttons();if(!id){loading=false;status('No conversations yet. Use New chat to start one.');return}status('Reading conversation...');try{await readChat(id,current);if(current!==version)return;loading=false;buttons();el('messages').scrollTop=el('messages').scrollHeight;events(id,current);reconcilePending=true;setTimeout(function(){if(reconcilePending&&selected===id&&version===current)freshChat()},800)}catch(error){if(current===version){loading=false;status(error.message,true);buttons();throw error}}}
let folderList=[];
function applyList(chats,folders){if(!Array.isArray(chats)||!chats.length)return;const nextFolders=Array.isArray(folders)?folders:folderList;if(chats.length!==chatList.length||chats.some((c,i)=>!chatList[i]||chatList[i].id!==c.id||chatList[i].name!==c.name||Boolean(chatList[i].generating)!==Boolean(c.generating)||(chatList[i].folderId||'')!==(c.folderId||''))||JSON.stringify(nextFolders)!==JSON.stringify(folderList)){chatList=chats;folderList=nextFolders;renderChats();if(selected)el('mobile-chats').value=selected}}
function renderChats(){chatsDirty=false;el('chats').replaceChildren();el('mobile-chats').replaceChildren();const addChat=(chat,group,options)=>{const button=document.createElement('button');button.className='chat';const nm=document.createElement('span');nm.className='nm';nm.textContent=chat.name;const cid=document.createElement('span');cid.className='chat-id';cid.textContent=chat.id.slice(0,8);cid.title='Tap the row to open; the ID is what Lamina caches this chat under';button.append(nm,cid);if(chat.generating){const dot=document.createElement('i');dot.className='gen-dot';dot.setAttribute('aria-label','Generating');button.prepend(dot)}button.dataset.id=chat.id;button.setAttribute('aria-current',String(chat.id===selected));button.onclick=()=>choose(chat.id).catch(()=>{});group.append(button);const option=document.createElement('option');option.value=chat.id;option.textContent=chat.name;options.append(option)};const byFolder=new Map();for(const chat of chatList){const key=chat.folderId&&folderList.some((f)=>f.id===chat.folderId)?chat.folderId:'';if(!byFolder.has(key))byFolder.set(key,[]);byFolder.get(key).push(chat)}const unfiled=byFolder.get('')||[];if(unfiled.length){const group=document.createElement('div');el('chats').append(group);for(const chat of unfiled)addChat(chat,group,el('mobile-chats'))}for(const folder of folderList){const chats=byFolder.get(folder.id);if(!chats||!chats.length)continue;const head=document.createElement('div');head.className='folder-head';head.textContent=folder.name;el('chats').append(head);const group=document.createElement('div');group.className='folder-group';el('chats').append(group);const optgroup=document.createElement('optgroup');optgroup.label=folder.name;el('mobile-chats').append(optgroup);for(const chat of chats)addChat(chat,group,optgroup)}if(selected)el('mobile-chats').value=selected;el('more').hidden=nextCursor===null}
async function list(more=false){const data=await api('/api/chats?limit=100'+(more&&nextCursor!==null?'&cursor='+encodeURIComponent(nextCursor):''));chatList=more?[...chatList,...data.items]:data.items;folderList=Array.isArray(data.folders)?data.folders:[];nextCursor=data.nextCursor??null;renderChats();if(more)return;const remembered=(()=>{try{return localStorage.getItem('wao.chat')||''}catch(e){return ''}})();await choose(chatList.some(c=>c.id===selected)?selected:chatList.some(c=>c.id===remembered)?remembered:(chatList[0]?.id||''))}
el('connect-form').onsubmit=async event=>{event.preventDefault();token=pendingPair?'':el('token').value.trim();el('connect').disabled=true;el('login-error').textContent='';try{if(pendingPair){await api('/api/pair',{method:'POST',body:JSON.stringify({code:pendingPair,remember:el('remember').checked})});pendingPair=''}else if(el('remember').checked){await api('/api/session',{method:'POST',body:JSON.stringify({remember:true})});token='';el('token').value=''}await list();el('login').hidden=true;el('content').focus()}catch(error){el('login-error').textContent=error.message}finally{el('connect').disabled=false}};
el('credentials').onclick=()=>{if(!pendingPair){el('token').hidden=false;el('token').required=true;document.querySelector('label[for=token]').hidden=false;el('connect').textContent='Connect'}el('login').hidden=false;el('token').focus()};el('refresh').onclick=()=>list().catch(error=>status(error.message,true));el('more').onclick=()=>list(true).catch(error=>status(error.message,true));el('mobile-chats').onchange=()=>choose(el('mobile-chats').value).catch(()=>{});
async function newChat(){el('new-chat').disabled=true;el('new-chat-mobile').disabled=true;try{const chat=await api('/api/chats',{method:'POST',body:'{}'});selected=chat.id;await list();el('content').focus()}catch(error){status(error.message,true)}finally{el('new-chat').disabled=false;el('new-chat-mobile').disabled=false}}
el('new-chat').onclick=newChat;el('new-chat-mobile').onclick=newChat;
// Conversation-nav toggle (field: the sidebar was unopenable on phones and
// non-collapsible on laptop remotes). Wide: the button collapses/expands the
// grid column. Narrow: it opens the aside as an overlay drawer with a scrim;
// picking a chat or tapping the scrim closes it. CSS keys off body classes.
function navNarrow(){return window.matchMedia&&matchMedia('(max-width:680px)').matches}
function closeNav(){document.body.classList.remove('nav-open');el('nav-scrim').hidden=true;el('nav-toggle').setAttribute('aria-expanded','false')}
function openNav(){document.body.classList.add('nav-open');el('nav-scrim').hidden=false;el('nav-toggle').setAttribute('aria-expanded','true')}
el('nav-toggle').onclick=()=>{if(navNarrow()){document.body.classList.contains('nav-open')?closeNav():openNav()}else{const collapsed=document.body.classList.toggle('nav-collapsed');el('nav-toggle').setAttribute('aria-expanded',String(!collapsed))}};
el('nav-scrim').onclick=closeNav;
window.addEventListener('resize',()=>{document.body.classList.remove(navNarrow()?'nav-collapsed':'nav-open');el('nav-scrim').hidden=true;el('nav-toggle').setAttribute('aria-expanded','true')});
window.addEventListener('online',()=>{if(selected&&(!socket||socket.readyState>1)){clearTimeout(retryTimer);void reconnect(selected,version)}});
el('content').oninput=buttons;el('stop').onclick=function(){if(stopping||!selected)return;stopping=true;buttons();api('/api/chats/'+encodeURIComponent(selected)+'/stop',{method:'POST'}).then(function(){status('Stopping...')}).catch(function(error){status('Stop failed: '+error.message,true)}).finally(function(){stopping=false;freshChat();buttons()})};
el('content').onkeydown=event=>{if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing){event.preventDefault();if(!el('send').disabled)el('composer').requestSubmit()}};
el('composer').onsubmit=async event=>{event.preventDefault();const chatId=selected,content=el('content').value;if(!chatId||(!content.trim()&&!snapData)||sending||loading)return;sending=true;buttons();const snapBody={content,...(snapData?{image:{data:snapData,mime:snapMime}}:{})};snapData=null;snapMime='';el('snap-chip').hidden=true;el('snap-thumb').removeAttribute('src');el('snap-file').value='';try{var sent=await api('/api/chats/'+encodeURIComponent(chatId)+'/messages',{method:'POST',body:JSON.stringify(snapBody)});if(selected===chatId){if(el('content').value===content)el('content').value='';status(sent&&sent.status==='queued'?'Queued - Desktop will answer after the current reply':'Sent - Desktop is responding...');const area=el('messages');const mine=document.createElement('article');mine.className='message user';mine.dataset.pending=content;const bubble=document.createElement('div');bubble.className='bubble';const body=document.createElement('div');body.className='message-content';body.textContent=content;bubble.append(body);mine.append(bubble);area.append(mine);area.scrollTop=area.scrollHeight;const fallback=setTimeout(function(){freshChat().then(function(c){if(c&&(c.generating||(c.messages||[]).some(function(m){return m.role==='user'&&m.text===content})))return;setTimeout(function(){freshChat()},2000)})},4000);if(socket)socket.addEventListener('message',function once(){clearTimeout(fallback);socket.removeEventListener('message',once)},{once:true})}}catch(error){if(selected===chatId)status(error.message,true)}finally{sending=false;buttons()}};
el('forget').onclick=async()=>{stopSpeech();try{await api('/api/logout',{method:'POST'})}catch{}version++;clearTimeout(retryTimer);clearTimeout(progressTimer);if(socket)socket.close();selected='';chatList=[];nodes.clear();el('messages').replaceChildren();el('chats').replaceChildren();el('mobile-chats').replaceChildren();buttons();token='';pendingPair='';el('token').value='';el('token').required=true;el('token').hidden=false;document.querySelector('label[for=token]').hidden=false;el('connect').textContent='Connect';el('login').hidden=false;status('Disconnected from this browser.')};
if(pendingPair){el('token').required=false;el('token').hidden=true;document.querySelector('label[for=token]').hidden=true;el('connect').textContent='Pair with Desktop';el('login-error').textContent='Scan received. Tap Pair with Desktop to connect.'}else{list().then(()=>{el('login').hidden=true}).catch(()=>{});el('token').focus()}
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
var streamWs=null,work=null,source=null,buf=[],bufLen=0,onbuffer=false,streamFails=0,stage='';
var PAGE_BUILD='#31';
// The capture worklet is served same-origin at /api/voice/worklet.js (the
// page CSP pins script-src to 'unsafe-inline', so a data: module URL would
// be blocked by Safari; see main/local-chat-api/voice-worklet.ts).
function bargeOn(){return segv("voice-barge")==="on"}
function openStream(){
  var proto=location.protocol==="https:"?"wss://":"ws://";
  var ws=new WebSocket(proto+location.host+"/api/voice/stream",token?["wao-api",token]:["wao-api"]);
  streamWs=ws;
  ws.onopen=function(){
    streamFails=0;
    ws.send(JSON.stringify({t:"cfg",silenceMs:Number(segv("voice-timing"))||1200}));
    if(bufLen){for(var i=0;i<buf.length;i++)ws.send(buf[i]);buf=[];bufLen=0;onbuffer=false}
  };
  ws.onmessage=function(event){
    try{
      var d=JSON.parse(event.data);
      if(d.t==="state"){
        if(d.s==="calibrating")vstatus("Calibrating, stay quiet...");
        else if(d.s==="listening")vstatus(playing?"Speaking...":"Listening");
        else if(d.s==="recording")vstatus("Hearing you...");
      }else if(d.t==="final"){
        routeFinal(d.text,playing&&bargeOn(),captureInterrupted,spokenNow,voiceSession,version);
      }else if(d.t==="rejected"){
        if(!playing)vstatus("Nothing heard");
      }else if(d.t==="error"){
        status("Voice: "+(d.error||"transcription failed"),true);
        if(!playing)vstatus("Listening");
      }
    }catch(e){}
  };
  ws.onclose=function(){
    if(streamWs===ws)streamWs=null;
    if(!on)return;
    if(++streamFails>=2){vstatus("Voice: local mode");startLegacy();return}
    setTimeout(function(){if(on&&streamWs===null)openStream()},1200);
  };
  ws.onerror=function(){try{ws.close()}catch(e){}};
}
var queue=[],playing=false,armedBits=[],captureInterrupted=false,playbackId=0,voiceSession=0;
function orb(){return el('voice-orb')}
function vstatus(t){el('voice-status').textContent=t;var d=el('voice-dots');if(d)d.style.visibility=(t==='Thinking...')?'visible':'hidden'}
function segv(id){var on=document.querySelector('#'+id+' button.on');return on?on.getAttribute('data-v'):''}
function cfg(){return {barge:segv('voice-barge')==='on',win:Number(segv('voice-timing')),effort:segv('voice-think')}}
function segSet(id,v){var hit=null;document.querySelectorAll('#'+id+' button').forEach(function(b){var m=b.getAttribute('data-v')===v;b.classList.toggle('on',m);if(m)hit=b});return !!hit}
try{var saved=JSON.parse(localStorage.getItem('wao.voice')||'{}');if(saved.effort)segSet('voice-think',saved.effort);if(saved.barge)segSet('voice-barge',saved.barge);if(saved.win)segSet('voice-timing',String(saved.win))}catch(e){}
if(!document.querySelector('#voice-think button.on'))segSet('voice-think','off');
if(!document.querySelector('#voice-barge button.on'))segSet('voice-barge','on');
if(!document.querySelector('#voice-timing button.on'))segSet('voice-timing','1200');
['voice-think','voice-barge','voice-timing'].forEach(function(id){document.querySelectorAll('#'+id+' button').forEach(function(b){b.onclick=function(){segSet(id,b.getAttribute('data-v'));try{localStorage.setItem('wao.voice',JSON.stringify({effort:segv('voice-think'),barge:segv('voice-barge'),win:segv('voice-timing')}))}catch(e){}if(id==='voice-timing'&&streamWs&&streamWs.readyState===1)streamWs.send(JSON.stringify({t:'cfg',silenceMs:Number(segv('voice-timing'))}))}})})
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
    if(!playing)vstatus(interrupted?"Go ahead":"Nothing heard");
    api("/api/voice/note",{method:"POST",body:JSON.stringify({msg:"capture too short: voiced "+voicedS.toFixed(2)+"s dur "+durS.toFixed(2)+"s"})}).catch(function(){});
    return;
  }
  if(!playing)vstatus("Thinking...");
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
      queue=resumeTail.slice();
      playQueue();
    }else if(!playing)vstatus("Listening");
    return;
  }
  if(duringPlayback)stopSpeaking();
  turn(sub.remainder||text,interrupted?sentence:"");
}

function turn(text,interruptedSentence){
  var chatId=selected,current=version;
  if(!chatId)return;
  sending=true;
  var content=interruptedSentence?'(Heads up: you were interrupted while saying: "'+interruptedSentence.slice(0,160)+'")\\n'+text:text;
  api('/api/chats/'+encodeURIComponent(chatId)+'/messages',{method:'POST',body:JSON.stringify({content:content,thinkingEffort:cfg().effort,voice:true})})
    .then(function(){pollReply(chatId,current)})
    .catch(function(error){sending=false;status('Voice send failed: '+error.message,true);vstatus('Listening')});
}
function pollReply(chatId,current){var tries=0;(function step(){if(!on||current!==version||tries++>90)return;readChat(chatId,current).then(function(chat){if(!on||current!==version)return;if(!chat){setTimeout(step,1200);return}var msgs=chat.messages||[],last=msgs[msgs.length-1];if(last&&last.role==='assistant'&&!chat.generating&&String(last.text||'').trim()){sending=false;speakReply(String(last.text).trim());return}if(tries%4===3&&on)vstatus('Thinking...');setTimeout(step,1200)}).catch(function(){setTimeout(step,2400)})})()}
function sentences(text){var parts=text.replace(/\\s+/g,' ').match(/[^.!?]+[.!?]+(?=\\s|$)|[^.!?]+$/g)||[text];return parts.map(function(s){return s.trim()}).filter(Boolean)}
function speakReply(text){queue=sentences(text).slice(0,24);resumeTail=queue.slice();if(!queue.length){vstatus("Listening");return}playQueue()}
function fetchSpeak(sentence){return api("/api/voice/speak",{method:"POST",body:JSON.stringify({text:sentence})}).then(function(j){if(!j.audioBase64)throw Error(j.error||"No audio");var bytes=atob(j.audioBase64),buf=new Uint8Array(bytes.length);for(var i=0;i<bytes.length;i++)buf[i]=bytes.charCodeAt(i);return new Blob([buf],{type:j.contentType||"audio/mpeg"})})}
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
async function playQueue(){
  if(playing||!queue.length)return;
  var id=++playbackId;
  playing=true;
  vstatus("Thinking...");
  var audio=fetchSpeak(queue[0]).catch(function(){return null});
  while(on&&id===playbackId&&queue.length){
    var sentence=queue.shift(),blob=await audio;
    if(!on||id!==playbackId)return;
    if(!blob)break;
    audio=queue.length?fetchSpeak(queue[0]).catch(function(){return null}):null;
    orb().classList.add("speaking");
    orb().classList.remove("armed");
    el("orb-mic").hidden=true;
    vstatus("Speaking");
    var completed=await playBlob(blob,sentence);
    if(!on||id!==playbackId)return;
    if(!completed)break;
    resumeTail.shift();
  }
  if(id===playbackId){queue=[];finishSpeaking()}
}
function stopSpeaking(){
  // A pause does not emit ended. Settle playback and invalidate pending synthesis.
  playbackId++;
  if(cancelAudio)cancelAudio();
  queue=[];
  playing=false;
  armedBits=[];
  orb().classList.remove("speaking");
  orb().classList.add("armed");
  el("orb-mic").hidden=false;
}
function onframe(frame){
  var st=stats(frame),rms=st.rms,zc=st.zc;
  var bar=document.querySelector("#voice-level i");
  if(bar)bar.style.width=Math.min(100,rms*800)+"%";
  if(!on)return;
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
    vstatus("Listening");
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

function start(){if(on)return;if(!navigator.mediaDevices||!navigator.mediaDevices.getUserMedia){status('Microphone needs HTTPS or localhost (secure context).',true);return}try{var a=el('voice-audio');a.src='data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';a.play().catch(function(){})}catch(e){}stage='permission';navigator.mediaDevices.getUserMedia({audio:true}).then(function(s){stream=s;stage='audioctx';var AC=window.AudioContext||window.webkitAudioContext;try{ctx=new AC({sampleRate:RATE})}catch(e){ctx=new AC()}return ctx.resume()}).then(function(){stage='worklet';return ctx.audioWorklet.addModule('/api/voice/worklet.js')}).then(function(){source=ctx.createMediaStreamSource(stream);work=new AudioWorkletNode(ctx,'wao-capture');work.port.onmessage=function(e){if(!on)return;var d=e.data;var bar=document.querySelector("#voice-level i");if(bar)bar.style.width=Math.min(100,(d.r||0)*800)+"%";if(streamWs&&streamWs.readyState===1){streamWs.send(d.b);return}if(!onbuffer){onbuffer=true;buf=[];bufLen=0}buf.push(d.b);bufLen+=d.b.byteLength;if(bufLen>96000){var drop=buf.shift();if(drop)bufLen-=drop.byteLength}};source.connect(work);work.connect(ctx.destination);stage='';openStream();on=true;api('/api/voice/note',{method:'POST',body:JSON.stringify({msg:'mic start ok, page '+PAGE_BUILD})}).catch(function(){});cal=[0.0];calStart=Date.now();ring=[];ringLen=0;armedBits=[];el('voice').hidden=false;el('mic').classList.add('live');vstatus('Calibrating, stay quiet...');orb().classList.add('armed')}).catch(function(error){var m=String(error&&((error.name||'')+' '+(error.message||''))||error);if(stage==='worklet'||/worklet|AudioWorkletNode|csp|content security|insecure|SecurityError/i.test(m)){vstatus('Voice: local mode');startLegacy();return}status('Microphone unavailable ('+stage+'): '+m,true);api('/api/voice/note',{method:'POST',body:JSON.stringify({msg:'mic fail ['+stage+']: '+m+' | ctx='+(ctx?'y':'n')+' stream='+(stream?'y':'n')})}).catch(function(){});stop()})}
function startLegacy(){/* Browser-VAD fallback when the desktop stream engine is off. */
  source=ctx.createMediaStreamSource(stream);proc=ctx.createScriptProcessor(256,1,1);var ratio=ctx.sampleRate/RATE;var pending=new Float32Array(160),pendLen=0;proc.onaudioprocess=function(e){var input=e.inputBuffer.getChannelData(0);var outLen=input.length/ratio|0;var out=new Float32Array(outLen);for(var i=0;i<outLen;i++){var pos=i*ratio,p0=pos|0,p1=Math.min(input.length-1,p0+1),fr=pos-p0;out[i]=input[p0]*(1-fr)+input[p1]*fr}e.outputBuffer.getChannelData(0).fill(0);var p=0;while(p<out.length){var take=Math.min(160-pendLen,out.length-p);pending.set(out.subarray(p,p+take),pendLen);pendLen+=take;p+=take;if(pendLen===160){var frame=pending;pending=new Float32Array(160);pendLen=0;if(sampling){chunks.push(frame);chunkLen+=frame.length}onframe(frame)}}};var sink=ctx.createGain();source.connect(proc);proc.connect(sink);sink.connect(ctx.destination);on=true;cal=[0.0];calStart=Date.now();ring=[];ringLen=0;armedBits=[];el('voice').hidden=false;el('mic').classList.add('live');vstatus('Calibrating, stay quiet...');orb().classList.add('armed')}
function stop(){voiceSession++;on=false;sampling=false;clearTimeout(silTimer);clearTimeout(maxTimer);stopSpeaking();if(work){try{work.port.close();work.disconnect()}catch(e){}work=null}if(source){try{source.disconnect()}catch(e){}source=null}if(streamWs){var dying=streamWs;streamWs=null;try{dying.close()}catch(e){}}buf=[];bufLen=0;onbuffer=false;streamFails=0;if(stream){stream.getTracks().forEach(function(t){t.stop()});stream=null}if(ctx){ctx.close().catch(function(){});ctx=null}el('voice').hidden=true;el('mic').classList.remove('live');orb().classList.remove('armed')}
el('mic').onclick=function(){on?stop():start()};
el('voice-settings').onclick=function(){el('voice-drawer').classList.toggle('open')};
el('voice-exit').onclick=stop;
orb().onclick=function(){if(!playing)return;if(resumeAudio){resumeAudio();return}stopSpeaking();vstatus('Listening')};
document.addEventListener('keydown',function(event){if(event.key==='Escape'&&on)stop()});
})();
</script></body></html>`
