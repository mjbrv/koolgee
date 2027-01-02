/**
 * The Terminal button and "Run in terminal": the parts with no page in them.
 *
 * koolGee's server lists the shells the computer has (`GET koolgee/shells`, see
 * koolgee/shells.py) and starts a terminal with one of them. Plain JupyterLab
 * has no such route; there the button opens JupyterLab's own terminal and the
 * "which shell?" menu is left out.
 */

export interface IShell {
  id: string;
  label: string;
}

/** The server's answer to `koolgee/shells`. */
export interface IShellList {
  shells: IShell[];
  /** The shell to open until the learner picks another. */
  default: string | null;
  /** The shell of each terminal koolGee started that is still running, by terminal name. */
  terminals: Record<string, string>;
}

export const NO_SHELLS: IShellList = { shells: [], default: null, terminals: {} };

/** Where the learner's pick is kept; the same for every course in this browser. */
export const SHELL_KEY = 'koolgee:shell';

/** The server's answer, checked; anything else reads as "no shells to pick from". */
export function readShells(value: unknown): IShellList {
  const v = value as Partial<IShellList> | null;
  if (!v || typeof v !== 'object' || !Array.isArray(v.shells)) {
    return NO_SHELLS;
  }
  const shells = v.shells.filter(
    (s): s is IShell => !!s && typeof s.id === 'string' && typeof s.label === 'string' && !!s.id
  );
  const terminals: Record<string, string> = {};
  if (v.terminals && typeof v.terminals === 'object') {
    for (const [name, shell] of Object.entries(v.terminals)) {
      if (typeof shell === 'string') {
        terminals[name] = shell;
      }
    }
  }
  return {
    shells: shells.map(s => ({ id: s.id, label: s.label })),
    default: shells.some(s => s.id === v.default) ? (v.default as string) : shells[0]?.id ?? null,
    terminals
  };
}

/**
 * The shell a press of the Terminal button opens: the learner's last pick while
 * it is still installed, else the computer's default. Null opens JupyterLab's
 * own terminal.
 */
export function chosenShell(list: IShellList, stored: string | null | undefined): string | null {
  return list.shells.some(s => s.id === stored) ? (stored as string) : list.default;
}

/** What a block of commands is written for: any shell, PowerShell, or the Command Prompt. */
export type ShellFamily = 'any' | 'powershell' | 'cmd';

const LANGUAGES: Record<string, ShellFamily> = {
  bash: 'any',
  sh: 'any',
  shell: 'any',
  zsh: 'any',
  console: 'any',
  terminal: 'any',
  shellscript: 'any',
  'shell-session': 'any',
  powershell: 'powershell',
  pwsh: 'powershell',
  ps1: 'powershell',
  cmd: 'cmd',
  bat: 'cmd',
  batch: 'cmd',
  dos: 'cmd'
};

/**
 * The family of a fenced block, from its `class` ("language-bash"); null when
 * the block is not commands for a terminal.
 */
export function blockFamily(className: string): ShellFamily | null {
  for (const name of className.toLowerCase().split(/\s+/)) {
    const family = name.startsWith('language-') ? LANGUAGES[name.slice(9)] : undefined;
    if (family) {
      return family;
    }
  }
  return null;
}

/** Whether commands written for `family` can run in the shell with this id. */
export function fits(family: ShellFamily, shell: string | undefined): boolean {
  if (family === 'powershell') {
    return shell === 'powershell' || shell === 'pwsh';
  }
  return family === 'any' || shell === 'cmd';
}

/**
 * "$ ", "PS> ", "PS C:\course> " or "C:\course> " in front of a command. A
 * folder's `>` follows its name directly: "C:\tools\run.exe app.py > out.txt"
 * and "... 2> errors.txt" are commands that redirect, not prompts.
 */
