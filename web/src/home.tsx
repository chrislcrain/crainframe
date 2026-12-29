import { useEffect, useRef, useState } from 'preact/hooks';
import type { AgentNode, Board, LiveEvent } from '../../shared/types';
import { chiefOf, colorOf } from './logic';
import { Icon } from './ui';

interface Star { r: number; th: number; w: number; z: number; s: number; c: string; a: number; tw: number; tf: number }
interface Orb { id: string; n: string; c: string; r: number; th: number; w: number }
interface Pulse { a: string | null; b: string | null; t0: number; c: string }

const STARS = 2600;

function seed(): Star[] {
  let s = 7;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  const gauss = () => (rnd() + rnd() + rnd() - 1.5) / 1.5;
  const cols = ['#ffffff', '#ffffff', '#cfe6ff', '#7cc0ff', '#2d9cff', '#ffb3b5', '#ff5a5e', '#c0b6ff'];
  const out: Star[] = [];
  for (let i = 0; i < STARS; i++) {
    const halo = rnd() < 0.22, r = halo ? 0.15 + rnd() * 0.95 : Math.pow(rnd(), 0.62);
    const th = halo ? rnd() * 6.283 : (i % 3) * 2.094 + r * 4.4 + gauss() * (0.22 + 0.5 * (1 - r));
    out.push({ r, th, w: 0.05 / (0.22 + r), z: gauss() * 0.05 * (1 - r), s: 0.5 + rnd() * rnd() * 2, c: cols[(rnd() * cols.length) | 0], a: 0.25 + rnd() * 0.75, tw: rnd() * 6.283, tf: 0.5 + rnd() * 2 });
  }
  return out;
}

/**
 * The galaxy: a slowly turning disc with the lead agent at the core and
 * every other agent in orbit. Light crosses between two of them only when
 * Paperclip's log says one just acted on the other's work; a quiet company
 * is a quiet sky. Under reduced motion it is one still frame.
 */
