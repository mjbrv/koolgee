import {
  buildContext,
  cellInFull,
  clip,
  clipEnd,
  IAllowance,
  IMessage,
  inputProblem,
  MAX_CELLS_CHARS,
  meter,
  notebookOverview,
  OVERVIEW_CELL_CHARS,
  parseEvents,
  readCells,
  chatTitle,
  CHAT_TITLE_CHARS,
  cleanMessages,
  cleanTranscript,
  newChatId,
  whenLabel,
  targetCellId,
  resetLabel,
  safePath,
  toolLabel,
  unanswered,
  userMessage,
  userWords
} from '../src/geechat';
import { diffLines, diffStats, foldDiff, statsLabel } from '../src/geediff';

const kinds = (a: string, b: string) => diffLines(a, b).map(l => `${l.kind[0]}:${l.text}`);

describe('diffLines', () => {
  test('one changed line shows as removed then added', () => {
    expect(kinds('a\nb\nc', 'a\nB\nc')).toEqual(['s:a', 'd:b', 'a:B', 's:c']);
  });

  test('line numbers follow each side', () => {
    const lines = diffLines('a\nb\nc', 'a\nx\ny\nc');
    expect(lines.map(l => [l.oldNo, l.newNo])).toEqual([
      [1, 1],
      [2, undefined],
      [undefined, 2],
      [undefined, 3],
      [3, 4]
    ]);
  });

  test('added and removed lines in the middle keep what is shared', () => {
    expect(kinds('import os\nx = 1\nprint(x)', 'import os\nimport sys\nx = 1\nprint(x, sys)')).toEqual([
      's:import os',
      'a:import sys',
      's:x = 1',
      'd:print(x)',
      'a:print(x, sys)'
    ]);
  });

  test('empty sides', () => {
    expect(kinds('', 'a\nb')).toEqual(['a:a', 'a:b']);
    expect(kinds('a\nb', '')).toEqual(['d:a', 'd:b']);
    expect(kinds('', '')).toEqual([]);
    expect(kinds('same', 'same')).toEqual(['s:same']);
  });

  test('a blank line is a line', () => {
    expect(kinds('a\n\nb', 'a\nb')).toEqual(['s:a', 'd:', 's:b']);
  });

  test('stats and their label', () => {
    const stats = diffStats(diffLines('a\nb\nc', 'a\nB\nc\nd'));
    expect(stats).toEqual({ added: 2, removed: 1 });
    expect(statsLabel(stats)).toBe('+2 \u22121');
    expect(statsLabel({ added: 0, removed: 0 })).toBe('no changes');
  });
});

describe('foldDiff', () => {
  const many = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `line ${from + i}`);

  test('long unchanged stretches become gaps around the change', () => {
    const before = [...many(10), 'old', ...many(10, 11)].join('\n');
    const after = [...many(10), 'new', ...many(10, 11)].join('\n');
    const folded = foldDiff(diffLines(before, after), 2);
    expect(folded.map(r => (r.kind === 'gap' ? `gap ${r.count}` : `${r.kind[0]}:${r.text}`))).toEqual([
      'gap 8',
      's:line 9',
      's:line 10',
      'd:old',
      'a:new',
      's:line 11',
      's:line 12',
      'gap 8'
    ]);
  });

  test('a single hidden line is shown rather than folded', () => {
    const folded = foldDiff(diffLines('a\nb\nc\nd\ne', 'A\nb\nc\nd\nE'), 1);
    expect(folded.every(r => r.kind !== 'gap')).toBe(true);
    expect(folded).toHaveLength(7);
  });

  test('nothing changed: everything is shown', () => {
    expect(foldDiff(diffLines(many(20).join('\n'), many(20).join('\n')))).toHaveLength(20);
  });
});

