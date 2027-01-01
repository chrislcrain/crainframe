import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { mentionChoices, mentionedAgents, mentionQuery, type Named } from '../../shared/mentions';
import { colorOf, initialsOf, lookOf, rigOf, seedOf } from './logic';
import { md } from './markdown';

const PATHS = {
  home: 'M4 11l8-7 8 7v9h-5v-6H9v6H4z',
  needs: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zm-4 9 3 3 5-6',
  doc: 'M7 3h7l4 4v14H7zM14 3v4h4M10 12h5M10 16h5',
  menu: 'M4 6h16M4 12h16M4 18h16',
  reply: 'M4 5h16v11H9l-5 4z',
  close: 'M6 6l12 12M18 6L6 18',
  trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13M10 11v6M14 11v6',
  clip: 'M21 12.5l-8.5 8.5a5.5 5.5 0 0 1-7.8-7.8L13.5 4.4a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9',
  up: 'M12 19V5M6 11l6-6 6 6',
  right: 'M5 12h14M13 6l6 6-6 6',
  back: 'M15 6l-6 6 6 6',
  plus: 'M12 5v14M5 12h14',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zm9 16-3.5-3.5',
  pin: 'M12 17v5M8 3h8l-1 6 3 4H6l3-4z',
  out: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
} as const;

export type IconName = keyof typeof PATHS | 'org' | 'cal';
export function Icon({ name, size, style }: { name: IconName; size?: number; style?: JSX.CSSProperties }) {
  const s = { ...(size ? { width: size, height: size } : {}), ...style };
  if (name === 'org') return <svg class="ic" viewBox="0 0 24 24" aria-hidden="true" style={s}><rect x="9" y="3" width="6" height="5" rx="1" /><rect x="3" y="16" width="6" height="5" rx="1" /><rect x="15" y="16" width="6" height="5" rx="1" /><path d="M12 8v4M6 16v-4h12v4" /></svg>;
  if (name === 'cal') return <svg class="ic" viewBox="0 0 24 24" aria-hidden="true" style={s}><rect x="4" y="5" width="16" height="15" rx="2" /><path d="M4 10h16M9 3v4M15 3v4" /></svg>;
  return <svg class="ic" viewBox="0 0 24 24" aria-hidden="true" style={s}><path d={PATHS[name]} /></svg>;
}

type AgentRef = { id?: string | null; name: string };

/** The stand-in robot for an agent nobody has drawn yet: the same few parts
 *  for everyone, in the agent's colour, with a head, eyes and antenna picked
 *  by its id so two agents rarely look alike. Its parts move on their own
 *  (styles.css `.pb-*`): it blinks and sways when idle, waves when at work. */
function PlaceholderBot({ id, height }: { id: string; height: number }) {
  const n = seedOf(id);
  const head = n % 3, eyes = (n >>> 3) % 3, ant = (n >>> 6) % 3;
  return (
    <span class="rw pb" aria-hidden="true" style={{ width: Math.round(height * 0.9), height }}>
      <svg viewBox="0 0 90 100" width="100%" height="100%">
        <g class="pb-ant">
          {ant === 0 && <><path d="M45 20V8" /><circle class="pb-tip" cx="45" cy="6" r="3.5" /></>}
          {ant === 1 && <><path d="M36 20l-5-11M54 20l5-11" /><circle class="pb-tip" cx="31" cy="8" r="2.8" /><circle class="pb-tip" cx="59" cy="8" r="2.8" /></>}
          {ant === 2 && <><path d="M45 20V11" /><path class="pb-tip" d="M36 8a9 6 0 0 0 18 0z" /></>}
        </g>
        <g class="pb-armL"><path d="M22 60q-11 4-10 20" /><circle class="pb-hand" cx="12" cy="82" r="4" /></g>
        <g class="pb-armR"><path d="M68 60q11 4 10 20" /><circle class="pb-hand" cx="78" cy="82" r="4" /></g>
        <path class="pb-fill" d="M33 88v8M57 88v8" />
        <rect class="pb-fill pb-body" x="22" y="54" width="46" height="36" rx="11" />
        <circle class="pb-chest" cx="45" cy="71" r="5" />
        <g class="pb-head">
          {head === 0 && <rect class="pb-fill" x="20" y="20" width="50" height="34" rx="13" />}
          {head === 1 && <path class="pb-fill" d="M20 54V40a25 20 0 0 1 50 0v14z" />}
          {head === 2 && <path class="pb-fill" d="M28 20h34l10 12v14l-8 8H26l-8-8V32z" />}
          <g class="pb-eyes">
            {eyes === 0 && <><circle cx="35" cy="38" r="4.5" /><circle cx="55" cy="38" r="4.5" /></>}
            {eyes === 1 && <rect x="29" y="33" width="32" height="9" rx="4.5" />}
            {eyes === 2 && <><rect x="30" y="34" width="9" height="8" rx="2" /><rect x="51" y="34" width="9" height="8" rx="2" /></>}
          </g>
        </g>
      </svg>
    </span>
  );
}

