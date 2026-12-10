import { Node } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { useEffect, useId, useRef, useState } from 'react';
import { Pencil, Workflow } from 'lucide-react';
import { useT } from '../i18n';
import { cx } from '../components/ui';

/**
 * Diagrams written as text (Mermaid syntax: flowcharts, sequence, class, state,
 * Gantt, pie, mind maps…). Stored as the source text; rendered to SVG on screen.
 * Markdown and HTML exports keep a ```mermaid fence, so other tools can read it.
 */

export const DIAGRAM_SAMPLE = 'flowchart LR\n  Idea --> Draft --> Review\n  Review -->|changes| Draft\n  Review --> Done';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    diagram: { setDiagram: (source?: string) => ReturnType };
  }
}

type MermaidApi = typeof import('mermaid').default;
let mermaidPromise: Promise<MermaidApi> | null = null;
let mermaidTheme = '';
async function loadMermaid(dark: boolean): Promise<MermaidApi> {
  mermaidPromise ??= import('mermaid').then((m) => m.default);
  const mermaid = await mermaidPromise;
  const theme = dark ? 'dark' : 'default';
  if (theme !== mermaidTheme) {
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme, fontFamily: 'inherit', suppressErrorRendering: true });
    mermaidTheme = theme;
  }
  return mermaid;
}

let renderCounter = 0;
/** Renders Mermaid source to SVG markup, or throws with the parser's message. */
export async function renderDiagram(source: string, dark = false): Promise<string> {
  const mermaid = await loadMermaid(dark);
  const id = `noesis-diagram-${++renderCounter}`;
  try {
    const { svg } = await mermaid.render(id, source);
    return svg;
  } finally {
    document.getElementById(id)?.remove();
    document.getElementById('d' + id)?.remove();
  }
}

function useDark() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  useEffect(() => {
    const root = document.documentElement;
    const obs = new MutationObserver(() => setDark(root.classList.contains('dark')));
    obs.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  }, []);
  return dark;
}

function DiagramView({ node, updateAttributes, editor, selected }: NodeViewProps) {
  const t = useT();
  const source = String(node.attrs.source ?? '');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(source);
  const [svg, setSvg] = useState('');
  const [error, setError] = useState('');
  const dark = useDark();
  const labelId = useId();
  const area = useRef<HTMLTextAreaElement>(null);
  const shown = editing ? draft : source;

  useEffect(() => {
    let alive = true;
    const handle = setTimeout(
      () => {
        if (!shown.trim()) {
          setSvg('');
          setError('');
          return;
        }
        renderDiagram(shown, dark)
          .then((s) => alive && (setSvg(s), setError('')))
          .catch((e: unknown) => alive && setError(e instanceof Error ? e.message.split('\n').slice(0, 3).join(' ') : String(e)));
      },
      editing ? 300 : 0,
    );
    return () => {
      alive = false;
      clearTimeout(handle);
    };
  }, [shown, dark, editing]);

  useEffect(() => {
    if (editing) area.current?.focus();
  }, [editing]);

  const finish = () => {
    if (draft !== source) updateAttributes({ source: draft });
    setEditing(false);
  };

  return (
    <NodeViewWrapper data-type="diagram" className="my-3">
      <div contentEditable={false} className={cx('rounded-lg border border-line bg-elevated', selected && 'ring-2 ring-accent')}>
        <div className="flex items-center gap-2 border-b border-line px-3 py-1.5 text-xs text-muted">
          <Workflow className="size-3.5" />
          <span id={labelId} className="font-medium">
            {t('diagram.title')}
          </span>
          <span className="flex-1" />
          {editor.isEditable ? (
            editing ? (
              <button className="rounded px-1.5 py-0.5 hover:bg-hover" onClick={finish}>
                {t('common.done')}
              </button>
            ) : (
              <button
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-hover"
                onClick={() => {
                  setDraft(source);
                  setEditing(true);
                }}
              >
                <Pencil className="size-3" /> {t('common.edit')}
              </button>
            )
          ) : null}
        </div>
        {editing ? (
          <textarea
            ref={area}
            className="block w-full resize-y border-b border-line bg-inset px-3 py-2 font-mono text-[13px] outline-none"
            rows={Math.min(16, Math.max(4, draft.split('\n').length + 1))}
            value={draft}
            spellCheck={false}
            aria-label={t('diagram.source')}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
                e.preventDefault();
                finish();
              }
            }}
          />
        ) : null}
        <div className="overflow-auto px-3 py-3">
          {error ? (
            <p role="alert" className="text-xs text-danger">
              {t('diagram.error')} {error}
            </p>
          ) : null}
          {svg ? (
            <div role="img" aria-labelledby={labelId} className="flex justify-center [&_svg]:max-w-full" dangerouslySetInnerHTML={{ __html: svg }} />
          ) : !error ? (
            <p className="text-xs text-faint">{shown.trim() ? t('common.loading') : t('diagram.empty')}</p>
          ) : null}
        </div>
      </div>
    </NodeViewWrapper>
  );
}

export const Diagram = Node.create({
  name: 'diagram',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,
  addAttributes() {
    return { source: { default: '' } };
  },
  parseHTML() {
    return [
      {
        tag: 'pre',
        priority: 60,
        getAttrs: (el) => {
          const pre = el as HTMLElement;
          const code = pre.querySelector('code');
          const isDiagram = pre.getAttribute('data-type') === 'diagram' || !!code?.className.split(/\s+/).includes('language-mermaid');
          return isDiagram ? { source: (code ?? pre).textContent?.replace(/\n$/, '') ?? '' } : false;
        },
      },
    ];
  },
  renderHTML({ node }) {
    return ['pre', { 'data-type': 'diagram' }, ['code', { class: 'language-mermaid' }, String(node.attrs.source ?? '')]];
  },
  renderText({ node }) {
    return String(node.attrs.source ?? '');
  },
  addNodeView() {
    return ReactNodeViewRenderer(DiagramView);
  },
  addCommands() {
    return {
      setDiagram:
        (source = DIAGRAM_SAMPLE) =>
        ({ commands }) =>
          commands.insertContent({ type: this.name, attrs: { source } }),
    };
  },
});