function Galaxy({ agents, chiefId, event, running }: { agents: AgentNode[]; chiefId: string | null; event: LiveEvent | null; running: Set<string> }) {
  const cv = useRef<HTMLCanvasElement>(null);
  const live = useRef({ pulses: [] as Pulse[], running, orbs: [] as Orb[], core: null as AgentNode | null, t: 0 });
  live.current.running = running;
  const core = chiefOf({ agents, chiefId });
  useEffect(() => {
    const rest = agents.filter((a) => a.id !== core?.id);
    live.current.core = core;
    live.current.orbs = rest.map((a, i) => ({ id: a.id, n: a.name, c: colorOf(a), r: 0.34 + (i % 4) * 0.17 + (i > 3 ? 0.08 : 0), th: i * 0.785 + (i % 2) * 0.5, w: 0.1 / (0.5 + (i % 4) * 0.35) }));
  }, [agents]);
  useEffect(() => {
    if (!event) return;
    const id = (p: LiveEvent['from'] | null) => (p?.kind === 'agent' ? p.id : core?.id ?? null);
    const a = id(event.from), b = event.to ? id(event.to) : null;
    if (!b || a === b) return;
    live.current.pulses.push({ a, b, t0: live.current.t, c: a === core?.id ? '#cfe6ff' : colorOf(agents.find((x) => x.id === a)) });
  }, [event?.id]);
  useEffect(() => {
    const stars = seed();
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const t0 = performance.now();
    let raf = 0;
    const draw = (t: number, moving: boolean) => {
      const el = cv.current;
      if (!el) return;
      const L = live.current;
      L.t = t;
      const dpr = Math.min(window.devicePixelRatio || 1, 2), W = el.clientWidth, H = el.clientHeight;
      if (!W || !H) return;
      if (el.width !== Math.round(W * dpr) || el.height !== Math.round(H * dpr)) { el.width = Math.round(W * dpr); el.height = Math.round(H * dpr); }
      const g = el.getContext('2d')!;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      const wide = W > 820, cx = wide ? W * 0.66 : W * 0.5, cy = wide ? H * 0.43 : H * 0.4;
      const R = Math.min(wide ? W * 0.3 : W * 0.46, H * 0.5), tilt = 0.44, rot = -0.5, cr = Math.cos(rot), sr = Math.sin(rot), sec = t / 1000;
      const at = (r: number, th: number, z = 0): [number, number] => { const x = Math.cos(th) * r * R, y = Math.sin(th) * r * R * tilt - z * R; return [cx + x * cr - y * sr, cy + x * sr + y * cr]; };
      g.globalCompositeOperation = 'lighter';
      for (const s of stars) {
        const p = at(s.r, s.th + sec * s.w, s.z);
        g.globalAlpha = (wide ? 1 : 0.55) * s.a * (0.6 + 0.4 * Math.sin(s.tw + sec * s.tf));
        g.fillStyle = s.c;
        g.fillRect(p[0], p[1], s.s, s.s);
      }
      g.globalAlpha = wide ? 1 : 0.6;
      const glow = (x: number, y: number, rad: number, col: string, dot: number) => {
        const gr = g.createRadialGradient(x, y, 0, x, y, rad);
        gr.addColorStop(0, col); gr.addColorStop(0.25, `${col}99`); gr.addColorStop(1, `${col}00`);
        g.fillStyle = gr; g.beginPath(); g.arc(x, y, rad, 0, 6.283); g.fill();
        if (dot) { g.fillStyle = '#ffffff'; g.beginPath(); g.arc(x, y, dot, 0, 6.283); g.fill(); }
      };
      const busy = (id: string | undefined) => (id && L.running.has(id) ? 1.5 : 1);
      glow(cx, cy, R * 0.34, '#2d9cff', 0);
      glow(cx, cy, R * 0.13 * busy(L.core?.id) * (1 + 0.06 * Math.sin(sec * 1.6)), '#cfe6ff', 4);
      g.strokeStyle = '#cfe6ff66'; g.lineWidth = 1;
      for (let k = 0; k < 3; k++) { g.beginPath(); g.ellipse(cx, cy, R * 0.085, R * 0.032, sec * 0.5 + k * 1.047, 0, 6.283); g.stroke(); }
      const pos = new Map<string, [number, number]>(L.orbs.map((o) => [o.id, at(o.r, o.th + sec * o.w)]));
      L.orbs.forEach((o, i) => { const p = pos.get(o.id)!; glow(p[0], p[1], (22 + 5 * Math.sin(sec * 1.3 + i)) * busy(o.id), o.c, 3); });
      const P = (id: string | null): [number, number] => (id && pos.get(id)) || [cx, cy];
      L.pulses = L.pulses.filter((p) => t - p.t0 < 1500);
      for (const p of moving ? L.pulses : []) {
        const k = Math.min(1, (t - p.t0) / 1300), e = k * k * (3 - 2 * k), A = P(p.a), B = P(p.b);
        const mx = (A[0] + B[0]) / 2 + (B[1] - A[1]) * 0.18, my = (A[1] + B[1]) / 2 - (B[0] - A[0]) * 0.18;
        const q = (u: number): [number, number] => [(1 - u) * (1 - u) * A[0] + 2 * (1 - u) * u * mx + u * u * B[0], (1 - u) * (1 - u) * A[1] + 2 * (1 - u) * u * my + u * u * B[1]];
        g.strokeStyle = `${p.c}55`; g.lineWidth = 1.2; g.beginPath(); g.moveTo(A[0], A[1]);
        for (let u = 0.05; u <= e; u += 0.05) { const z = q(u); g.lineTo(z[0], z[1]); }
        g.stroke();
        const h = q(e);
        glow(h[0], h[1], 12, p.c, 2);
      }
      g.globalCompositeOperation = 'source-over'; g.globalAlpha = wide ? 0.92 : 0;
      g.font = '600 11px ui-sans-serif, system-ui, sans-serif'; g.textAlign = 'center'; g.fillStyle = '#d5d9e2';
      for (const o of L.orbs) { const p = pos.get(o.id)!; g.fillText(o.n, p[0], p[1] + 30); }
      if (L.core) g.fillText(L.core.name, cx, cy + R * 0.13 + 22);
      g.globalAlpha = 1;
    };
    const frame = (now: number) => { draw(now - t0, true); raf = requestAnimationFrame(frame); };
    const still = () => draw(9000, false);
    const start = () => { cancelAnimationFrame(raf); if (mq.matches) still(); else raf = requestAnimationFrame(frame); };
    const onSize = () => { if (mq.matches) still(); };
    mq.addEventListener('change', start);
    window.addEventListener('resize', onSize);
    start();
    // A still frame is drawn before the agents arrive; draw it again when they do.
    const again = setTimeout(() => { if (mq.matches) still(); }, 1500);
    return () => { cancelAnimationFrame(raf); clearTimeout(again); mq.removeEventListener('change', start); window.removeEventListener('resize', onSize); };
  }, []);
  const names = agents.filter((a) => a.id !== core?.id).map((a) => a.name);
  return <canvas ref={cv} role="img" aria-label={`A slowly turning galaxy. ${core?.name ?? 'The lead agent'} sits at the core and ${names.join(', ')} orbit it, with light passing between them when one hands work to another.`} />;
}