describe('parseEvents', () => {
  test('takes whole events and keeps the unfinished tail', () => {
    const first = parseEvents('data: {"type":"text","text":"Hi"}\n\ndata: {"type":"te');
    expect(first.events).toEqual([{ type: 'text', text: 'Hi' }]);
    const second = parseEvents(first.rest + 'xt","text":" there"}\n\n');
    expect(second.events).toEqual([{ type: 'text', text: ' there' }]);
    expect(second.rest).toBe('');
  });

  test('skips what is not an event', () => {
    expect(parseEvents(': ping\n\ndata: not json\n\ndata: {"no":"type"}\n\n').events).toEqual([]);
    expect(parseEvents('data: {"type":"text","text":"a"}\r\n\r\n').events).toHaveLength(1);
  });
});

describe('notebook context', () => {
  const nb = {
    path: 'lessons/01.ipynb',
    cells: [
      { id: 'a1', type: 'markdown', source: '# Title' },
      { id: 'b2', type: 'code', source: 'x = 1\nprint(x)', output: '1' },
      { id: 'c3', type: 'code', source: 'total = ...', exercise: 'Make total 15' }
    ]
  };

  test('lists every cell with its number and id', () => {
    const text = notebookOverview(nb);
    expect(text).toContain('<notebook path="lessons/01.ipynb" cells="3">');
    expect(text).toContain('<cell number="2" id="b2" type="code" has_output="true">x = 1\nprint(x)</cell>');
    expect(text).toContain('<cell number="3" id="c3" type="code" exercise="true">');
  });

  test('long cells are cut short in the list', () => {
    const text = notebookOverview({ path: 'a.ipynb', cells: [{ id: 'x', type: 'code', source: 'y'.repeat(1000) }] });
    expect(text).toContain(`(${1000 - OVERVIEW_CELL_CHARS} more characters)`);
  });

  test('the attached cell comes in full with its output', () => {
    const text = buildContext(nb, 'b2');
    expect(text.startsWith('<notebook_context>')).toBe(true);
    expect(text).toContain(
      '<attached_cell number="2" id="b2" type="code">\n<source>\nx = 1\nprint(x)\n</source>\n<output>\n1\n</output>\n</attached_cell>'
    );
    expect(buildContext(nb)).not.toContain('attached_cell');
    expect(buildContext(nb, 'gone')).not.toContain('attached_cell');
    expect(buildContext(null)).toContain('No notebook is open');
  });

  test('an exercise cell carries its task', () => {
    expect(cellInFull(nb.cells[2], 3)).toContain('<exercise_task>\nMake total 15\n</exercise_task>');
  });

  test("the learner's words can be read back from the message", () => {
    const message = userMessage('Why does this fail?', buildContext(nb, 'b2'));
    expect(userWords(message)).toBe('Why does this fail?');
  });

  test('quotes in a path cannot break out of the attribute', () => {
    expect(notebookOverview({ path: 'a"b<c.ipynb', cells: [] })).toContain('path="a&quot;b&lt;c.ipynb"');
  });

  test('clip keeps the start, clipEnd the end', () => {
    expect(clip('abcdef', 3)).toBe('abc\n… (3 more characters)');
    expect(clipEnd('abcdef', 3)).toBe('(3 characters before this) …\ndef');
    expect(clip('abc', 3)).toBe('abc');
  });
});

