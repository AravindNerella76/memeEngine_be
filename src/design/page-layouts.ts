import type { GridSpec, LayoutConfiguration, MemeType } from '../types/meme.types';

/**
 * Ready-made layouts the Telugu meme pages use every day. Each one is only a STRUCTURE (where the pictures and the
 * text go); fonts, colours, shades and the logo still come from Settings, like every other meme.
 */
export interface PageLayout {
  id: string;
  name: string;
  /** One line for menus: what goes where. */
  description: string;
  memeType: MemeType;
  /** Exact number of subject pictures, or null when it is free (between minSlots and maxSlots, "done" to finish). */
  slots: number | null;
  minSlots: number;
  maxSlots: number;
  /** Which words to ask for. */
  headline: boolean;
  statement: boolean;
  /** One caption across each row (the first caption given in the row): ask for one caption per row. */
  rowCaptions: boolean;
  /** Two reaction pictures side by side under the pictures. */
  reactions: 1 | 2;
  /** The layout for `n` subject pictures. */
  layout(n: number): Partial<LayoutConfiguration>;
}

/** Rows of two pictures (the last row holds one when the count is odd). */
export function pairRows(n: number): GridSpec {
  const rows: GridSpec['rows'] = [];
  for (let left = n; left > 0; left -= 2) rows.push({ heightWeight: 1, slots: Array.from({ length: Math.min(2, left) }, () => ({ widthWeight: 1 })) });
  return { rows };
}

export const PAGE_LAYOUTS: PageLayout[] = [
  {
    id: 'three_band',
    name: 'Three across, text band',
    description: 'headline, 3 pictures side by side, the statement in a black band, reaction',
    memeType: 'trending_news',
    slots: 3,
    minSlots: 3,
    maxSlots: 3,
    headline: true,
    statement: true,
    rowCaptions: false,
    reactions: 1,
    layout: () => ({ arrangement: 'columns_3', statementBand: true, reactionHeightRatio: 0.3, preset: 'three_band' })
  },
  {
    id: 'feature_band',
    name: 'One big + two stacked, text band',
    description: 'headline, a tall picture on the left and 2 stacked on the right, the statement in a black band, reaction',
    memeType: 'trending_news',
    slots: 3,
    minSlots: 3,
    maxSlots: 3,
    headline: true,
    statement: true,
    rowCaptions: false,
    reactions: 1,
    layout: () => ({
      arrangement: 'custom_grid',
      grid: {
        direction: 'columns',
        rows: [
          { heightWeight: 1.1, slots: [{ widthWeight: 1 }] },
          { heightWeight: 1, slots: [{ widthWeight: 1.15 }, { widthWeight: 1 }] }
        ]
      },
      statementBand: true,
      reactionHeightRatio: 0.3,
      preset: 'feature_band'
    })
  },
  {
    id: 'two_reactions',
    name: 'Two pictures, two reactions',
    description: '2 pictures with the statement over them, then 2 reaction pictures side by side',
    memeType: 'trending_news',
    slots: 2,
    minSlots: 2,
    maxSlots: 2,
    headline: false,
    statement: true,
    rowCaptions: false,
    reactions: 2,
    layout: () => ({ arrangement: 'side_by_side', reactionHeightRatio: 0.3, preset: 'two_reactions' })
  },
  {
    id: 'two_captions',
    name: 'Two pictures with captions',
    description: '2 pictures side by side, each with its own caption, reaction',
    memeType: 'trending_news',
    slots: 2,
    minSlots: 2,
    maxSlots: 2,
    headline: false,
    statement: false,
    rowCaptions: false,
    reactions: 1,
    layout: () => ({ arrangement: 'side_by_side', preset: 'two_captions' })
  },
  {
    id: 'pair_rows',
    name: 'Pairs in rows, a caption per row',
    description: 'rows of 2 pictures (2 to 4 rows), one caption across each row, reaction',
    memeType: 'comparison',
    slots: null,
    minSlots: 2,
    maxSlots: 8,
    headline: false,
    statement: false,
    rowCaptions: true,
    reactions: 1,
    layout: n => ({ arrangement: 'custom_grid', grid: pairRows(n), rowCaptions: true, reactionHeightRatio: 0.3, preset: 'pair_rows' })
  }
];

/** What the studio needs to offer a page layout (the layout function stays on the server). */
export function pageLayoutSummary(p: PageLayout) {
  const { layout, ...rest } = p;
  // the share of the canvas this layout gives the reaction panel (the studio's size slider starts from it)
  return { ...rest, reactionHeightRatio: layout(p.slots || p.minSlots).reactionHeightRatio ?? null };
}

export function pageLayout(id: string | null | undefined): PageLayout | null {
  return (id && PAGE_LAYOUTS.find(p => p.id === id)) || null;
}
