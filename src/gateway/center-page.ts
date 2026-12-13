/**
 * The Command Center page (Sould 1.0): what is happening, what needs the owner, what he can
 * safely ignore.
 *
 * The gateway serves this page on the owner's own computer only. The page holds no data: it
 * asks /center/data every few seconds and draws what comes back. Without the owner's session
 * that answer is counts and the machine's health. With it (his passphrase, fifteen minutes),
 * the details and the controls. Every string from a record is put on the page as text, never
 * as markup.
 *
 * The pulse line in the header is the refresh itself: it beats when a reading arrives and
 * goes flat and red when one does not, so a stale page cannot look alive.
 */

export const CENTER_REFRESH_MS = 10_000;

const CSS = `
:root{--bg:#07090d;--panel:#0e1219;--panel2:#131926;--line:#1f2838;--ink:#e9eef7;--dim:#8793a8;--faint:#55607a;
--hot:#ff6b3d;--warn:#ffc247;--live:#3fe0c5;--calm:#6f8cff;--ok:#7bd88f;--mono:ui-monospace,"SF Mono","Cascadia Mono",Menlo,Consolas,monospace}
*{box-sizing:border-box}html{background:var(--bg)}
body{margin:0;color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;min-height:100vh;
background:radial-gradient(1200px 520px at 12% -10%,#16233f 0%,transparent 60%),radial-gradient(900px 480px at 96% 0%,#2a1638 0%,transparent 55%),var(--bg)}
body:before{content:"";position:fixed;inset:0;pointer-events:none;opacity:.5;background:repeating-linear-gradient(0deg,transparent 0 3px,rgba(255,255,255,.012) 3px 4px)}
.wrap{max-width:1500px;margin:0 auto;padding:22px clamp(14px,3vw,40px) 70px;position:relative}
header{display:flex;align-items:center;gap:22px;flex-wrap:wrap;margin-bottom:22px}
.mark{font:800 13px/1 var(--mono);letter-spacing:.32em;color:var(--live);text-transform:uppercase}
h1{font-size:clamp(26px,3.4vw,44px);line-height:1;margin:6px 0 0;font-weight:800;letter-spacing:-.02em}
h1 span{background:linear-gradient(90deg,#fff,#9fb6ff 60%,var(--live));-webkit-background-clip:text;background-clip:text;color:transparent}
.pulse{flex:1;min-width:220px;height:54px;position:relative}
.pulse svg{width:100%;height:100%;display:block;overflow:visible}
.pulse path{fill:none;stroke:var(--live);stroke-width:2;stroke-linecap:round;stroke-linejoin:round;filter:drop-shadow(0 0 6px rgba(63,224,197,.7));stroke-dasharray:1400;stroke-dashoffset:1400}
.pulse.beat path{animation:beat 1.6s cubic-bezier(.3,.6,.2,1) forwards}
.pulse.flat path{stroke:var(--hot);filter:drop-shadow(0 0 6px rgba(255,107,61,.8));stroke-dashoffset:0}
@keyframes beat{to{stroke-dashoffset:0}}
.stamp{font:12px/1.4 var(--mono);color:var(--dim);text-align:right;min-width:210px}
.stamp b{color:var(--ink);font-weight:600}.stamp.stale b,.stamp.stale{color:var(--hot)}
.lockbar{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
button,input{font:inherit}
.btn{border:1px solid var(--line);background:var(--panel2);color:var(--ink);padding:8px 14px;border-radius:9px;cursor:pointer;font-weight:650;transition:transform .15s,border-color .15s,background .15s}
.btn:hover{transform:translateY(-1px);border-color:#3a4a68}.btn:active{transform:translateY(0)}
.btn.go{background:linear-gradient(180deg,#2bd4b9,#17a892);border-color:#2bd4b9;color:#04201b}
.btn.no{background:transparent}.btn.stop{background:linear-gradient(180deg,#ff7a4f,#e04a1c);border-color:#ff7a4f;color:#2a0b00}
input[type=password]{background:#0a0e15;border:1px solid var(--line);color:var(--ink);padding:8px 12px;border-radius:9px;width:230px}
input[type=password]:focus{outline:2px solid var(--calm);outline-offset:1px}
.msg{font:13px var(--mono);color:var(--warn)}
.triage{display:grid;grid-template-columns:1.25fr 1fr 1fr;gap:16px;margin-bottom:16px}
@media(max-width:1050px){.triage{grid-template-columns:1fr}}
.col{background:linear-gradient(180deg,var(--panel2),var(--panel));border:1px solid var(--line);border-radius:16px;padding:18px 18px 14px;position:relative;overflow:hidden;min-height:190px;
opacity:0;transform:translateY(14px);animation:rise .6s cubic-bezier(.2,.7,.2,1) forwards}
.col:nth-child(2){animation-delay:.08s}.col:nth-child(3){animation-delay:.16s}
@keyframes rise{to{opacity:1;transform:none}}
.col:before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--c)}
.col.need{--c:var(--hot)}.col.now{--c:var(--live)}.col.ignore{--c:var(--ok)}
.col.need.on{border-color:#6b2d1a;box-shadow:0 0 0 1px rgba(255,107,61,.25),0 18px 60px -30px rgba(255,107,61,.8)}
.col.need.on:after{content:"";position:absolute;right:-60px;top:-60px;width:180px;height:180px;border-radius:50%;background:radial-gradient(circle,rgba(255,107,61,.35),transparent 65%);animation:glow 2.4s ease-in-out infinite}
@keyframes glow{50%{transform:scale(1.25);opacity:.55}}
.q{font:700 12px/1 var(--mono);letter-spacing:.2em;text-transform:uppercase;color:var(--c)}
.big{font:800 clamp(44px,5vw,68px)/1 var(--mono);letter-spacing:-.04em;margin:10px 0 2px;font-variant-numeric:tabular-nums}
.sub{color:var(--dim);font-size:14px;margin-bottom:10px}
ul{list-style:none;margin:0;padding:0}
.item{border-top:1px solid var(--line);padding:10px 0;display:grid;gap:3px;animation:rise .45s both}
.item .t{font-weight:600;white-space:pre-wrap;word-break:break-word}
.item .m{font:12px/1.45 var(--mono);color:var(--dim);word-break:break-word}
.item .acts{display:flex;gap:8px;margin-top:6px}
.tag{display:inline-block;font:700 10.5px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;padding:4px 7px;border-radius:5px;border:1px solid currentColor;margin-right:6px}
.tag.hot{color:var(--hot)}.tag.warn{color:var(--warn)}.tag.live{color:var(--live)}.tag.ok{color:var(--ok)}.tag.dim{color:var(--faint)}.tag.calm{color:var(--calm)}
.grid{display:grid;grid-template-columns:repeat(12,1fr);gap:16px}
.panel{grid-column:span 6;background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:16px 18px;opacity:0;animation:rise .6s .25s cubic-bezier(.2,.7,.2,1) forwards;min-width:0}
.panel.wide{grid-column:span 12}.panel.third{grid-column:span 4}
@media(max-width:1050px){.panel,.panel.third{grid-column:span 12}}
.panel h2{margin:0 0 10px;font:700 12px/1 var(--mono);letter-spacing:.2em;text-transform:uppercase;color:var(--dim);display:flex;justify-content:space-between;gap:10px}
.panel h2 i{font-style:normal;color:var(--faint);letter-spacing:.04em;text-transform:none}
.nums{display:flex;gap:22px;flex-wrap:wrap;margin-bottom:6px}
.num b{display:block;font:800 30px/1.05 var(--mono);font-variant-numeric:tabular-nums}.num span{font-size:12.5px;color:var(--dim)}
.num.hot b{color:var(--hot)}.num.warn b{color:var(--warn)}.num.live b{color:var(--live)}.num.ok b{color:var(--ok)}
.bar{height:8px;border-radius:5px;background:#0a0e15;border:1px solid var(--line);overflow:hidden;margin:5px 0 3px}
.bar i{display:block;height:100%;width:0;background:linear-gradient(90deg,var(--calm),var(--live));transition:width .9s cubic-bezier(.2,.7,.2,1)}
.bar.warn i{background:linear-gradient(90deg,var(--warn),var(--hot))}
.row{display:flex;justify-content:space-between;gap:12px;font:13px/1.5 var(--mono);color:var(--dim)}.row b{color:var(--ink);font-weight:600}
.station{display:grid;grid-template-columns:auto 1fr;gap:4px 14px;align-items:center;border-top:1px solid var(--line);padding:11px 0}
.station:first-of-type{border-top:0}
.dot{width:11px;height:11px;border-radius:50%;background:var(--faint);grid-row:span 2}
.dot.on{background:var(--live);box-shadow:0 0 0 0 rgba(63,224,197,.7);animation:ping 2s infinite}
@keyframes ping{70%{box-shadow:0 0 0 10px rgba(63,224,197,0)}100%{box-shadow:0 0 0 0 rgba(63,224,197,0)}}
.station .n{font:700 15px var(--mono)}.station .d{font:12.5px var(--mono);color:var(--dim)}
.down{color:var(--hot);font:13px var(--mono);padding:8px 0}
.empty{color:var(--faint);font:13px var(--mono);padding:8px 0}
.locked{color:var(--dim);font-size:13.5px;border:1px dashed var(--line);border-radius:10px;padding:10px 12px;margin-top:8px}
pre.log{margin:0;font:12px/1.6 var(--mono);color:var(--dim);white-space:pre-wrap;word-break:break-word;max-height:230px;overflow:auto}
footer{margin-top:26px;color:var(--faint);font:12px var(--mono)}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}.col,.panel{opacity:1;transform:none}.pulse path{stroke-dashoffset:0}}
`;