describe('tool calls', () => {
  test('unanswered calls get an answer', () => {
    const messages: IMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'ok' },
          { type: 'tool_use', id: 't1', name: 'run_cell', input: { cell_id: 'a' } }
        ]
      }
    ];
    expect(unanswered(messages, 'stopped')).toEqual([
      { type: 'tool_result', tool_use_id: 't1', content: 'stopped', is_error: true }
    ]);
    expect(unanswered(messages.slice(0, 1), 'stopped')).toEqual([]);
    expect(unanswered([], 'stopped')).toEqual([]);
  });

  test('inputs are checked before a tool runs', () => {
    expect(inputProblem('edit_cell', { cell_id: 'a', new_source: 'x' })).toBeNull();
    expect(inputProblem('edit_cell', { cell_id: 'a' })).toContain('new_source');
    expect(inputProblem('add_cell', { after_cell_id: '', cell_type: 'raw', source: '' })).toContain('cell_type');
    expect(inputProblem('add_cell', { after_cell_id: '', cell_type: 'code', source: '' })).toBeNull();
    expect(inputProblem('read_cells', { cell_ids: ['a', 3] })).toContain('cell_ids');
    expect(inputProblem('search_files', { query: '  ' })).toContain('empty');
    expect(inputProblem('create_notebook', { path: 'a.ipynb', cells: [] })).toContain('cells');
    expect(
      inputProblem('create_notebook', { path: 'a.ipynb', cells: [{ cell_type: 'code', source: 'x' }] })
    ).toBeNull();
    expect(inputProblem('rm_rf', {})).toContain('no tool');
    expect(inputProblem('get_notebook', {})).toBeNull();
  });

  test('paths stay inside the course folder', () => {
    expect(safePath('data/a.csv')).toBe('data/a.csv');
    expect(safePath('./data//a.csv')).toBe('data/a.csv');
    expect(safePath('/data\\a.csv')).toBe('data/a.csv');
    expect(safePath('')).toBe('');
    expect(safePath('../secret')).toBeNull();
    expect(safePath('data/../../x')).toBeNull();
    expect(safePath('C:/Users/x')).toBeNull();
  });

  test('labels', () => {
    expect(toolLabel('edit_cell', {}, 3)).toBe('Change to cell 3');
    expect(toolLabel('read_cells', { cell_ids: ['a'] })).toBe('Read 1 cell');
    expect(toolLabel('list_files', { path: '' })).toBe('Listed the files in the course folder');
  });
});