const PROMPT = /^\s*(?:\$|PS(?: [^>\n]*)?>|[A-Za-z]:\\(?![^>\n]* [12]?>)[^>\n]*>)\s+/;
/** A line that carries on to the next: "\" in bash, "`" in PowerShell, "^" in cmd. */
const CARRIES_ON = /[\\`^]\s*$/;

/**
 * What to type for a block. Prompts are dropped ("$ pip install x" becomes
 * "pip install x"); in a block that shows prompts, the lines without one are
 * what the commands printed, and are left out.
 */
export function commandText(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let kept = lines;
  if (lines.some(line => PROMPT.test(line))) {
    kept = [];
    let carrying = false;
    for (const line of lines) {
      if (PROMPT.test(line)) {
        kept.push(line.replace(PROMPT, ''));
      } else if (carrying) {
        kept.push(line);
      } else {
        continue;
      }
      carrying = CARRIES_ON.test(line);
    }
  }
  return kept.join('\n').replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '');
}

/** `<repo-url>`, `<your name>`: a gap the learner fills in. Not a redirect such as `<in.txt >out`. */
const PLACEHOLDER = /<[A-Za-z][\w-]*(?: [\w-]+)*>/;

/**
 * Whether a block has a gap to fill in ("git clone <repo-url>"). Such a block
 * shows what to type; run as it stands it would only fail.
 */
export function hasPlaceholder(command: string): boolean {
  return command.split('\n').some(line => PLACEHOLDER.test(splitComment(line)[0]));
}

/**
 * A line as [code, comment]: the comment starts at a `#` that begins the line
 * or follows a space, outside quotes. The comment is null when there is none.
 */
export function splitComment(line: string): [string, string | null] {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) {
        quote = '';
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return [line.slice(0, i).trimEnd(), line.slice(i + 1).trim()];
    }
  }
  return [line, null];
}

/** The kind of computer a command is written for. */
export type Platform = 'windows' | 'unix';

/** The platform of a shell; `fallback` for a terminal koolGee did not start. */
export function platformOf(shell: string | null | undefined, fallback: Platform): Platform {
  if (!shell) {
    return fallback;
  }
  return shell === 'powershell' || shell === 'pwsh' || shell === 'cmd' ? 'windows' : 'unix';
}

const NAMES_WINDOWS = 'windows|powershell|pwsh|cmd|command prompt';
const NAMES_UNIX = 'mac ?os|mac|linux|unix|ubuntu|wsl|zsh';
/** Words a label may hold beside the names: "On Windows only", "for macOS users". */
const LABEL_WORDS = 'on|for|in|and|or|only|users?|the|with|using|terminal|shell';
const words = (names: string, flags: string) => new RegExp(`\\b(?:${names})\\b`, flags);

/** The platform a label names, when the text is a label and nothing more. */
function labelled(text: string): Platform | null {
  const windows = words(NAMES_WINDOWS, 'i').test(text);
  const unix = words(NAMES_UNIX, 'i').test(text);
  if (windows === unix) {
    return null;
  }
  const rest = text.replace(words(`${NAMES_WINDOWS}|${NAMES_UNIX}|${LABEL_WORDS}`, 'gi'), ' ');
  return /[A-Za-z0-9]/.test(rest) ? null : windows ? 'windows' : 'unix';
}

/**
 * The platform a comment is a label for ("macOS / Linux", "Windows PowerShell",
 * "Windows: use the Scripts folder"); null for none or both. A comment that
 * only mentions a platform ("installs WSL", "starts a Linux container") is a
 * note about the command, not a label: its command is for everyone.
 */
export function platformNamed(comment: string): Platform | null {
  const colon = comment.indexOf(':');
  return labelled(comment) ?? (colon > 0 ? labelled(comment.slice(0, colon)) : null);
}

/**
 * Whether a commented-out line reads as a command (".venv\\Scripts\\activate",
 * "pip install x") rather than as words ("Use the Scripts folder").
 */
function looksLikeCommand(text: string): boolean {
  const first = text.trim().split(/\s+/)[0] ?? '';
  return /^[a-z0-9_.\/\\$%~-]/.test(first) || /[-_.\/\\$%]/.test(first);
}

/**
 * The lines of a block that are for this platform. Lessons show both ways
 * side by side, in these forms:
 *
 *     # macOS / Linux                      a comment naming a platform heads the
 *     PYTHONPATH=src python -m triage      lines under it, up to a blank line or
 *                                          the next such comment
 *     source .venv/bin/activate   # macOS/Linux      a comment at the end of a line
 *     # .venv\Scripts\activate    # Windows          the other way, commented out
 *     # Windows:                           a heading over commented-out commands
 *     # .venv\Scripts\activate             alone
 *
 * Lines for the other platform are left out, and a commented-out command for
 * this one is put back. A block with nothing for this platform is returned whole.
 */