/** An agent, drawn: the profile's animated puppet when it has one, else its
 *  picture (the profile's or Paperclip's avatar), else the placeholder
 *  robot. `height` is the drawn height. */
export function Robot({ agent, height }: { agent: AgentRef; height: number }) {
  const rig = rigOf(agent.id);
  if (rig) {
    const scale = height / 260;
    return (
      <span class="rw" aria-hidden="true" style={{ width: Math.round(rig.def.w * scale), height }}>
        <span class={`rig rg-${rig.key}`} style={{ transform: `scale(${scale})` }}>
          {rig.def.parts.map((p) => <i key={p} class={`p ${p}`} />)}
          {Array.from({ length: rig.def.glows }, (_, i) => <i key={i} class={`g g${i}`} />)}
        </span>
      </span>
    );
  }
  const image = lookOf(agent.id)?.image;
  if (image) return <span class="rw bot-img" aria-hidden="true" style={{ width: height, height }}><img src={image} alt="" /></span>;
  return <PlaceholderBot id={agent.id ?? agent.name} height={height} />;
}

/** A small square with the agent's colour and initials, for rows and cards. */
export function Chip({ agent, size = 20 }: { agent: AgentRef | null; size?: number }) {
  const c = colorOf(agent);
  return <span class="av" aria-hidden="true" style={{ width: size, height: size, borderRadius: size * 0.35, fontSize: size * 0.45, background: `color-mix(in srgb, ${c} 22%, #171a21)`, color: c }}>{agent ? initialsOf(agent.name) : '·'}</span>;
}

/** The one pop-up: centred over a dimmed page (the shell behind it is
 *  blurred by the app). Escape or a click outside closes it; focus moves in
 *  when it opens and back out when it closes. */
let openDialogs = 0;
export function Dialog({ label, onClose, wide, pinned, children }: { label: string; onClose: () => void; wide?: boolean; /** The pop-up itself does not scroll: its head and foot stay put and the part between them (a `Smooth`) scrolls. */ pinned?: boolean; children: ComponentChildren }) {
  const box = useRef<HTMLDivElement>(null);
  const scrim = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    box.current?.focus();
    return () => before?.focus?.();
  }, []);
  // The page behind never scrolls while a pop-up is open. A wheel or a drag
  // moves what can scroll inside the pop-up under it, and nothing otherwise.
  useEffect(() => {
    const root = document.documentElement, el = scrim.current;
    if (++openDialogs === 1) root.classList.add('locked');
    const scrolls = (from: EventTarget | null) => {
      for (let n = from as HTMLElement | null; n && n !== el; n = n.parentElement) {
        if (n.scrollHeight > n.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(n).overflowY)) return true;
      }
      return false;
    };
    const hold = (e: Event) => { if (!scrolls(e.target)) e.preventDefault(); };
    el?.addEventListener('wheel', hold, { passive: false });
    el?.addEventListener('touchmove', hold, { passive: false });
    return () => {
      el?.removeEventListener('wheel', hold); el?.removeEventListener('touchmove', hold);
      if (--openDialogs === 0) root.classList.remove('locked');
    };
  }, []);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.stopPropagation(); onClose(); return; }
    if (e.key !== 'Tab' || !box.current) return;
    const items = [...box.current.querySelectorAll<HTMLElement>('button, [href], input, textarea, select, [tabindex]:not([tabindex="-1"])')].filter((el) => !el.hasAttribute('disabled'));
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === box.current)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  return (
    <div class="scrim" ref={scrim} onKeyDown={onKey}>
      <button class="scrim-x" aria-label="Close" tabIndex={-1} onClick={onClose} />
      <div class={`fd${wide ? ' wide' : ''}${pinned ? ' pinned' : ''}`} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} ref={box}>{children}</div>
    </div>
  );
}

export const CloseX = ({ onClose }: { onClose: () => void }) => <button class="x" aria-label="Close" onClick={onClose}><Icon name="close" /></button>;

/** Attach files: the dashed button and the chosen files as removable chips. */
export function Files({ files, onChange, children }: { files: File[]; onChange: (f: File[]) => void; children?: ComponentChildren }) {
  return (
    <div class="files">
      <label class="att">
        <input type="file" multiple onChange={(e) => { const el = e.currentTarget; onChange([...files, ...Array.from(el.files ?? [])]); el.value = ''; }} />
        <Icon name="clip" />Attach files
      </label>
      {files.map((f, i) => <span class="fc" key={`${f.name}${i}`}>{f.name}<button aria-label={`Remove ${f.name}`} onClick={() => onChange(files.filter((_, j) => j !== i))}>×</button></span>)}
      {children}
    </div>
  );
}

