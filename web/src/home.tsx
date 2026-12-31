import { useEffect, useRef, useState } from 'preact/hooks';
import type { AgentNode, Board, LiveEvent } from '../../shared/types';
import { blurbOf, chiefOf, colorOf } from './logic';
import { Icon, Robot } from './ui';

interface Star { r: number; th: number; w: number; z: number; s: number; c: number; a: number; tw: number; tf: number; big: boolean }
interface Orb { id: string; n: string; c: string; r: number; th: number; w: number }
interface Pulse { a: string | null; b: string | null; t0: number; c: string }
interface Ripple { x: number; y: number; t0: number }

const STARS = 34000, DUST = 1100;
/** A phone draws fewer stars, and any screen that cannot keep up sheds more. */
const STARS_SMALL = 11000, STARS_FLOOR = 4000, SLOW_MS = 21;
const COLS = ['#ffffff', '#ffffff', '#cfe6ff', '#7cc0ff', '#2d9cff', '#ffb3b5', '#ff5a5e', '#c0b6ff', '#8fe9ff'];
/** Wave number and speed of the swell that rolls out from the core. */
const WK = 11, WS = 1.3;

function seed(): { stars: Star[]; dust: [number, number, number, number][] } {
  let s = 7;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  const gauss = () => (rnd() + rnd() + rnd() - 1.5) / 1.5;
  const stars: Star[] = [];
  for (let i = 0; i < STARS; i++) {
    const halo = rnd() < 0.11, r = halo ? 0.12 + rnd() * 1.3 : Math.pow(rnd(), 0.8) * 1.26;
    const th = halo ? rnd() * 6.283 : (i % 3) * 2.094 + r * 4.6 + gauss() * (0.26 + 0.3 * (1 - Math.min(1, r)));
    // An arm has breadth: its stars are scattered across it, wider farther out.
    const rr = halo ? r : Math.max(0.02, r + gauss() * (0.08 + 0.17 * r));
    stars.push({ r: rr, th, w: 0.05 / (0.22 + rr), z: gauss() * 0.06 * Math.max(0.1, 1 - rr), s: (halo ? 0.8 : 0.95) + rnd() * rnd() * (halo ? 2.2 : 2.7), c: (rnd() * COLS.length) | 0, a: 0.35 + rnd() * 0.65, tw: rnd() * 6.283, tf: 0.5 + rnd() * 2, big: i % 200 === 0 });
  }
  const dust: [number, number, number, number][] = [];
  for (let i = 0; i < DUST; i++) dust.push([rnd(), rnd(), 0.3 + rnd() * 0.7, rnd() * 6.283]);
  return { stars, dust };
}

/** A soft round light, drawn once per colour and stamped wherever one is needed. */
function sprite(col: string): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!, gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, '#ffffff'); gr.addColorStop(0.12, col); gr.addColorStop(0.4, `${col}55`); gr.addColorStop(1, `${col}00`);
  g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
  return c;
}

/**
 * The galaxy: a wide disc that turns and swells like water, the lead agent
 * at the core and every other agent in orbit. Waves of light roll out from
 * the core; the pointer parts the stars near it and, on a click, drops a ripple. Picking an agent holds every agent in place until it is
 * let go. Light crosses between two agents only when Paperclip's log
 * says one just acted on the other's work. Under reduced motion it is one
 * still frame that ignores the pointer.
 */