// The page's own script. It draws with textContent only.
const JS = `
(function(){
var S="",last=0,failed=0,shown={};
var $=function(id){return document.getElementById(id)};
function el(tag,cls,text){var e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined&&text!==null)e.textContent=String(text);return e}
function ago(iso){if(!iso)return"never";var t=Date.parse(iso);if(!t)return"";var s=Math.max(0,(Date.now()-t)/1000);
 if(s<90)return Math.round(s)+"s ago";if(s<5400)return Math.round(s/60)+" min ago";if(s<129600)return Math.round(s/3600)+" h ago";return Math.round(s/86400)+" days ago"}
function count(node,to){var from=Number(node.dataset.v||0);node.dataset.v=to;if(from===to||matchMedia("(prefers-reduced-motion: reduce)").matches){node.textContent=to;return}
 var t0=performance.now();(function step(t){var k=Math.min(1,(t-t0)/600);node.textContent=Math.round(from+(to-from)*(1-Math.pow(1-k,3)));if(k<1)requestAnimationFrame(step)})(t0)}
function clear(n){while(n.firstChild)n.removeChild(n.firstChild)}
function post(path,data){var b=new URLSearchParams(data||{});return fetch(path,{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded","x-center-session":S},body:b}).then(function(r){return r.json()})}
function say(m){$("msg").textContent=m||""}
function dur(s){s=Number(s)||0;if(s<90)return Math.round(s)+" s";if(s<5400)return Math.round(s/60)+" min";if(s<129600)return Math.round(s/3600)+" h";return Math.round(s/86400)+" days"}
// A page that cannot refresh still ages what it shows: a reading past its time is no longer shown as arriving.
function expire(d){if(!d||!d.readings||!d.readings.ok)return;var n=0;d.readings.rows.forEach(function(r){if((r.state==="fresh"||r.state==="warn")&&r.at&&(Date.now()-Date.parse(r.at))/1000>r.goodForS){if(r.state==="fresh")d.readings.fresh--;else d.readings.warn--;d.readings.stale++;r.state="stale";n++}});return n}
function down(src){return el("div","down","Could not be read: "+(src&&src.error||"no answer")+". Not the same as nothing.")}
function tag(cls,text){return el("span","tag "+cls,text)}
function num(parent,n,label,cls){var d=el("div","num "+(cls||""));var b=el("b");b.textContent=n;d.appendChild(b);d.appendChild(el("span","",label));parent.appendChild(d)}
function item(list,title,meta,tags){var li=el("li","item");var t=el("div","t");(tags||[]).forEach(function(x){t.appendChild(tag(x[0],x[1]))});t.appendChild(document.createTextNode(title));li.appendChild(t);if(meta)li.appendChild(el("div","m",meta));list.appendChild(li);return li}
function lockedNote(parent,what){parent.appendChild(el("div","locked","Unlock with your passphrase to read "+what+"."))}

function draw(d){
 var det=d.detail;$("lock").style.display=det?"none":"";$("unlock").style.display=det?"":"none";
 // ---- needs you
 var need=$("need"),nl=$("needList");clear(nl);count($("needN"),d.needs.length);
 need.className="col need"+(d.needs.length?" on":"");
 $("needSub").textContent=d.needs.length?"waiting on you":"Nothing is waiting on you.";
 d.needs.forEach(function(n){
  var li=item(nl,n.text,(n.since?ago(n.since)+" · ":"")+n.next,[[n.kind==="machine"?"warn":"hot",n.kind]]);
  if(det&&n.kind==="approval"&&n.id){var a=el("div","acts");var y=el("button","btn go","Approve"),x=el("button","btn no","Deny");
   y.onclick=function(){decide(n.id,"approve")};x.onclick=function(){decide(n.id,"deny")};a.appendChild(y);a.appendChild(x);li.appendChild(a)}
 });
 // ---- happening now
 var hl=$("nowList");clear(hl);var open=(d.desk.ok?d.desk.plain:0),owed=(d.obligations.ok?d.obligations.owed:0);
 count($("nowN"),open+owed);$("nowSub").textContent=(d.desk.ok?open+" on the desk":"desk not read")+" · "+(d.obligations.ok?owed+" owed":"obligations not read");
 if(!d.desk.ok)hl.appendChild(down(d.desk));if(!d.obligations.ok)hl.appendChild(down(d.obligations));
 if(det){(d.desk.rows||[]).filter(function(r){return !r.obligation}).slice(0,8).forEach(function(r){item(hl,r.title,r.id+" · "+r.kind+" · "+r.author+(r.to?" to "+r.to:"")+" · "+r.replies+(r.replies===1?" reply":" replies")+" · last "+r.lastBy+", "+ago(r.updated),[[r.turn==="charles"?"hot":"live","turn: "+r.turn]])});
  (d.obligations.rows||[]).slice(0,8).forEach(function(o){item(hl,o.title,o.id+" · owner "+o.owner+" · asked by "+o.askedBy+" · "+ago(o.updated),[[o.status==="reopened"?"hot":o.status==="claimed_done"?"warn":"calm",o.status==="claimed_done"?"claimed, waits for "+(o.verifier||"a verifier"):o.status]])});
  if(!hl.firstChild)hl.appendChild(el("div","empty","Nothing is open."))}
 else if(open+owed)lockedNote(hl,"what is open and whose turn it is");
 // ---- safe to ignore
 var il=$("ignList");clear(il);var ag=(d.desk.ok?d.desk.agreed:0),ver=(d.obligations.ok?d.obligations.verified:0);
 count($("ignN"),ag+ver);$("ignSub").textContent=ag+" agreed on the desk · "+ver+" verified";
 if(det){(d.desk.done||[]).slice(0,6).forEach(function(r){item(il,r.title,r.id+" · "+ago(r.updated),[["ok",r.status]])});
  (d.obligations.done||[]).slice(0,6).forEach(function(o){item(il,o.title,o.id+" · verified, owner "+o.owner+" · "+ago(o.updated),[["ok","verified"]])});
  if(!il.firstChild)il.appendChild(el("div","empty","Nothing finished in the last day."))}
 else if(ag+ver)lockedNote(il,"what was settled");
 // ---- accountability
 var ob=$("obBody");clear(ob);
 if(!d.obligations.ok)ob.appendChild(down(d.obligations));else{var n=el("div","nums");num(n,d.obligations.open,"open","live");num(n,d.obligations.reopened,"reopened",d.obligations.reopened?"hot":"");num(n,d.obligations.claimed,"claimed, not verified",d.obligations.claimed?"warn":"");num(n,d.obligations.overdue,"unverified over 3 days",d.obligations.overdue?"hot":"");num(n,d.obligations.verified,"verified","ok");num(n,d.obligations.dropped,"dropped by you","");ob.appendChild(n);
  if(det){var ul=el("ul");(d.obligations.rows||[]).forEach(function(o){item(ul,o.title,o.id+" · revision "+o.revision+(o.last?" · last: "+o.last.what+" by "+o.last.by+", "+ago(o.last.at)+(o.last.evidence?" · "+o.last.evidence:""):"")+(o.unverifiedSince?" · unverified since "+ago(o.unverifiedSince):""),[[o.overdue?"hot":o.status==="claimed_done"?"warn":o.status==="reopened"?"hot":"calm",o.status]])});ob.appendChild(ul)}
  else if(d.obligations.owed)lockedNote(ob,"each obligation and its evidence")}
 // ---- desk
 var dk=$("deskBody");clear(dk);
 if(!d.desk.ok)dk.appendChild(down(d.desk));else{var n2=el("div","nums");num(n2,d.desk.open,"open","live");num(n2,d.desk.reviews,"reviews","");num(n2,d.desk.disputed,"in dispute",d.desk.disputed?"warn":"");num(n2,d.desk.needsCharles,"waiting for you",d.desk.needsCharles?"hot":"");num(n2,d.desk.agreed,"agreed","ok");dk.appendChild(n2);
  if(det){var ul2=el("ul");(d.desk.rows||[]).filter(function(r){return r.kind==="review"}).forEach(function(r){item(ul2,r.title,r.id+" · "+r.author+" asked "+(r.to||"anyone")+" · round "+r.rounds+" of 3 · "+ago(r.updated),[[r.rounds?"warn":"calm",r.rounds?"disputed":"review"]])});dk.appendChild(ul2)}}
 // ---- agents
 var agb=$("agBody");clear(agb);
 if(!d.agents.ok)agb.appendChild(down(d.agents));else{if(!d.agents.rows.length)agb.appendChild(el("div","empty","No agent has written on the desk yet."));
  d.agents.rows.forEach(function(a){var s=el("div","station");var recent=a.lastDeskWrite&&Date.now()-Date.parse(a.lastDeskWrite)<900000;s.appendChild(el("div","dot"+(recent?" on":"")));s.appendChild(el("div","n",a.agent));
   s.appendChild(el("div","d","last desk write "+ago(a.lastDeskWrite)+" · its turn on "+a.openForIt+" · owes "+a.owes+" · to verify "+a.toVerify+(a.lastKeyCall?" · last key call "+ago(a.lastKeyCall):"")));agb.appendChild(s)})}
 var w=d.local||{};var wk=el("div","station");var live=w.wakerOn&&d.waker.ok&&!d.waker.stopped;wk.appendChild(el("div","dot"+(live?" on":"")));wk.appendChild(el("div","n","unattended Claude Code (the waker)"));
 wk.appendChild(el("div","d",!d.waker.ok?"switch could not be read":!w.wakerOn?"switched off in the gateway's settings":d.waker.stopped?"STOPPED by the stop switch":"on · "+(w.attended?"holding, an attended session is present":"will answer the desk when nobody is here")+" · "+(w.waiting||0)+" left for an attended session"));agb.appendChild(wk);
 // ---- machine
 var mb=$("macBody");clear(mb);
 if(!d.machine.ok)mb.appendChild(down(d.machine));else{var r=d.machine.reading;
  r.disks.forEach(function(k){var row=el("div","row");row.appendChild(el("span","",k.path));row.appendChild(el("b","",k.usedPct+"% used · "+(k.freeMb/1024).toFixed(1)+" GB free"));mb.appendChild(row);var bar=el("div","bar"+(k.usedPct>=85?" warn":""));var f=el("i");bar.appendChild(f);mb.appendChild(bar);requestAnimationFrame(function(){f.style.width=Math.min(100,k.usedPct)+"%"})});
  var mem=Math.round(100*(1-r.memFreeMb/r.memTotalMb));var row2=el("div","row");row2.appendChild(el("span","","memory"));row2.appendChild(el("b","",mem+"% used · "+(r.memFreeMb/1024).toFixed(1)+" GB free"));mb.appendChild(row2);var b2=el("div","bar"+(mem>=90?" warn":""));var f2=el("i");b2.appendChild(f2);mb.appendChild(b2);requestAnimationFrame(function(){f2.style.width=mem+"%"});
  [["load (1 min, 5 min)",r.load1+" · "+r.load5+" on "+r.cores+" cores"],["Sould's database",(r.sould.storeMb===null?"not measured":(r.sould.storeMb/1024).toFixed(2)+" GB")],["daemon",w.daemon||"?"],["gateway",w.gateway||"?"]].forEach(function(p){var x=el("div","row");x.appendChild(el("span","",p[0]));x.appendChild(el("b","",p[1]));mb.appendChild(x)})}
 // ---- memory
 var me=$("memBody");clear(me);
 if(!d.memory.ok)me.appendChild(down(d.memory));else{var n3=el("div","nums");num(n3,d.memory.total,"memories","");num(n3,d.memory.disputed,"in dispute between agents",d.memory.disputed?"warn":"");num(n3,d.memory.corrections7d,"corrections this week","");me.appendChild(n3);
  d.memory.byAuthor.forEach(function(a){var x=el("div","row");x.appendChild(el("span","","written by "+a.author));x.appendChild(el("b","",a.n));me.appendChild(x)})}
 // ---- not live / wake record / not connected
 var nb=$("nlBody");clear(nb);
 if(!det)lockedNote(nb,"what is committed but not live, and the waker's record");
 else{if(w.notLive===null)nb.appendChild(el("div","empty","No not-live list on this machine."));else if(w.notLive&&w.notLive.error)nb.appendChild(el("div","down","The not-live list could not be read: "+w.notLive.error));
  else{var ul3=el("ul");(w.notLive||[]).forEach(function(e){item(ul3,e.what,"ships: "+e.ships+(e.since?" · since "+e.since:""),[["warn","not live"]])});if(!ul3.firstChild)nb.appendChild(el("div","empty","Everything committed is live."));nb.appendChild(ul3)}
  var h=el("h2","","");h.textContent="The waker's record";h.style.marginTop="16px";nb.appendChild(h);var pre=el("pre","log",(w.wakeLog||[]).join("\\n")||"No unattended session has been started.");nb.appendChild(pre)}
 // ---- readings
 var rd=$("rdBody");clear(rd);
 if(!d.readings||!d.readings.ok)rd.appendChild(down(d.readings||{error:"this gateway is older than the page"}));
 else if(!d.readings.rows.length)rd.appendChild(el("div","empty","No job on this machine writes a reading yet. A reading is one small file in the readings folder; see scripts/sould-reading.mjs."));
 else{var n4=el("div","nums");num(n4,d.readings.fresh,"arriving","ok");num(n4,d.readings.warn,"reporting a problem",d.readings.warn?"warn":"");num(n4,d.readings.stale,"stopped arriving",d.readings.stale?"hot":"");num(n4,d.readings.missing||0,"missing",d.readings.missing?"hot":"");num(n4,d.readings.unreadable,"unreadable",d.readings.unreadable?"hot":"");rd.appendChild(n4);
  var ul4=el("ul");d.readings.rows.forEach(function(r){var tag=r.state==="fresh"?["ok","arriving"]:r.state==="warn"?["warn","problem"]:r.state==="stale"?["hot","stopped arriving"]:r.state==="missing"?["hot","missing"]:["hot","unreadable"];
   var sub=(r.id===r.kind?r.id:r.id+" · "+r.kind)+" · "+(r.at?(r.state==="missing"?"last heard ":"read ")+ago(r.at):"no time")+(r.state==="unreadable"||r.state==="missing"?(r.problem?" · "+r.problem:""):" · good for "+dur(r.goodForS));
   if(det&&r.state!=="unreadable"&&r.state!=="missing"){sub+=" · "+(r.state==="stale"?"LAST SAID: ":"")+r.summary;(r.facts||[]).forEach(function(f){sub+=" · "+f.label+": "+f.value});(r.warnings||[]).forEach(function(x){sub+=" · WARNING: "+x})}
   var li4=item(ul4,r.name,sub,[tag]);if(r.state==="stale")li4.style.opacity=".62"});rd.appendChild(ul4);
  if(!det)lockedNote(rd,"what each reading says")}
 var nc=$("ncBody");clear(nc);(d.notConnected||[]).forEach(function(t){item(nc,t,"No reading reaches Sould, so nothing is shown.",[["dim","not connected"]])});
 if(!nc.firstChild)nc.appendChild(el("div","empty",d.readings&&d.readings.ok?"Every planned source has a reading: the server, the graphics card, recording jobs, deploys and backups. Whether each is still arriving is under Readings.":"Readings could not be read, so this is not known."));
 // ---- controls
 $("wakeStop").style.display=det&&d.waker.ok&&!d.waker.stopped?"":"none";$("wakeGo").style.display=det&&d.waker.ok&&d.waker.stopped?"":"none";
 $("ctlNote").textContent=det?"":"Unlock to use the controls.";
}
var D=null;
function stamp(ok,d){var s=$("stamp"),p=$("pulse");if(ok){failed=0;last=Date.now();s.className="stamp";s.textContent="";s.appendChild(document.createTextNode("read "));s.appendChild(el("b","",new Date(d.at).toLocaleTimeString()));s.appendChild(document.createTextNode(d.detail?" · unlocked":" · counts only"));p.className="pulse";void p.offsetWidth;p.className="pulse beat"}
 else{failed++;s.className="stamp stale";s.textContent="NO READING"+(last?" since "+new Date(last).toLocaleTimeString():"")+". What is on the page is old.";p.className="pulse flat"}}
function load(){return fetch("/center/data",{headers:{"x-center-session":S},cache:"no-store"}).then(function(r){if(!r.ok)throw new Error(r.status);return r.json()}).then(function(d){if(S&&!d.detail){S="";say("Locked after fifteen minutes. Type your passphrase to unlock again.")}D=d;draw(d);stamp(true,d)}).catch(function(){stamp(false);if(D&&expire(D))draw(D)})}
function decide(id,decision){post("/center/decide",{id:id,decision:decision}).then(function(o){say(o.ok?(decision==="approve"?"Approved.":"Denied."):(o.error||"Not recorded."));load()}).catch(function(){say("Not recorded: no answer.")})}
$("lockForm").onsubmit=function(e){e.preventDefault();var p=$("pass").value;$("pass").value="";post("/center/open",{passphrase:p}).then(function(o){if(o.ok){S=o.s;say("")}else say(o.error||"Not opened.");load()}).catch(function(){say("No answer.")})};
$("lockBtn").onclick=function(){post("/center/close",{}).then(function(){S="";say("Locked.");load()})};
$("wakeStop").onclick=function(){if(!confirm("Stop every unattended session now? Any that is running can no longer write."))return;post("/center/wake",{to:"stop"}).then(function(o){say(o.ok?"Unattended sessions are stopped.":(o.error||"Not stopped."));load()})};
$("wakeGo").onclick=function(){post("/center/wake",{to:"resume"}).then(function(o){say(o.ok?"Unattended sessions are allowed again.":(o.error||"Not resumed."));load()})};
load();setInterval(load,${CENTER_REFRESH_MS});
})();
`;