export function forPlatform(command: string, platform: Platform): string {
  const kept: string[] = [];
  let section: Platform | null = null;
  /** Under a heading for this platform with no command yet: where its comments are in `kept`. */
  let commented: number[] | null = null;
  let ran = false;
  const endSection = () => {
    // Only comments under the heading: they are the commands, commented out.
    for (const i of commented ?? []) {
      const text = splitComment(kept[i])[1] ?? '';
      if (looksLikeCommand(text)) {
        kept[i] = text;
        ran = true;
      }
    }
    section = null;
    commented = null;
  };
  for (const line of command.split('\n')) {
    if (!line.trim()) {
      endSection();
      kept.push(line);
      continue;
    }
    const [code, comment] = splitComment(line);
    if (!code.trim() && comment !== null) {
      // A whole-line comment: a commented-out command for one platform, a heading, or words.
      const [inner, innerComment] = splitComment(comment);
      const named = innerComment === null ? null : platformNamed(innerComment);
      if (named && inner.trim()) {
        if (named === platform) {
          kept.push(inner);
          ran = true;
        }
        continue;
      }
      const heading = platformNamed(comment);
      if (heading) {
        endSection();
        section = heading;
        if (heading === platform) {
          commented = [];
          kept.push(line);
        }
      } else if (!section || section === platform) {
        commented?.push(kept.length);
        kept.push(line);
      }
      continue;
    }
    const own = comment === null ? null : platformNamed(comment);
    const meant = own ?? section;
    if (!meant || meant === platform) {
      kept.push(line);
      ran = true;
      if (!own) {
        // The heading has a command of its own: its comments are words.
        commented = null;
      }
    }
  }
  endSection();
  return ran ? kept.join('\n').replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '') : command;
}

/**
 * A block without its `#` comments, for the Command Prompt: there `#` starts
 * no comment, so the words after it would be taken for part of the command.
 */
export function withoutComments(command: string): string {
  return command
    .split('\n')
    .map(line => splitComment(line)[0])
    .filter(code => code.trim())
    .join('\n');
}

/**
 * The keys that type `command` and press Enter after each line. A tab becomes
 * spaces (typed at a prompt, a tab asks the shell to complete the word), and
 * other keys that are not text, such as Escape, are left out.
 */
export function keystrokes(command: string): string {
  const text = command.replace(/\t/g, '    ').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '');
  return text.split('\n').join('\r') + '\r';
}

/**
 * What is typed for a block in the shell with this id (`fallback`: the platform
 * of a terminal koolGee did not start). A lesson may show the Mac and the
 * Windows way side by side: only this terminal's lines are typed. The Command
 * Prompt has no `#` comments, so those of a block written for any shell are
 * left out there, while a block written for it is typed as it stands.
 */
export function typedText(
  command: string,
  family: ShellFamily,
  shell: string | null | undefined,
  fallback: Platform
): string {
  if (family === 'cmd') {
    return command;
  }
  const text = forPlatform(command, platformOf(shell, fallback));
  return shell === 'cmd' ? withoutComments(text) : text;
}

/** A terminal that is open, with its shell when koolGee started it. */
export interface IOpenTerminal {
  name: string;
  shell?: string;
}

/** Use the open terminal with this name, or open a new one (null: JupyterLab's own). */
export type TerminalTarget = { use: string } | { open: string | null };

/**
 * Where a block's commands go. `open` lists the open terminals, the one used
 * last first. Commands for any shell go to the terminal used last; PowerShell
 * or Command Prompt commands go to such a terminal, opening one if the computer
 * has that shell. With none of that, the learner's own shell opens.
 */
export function terminalFor(
  family: ShellFamily,
  open: ReadonlyArray<IOpenTerminal>,
  list: IShellList,
  stored: string | null | undefined
): TerminalTarget {
  const running = open.find(t => fits(family, t.shell));
  if (running) {
    return { use: running.name };
  }
  if (family !== 'any') {
    const wanted = chosenShell(list, stored);
    const shell = fits(family, wanted ?? undefined)
      ? wanted
      : list.shells.find(s => fits(family, s.id))?.id;
    if (shell) {
      return { open: shell };
    }
    // This computer has no such shell: the terminal in use will have to do.
    if (open.length) {
      return { use: open[0].name };
    }
  }
  return { open: chosenShell(list, stored) };
}

/**
 * The terminal to show again in place of starting a new one: the newest of
 * `running` (terminal names, oldest first, that have no tab) with this shell.
 * `started` gives the shell of each terminal koolGee started; `shell` null asks
 * for one of JupyterLab's own. Null when there is none.
 */
export function runningTerminal(
  running: ReadonlyArray<string>,
  started: Readonly<Record<string, string>>,
  shell: string | null
): string | null {
  const fit = running.filter(name => (started[name] ?? null) === shell);
  return fit.length ? fit[fit.length - 1] : null;
}