function Galaxy({ agents, chiefId, event, running, selected, onPick, popup }: {
  agents: AgentNode[]; chiefId: string | null; event: LiveEvent | null; running: Set<string>;
  selected: string | null; onPick: (id: string | null) => void; popup: { current: HTMLDivElement | null };
}) {
  const cv = useRef<HTMLCanvasElement>(null);
  const live = useRef({
    pulses: [] as Pulse[], ripples: [] as Ripple[], running, orbs: [] as Orb[], core: null as AgentNode | null, t: 0, orbT: 0,
    mouse: null as [number, number] | null, pos: new Map<string, [number, number]>(), hover: null as string | null, selected, redraw: () => {},
  });
  live.current.running = running;
  live.current.selected = selected;
  const core = chiefOf({ agents, chiefId });
  useEffect(() => {
    const rest = agents.filter((a) => a.id !== core?.id);
    live.current.core = core;
    live.current.orbs = rest.map((a, i) => ({ id: a.id, n: a.name, c: colorOf(a), r: 0.36 + (i % 4) * 0.17 + (i > 3 ? 0.08 : 0), th: i * 0.785 + (i % 2) * 0.5, w: 0.1 / (0.5 + (i % 4) * 0.35) }));
    live.current.redraw();
  }, [agents]);
  useEffect(() => { live.current.redraw(); }, [selected]);
  useEffect(() => {
    if (!event) return;
    const id = (p: LiveEvent['from'] | null) => (p?.kind === 'agent' ? p.id : core?.id ?? null);
    const a = id(event.from), b = event.to ? id(event.to) : null;
    if (!b || a === b) return;
    live.current.pulses.push({ a, b, t0: live.current.t, c: a === core?.id ? '#cfe6ff' : colorOf(agents.find((x) => x.id === a)) });
  }, [event?.id]);
  useEffect(() => {
    const { stars, dust } = seed();
    const sprites = COLS.map(sprite);
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const t0 = performance.now();
    const L = live.current;
    let raf = 0;
    // How many stars are drawn. The stars are seeded evenly, so the first n are a thinner copy of the same galaxy.
    let count = window.matchMedia('(any-pointer: coarse)').matches || navigator.maxTouchPoints > 0 || window.innerWidth <= 820 ? STARS_SMALL : STARS;
    let pace = 16, seen = 0, last = 0, held = 0;
    const draw = (t: number, moving: boolean) => {
      const el = cv.current;
      if (!el) return;
      // The agents' own clock: it stops while one of them is picked, so the
      // blurb has something still to point at. The stars keep turning.
      if (!moving) L.orbT = t; else if (!L.selected) L.orbT += Math.min(100, Math.max(0, t - L.t));
      L.t = t;
      const dpr = Math.min(window.devicePixelRatio || 1, 2), W = el.clientWidth, H = el.clientHeight;
      if (!W || !H) return;
      if (el.width !== Math.round(W * dpr) || el.height !== Math.round(H * dpr)) { el.width = Math.round(W * dpr); el.height = Math.round(H * dpr); }
      const g = el.getContext('2d')!;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      const wide = W > 820, sec = t / 1000, dim = wide ? 1 : 0.55;
      // The disc keeps its own angle; the pointer only moves the stars near it.
      const cx = W * (wide ? 0.56 : 0.5), cy = H * (wide ? 0.47 : 0.66);
      const R = Math.min(W * 0.43, H * 0.66), tilt = 0.46, rot = -0.42, cr = Math.cos(rot), sr = Math.sin(rot);
      const at = (r: number, th: number, z = 0): [number, number] => { const x = Math.cos(th) * r * R, y = Math.sin(th) * r * R * tilt - z * R; return [cx + x * cr - y * sr, cy + x * sr + y * cr]; };
      const mx = moving && L.mouse ? L.mouse[0] : -9999, my = moving && L.mouse ? L.mouse[1] : -9999, REACH = 150;
      L.ripples = L.ripples.filter((p) => t - p.t0 < 2600).slice(-3);
      g.globalCompositeOperation = 'lighter';

      // Far dust: a still field behind the disc.
      g.fillStyle = '#cfe6ff';
      for (const d of dust) {
        g.globalAlpha = dim * 0.5 * d[2] * (0.55 + 0.45 * Math.sin(d[3] + sec * 0.7));
        g.beginPath(); g.arc(d[0] * W, d[1] * H, d[2] * 0.8, 0, 6.283); g.fill();
      }
      // Nebula: slow clouds of colour riding the arms, breathing.
      const cloud = (r: number, th: number, rad: number, i: number, a: number) => {
        const p = at(r, th + sec * 0.03);
        g.globalAlpha = dim * a * (0.7 + 0.3 * Math.sin(sec * 0.5 + th));
        g.drawImage(sprites[i], p[0] - rad, p[1] - rad, rad * 2, rad * 2);
      };
      cloud(0.5, 0.4, R * 0.5, 4, 0.2); cloud(0.62, 2.5, R * 0.46, 6, 0.13); cloud(0.55, 4.5, R * 0.5, 7, 0.17); cloud(0.9, 1.4, R * 0.4, 8, 0.1); cloud(0.85, 3.6, R * 0.42, 4, 0.12);

      for (let i = 0; i < count; i++) {
        const s = stars[i];
        // The swell: a wave rolls outward, lifting and brightening what it passes.
        const wave = Math.sin(s.r * WK - sec * WS), th = s.th + sec * s.w;
        const p = at(s.r + 0.013 * wave * (0.3 + s.r), th, s.z + 0.016 * s.r * Math.sin(th * 3 + sec * 0.8));
        let lift = wave > 0 ? wave * wave * wave * wave : 0;
        const dx = p[0] - mx, dy = p[1] - my, d2 = dx * dx + dy * dy;
        if (d2 < REACH * REACH) {
          const d = Math.sqrt(d2) || 1, f = 1 - d / REACH;
          p[0] += (dx / d) * f * f * 26; p[1] += (dy / d) * f * f * 26; lift += f;
        }
        for (const rp of L.ripples) {
          const ax = p[0] - rp.x, ay = p[1] - rp.y, d = Math.sqrt(ax * ax + ay * ay) || 1, age = (t - rp.t0) / 2600, k = (d - age * 620) / 46;
          if (k > -1 && k < 1) { const amp = Math.cos(k * 1.5708) * (1 - age); p[0] += (ax / d) * amp * 14; p[1] += (ay / d) * amp * 14; lift += amp; }
        }
        const a = dim * s.a * (0.55 + 0.45 * Math.sin(s.tw + sec * s.tf)) * (0.85 + lift * 1.1);
        if (s.big) {
          const rad = (5 + s.s * 3) * (1 + 0.5 * Math.sin(s.tw + sec * s.tf * 0.7) + lift);
          g.globalAlpha = Math.min(1, a * 0.9);
          g.drawImage(sprites[s.c], p[0] - rad, p[1] - rad, rad * 2, rad * 2);
        } else {
          const z = s.s * (1 + lift * 0.6);
          g.globalAlpha = Math.min(1, a);
          g.fillStyle = COLS[s.c];
          g.beginPath(); g.arc(p[0], p[1], z * 0.58, 0, 6.283); g.fill();
        }
      }
      g.globalAlpha = dim;
      // Rings of light on the crests of the swell, in the plane of the disc.
      for (let n = 0; n < 4; n++) {
        const rr = ((1.5708 + sec * WS) / WK + n * (6.283 / WK)) % (4 * 6.283 / WK);
        if (rr < 0.04 || rr > 1.3) continue;
        g.strokeStyle = '#9fd4ff'; g.lineWidth = 1.4; g.globalAlpha = dim * 0.2 * Math.pow(1 - rr / 1.3, 1.4);
        g.beginPath(); g.ellipse(cx, cy, rr * R, rr * R * tilt, rot, 0, 6.283); g.stroke();
      }
      for (const rp of L.ripples) {
        const age = (t - rp.t0) / 2600;
        g.strokeStyle = '#cfe6ff'; g.lineWidth = 1.5; g.globalAlpha = dim * 0.45 * (1 - age) * (1 - age);
        g.beginPath(); g.arc(rp.x, rp.y, age * 620, 0, 6.283); g.stroke();
      }
      g.globalAlpha = wide ? 1 : 0.6;
      const glow = (x: number, y: number, rad: number, col: string, dot: number) => {
        const gr = g.createRadialGradient(x, y, 0, x, y, rad);
        gr.addColorStop(0, col); gr.addColorStop(0.25, `${col}99`); gr.addColorStop(1, `${col}00`);
        g.fillStyle = gr; g.beginPath(); g.arc(x, y, rad, 0, 6.283); g.fill();
        if (dot) { g.fillStyle = '#ffffff'; g.beginPath(); g.arc(x, y, dot, 0, 6.283); g.fill(); }
      };
      const busy = (id: string | undefined) => (id && L.running.has(id) ? 1.5 : 1) * (id && (L.hover === id || L.selected === id) ? 1.35 : 1);
      const beat = 1 + 0.1 * Math.sin(sec * 1.6) + 0.05 * Math.sin(sec * 3.7);
      glow(cx, cy, R * 0.42 * beat, '#2d9cff', 0);
      glow(cx, cy, R * 0.2 * beat, '#8b7cf6', 0);
      glow(cx, cy, R * 0.12 * busy(L.core?.id) * beat, '#cfe6ff', 4);
      g.strokeStyle = '#cfe6ff66'; g.lineWidth = 1;
      for (let k = 0; k < 3; k++) { g.beginPath(); g.ellipse(cx, cy, R * 0.075, R * 0.028, sec * 0.5 + k * 1.047, 0, 6.283); g.stroke(); }
      const pos = new Map<string, [number, number]>(L.orbs.map((o) => [o.id, at(o.r, o.th + (L.orbT / 1000) * o.w)]));
      if (L.core) pos.set(L.core.id, [cx, cy]);
      L.pos = pos;
      L.orbs.forEach((o, i) => { const p = pos.get(o.id)!; glow(p[0], p[1], (24 + 6 * Math.sin(sec * 1.3 + i)) * busy(o.id), o.c, 3); });
      const P = (id: string | null): [number, number] => (id && pos.get(id)) || [cx, cy];
      L.pulses = L.pulses.filter((p) => t - p.t0 < 1500);
      for (const p of moving ? L.pulses : []) {
        const k = Math.min(1, (t - p.t0) / 1300), e = k * k * (3 - 2 * k), A = P(p.a), B = P(p.b);
        const qx = (A[0] + B[0]) / 2 + (B[1] - A[1]) * 0.18, qy = (A[1] + B[1]) / 2 - (B[0] - A[0]) * 0.18;
        const q = (u: number): [number, number] => [(1 - u) * (1 - u) * A[0] + 2 * (1 - u) * u * qx + u * u * B[0], (1 - u) * (1 - u) * A[1] + 2 * (1 - u) * u * qy + u * u * B[1]];
        g.strokeStyle = `${p.c}55`; g.lineWidth = 1.2; g.beginPath(); g.moveTo(A[0], A[1]);
        for (let u = 0.05; u <= e; u += 0.05) { const z = q(u); g.lineTo(z[0], z[1]); }
        g.stroke();
        const h = q(e);
        glow(h[0], h[1], 12, p.c, 2);
        if (k >= 1 && !L.ripples.some((r) => r.t0 === p.t0)) L.ripples.push({ x: B[0], y: B[1], t0: p.t0 });
      }
      g.globalCompositeOperation = 'source-over';
      const sel = L.selected ? pos.get(L.selected) : undefined;
      if (sel) { g.globalAlpha = 0.9; g.strokeStyle = '#ffffff'; g.lineWidth = 1.5; g.beginPath(); g.arc(sel[0], sel[1], 15 + 2 * Math.sin(sec * 3), 0, 6.283); g.stroke(); }
      g.globalAlpha = wide ? 0.92 : 0.7;
      g.font = '600 11px ui-sans-serif, system-ui, sans-serif'; g.textAlign = 'center'; g.fillStyle = '#d5d9e2';
      for (const o of L.orbs) { const p = pos.get(o.id)!; g.fillText(o.n, p[0], p[1] + 30); }
      if (L.core) g.fillText(L.core.name, cx, cy + R * 0.12 + 22);
      g.globalAlpha = 1;
      // The blurb rides along with its agent.
      const pop = popup.current;
      if (pop && sel) {
        const below = sel[1] < 210, x = Math.max(160, Math.min(W - 160, sel[0]));
        pop.style.transform = `translate(${Math.round(x)}px, ${Math.round(sel[1] + (below ? 42 : -26))}px) translate(-50%, ${below ? '0' : '-100%'})`;
        pop.style.visibility = 'visible';
      }
    };
    const frame = (now: number) => {
      // Frames that keep coming late mean the screen cannot draw this many: shed a fifth and look again.
      const dt = now - last;
      last = now;
      if (dt > 0 && dt < 250) { pace += (dt - pace) * 0.1; seen++; } else seen = 0;
      if (seen > 45 && pace > SLOW_MS && count > STARS_FLOOR) { count = Math.max(STARS_FLOOR, Math.round(count * 0.8)); seen = 0; }
      // Under a pop-up the page is blurred: the galaxy holds its frame so that blur is done once.
      if (cv.current?.closest('.dim')) held += dt; else draw(now - t0 - held, true);
      raf = requestAnimationFrame(frame);
    };
    const still = () => draw(9000, false);
    const start = () => { cancelAnimationFrame(raf); if (mq.matches) still(); else raf = requestAnimationFrame(frame); };
    L.redraw = () => { if (mq.matches) requestAnimationFrame(still); };
    const host = cv.current?.parentElement;
    const where = (e: MouseEvent): [number, number] => { const b = cv.current!.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
    const hit = (p: [number, number]) => { let best: string | null = null, bd = 30 * 30; for (const [id, q] of L.pos) { const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2; if (d < bd) { bd = d; best = id; } } return best; };
    const plain = (e: Event) => !(e.target as Element).closest('a, button, .blurb');
    const onMove = (e: PointerEvent) => { const p = where(e); L.mouse = p; L.hover = plain(e) ? hit(p) : null; if (host) host.style.cursor = L.hover ? 'pointer' : ''; };
    const onLeave = () => { L.mouse = null; L.hover = null; };
    const onClick = (e: MouseEvent) => {
      if (!plain(e)) return;
      const p = where(e), id = hit(p);
      onPick(id);
      if (!id && !mq.matches) L.ripples.push({ x: p[0], y: p[1], t0: L.t });
    };
    const onSize = () => { if (mq.matches) still(); };
    mq.addEventListener('change', start);
    window.addEventListener('resize', onSize);
    host?.addEventListener('pointermove', onMove);
    host?.addEventListener('pointerleave', onLeave);
    host?.addEventListener('click', onClick);
    start();
    return () => {
      cancelAnimationFrame(raf); mq.removeEventListener('change', start); window.removeEventListener('resize', onSize);
      host?.removeEventListener('pointermove', onMove); host?.removeEventListener('pointerleave', onLeave); host?.removeEventListener('click', onClick);
    };
  }, []);
  const names = agents.filter((a) => a.id !== core?.id).map((a) => a.name);
  return <canvas ref={cv} role="img" aria-label={`A turning galaxy that ripples like water. ${core?.name ?? 'The lead agent'} sits at the core and ${names.join(', ')} orbit it, with light passing between them when one hands work to another. Click an agent to see what it has been doing.`} />;
}

export function Home({ board, recent, event, running, go, onAgent }: {
  board: Board; recent: LiveEvent[]; event: LiveEvent | null; running: Set<string>; go: (path: string) => void; onAgent: (id: string) => void;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  const who = picked ? board.agents.find((a) => a.id === picked) : undefined;
  useEffect(() => {
    if (!picked) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setPicked(null); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [picked]);
  const [now, setNow] = useState(new Date());
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 1000); return () => clearInterval(t); }, []);
  const h = now.getHours();
  const hello = h < 5 ? 'Still up' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
  const waiting = board.cards.filter((c) => !c.stalled);
  const on = board.agents.filter((a) => a.status !== 'paused' && a.status !== 'error').length;
  const open = board.conversations.filter((c) => c.status !== 'done' && c.status !== 'cancelled').length;
  const by = (k: string) => waiting.filter((c) => c.kind === k).length;
  const link = (path: string) => ({ href: path, onClick: (e: MouseEvent) => { e.preventDefault(); go(path); } });
  return (
    <main style={{ padding: 24, display: 'flex' }}>
      <section class="hero" aria-label="Crainframe at a glance">
        <Galaxy agents={board.agents} chiefId={board.chiefId} event={event} running={running} selected={who?.id ?? null} onPick={setPicked} popup={popup} />
        {who && (
          <div class="blurb" ref={popup} role="status" style={{ visibility: 'hidden' }}>
            <Robot agent={who} height={58} />
            <div style={{ minWidth: 0 }}>
              <b>{who.name}</b>
              <p>{blurbOf(who, { running: running.has(who.id), events: recent, conversations: board.conversations }, now)}</p>
              <button class="go" style={{ minHeight: 32, padding: '0 12px', fontSize: 12 }} onClick={() => onAgent(who.id)}>Conversations<Icon name="right" /></button>
            </div>
          </div>
        )}
        <div class="hello" style={{ position: 'relative', maxWidth: 460 }}>
          <div class="brand">
            <img src="/mark.png" alt="" />
            <img src="/wordmark.png" alt="Crainframe" />
          </div>
          <p style={{ fontFamily: "ui-monospace, 'SF Mono', Menlo, monospace", fontSize: 'clamp(40px, 5vw, 64px)', letterSpacing: '-.03em', lineHeight: 1, fontVariantNumeric: 'tabular-nums' }}>{now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}</p>
          <h1 style={{ margin: '14px 0 22px', fontSize: 'clamp(30px, 3.4vw, 46px)', letterSpacing: '-.05em', fontWeight: 600, lineHeight: 1.15 }}>{hello}{board.owner ? `, ${board.owner}` : ''}<span style={{ color: '#ff3b3f' }}>.</span></h1>
          <a class="go" {...link('/agents')}>Open the floor<Icon name="right" /></a>
        </div>
        <div class="tiles">
          <a class="tile" {...link('/agents')}><span class="cap">Agents on</span><span class="num">{on}<span style={{ fontSize: 18, color: '#929aaa' }}> / {board.agents.length}</span></span><span class="sub">{running.size ? `${running.size} running right now` : 'All idle right now'}</span></a>
          <a class="tile" {...link('/agents#needs')}><span class="cap">Waiting on you</span><span class="num">{waiting.length}</span><span class="sub">{board.kinds.map((k) => `${by(k.key)} ${k.label.toLowerCase()}`).join(' · ')}</span></a>
          <a class="tile" {...link('/agents')}><span class="cap">Conversations</span><span class="num">{open}</span><span class="sub">Open with an agent</span></a>
        </div>
      </section>
    </main>
  );
}