export function centerPage(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>Sould: Command Center</title><style>${CSS}</style></head><body><div class="wrap">
<header>
 <div><div class="mark">Sould 1.0</div><h1><span>Command Center</span></h1></div>
 <div class="pulse" id="pulse" aria-hidden="true"><svg viewBox="0 0 600 54" preserveAspectRatio="none"><path d="M0 27 H150 L168 27 L180 8 L196 46 L210 18 L222 27 H330 L346 27 L356 12 L370 42 L382 27 H600"/></svg></div>
 <div class="stamp" id="stamp" role="status">reading…</div>
</header>
<div class="lockbar" style="margin-bottom:18px">
 <form id="lockForm" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><span id="lock" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
  <label for="pass" style="color:var(--dim);font-size:13.5px">Counts only. Your passphrase shows the details and the controls:</label>
  <input id="pass" type="password" autocomplete="off" aria-label="Owner passphrase"><button class="btn go" type="submit">Unlock</button></span></form>
 <span id="unlock" style="display:none"><button class="btn no" id="lockBtn" type="button">Lock</button></span>
 <span class="msg" id="msg" role="status"></span>
</div>
<section class="triage" aria-label="What needs you, what is happening, what you can ignore">
 <div class="col need" id="need"><div class="q">Needs you</div><div class="big" id="needN">0</div><div class="sub" id="needSub"></div><ul id="needList"></ul></div>
 <div class="col now"><div class="q">Happening now</div><div class="big" id="nowN">0</div><div class="sub" id="nowSub"></div><ul id="nowList"></ul></div>
 <div class="col ignore"><div class="q">Safe to ignore</div><div class="big" id="ignN">0</div><div class="sub" id="ignSub"></div><ul id="ignList"></ul></div>
</section>
<section class="grid">
 <div class="panel"><h2>Accountability <i>owed until a different agent verifies</i></h2><div id="obBody"></div></div>
 <div class="panel"><h2>The desk <i>reviews and disagreements</i></h2><div id="deskBody"></div></div>
 <div class="panel third"><h2>Agents</h2><div id="agBody"></div></div>
 <div class="panel third"><h2>This machine</h2><div id="macBody"></div></div>
 <div class="panel third"><h2>Memory</h2><div id="memBody"></div></div>
 <div class="panel"><h2>Committed, not live <i>and the waker's record</i></h2><div id="nlBody"></div></div>
 <div class="panel"><h2>Not connected <i>no reading arrives for these</i></h2><ul id="ncBody"></ul></div>
 <div class="panel wide"><h2>Readings <i>what local jobs reported, and how old each report is</i></h2><div id="rdBody"></div></div>
 <div class="panel wide"><h2>Controls <i>each one asks for your session</i></h2>
  <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
   <button class="btn stop" id="wakeStop" type="button" style="display:none">Emergency stop: unattended sessions</button>
   <button class="btn go" id="wakeGo" type="button" style="display:none">Allow unattended sessions again</button>
   <span class="msg" id="ctlNote"></span>
  </div>
  <p style="color:var(--dim);font-size:13.5px;margin:12px 0 0">Approve and deny are on each request under Needs you. Access keys are issued and revoked from the command line, by you.</p></div>
</section>
<footer>Every number here is a record read just now. A source that cannot be read says so. Nothing is estimated.</footer>
</div><script>${JS}</script></body></html>`;
}