/** One side of a conversation. `html` renders markdown (agents write it). */
export function Bubble({ who, side, text, markdown, when, children }: {
  who: string; side: 'me' | 'them' | 'sys'; text: string; markdown?: boolean; when?: string; children?: ComponentChildren;
}) {
  return (
    <div class={`bub-row ${side}`}>
      <span class="bub-who">{who}{when ? ` · ${when}` : ''}</span>
      {markdown ? <div class="bub-body md" dangerouslySetInnerHTML={{ __html: md(text) }} /> : <div class="bub-body">{text}</div>}
      {children}
    </div>
  );
}

export const Markdown = ({ text, class: cls }: { text: string; class?: string }) => <div class={`md ${cls ?? ''}`} dangerouslySetInnerHTML={{ __html: md(text) }} />;

export const Err = ({ error }: { error: string | null }) => (error ? <p class="err" role="alert">{error}</p> : null);

/** Chrome on iOS reports every keystroke in a focused textarea to its own
 *  autofill, which holds the next frame for a tenth of a second or more. It
 *  leaves an editable block alone, so there the box is one. */
const EDITABLE = typeof navigator !== 'undefined' && (/CriOS/.test(navigator.userAgent) || /[?&]editable\b/.test(location.search));

export interface AreaHandle { focus(): void; /** Where the caret is, or null when text is selected or the box is not focused. */ caret(): number | null; setCaret(n: number): void }

const readEditable = (el: HTMLElement) => {
  let t = el.innerText.replace(/\u00a0/g, ' ');
  if (el.lastChild?.nodeName === 'BR' && t.endsWith('\n')) t = t.slice(0, -1);
  return t === '\n' ? '' : t;
};

/** A multi-line text box: a textarea, or its stand-in where a textarea is slow (see `EDITABLE`). Plain text either way. */
export function Area({ value, onInput, onKeyDown, onClick, onBlur, readOnly, rows = 2, placeholder, class: cls, style, handle, ...rest }: {
  value: string; onInput: (v: string) => void; onKeyDown?: (e: KeyboardEvent) => void; onClick?: () => void; onBlur?: () => void;
  readOnly?: boolean; rows?: number; placeholder?: string; class?: string; style?: JSX.CSSProperties; handle?: { current: AreaHandle | null };
  'aria-label'?: string; 'aria-autocomplete'?: 'list'; 'aria-expanded'?: boolean;
}) {
  const ta = useRef<HTMLTextAreaElement>(null), ed = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { const el = ed.current; if (el && readEditable(el) !== value) el.textContent = value; }, [value]);
  if (handle) {
    handle.current = EDITABLE ? {
      focus: () => ed.current?.focus(),
      caret: () => {
        const el = ed.current, sel = getSelection();
        if (!el || !sel || !sel.isCollapsed || !sel.focusNode || !el.contains(sel.focusNode)) return null;
        const r = document.createRange();
        r.selectNodeContents(el);
        r.setEnd(sel.focusNode, sel.focusOffset);
        return r.toString().length;
      },
      setCaret: (n) => {
        const el = ed.current, sel = getSelection();
        if (!el || !sel) return;
        const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let node = walk.nextNode(), left = n;
        while (node && left > (node.textContent?.length ?? 0)) { left -= node.textContent?.length ?? 0; node = walk.nextNode(); }
        const r = document.createRange();
        if (node) r.setStart(node, left); else { r.selectNodeContents(el); r.collapse(false); }
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
      },
    } : {
      focus: () => ta.current?.focus(),
      caret: () => { const el = ta.current; return el && el.selectionStart === el.selectionEnd ? el.selectionStart : null; },
      setCaret: (n) => ta.current?.setSelectionRange(n, n),
    };
  }
  if (!EDITABLE) return <textarea {...rest} ref={ta} class={cls} style={style} rows={rows} value={value} readOnly={readOnly} placeholder={placeholder} onInput={(e) => onInput(e.currentTarget.value)} onKeyDown={onKeyDown} onClick={onClick} onBlur={onBlur} />;
  return (
    <div
      {...rest} ref={ed} class={`area ${cls ?? ''}`} style={{ ...style, '--rows': rows }} role="textbox" aria-multiline="true" aria-readonly={readOnly} tabIndex={0}
      contentEditable={readOnly ? false : ('plaintext-only' as unknown as boolean)} data-ph={placeholder}
      onInput={(e) => { const el = e.currentTarget, v = readEditable(el); if (!v && el.firstChild) el.textContent = ''; onInput(v); }}
      onKeyDown={onKeyDown} onClick={onClick} onBlur={onBlur}
    />
  );
}