export function Home({ board, artifactCount, handoffs, event, running, go }: {
  board: Board; artifactCount: number | null; handoffs: number; event: LiveEvent | null; running: Set<string>; go: (path: string) => void;
}) {
  const [now, setNow] = useState(new Date());
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 1000); return () => clearInterval(t); }, []);
  const h = now.getHours();
  const hello = h < 5 ? 'Still up' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
  const waiting = board.cards.filter((c) => !c.stalled);
  const on = board.agents.filter((a) => a.status !== 'paused' && a.status !== 'error').length;
  const open = board.conversations.filter((c) => c.status !== 'done' && c.status !== 'cancelled').length;
  const by = (k: string) => waiting.filter((c) => c.kind === k).length;
  const chief = chiefOf(board);
  const link = (path: string) => ({ href: path, onClick: (e: MouseEvent) => { e.preventDefault(); go(path); } });
  return (
    <main style={{ padding: 24, display: 'flex' }}>
      <section class="hero" aria-label="Crainframe at a glance">
        <Galaxy agents={board.agents} chiefId={board.chiefId} event={event} running={running} />
        <div style={{ position: 'relative', maxWidth: 460 }}>
          <img src="/logo-word.png" alt="Crainframe" style={{ display: 'block', height: 30, margin: '0 0 26px', mixBlendMode: 'screen' }} />
          <p style={{ display: 'flex', alignItems: 'center', gap: 9, margin: '0 0 14px', fontSize: 11, fontWeight: 600, letterSpacing: '.15em', textTransform: 'uppercase', color: '#b3b9c6' }}><span class="live" />{now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}</p>
          <p style={{ fontFamily: "ui-monospace, 'SF Mono', Menlo, monospace", fontSize: 'clamp(40px, 5vw, 64px)', letterSpacing: '-.03em', lineHeight: 1, fontVariantNumeric: 'tabular-nums' }}>{now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}</p>
          <h1 style={{ margin: '14px 0 10px', fontSize: 'clamp(30px, 3.4vw, 46px)', letterSpacing: '-.05em', fontWeight: 600, lineHeight: 1.15 }}>{hello}{board.owner ? `, ${board.owner}` : ''}<span style={{ color: '#ff3b3f' }}>.</span></h1>
          <p style={{ margin: '0 0 24px', fontSize: 14, lineHeight: 1.6, color: '#b3b9c6', maxWidth: '40ch' }}>
            {on} of {board.agents.length} agents are on{running.size ? `, ${running.size} mid-run` : ''}. {chief ? `${chief.name} holds the centre; the rest are in orbit.` : ''}
          </p>
          <a class="go" {...link('/agents')}>Open the floor<Icon name="right" /></a>
        </div>
        <div style={{ position: 'relative', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12 }}>
          <a class="tile" {...link('/agents')}><span class="cap">Agents on</span><span class="num">{on}<span style={{ fontSize: 18, color: '#929aaa' }}> / {board.agents.length}</span></span><span class="sub">{running.size ? `${running.size} running right now` : 'All idle right now'}</span></a>
          <a class="tile" {...link('/agents#needs')}><span class="cap">Waiting on you</span><span class="num">{waiting.length}</span><span class="sub">{board.kinds.map((k) => `${by(k.key)} ${k.label.toLowerCase()}`).join(' · ')}</span></a>
          <div class="tile"><span class="cap">Hand-offs seen</span><span class="num">{handoffs}</span><span class="sub">Between agents, since this page opened</span></div>
          <a class="tile" {...link('/agents#artifacts')}><span class="cap">Artifacts</span><span class="num">{artifactCount ?? '…'}</span><span class="sub">Documents the agents wrote recently</span></a>
          <a class="tile" {...link('/agents')}><span class="cap">Conversations</span><span class="num">{open}</span><span class="sub">Open with an agent</span></a>
        </div>
      </section>
    </main>
  );
}
