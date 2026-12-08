import { useMemo, useState } from 'react';
import { repos, useApp } from '../../app/state';
import { reportError } from '../../app/services';
import { useT, type MessageKey } from '../../i18n';
import { Button, Modal } from '../../components/ui';
import { Markdown } from '../ai/AiPreview';
import { daysUntil, normalizeReviews, reviewCard, type CardReview, type ReviewGrade } from '../../core/spaced-repetition';
import { buildStudyQueue, MAX_NEW_PER_SESSION, type StudyCard } from '../../core/study-queue';
import type { NotebookNote } from '../../core/types';

const GRADES: { grade: ReviewGrade; label: MessageKey; variant: 'ghost' | 'secondary' | 'primary' }[] = [
  { grade: 'again', label: 'nb.review.again', variant: 'ghost' },
  { grade: 'hard', label: 'nb.review.hard', variant: 'secondary' },
  { grade: 'good', label: 'nb.review.good', variant: 'primary' },
  { grade: 'easy', label: 'nb.review.easy', variant: 'secondary' },
];

export interface FlashcardStudyCardProps {
  card: StudyCard | undefined;
  review: CardReview | undefined;
  now: number;
  flipped: boolean;
  onFlip: () => void;
  onGrade: (grade: ReviewGrade) => void;
  nextDueAt: number | null;
}

export function FlashcardStudyCard({ card, review, now, flipped, onFlip, onGrade, nextDueAt }: FlashcardStudyCardProps) {
  const t = useT();
  if (!card) {
    return (
      <div role="status" className="flex min-h-56 w-full max-w-lg flex-col items-center justify-center gap-1 rounded-2xl border border-dashed border-line p-8 text-center">
        <div className="text-sm font-medium">{t('nb.review.done')}</div>
        {nextDueAt !== null && <div className="text-xs text-muted">{t('nb.review.next', { date: new Date(nextDueAt).toLocaleDateString() })}</div>}
      </div>
    );
  }
  return (
    <>
      <button
        type="button"
        onClick={onFlip}
        className="flex min-h-56 w-full max-w-lg items-center justify-center rounded-2xl border border-line bg-gradient-to-br from-accent-soft to-elevated p-8 text-center text-lg shadow-soft"
        aria-label={t('nb.flip')}
        aria-pressed={flipped}
      >
        {flipped ? <Markdown text={card.back} /> : <span className="font-semibold">{card.front}</span>}
      </button>
      <span className="sr-only" role="status">
        {t(flipped ? 'nb.cardSide.back' : 'nb.cardSide.front')}
      </span>
      {flipped ? (
        <div role="group" aria-label={t('nb.review.rate')} className="flex flex-wrap items-center justify-center gap-2">
          {GRADES.map((g) => {
            const due = reviewCard(review, g.grade, now).due;
            return (
              <Button key={g.grade} size="sm" variant={g.variant} onClick={() => onGrade(g.grade)}>
                {t(g.label)}
                <span className="ml-1 text-xs opacity-70">{g.grade === 'again' ? t('nb.review.soon') : t('nb.review.days', { n: daysUntil(due, now) })}</span>
              </Button>
            );
          })}
        </div>
      ) : (
        <div className="text-sm text-muted">{t('nb.review.hint')}</div>
      )}
    </>
  );
}

export type WorkspaceFlashcardNote = NotebookNote & { notebook_title: string };

export function StudyDialog({
  initialNotes,
  onClose,
}: {
  initialNotes: WorkspaceFlashcardNote[];
  onClose: () => void;
}) {
  const t = useT();
  const bump = useApp((s) => s.bump);
  const [notes, setNotes] = useState<WorkspaceFlashcardNote[]>(initialNotes);
  const [now, setNow] = useState(() => Date.now());
  const [newBudget, setNewBudget] = useState(MAX_NEW_PER_SESSION);
  const [flipped, setFlipped] = useState(false);

  const queue = useMemo(() => buildStudyQueue(notes, now, newBudget), [notes, now, newBudget]);
  const current = queue.cards[0];

  const sourceLabel = current
    ? current.notebookTitle && current.noteTitle
      ? `${current.notebookTitle} · ${current.noteTitle}`
      : current.notebookTitle || current.noteTitle
    : '';

  const grade = async (g: ReviewGrade) => {
    if (!current) return;
    const target = notes.find((n) => n.id === current.noteId);
    if (!target) return;
    const rawCards = Array.isArray(target.data.cards) ? target.data.cards : [];
    const prevReviews = normalizeReviews(target.data.reviews, rawCards.length);
    const at = Date.now();
    const updatedReviews = { ...prevReviews, [String(current.cardIndex)]: reviewCard(prevReviews[String(current.cardIndex)], g, at) };
    const updatedData = { ...target.data, reviews: updatedReviews };
    setNotes((prev) => prev.map((n) => (n.id === target.id ? { ...n, data: updatedData } : n)));
    if (current.isNew) setNewBudget((b) => Math.max(0, b - 1));
    setNow(at);
    setFlipped(false);
    await repos().notebooks.updateNote(target.id, { data: updatedData });
    bump();
  };

  return (
    <Modal
      open
      onClose={onClose}
      width={680}
      title={t('home.study.title')}
      footer={
        <Button variant="ghost" onClick={onClose}>
          {t('common.close')}
        </Button>
      }
    >
      <div className="flex flex-col items-center gap-4">
        {current && (
          <div className="flex w-full max-w-lg items-center justify-between gap-2 text-xs text-muted">
            <span className="truncate">{sourceLabel}</span>
            <span role="status" className="shrink-0">{t('home.study.remaining', { n: queue.counts.due })}</span>
          </div>
        )}
        <FlashcardStudyCard
          card={current?.card}
          review={current?.review}
          now={now}
          flipped={flipped}
          onFlip={() => setFlipped((f) => !f)}
          onGrade={(g) => void grade(g).catch(reportError)}
          nextDueAt={queue.nextDueAt}
        />
      </div>
    </Modal>
  );
}