/** A text box that tags agents. Typing `@` offers the agents by name (arrow
 *  keys and Enter or Tab to pick, Escape to dismiss); a line under the box
 *  says who gets a ticket of their own for it. `skip` is the agent the message
 *  already goes to, who needs no tag. Every other textarea attribute passes
 *  through. */
export function MentionBox<T extends Named & { color?: string | null }>({ agents, skip, value, onInput, onKeyDown, ...rest }: {
  agents: T[]; skip?: string | null; value: string; onInput: (v: string) => void; onKeyDown?: (e: KeyboardEvent) => void;
  class?: string; rows?: number; placeholder?: string; 'aria-label'?: string;
}) {
  const box = useRef<AreaHandle | null>(null);
  const [menu, setMenu] = useState<{ at: number; query: string } | null>(null);
  const [pick, setPick] = useState(0);
  const others = agents.filter((a) => a.id !== skip);
  const choices = menu ? mentionChoices(menu.query, others) : [];
  const tagged = mentionedAgents(value, others);
  const look = (text: string) => {
    const at = box.current?.caret() ?? null;
    setMenu(at === null ? null : mentionQuery(text, at));
    setPick(0);
  };
  const choose = (a: T) => {
    const el = box.current;
    if (!el || !menu) return;
    const head = `${value.slice(0, menu.at)}@${a.name} `;
    onInput(head + value.slice(el.caret() ?? value.length).replace(/^ /, ''));
    setMenu(null);
    requestAnimationFrame(() => { el.focus(); el.setCaret(head.length); });
  };
  const key = (e: KeyboardEvent) => {
    if (choices.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setPick((pick + (e.key === 'ArrowDown' ? 1 : choices.length - 1)) % choices.length); return; }
      if ((e.key === 'Enter' && !e.metaKey && !e.ctrlKey) || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); choose(choices[Math.min(pick, choices.length - 1)]); return; }
      // Escape closes the list of names, not the pop-up around it.
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setMenu(null); return; }
    }
    onKeyDown?.(e);
  };
  return (
    <span class="mbox">
      <Area
        {...rest} handle={box} value={value} aria-autocomplete="list" aria-expanded={choices.length > 0}
        onInput={(v) => { onInput(v); look(v); }} onKeyDown={key} onClick={() => look(value)} onBlur={() => setMenu(null)}
      />
      {choices.length > 0 && (
        <span class="mmenu" role="listbox" aria-label="Agents">
          {choices.map((a, i) => (
            // mousedown, so the box keeps its focus and its caret.
            <button type="button" key={a.id} role="option" aria-selected={i === pick} onMouseDown={(e) => { e.preventDefault(); choose(a); }} onMouseEnter={() => setPick(i)}>
              <Chip agent={a} size={22} />{a.name}
            </button>
          ))}
        </span>
      )}
      {tagged.length > 0 && <span class="mnote" role="status">Opens a ticket for {tagged.map((a) => a.name).join(', ')}.</span>}
    </span>
  );
}

/** A region whose height follows its content smoothly; when `k` changes the
 *  new content fades in (a tab's panel). */
export function Smooth({ k, end, children }: { k: string; /** Where it scrolls (a pinned pop-up), open at the newest end, as a conversation is read. */ end?: boolean; children: ComponentChildren }) {
  const inner = useRef<HTMLDivElement>(null);
  const toEnd = useRef(end);
  toEnd.current = end;
  const bottom = () => requestAnimationFrame(() => { const o = inner.current?.parentElement; if (o && toEnd.current) o.scrollTop = o.scrollHeight; });
  useLayoutEffect(() => { const o = inner.current?.parentElement; if (o) o.scrollTop = 0; bottom(); }, [k]);
  const [h, setH] = useState<number | null>(null);
  // Clipped only while it moves, so a menu inside can hang past the edge at rest.
  const [moving, setMoving] = useState(false);
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => { setH((was) => { const now = el.offsetHeight; if (was !== null && was !== now) setMoving(true); return now; }); bottom(); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div class={`smooth${moving ? ' moving' : ''}`} style={h === null ? undefined : { height: h }} onTransitionEnd={(e) => { if (e.target === e.currentTarget) { setMoving(false); bottom(); } }}>
      <div ref={inner} style={{ display: 'flow-root' }}><div class="smooth-in" key={k}>{children}</div></div>
    </div>
  );
}
