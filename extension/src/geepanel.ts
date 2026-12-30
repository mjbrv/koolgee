/**
 * The Ask Gee panel: sign-in, the chat, proposed changes with their red and
 * green lines, and the allowance meter. Plain DOM; gee.ts decides what it
 * shows and what each button does.
 */
import { IDiffGap, IDiffLine, diffStats, foldDiff, statsLabel } from './geediff';
import { IAllowance, IChatSummary, IGeeStatus, meter, TranscriptItem, whenLabel } from './geechat';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function button(className: string, text: string, onClick: () => void): HTMLButtonElement {
  const node = el('button', className, text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

const svg = (body: string, size = 16): string =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true" fill="none" ` +
  `stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

/** A speech bubble with a spark: Gee's mark on buttons and the sidebar tab. */
export const GEE_ICON_BODY =
  '<path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"/>' +
  '<path d="M12 8.2l.9 1.9 1.9.9-1.9.9-.9 1.9-.9-1.9-1.9-.9 1.9-.9z"/>';
export const ICON_GEE = svg(GEE_ICON_BODY);
const ICON_SEND = svg('<path d="M5 12h13M13 6l6 6-6 6"/>');
const ICON_STOP = svg('<rect x="7" y="7" width="10" height="10" rx="1.5"/>');
const ICON_NEW = svg('<path d="M12 5v14M5 12h14"/>');
const ICON_CLOSE = svg('<path d="M6 6l12 12M18 6L6 18"/>', 12);
const ICON_PAST = svg('<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1L3.5 8.4"/><path d="M3.5 3.6v4.8h4.8"/><path d="M12 7.5V12l3 2"/>');
const ICON_TRASH = svg('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12h10l1-12M9 7V4h6v3"/>', 14);

// ---------------------------------------------------------------------------
// Replies never fetch anything by themselves

const data_image = /^data:image\//i;

/**
 * Reply HTML with nothing left that the browser would fetch without a click.
 *
 * A reply is written by an AI that has read the learner's notebook, files and
 * variables, and text in those can tell it what to write. An image address is
 * requested the moment it is drawn, so `![](https://somewhere/?what-it-read)`
 * would send that data off with no one pressing anything. Images that are not
 * embedded become their caption; players and frames are taken out.
 */
export function withoutRemoteMedia(html: string): string {
  // A parsed document that is not on the page loads nothing.
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const body = doc.body;
  for (const node of Array.from(
    body.querySelectorAll('img, picture, video, audio, source, track, iframe, embed, object, link, svg image')
  )) {
    if (node.tagName === 'IMG') {
      if (data_image.test(node.getAttribute('src') ?? '') && !node.hasAttribute('srcset')) {
        continue;
      }
      const alt = node.getAttribute('alt')?.trim();
      node.replaceWith(doc.createTextNode(alt ? `[image: ${alt}]` : '[image]'));
    } else {
      node.remove();
    }
  }
  for (const node of Array.from(body.querySelectorAll('[style], [background], [poster]'))) {
    if (/url\s*\(/i.test(node.getAttribute('style') ?? '')) {
      node.removeAttribute('style');
    }
    node.removeAttribute('background');
    node.removeAttribute('poster');
  }
  return body.innerHTML;
}

// ---------------------------------------------------------------------------
// Red and green lines

/** Draw a diff into `host`: removed lines red, added lines green, long same stretches folded. */
export function renderDiff(host: HTMLElement, lines: ReadonlyArray<IDiffLine>, fold = true): void {
  host.classList.add('kg-diff');
  host.replaceChildren();
  const rows: Array<IDiffLine | IDiffGap> = fold ? foldDiff(lines) : [...lines];
  for (const row of rows) {
    if (row.kind === 'gap') {
      host.append(el('div', 'kg-diff-gap', `\u22EF ${row.count} unchanged lines`));
      continue;
    }
    const line = el('div', `kg-diff-line kg-diff-${row.kind}`);
    const sign = row.kind === 'add' ? '+' : row.kind === 'del' ? '\u2212' : ' ';
    line.append(
      el('span', 'kg-diff-no', row.oldNo ? String(row.oldNo) : ''),
      el('span', 'kg-diff-no', row.newNo ? String(row.newNo) : ''),
      el('span', 'kg-diff-sign', sign),
      el('span', 'kg-diff-text', row.text || ' ')
    );
    // Screen readers get the word, not just the colour.
    if (row.kind !== 'same') {
      line.setAttribute('aria-label', `${row.kind === 'add' ? 'Added' : 'Removed'}: ${row.text}`);
    }
    host.append(line);
  }
  if (!rows.length) {
    host.append(el('div', 'kg-diff-gap', '(empty)'));
  }
}

export type Decision = 'accept' | 'reject' | 'cancel';

export interface IProposalSpec {
  /** "Change to cell 3", "New cell", "Run cell 2"… */
  title: string;
  /** Gee's one-line reason, when it gave one. */
  summary?: string;
  lines: IDiffLine[];
  /** A proposal to run code shows the code plain, with no counts. */
  plain?: boolean;
  acceptLabel: string;
  rejectLabel: string;
  /** Shown beside the title; jumps to the cell. */
  onLocate?: () => void;
}

/** A proposed change waiting for the learner: a card, and its answer. */
export class Proposal {
  readonly node: HTMLElement;
  readonly decided: Promise<Decision>;

  constructor(readonly spec: IProposalSpec) {
    this.decided = new Promise(resolve => (this.resolve = resolve));
    this.node = this.card(true);
  }

  /** A second card for the same proposal (the one on the cell itself). */
  card(inChat = false): HTMLElement {
    const { spec } = this;
    const card = el('div', 'kg-gee-proposal');
    const head = el('div', 'kg-gee-proposal-head');
    const title = el('span', 'kg-gee-proposal-title', spec.title);
    head.append(title);
    if (!spec.plain) {
      const stats = diffStats(spec.lines);
      const counts = el('span', 'kg-gee-proposal-stats');
      if (stats.added) {
        counts.append(el('span', 'kg-diff-count-add', `+${stats.added}`));
      }
      if (stats.removed) {
        counts.append(el('span', 'kg-diff-count-del', `\u2212${stats.removed}`));
      }
      counts.setAttribute('aria-label', statsLabel(stats));
      head.append(counts);
    }
    if (inChat && spec.onLocate) {
      const locate = button('kg-gee-link', 'Show in notebook', spec.onLocate);
      head.append(locate);
    }
    card.append(head);
    if (spec.summary) {
      card.append(el('p', 'kg-gee-proposal-summary', spec.summary));
    }
    const diff = el('div', '');
    renderDiff(diff, spec.lines, !spec.plain);
    card.append(diff);
    const row = el('div', 'kg-gee-proposal-actions');
    row.append(
      button('kg-gee-accept', spec.acceptLabel, () => this.settle('accept')),
      button('kg-gee-reject', spec.rejectLabel, () => this.settle('reject'))
    );
    card.append(row);
    // Inside a notebook, keys and focus belong to the card, not the cell under it.
    card.addEventListener('keydown', event => event.stopPropagation());
    card.addEventListener('focusin', event => event.stopPropagation());
    card.addEventListener('dblclick', event => event.stopPropagation());
    this.cards.push({ card, row });
    if (this.answer) {
      this.close(card, row);
    }
    return card;
  }

  get pending(): boolean {
    return this.answer === null;
  }

  settle(answer: Decision): void {
    if (this.answer) {
      return;
    }
    this.answer = answer;
    for (const { card, row } of this.cards) {
      this.close(card, row);
    }
    this.resolve(answer);
  }

  private close(card: HTMLElement, row: HTMLElement): void {
    const words = { accept: '\u2713 Accepted', reject: '\u2715 Rejected', cancel: 'Not decided' };
    card.dataset.answer = this.answer!;
    row.replaceChildren(el('span', 'kg-gee-proposal-answer', words[this.answer!]));
    // The card on the cell has done its job; the one in the chat stays as the record.
    if (card !== this.node) {
      card.remove();
    }
  }

  private resolve!: (answer: Decision) => void;
  private answer: Decision | null = null;
  private readonly cards: Array<{ card: HTMLElement; row: HTMLElement }> = [];
}

// ---------------------------------------------------------------------------
// The panel

export interface ISignInFields {
  email: string;
  password: string;
  name: string;
  code: string;
}

export interface IGeeActions {
  send(text: string): void;
  stop(): void;
  newChat(): void;
  /** Resolves to a message for the learner when it did not work, else null. */
  signIn(mode: 'login' | 'signup', fields: ISignInFields): Promise<string | null>;
  signOut(): void;
  pickModel(key: string): void;
  detachCell(): void;
  refresh(): void;
  /** Turn Markdown into the reply shown in `host`; resolves once it is drawn. */
  renderMarkdown(host: HTMLElement, text: string): Promise<void>;
  /** The chats saved on this computer, newest first; null when they could not be read. */
  listChats(): Promise<IChatSummary[] | null>;
  /** Show a saved chat in place of the current one. Resolves to false when it could not be opened. */
  openChat(id: string): Promise<boolean>;
  /** Delete a saved chat; resolves to the list that is left, or null when it did not work. */
  deleteChat(id: string): Promise<IChatSummary[] | null>;
}

/** One reply from Gee as it is written. */
export interface IReplyView {
  text(delta: string): void;
  /** A small line such as "Read 2 cells". */
  note(label: string): void;
  proposal(proposal: Proposal): void;
  /** No more text is coming. */
  done(): void;
}

export class GeeView {
  readonly node: HTMLElement;

  constructor(private readonly actions: IGeeActions) {
    this.node = el('div', 'kg-gee');
    this.node.addEventListener('keydown', event => event.stopPropagation());

    const head = el('div', 'kg-gee-head');
    const title = el('div', 'kg-gee-title');
    title.innerHTML = ICON_GEE;
    title.append(el('span', '', 'Ask Gee'));
    this.model = el('select', 'kg-gee-model');
    this.model.title = 'Which AI answers';
    this.model.setAttribute('aria-label', 'Which AI answers');
    this.model.addEventListener('change', () => actions.pickModel(this.model.value));
    this.fresh = button('kg-gee-icon-button', '', () => actions.newChat());
    this.fresh.innerHTML = ICON_NEW;
    this.fresh.title = 'New chat';
    this.fresh.setAttribute('aria-label', 'New chat');
    this.past = button('kg-gee-icon-button kg-gee-past-button', '', () => this.showPast(!this.pastOpen));
    this.past.innerHTML = ICON_PAST;
    this.past.title = 'Past chats';
    this.past.setAttribute('aria-label', 'Past chats');
    this.past.setAttribute('aria-pressed', 'false');
    head.append(title, this.model, this.past, this.fresh);
    this.pastBox = el('div', 'kg-gee-past');

    this.body = el('div', 'kg-gee-body');
    this.log = el('div', 'kg-gee-log');
    this.log.setAttribute('role', 'log');
    this.log.setAttribute('aria-live', 'polite');

    // What the next question is about.
    this.about = el('div', 'kg-gee-about');

    const form = el('div', 'kg-gee-form');
    this.input = el('textarea', 'kg-gee-input');
    this.input.rows = 1;
    this.input.placeholder = 'Ask about this notebook…';
    this.input.setAttribute('aria-label', 'Your question for Gee');
    this.input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        this.submit();
      }
    });
    this.input.addEventListener('input', () => this.grow());
    this.go = button('kg-gee-send', '', () => (this.busy ? actions.stop() : this.submit()));
    form.append(this.input, this.go);

    this.foot = el('div', 'kg-gee-foot');
    this.account = el('div', 'kg-gee-account');

    this.node.append(head, this.body, this.account);
    this.setBusy(false);
  }

  // ---- what is shown ------------------------------------------------------

  /** Draw the panel for this account state. `null` means "still finding out". */
  setStatus(status: IGeeStatus | null, model: string): void {
    this.status = status;
    this.account.replaceChildren();
    this.model.hidden = true;
    this.fresh.hidden = true;
    this.past.hidden = true;
    if (!status?.signedIn) {
      this.showPast(false);
    }
    if (!status) {
      this.body.replaceChildren(el('p', 'kg-gee-empty', 'One moment…'));
      return;
    }
    if (!status.configured) {
      const box = el('div', 'kg-gee-empty');
      box.append(
        el('p', 'kg-gee-empty-title', 'Ask Gee is not set up here yet'),
        el(
          'p',
          '',
          'Gee is the AI helper for your notebooks. This copy of koolGee has not been told where the Gee service is.'
        )
      );
      this.body.replaceChildren(box);
      return;
    }
    if (!status.signedIn) {
      this.body.replaceChildren(this.signInForm());
      return;
    }
    // Signed in: the chat.
    if (this.log.parentElement !== this.body) {
      const form = this.input.parentElement!;
      this.body.replaceChildren(this.log, this.pastBox, this.about, form, this.foot);
    }
    this.fresh.hidden = false;
    this.past.hidden = false;
    const models = status.models ?? [];
    this.model.replaceChildren(
      ...models.map(m => {
        const option = el('option', '', m.label);
        option.value = m.key;
        return option;
      })
    );
    this.model.value = model;
    this.model.hidden = models.length < 2;
    if (!this.log.childElementCount) {
      this.welcome();
    }
    if (status.allowance) {
      this.setAllowance(status.allowance);
    }
    if (status.offline) {
      this.foot.replaceChildren(
        el('span', 'kg-gee-meter-label', 'Could not reach Ask Gee.'),
        button('kg-gee-link', 'Try again', () => this.actions.refresh())
      );
    }
    const who = el('span', 'kg-gee-who', status.user?.email ?? '');
    who.title = status.user?.email ?? '';
    const plan = el('span', 'kg-gee-plan', status.user?.plan_label ?? '');
    this.account.append(who, plan);
    if (status.upgrade_url) {
      const more = el('a', 'kg-gee-link', 'Get more');
      more.href = status.upgrade_url;
      more.target = '_blank';
      more.rel = 'noopener';
      this.account.append(more);
    }
    this.account.append(button('kg-gee-link', 'Sign out', () => this.actions.signOut()));
  }

  setAllowance(allowance: IAllowance): void {
    const m = meter(allowance);
    const bar = el('div', 'kg-gee-meter');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-valuenow', String(m.percent));
    bar.setAttribute('aria-label', m.label);
    const fill = el('div', 'kg-gee-meter-fill');
    fill.style.width = `${m.percent}%`;
    bar.append(fill);
    bar.classList.toggle('kg-gee-meter-low', m.low);
    this.foot.replaceChildren(bar, el('span', 'kg-gee-meter-label', m.label));
  }

  setBusy(busy: boolean): void {
    this.busy = busy;
    this.go.innerHTML = busy ? ICON_STOP : ICON_SEND;
    this.go.title = busy ? 'Stop' : 'Send (Enter)';
    this.go.setAttribute('aria-label', busy ? 'Stop' : 'Send');
    this.go.classList.toggle('kg-gee-stop', busy);
    this.node.classList.toggle('kg-gee-busy', busy);
  }

  /** The chips over the input: the open notebook, and the cell the question is about. */
  setAbout(notebook: string | null, cell: string | null): void {
    this.about.replaceChildren();
    if (notebook) {
      const chip = el('span', 'kg-gee-chip', notebook);
      chip.title = `Gee can see ${notebook}`;
      this.about.append(chip);
    } else {
      this.about.append(el('span', 'kg-gee-chip kg-gee-chip-none', 'No notebook open'));
    }
    if (cell) {
      const chip = el('span', 'kg-gee-chip kg-gee-chip-cell', cell);
      chip.title = 'Your question is about this cell';
      const drop = button('kg-gee-chip-drop', '', () => this.actions.detachCell());
      drop.innerHTML = ICON_CLOSE;
      drop.title = 'Ask about the whole notebook instead';
      drop.setAttribute('aria-label', `Stop asking about ${cell}`);
      chip.append(drop);
      this.about.append(chip);
    }
    this.input.placeholder = cell ? `Ask about ${cell.toLowerCase()}…` : 'Ask about this notebook…';
  }

  // ---- the conversation ---------------------------------------------------

  clear(keepList = false): void {
    if (!keepList) {
      this.showPast(false);
    }
    this.log.replaceChildren();
    this.welcome();
  }

  /** Which saved chat is the one on screen (marked in the list). */
  setCurrentChat(id: string): void {
    this.currentChat = id;
  }

  /** Draw a saved chat again, as it looked when it was saved. */
  restore(items: ReadonlyArray<TranscriptItem>): void {
    this.showPast(false);
    this.log.replaceChildren();
    this.drawing = [];
    let reply: IReplyView | null = null;
    const end = () => {
      reply?.done();
      reply = null;
    };
    for (const item of items) {
      if (item.kind === 'user') {
        end();
        this.addUser(item.text, item.cell ?? null);
      } else if (item.kind === 'notice') {
        end();
        this.addNotice(item.level, item.text);
      } else {
        reply ??= this.startReply();
        if (item.kind === 'text') {
          reply.text(item.text);
        } else if (item.kind === 'note') {
          reply.note(item.text);
        } else {
          // The change was decided back then; the card is the record of it.
          const proposal = new Proposal({
            title: item.title,
            summary: item.summary,
            plain: item.plain,
            lines: item.lines,
            acceptLabel: '',
            rejectLabel: ''
          });
          proposal.settle(item.answer ?? 'cancel');
          reply.proposal(proposal);
        }
      }
    }
    end();
    if (!this.log.childElementCount) {
      this.welcome();
    }
    this.toEnd(true);
    // Replies get their full height only once their Markdown is drawn.
    const newest = this.log.lastElementChild;
    void Promise.all(this.drawing).then(() => {
      if (this.log.lastElementChild === newest) {
        this.toEnd(true);
      }
    });
  }

  // ---- past chats ---------------------------------------------------------

  /** Show the list of saved chats in place of the chat, or go back to the chat. */
  showPast(open: boolean): void {
    if (open === this.pastOpen) {
      return;
    }
    this.pastOpen = open;
    this.node.classList.toggle('kg-gee-past-open', open);
    this.past.setAttribute('aria-pressed', String(open));
    this.past.title = open ? 'Back to the chat' : 'Past chats';
    if (!open) {
      this.pastBox.replaceChildren();
      return;
    }
    this.drawPast('loading');
    const drawn = this.pastDrawn;
    void this.actions.listChats().then(chats => {
      // An answer that comes after a newer list (a chat was deleted meanwhile) is out of date.
      if (this.pastOpen && this.pastDrawn === drawn) {
        this.drawPast(chats);
      }
    });
  }

  private drawPast(chats: IChatSummary[] | null | 'loading', problem?: string): void {
    this.pastDrawn++;
    const head = el('div', 'kg-gee-past-head');
    head.append(
      el('span', 'kg-gee-past-title', 'Past chats'),
      button('kg-gee-link', 'Back to chat', () => this.showPast(false))
    );
    const list = el('div', 'kg-gee-past-list');
    if (problem) {
      const line = el('p', 'kg-gee-problem', problem);
      line.setAttribute('role', 'alert');
      list.append(line);
    }
    if (chats === 'loading') {
      list.append(el('p', 'kg-gee-past-empty', 'One moment\u2026'));
    } else if (!chats) {
      list.append(el('p', 'kg-gee-past-empty', 'Your past chats could not be read.'));
    } else if (!chats.length) {
      list.append(el('p', 'kg-gee-past-empty', 'No past chats yet. Each chat is saved when Gee finishes a reply.'));
    } else {
      for (const chat of chats) {
        list.append(this.pastRow(chat, chats));
      }
    }
    this.pastBox.replaceChildren(
      head,
      list,
      el('p', 'kg-gee-past-where', 'Chats are saved on this computer only.')
    );
  }

  private pastRow(chat: IChatSummary, chats: IChatSummary[]): HTMLElement {
    const row = el('div', 'kg-gee-past-row');
    const current = chat.id === this.currentChat;
    row.classList.toggle('kg-gee-past-current', current);
    const open = button('kg-gee-past-open-chat', '', () => {
      open.disabled = true;
      void this.actions.openChat(chat.id).then(ok => {
        if (!ok && this.pastOpen) {
          this.drawPast(chats, 'That chat could not be opened.');
        }
      });
    });
    const when = whenLabel(chat.updated);
    const about = [chat.notebook, current ? 'Open now' : when].filter(Boolean).join(' \u00B7 ');
    open.append(el('span', 'kg-gee-past-name', chat.title), el('span', 'kg-gee-past-about', about));
    const drop = button('kg-gee-icon-button kg-gee-past-delete', '', () => {
      // Deleting cannot be undone, so it takes a second press.
      const ask = el('div', 'kg-gee-past-row kg-gee-past-confirm');
      const yes = button('kg-gee-reject kg-gee-past-yes', 'Delete', () => {
        yes.disabled = true;
        void this.actions.deleteChat(chat.id).then(left => {
          if (this.pastOpen) {
            this.drawPast(left ?? chats, left ? undefined : 'That chat could not be deleted.');
          }
        });
      });
      const no = button('kg-gee-link', 'Keep', () => {
        ask.replaceWith(row);
        drop.focus();
      });
      ask.append(el('span', 'kg-gee-past-question', `Delete \u201C${chat.title}\u201D?`), yes, no);
      row.replaceWith(ask);
      no.focus();
    });
    drop.innerHTML = ICON_TRASH;
    drop.title = 'Delete this chat';
    drop.setAttribute('aria-label', `Delete chat: ${chat.title}`);
    row.append(open, drop);
    return row;
  }

  addUser(text: string, cell: string | null): void {
    // A question asked from a cell while the list is open: show the chat it goes to.
    this.showPast(false);
    this.dropWelcome();
    const row = el('div', 'kg-gee-msg kg-gee-user');
    if (cell) {
      row.append(el('span', 'kg-gee-chip kg-gee-chip-cell', cell));
    }
    row.append(el('div', 'kg-gee-bubble', text));
    this.log.append(row);
    this.toEnd(true);
  }

  startReply(): IReplyView {
    this.dropWelcome();
    const row = el('div', 'kg-gee-msg kg-gee-reply');
    const wait = el('div', 'kg-gee-typing');
    wait.append(el('span', ''), el('span', ''), el('span', ''));
    wait.setAttribute('aria-label', 'Gee is thinking');
    row.append(wait);
    this.log.append(row);
    this.toEnd(true);

    let prose: HTMLElement | null = null;
    let written = '';
    let queued = 0;
    const draw = () => {
      queued = 0;
      if (prose) {
        this.drawing.push(this.actions.renderMarkdown(prose, written));
        this.toEnd();
      }
    };
    const flush = () => {
      if (queued) {
        window.clearTimeout(queued);
        draw();
      }
    };
    return {
      text: delta => {
        if (!prose) {
          prose = el('div', 'kg-gee-prose');
          written = '';
          row.insertBefore(prose, wait);
        }
        written += delta;
        // Markdown is drawn again as it grows, a few times a second at most.
        queued ||= window.setTimeout(draw, 120);
      },
      note: label => {
        flush();
        prose = null;
        row.insertBefore(el('div', 'kg-gee-note', label), wait);
        this.toEnd();
      },
      proposal: proposal => {
        flush();
        prose = null;
        row.insertBefore(proposal.node, wait);
        this.toEnd(true);
      },
      done: () => {
        flush();
        wait.remove();
        // A reply that never got a word (refused, stopped at once) leaves no empty row.
        if (!row.childElementCount) {
          row.remove();
        }
      }
    };
  }

  /** A line from the app itself: a limit reached, an error, "stopped". */
  addNotice(kind: 'info' | 'error' | 'limit', text: string, link?: { label: string; href: string }): void {
    this.dropWelcome();
    const box = el('div', `kg-gee-notice kg-gee-notice-${kind}`, text);
    box.setAttribute('role', kind === 'info' ? 'status' : 'alert');
    if (link?.href) {
      const a = el('a', 'kg-gee-link', link.label);
      a.href = link.href;
      a.target = '_blank';
      a.rel = 'noopener';
      box.append(' ', a);
    }
    this.log.append(box);
    this.toEnd(true);
  }

  focusInput(text?: string): void {
    this.showPast(false);
    if (text !== undefined) {
      this.input.value = text;
      this.grow();
    }
    this.input.focus();
  }

  // ---- inside -------------------------------------------------------------

  private submit(): void {
    const text = this.input.value.trim();
    if (!text || this.busy) {
      return;
    }
    this.input.value = '';
    this.grow();
    this.actions.send(text);
  }

  private grow(): void {
    this.input.style.height = 'auto';
    this.input.style.height = `${Math.min(160, this.input.scrollHeight + 2)}px`;
  }

  /** Keep the newest line in view, unless the reader scrolled up to read. */
  private toEnd(force = false): void {
    const log = this.log;
    if (force || log.scrollHeight - log.scrollTop - log.clientHeight < 80) {
      log.scrollTop = log.scrollHeight;
    }
  }

  private welcome(): void {
    const box = el('div', 'kg-gee-welcome');
    const name = this.status?.user?.name?.trim().split(/\s+/)[0];
    box.append(
      el('p', 'kg-gee-welcome-title', name ? `Hi ${name}, I'm Gee.` : "Hi, I'm Gee."),
      el('p', '', 'I can see the notebook you have open. Ask me to explain it, fix an error, or write code with you.')
    );
    const ideas = el('div', 'kg-gee-ideas');
    for (const idea of [
      'Explain this notebook step by step',
      'Add a cell that plots the results',
      'Write a new notebook that practises loops'
    ]) {
      ideas.append(button('kg-gee-idea', idea, () => this.focusInput(idea)));
    }
    box.append(ideas);
    this.log.append(box);
  }

  private dropWelcome(): void {
    this.log.querySelector('.kg-gee-welcome')?.remove();
  }

  private signInForm(): HTMLElement {
    let mode: 'login' | 'signup' = 'login';
    const box = el('form', 'kg-gee-signin');
    box.noValidate = true;
    const title = el('p', 'kg-gee-empty-title', '');
    const lead = el('p', 'kg-gee-signin-lead', '');
    const field = (label: string, type: string, autocomplete: string): [HTMLLabelElement, HTMLInputElement] => {
      const wrap = el('label', 'kg-gee-field');
      const input = el('input', 'kg-gee-text');
      input.type = type;
      input.autocomplete = autocomplete as AutoFill;
      wrap.append(el('span', '', label), input);
      return [wrap, input];
    };
    const [nameRow, name] = field('Your name', 'text', 'name');
    const [emailRow, email] = field('Email', 'email', 'email');
    const [passRow, password] = field('Password', 'password', 'current-password');
    const [codeRow, code] = field('Sign-up code (if you were given one)', 'text', 'off');
    const problem = el('p', 'kg-gee-problem');
    problem.setAttribute('role', 'alert');
    const submit = el('button', 'kg-gee-accept', '');
    submit.type = 'submit';
    const swap = button('kg-gee-link', '', () => {
      mode = mode === 'login' ? 'signup' : 'login';
      draw();
    });
    const draw = () => {
      const signup = mode === 'signup';
      title.textContent = signup ? 'Create your Ask Gee account' : 'Sign in to Ask Gee';
      lead.textContent = signup
        ? 'A free account comes with a weekly allowance of questions.'
        : 'Gee is the AI helper for your notebooks.';
      nameRow.hidden = codeRow.hidden = !signup;
      password.autocomplete = signup ? 'new-password' : 'current-password';
      submit.textContent = signup ? 'Create account' : 'Sign in';
      swap.textContent = signup ? 'I already have an account' : 'Create an account';
      problem.textContent = '';
    };
    box.addEventListener('submit', event => {
      event.preventDefault();
      if (submit.disabled) {
        return;
      }
      if (!email.value.trim() || !password.value) {
        problem.textContent = 'Fill in your email and a password.';
        return;
      }
      submit.disabled = true;
      problem.textContent = '';
      void this.actions
        .signIn(mode, {
          email: email.value,
          password: password.value,
          name: name.value,
          code: code.value
        })
        .then(message => {
          submit.disabled = false;
          if (message) {
            problem.textContent = message;
          }
        });
    });
    box.append(title, lead, nameRow, emailRow, passRow, codeRow, problem, submit, swap);
    draw();
    return box;
  }

  private status: IGeeStatus | null = null;
  private busy = false;
  private readonly body: HTMLElement;
  private readonly log: HTMLElement;
  private readonly about: HTMLElement;
  private readonly input: HTMLTextAreaElement;
  private readonly go: HTMLButtonElement;
  private readonly foot: HTMLElement;
  private readonly account: HTMLElement;
  private readonly model: HTMLSelectElement;
  private readonly fresh: HTMLButtonElement;
  private readonly past: HTMLButtonElement;
  private readonly pastBox: HTMLElement;
  private pastOpen = false;
  /** Counts what the list has shown, to tell a late answer from a current one. */
  private pastDrawn = 0;
  /** The Markdown being drawn for the replies on screen. */
  private drawing: Array<Promise<void>> = [];
  private currentChat = '';
}