describe('allowance meter', () => {
  const now = new Date('2026-12-23T12:00:00Z');
  const allowance = (week: number, month: number): IAllowance => ({
    week: { used_usd: week, limit_usd: 1, fraction: week, resets_at: '2026-12-28T00:00:00Z' },
    month: { used_usd: month, limit_usd: 1, fraction: month, resets_at: '2027-01-01T00:00:00Z' }
  });

  test('shows the window closer to its limit', () => {
    expect(meter(allowance(0.42, 0.1), now)).toMatchObject({ percent: 42, low: false, out: false });
    expect(meter(allowance(0.42, 0.1), now).label).toMatch(/^42% of this week's allowance used · resets /);
    expect(meter(allowance(0.2, 0.95), now)).toMatchObject({ percent: 95, low: true, out: false });
    expect(meter(allowance(0.2, 0.95), now).label).toContain("this month's");
  });

  test('says when nothing is left', () => {
    const m = meter(allowance(1, 0.5), now);
    expect(m.out).toBe(true);
    expect(m.label).toMatch(/^You have used this week's allowance/);
  });

  test('reset wording', () => {
    expect(resetLabel('2026-12-23T20:00:00Z', now)).toBe('resets in less than a day');
    expect(resetLabel('nonsense', now)).toBe('');
  });
});

describe('readCells', () => {
  const snap = {
    path: 'big.ipynb',
    cells: Array.from({ length: 10 }, (_, at) => ({ id: `c${at}`, type: 'code', source: 'x'.repeat(15_000) }))
  };

  test('a few cells come back in full', () => {
    const text = readCells(snap, ['c0', 'nope']);
    expect(text).toContain('id="c0"');
    expect(text).toContain('(no cell with the id "nope")');
    expect(text).not.toContain('Left out');
  });

  test('many large cells stop at the limit and the rest are named', () => {
    const text = readCells(snap, snap.cells.map(c => c.id));
    expect(text.length).toBeLessThan(MAX_CELLS_CHARS + 2000);
    expect(text).toContain('id="c2"');
    expect(text).not.toContain('id="c5"');
    expect(text).toContain('Left out to keep this answer short: 7 cell(s)');
    expect(text).toContain('"c9"');
  });

  test('one cell alone is never left out', () => {
    expect(readCells(snap, ['c3'])).toContain('id="c3"');
    expect(readCells(snap, [])).toBe('(no cells asked for)');
  });
});

describe('targetCellId', () => {
  it('reads a pair of quote marks as "put it first" for add_cell only', () => {
    expect(targetCellId('add_cell', { after_cell_id: '""' })).toBe('');
    expect(targetCellId('add_cell', { after_cell_id: " '' " })).toBe('');
    expect(targetCellId('add_cell', { after_cell_id: '' })).toBe('');
    expect(targetCellId('add_cell', { after_cell_id: 'c1' })).toBe('c1');
    expect(targetCellId('edit_cell', { cell_id: '""' })).toBe('""');
    expect(targetCellId('run_cell', {})).toBe('');
  });
});

describe('past chats', () => {
  it('names a chat after its first question, on one short line', () => {
    expect(chatTitle([])).toBe('Chat');
    expect(chatTitle([{ kind: 'notice', level: 'info', text: 'Stopped.' }])).toBe('Chat');
    expect(chatTitle([{ kind: 'text', text: 'x' }, { kind: 'user', text: '  Explain\n this  cell ' }])).toBe(
      'Explain this cell'
    );
    const long = chatTitle([{ kind: 'user', text: 'word '.repeat(40) }]);
    expect(long.length).toBeLessThanOrEqual(CHAT_TITLE_CHARS);
    expect(long.endsWith('\u2026')).toBe(true);
    // An emoji where the title is cut is left out whole.
    const face = '\u{1F600}';
    expect(chatTitle([{ kind: 'user', text: 'x'.repeat(CHAT_TITLE_CHARS - 2) + face + 'more' }])).toBe(
      'x'.repeat(CHAT_TITLE_CHARS - 2) + '\u2026'
    );
  });

  it('keeps only what it knows from a saved chat', () => {
    const cleaned = cleanTranscript([
      { kind: 'user', text: 'hi', cell: 'Cell 2', extra: 1 },
      { kind: 'text', text: 'hello' },
      { kind: 'note', text: 'Read 2 cells' },
      { kind: 'notice', level: 'shout', text: 'Stopped.' },
      {
        kind: 'proposal',
        title: 'Change to cell 1',
        summary: 'why',
        plain: 'yes',
        answer: 'maybe',
        lines: [{ kind: 'add', text: 'x = 1', newNo: 1 }, { kind: 'odd', text: 'no' }, 'junk']
      },
      { kind: 'proposal', title: 'No lines' },
      { kind: 'script', text: 'x' },
      { kind: 'text', text: 5 },
      null,
      'words'
    ]);
    expect(cleaned).toEqual([
      { kind: 'user', text: 'hi', cell: 'Cell 2' },
      { kind: 'text', text: 'hello' },
      { kind: 'note', text: 'Read 2 cells' },
      { kind: 'notice', level: 'info', text: 'Stopped.' },
      { kind: 'proposal', title: 'Change to cell 1', summary: 'why', lines: [{ kind: 'add', text: 'x = 1', newNo: 1 }] }
    ]);
    expect(cleanTranscript('not a list')).toEqual([]);
    expect(cleanTranscript([{ kind: 'proposal', title: 't', lines: [], answer: 'reject' }])).toEqual([
      { kind: 'proposal', title: 't', lines: [], answer: 'reject' }
    ]);
  });

  it('accepts saved messages only when they are messages', () => {
    const good = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'hello' }], raw: { any: 'thing' } }
    ];
    expect(cleanMessages(good)).toBe(good);
    expect(cleanMessages([])).toEqual([]);
    expect(cleanMessages('x')).toBeNull();
    expect(cleanMessages([{ role: 'system', content: [] }])).toBeNull();
    expect(cleanMessages([{ role: 'user', content: 'hi' }])).toBeNull();
    expect(cleanMessages([{ role: 'user', content: ['hi'] }])).toBeNull();
    expect(cleanMessages([null])).toBeNull();
  });

  it('says when a chat was last used', () => {
    const now = new Date(2026, 11, 30, 15, 0, 0);
    const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
    expect(whenLabel(ago(0), now)).toBe('Just now');
    expect(whenLabel(ago(5), now)).toBe('5 min ago');
    expect(whenLabel(ago(3 * 60), now)).toBe('3 h ago');
    expect(whenLabel(ago(20 * 60), now)).toBe('Yesterday');
    expect(whenLabel(ago(4 * 24 * 60), now)).toMatch(/26/);
    expect(whenLabel('not a date', now)).toBe('');
  });

  it('makes chat ids the server accepts', () => {
    const id = newChatId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(newChatId()).not.toBe(id);
  });
});
