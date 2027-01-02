/**
 * The Terminal button in the command bar, its "which shell?" menu, and "Run in
 * terminal" on the commands a lesson shows (see terminal.ts for the rules).
 *
 * The terminal itself is JupyterLab's. It opens in the panel along the bottom
 * (where JupyterLab keeps its log console) rather than as a tab over the
 * notebook, so it stays put while lessons open and close above it, and its tab
 * carries the shell's name. JupyterLab's terminal
 * widgets are reached through the shell and their `jp-Terminal` class, so this
 * works with or without the terminal extension (JupyterLite has none; there the
 * button never shows).
 */
import { JupyterFrontEnd, JupyterFrontEndPlugin } from '@jupyterlab/application';
import { INotebookTracker, NotebookPanel } from '@jupyterlab/notebook';
import { MenuSvg } from '@jupyterlab/ui-components';
import { Widget } from '@lumino/widgets';

import { errorPopup } from './popup';
import {
  blockFamily,
  chosenShell,
  commandText,
  hasPlaceholder,
  IShellList,
  keystrokes,
  NO_SHELLS,
  Platform,
  platformOf,
  readShells,
  runningTerminal,
  SHELL_KEY,
  ShellFamily,
  terminalFor,
  typedText
} from './terminal';

/** Show the terminal; with `{ shell }`, open a new one with that shell. */
export const CMD_TERMINAL = 'course-kit:terminal';
/** Open the "which shell?" menu. */
export const CMD_TERMINAL_PICK = 'course-kit:terminal-pick';

/** JupyterLab's command that opens a terminal, or connects to one by name. */
const CMD_STOCK_TERMINAL = 'terminal:create-new';
/** How long a new terminal's shell gets to start before commands are typed anyway. */
const SHELL_START_MS = 5000;

/** As much of JupyterLab's terminal as is used here. */
interface ITerminalSession {
  name: string;
  send(message: { type: string; content: unknown[] }): void;
  messageReceived: {
    connect(fn: (sender: unknown, message: { type: string }) => void): void;
    disconnect(fn: (sender: unknown, message: { type: string }) => void): void;
  };
}
/** The split between the main area and the bottom panel, as far as it is used here. */
interface ISplit {
  relativeSizes?(): number[];
  setRelativeSizes?(sizes: number[]): void;
}
type TerminalTab = Widget & { content: Widget & { session: ITerminalSession } };

function isTerminal(widget: Widget | null | undefined): widget is TerminalTab {
  const content = (widget as TerminalTab | null | undefined)?.content;
  return !!content && typeof content.hasClass === 'function' && content.hasClass('jp-Terminal') && !!content.session;
}

function storedShell(): string | null {
  try {
    return window.localStorage.getItem(SHELL_KEY);
  } catch {
    return null;
  }
}

export const terminalButton: JupyterFrontEndPlugin<void> = {
  id: 'jupyterlab-course-kit:terminal',
  description: 'A Terminal button with a choice of shells, and "Run in terminal" on lesson commands.',
  autoStart: true,
  requires: [INotebookTracker],
  activate: (app: JupyterFrontEnd, tracker: INotebookTracker) => {
    const server = app.serviceManager.serverSettings;
    let list: IShellList = NO_SHELLS;
    /**
     * The shell of each terminal tab koolGee opened or found again. By tab, not
     * by the terminal's name: the server gives a closed terminal's name to the
     * next one, which may be JupyterLab's own.
     */
    const shellOf = new WeakMap<Widget, string>();
    /** When each terminal tab was last in front, by widget id. */
    const lastUsed = new Map<string, number>();
    let clock = 0;

    function request(path: string, init: RequestInit = {}): Promise<Response> {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (server.token) {
        headers['Authorization'] = `token ${server.token}`;
      }
      const xsrf = document.cookie.match(/(?:^|;\s*)_xsrf=([^;]+)/);
      if (xsrf) {
        headers['X-XSRFToken'] = decodeURIComponent(xsrf[1]);
      }
      const url = server.baseUrl.replace(/\/?$/, '/') + 'koolgee/' + path;
      // fetch must not be called as a method of the settings object (see updates.ts).
      return server.fetch.call(null, url, { ...server.init, ...init, headers });
    }

    /** Why the server refused, in its words where it gave any. */
    async function reason(response: Response): Promise<string> {
      try {
        const message = (await response.json())?.message;
        if (typeof message === 'string' && message) {
          return message;
        }
      } catch {
        // No JSON in the answer.
      }
      return `The server answered ${response.status}.`;
    }

    /** The server's shells, and the shell of each terminal koolGee started. */
    function fetchShells(): Promise<IShellList> {
      return request('shells')
        .then(async response => (response.ok ? readShells(await response.json()) : NO_SHELLS))
        .catch(() => NO_SHELLS);
    }

    /** One press at a time: the next one waits, and finds the terminal the first one opened. */
    let turn: Promise<unknown> = Promise.resolve();
    function inTurn<T>(act: () => Promise<T>): Promise<T> {
      const next = turn.then(act, act);
      turn = next.catch(() => undefined);
      return next;
    }

    const labelOf = (shell: string | undefined): string | undefined =>
      list.shells.find(s => s.id === shell)?.label;

    /** The open terminals, the one used last first. */
    function terminals(): TerminalTab[] {
      return [...app.shell.widgets('down'), ...app.shell.widgets('main')]
        .filter(isTerminal)
        .sort((a, b) => (lastUsed.get(b.id) ?? 0) - (lastUsed.get(a.id) ?? 0));
    }

    /** Note which terminal is in use, and name its tab. Safe to call again. */
    function adopt(tab: TerminalTab): void {
      if (!tab.hasClass('kg-terminal-tab')) {
        tab.addClass('kg-terminal-tab');
        tab.node.addEventListener('focusin', () => lastUsed.set(tab.id, ++clock));
      }
      nameTab(tab);
    }

    /**
     * Name a terminal's tab after its shell. Left alone, the tab shows whatever
     * the shell calls its window: on Windows, the whole path of powershell.exe.
     */
    function nameTab(tab: TerminalTab): void {
      const label = labelOf(shellOf.get(tab));
      if (!label || tab.content.hasClass('kg-named-terminal')) {
        return;
      }
      tab.content.addClass('kg-named-terminal');
      const title = tab.content.title;
      const keep = () => {
        if (title.label !== label) {
          title.label = label;
        }
      };
      title.changed.connect(keep);
      keep();
    }

    /**
     * JupyterLab gives its bottom panel a quarter of the height, which is few
     * lines for a terminal: a third, when the panel has just opened. The
     * learner's own resizing after that is left alone.
     */
    function makeRoom(tab: Widget): void {
      let split = tab.parent as (Widget & ISplit) | null;
      while (split && split.id !== 'jp-main-vsplit-panel') {
        split = split.parent as (Widget & ISplit) | null;
      }
      const sizes = split?.relativeSizes?.();
      if (split?.setRelativeSizes && sizes?.length === 2 && sizes[1] < 0.3) {
        split.setRelativeSizes([2, 1]);
      }
    }

    /** JupyterLab's tab for a terminal on the server (no name: a new one of JupyterLab's own). */
    async function attach(name: string | undefined): Promise<TerminalTab | null> {
      try {
        const tab = (await app.commands.execute(CMD_STOCK_TERMINAL, name ? { name } : {})) as Widget | null;
        return isTerminal(tab) ? tab : null;
      } catch (error) {
        void errorPopup('The terminal could not open', error);
        return null;
      }
    }

    /** Put a terminal's tab in the bottom panel, in front. */
    function place(tab: TerminalTab, shell: string | null | undefined): TerminalTab {
      if (shell) {
        shellOf.set(tab, shell);
      }
      lastUsed.set(tab.id, ++clock);
      adopt(tab);
      // JupyterLab opens it as a tab over the lesson; it belongs under it.
      const first = [...app.shell.widgets('down')].length === 0;
      app.shell.add(tab, 'down');
      if (first) {
        makeRoom(tab);
      }
      app.shell.activateById(tab.id);
      return tab;
    }

    /** Start a terminal with this shell (null: JupyterLab's own) in the bottom panel. */
    async function open(shell: string | null): Promise<TerminalTab | null> {
      let name: string | undefined;
      if (shell) {
        // The server offered this shell. When it cannot start, say so: another
        // shell in its place would run the learner's commands differently.
        try {
          const response = await request('terminal', {
            method: 'POST',
            body: JSON.stringify({ shell })
          });
          if (!response.ok) {
            throw new Error(await reason(response));
          }
          name = String((await response.json()).name);
        } catch (error) {
          void errorPopup(`${labelOf(shell) ?? 'The terminal'} could not start`, error);
          return null;
        }
      }
      const tab = await attach(name);
      if (!tab) {
        if (name) {
          // Started, but with no tab to show it in: do not leave it running.
          void app.serviceManager.terminals.shutdown(name).catch(() => undefined);
        }
        return null;
      }
      return place(tab, shell);
    }

    /**
     * A terminal that is still running with its tab closed (closing a tab does
     * not stop the terminal), back in a tab: the newest with this shell, or
     * with `any`, failing that, the newest of all. Null when there is none.
     */
    async function revive(shell: string | null, any = false): Promise<TerminalTab | null> {
      const manager = app.serviceManager.terminals;
      let names: string[];
      try {
        await manager.refreshRunning();
        names = Array.from(manager.running(), model => model.name);
      } catch {
        return null;
      }
      const shown = new Set(terminals().map(t => t.content.session.name));
      names = names.filter(name => !shown.has(name));
      if (!names.length) {
        return null;
      }
      const started = (await fetchShells()).terminals;
      const name = runningTerminal(names, started, shell) ?? (any ? names[names.length - 1] : null);
      const tab = name ? await attach(name) : null;
      return tab && name ? place(tab, started[name]) : null;
    }

    /** A terminal with this shell: one still running without a tab, else a new one. */
    async function obtain(
      shell: string | null,
      any = false
    ): Promise<{ tab: TerminalTab; fresh: boolean } | null> {
      const again = await revive(shell, any);
      if (again) {
        return { tab: again, fresh: false };
      }
      const tab = await open(shell);
      return tab ? { tab, fresh: true } : null;
    }

    /** Bring the terminal used last to the front, or open one. */
    async function show(): Promise<void> {
      const [latest] = terminals();
      if (latest) {
        adopt(latest);
        app.shell.activateById(latest.id);
      } else {
        await obtain(chosenShell(list, storedShell()), true);
      }
    }

    /** Resolves once the shell in a new terminal has printed something, or after a wait. */
    function shellStarted(session: ITerminalSession): Promise<void> {
      return new Promise(resolve => {
        const done = () => {
          window.clearTimeout(timer);
          session.messageReceived.disconnect(heard);
          // A beat more, for the rest of the prompt.
          window.setTimeout(resolve, 150);
        };
        const heard = (_: unknown, message: { type: string }) => {
          if (message.type === 'stdout') {
            done();
          }
        };
        const timer = window.setTimeout(done, SHELL_START_MS);
        session.messageReceived.connect(heard);
      });
    }

    /** The platform of a terminal koolGee did not start: this computer's. */
    const computer = (): Platform =>
      platformOf(list.default, /^Win/i.test(navigator.platform) ? 'windows' : 'unix');

    /** Type a lesson's commands into a terminal and press Enter. */
    async function run(command: string, family: ShellFamily): Promise<void> {
      const running = terminals();
      const target = terminalFor(
        family,
        running.map(t => ({ name: t.content.session.name, shell: shellOf.get(t) })),
        list,
        storedShell()
      );
      let tab: TerminalTab | null | undefined;
      if ('use' in target) {
        tab = running.find(t => t.content.session.name === target.use);
        if (tab) {
          adopt(tab);
          app.shell.activateById(tab.id);
        }
      } else {
        const got = await obtain(target.open);
        tab = got?.tab;
        if (got?.fresh) {
          await shellStarted(got.tab.content.session);
        }
      }
      if (tab && !tab.isDisposed) {
        lastUsed.set(tab.id, ++clock);
        const text = typedText(command, family, shellOf.get(tab), computer());
        if (text) {
          tab.content.session.send({ type: 'stdin', content: [keystrokes(text)] });
        }
      }
    }

    // ----- Commands -----
    app.commands.addCommand(CMD_TERMINAL, {
      label: args => {
        const label = labelOf(args['shell'] as string | undefined);
        return label ? `New ${label} Terminal` : 'Show Terminal';
      },
      caption: args =>
        args['shell']
          ? 'Open a new terminal with this shell, and use this shell from now on'
          : 'Show the terminal, where commands are typed',
      isToggled: args => !!args['shell'] && args['shell'] === chosenShell(list, storedShell()),
      isVisible: () => app.commands.hasCommand(CMD_STOCK_TERMINAL),
      execute: async args => {
        const shell = args['shell'] as string | undefined;
        if (!shell) {
          return inTurn(show);
        }
        try {
          window.localStorage.setItem(SHELL_KEY, shell);
        } catch {
          // Storage blocked: the pick lasts for this terminal only.
        }
        await inTurn(() => open(shell));
      }
    });

    const menu = new MenuSvg({ commands: app.commands });
    menu.addClass('kg-terminal-menu');
    const picker = (): HTMLElement | null => document.querySelector<HTMLElement>('.kg-cb-term-pick');
    // Lumino shuts the menu on pointer-down, before the click: remember whether
    // the press began with it open, so a second press closes it.
    let openOnPress = false;
    window.addEventListener(
      'pointerdown',
      ev => {
        if (picker()?.contains(ev.target as Node)) {
          openOnPress = menu.isAttached;
        }
      },
      true
    );
    menu.aboutToClose.connect(() => picker()?.setAttribute('aria-expanded', 'false'));

    app.commands.addCommand(CMD_TERMINAL_PICK, {
      label: 'Choose a Terminal…',
      caption: 'Pick which shell a new terminal uses',
      isVisible: () => list.shells.length > 1 && app.commands.hasCommand(CMD_STOCK_TERMINAL),
      execute: () => {
        const wasOpen = openOnPress || menu.isAttached;
        openOnPress = false;
        if (wasOpen) {
          menu.close();
          return;
        }
        menu.clearItems();
        for (const shell of list.shells) {
          menu.addItem({ command: CMD_TERMINAL, args: { shell: shell.id } });
        }
        const anchor = picker();
        const rect = anchor?.getBoundingClientRect();
        if (rect && rect.width) {
          menu.open(rect.right, rect.bottom + 4, { horizontalAlignment: 'right' });
          anchor?.setAttribute('aria-expanded', 'true');
        } else {
          menu.open(window.innerWidth / 2, 48);
        }
      }
    });

    // ----- "Run in terminal" on the commands a lesson shows -----
    /**
     * What a block's button runs: its text as the learner reads it. Empty when
     * there is nothing to run, a gap to fill in first ("git clone <repo-url>"),
     * or markup that could hide part of the text from the reader: what is typed
     * must be what is shown.
     */
    function blockCommand(code: HTMLElement): string {
      if (code.querySelector('[style], [hidden]')) {
        return '';
      }
      // innerText, unlike textContent, leaves out text that is not displayed.
      const command = commandText(code.innerText ?? code.textContent ?? '');
      return command && !hasPlaceholder(command) ? command : '';
    }

    function decorate(root: HTMLElement): void {
      const blocks = root.querySelectorAll<HTMLElement>(
        '.jp-MarkdownCell .jp-RenderedMarkdown pre > code'
      );
      for (const code of Array.from(blocks)) {
        const pre = code.parentElement as HTMLElement;
        const family = blockFamily(code.className);
        if (!family || pre.querySelector(':scope > .kg-run-term') || !blockCommand(code)) {
          continue;
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'kg-run-term';
        button.textContent = 'Run in terminal';
        button.title = 'Type this into the terminal and run it';
        button.addEventListener('click', ev => {
          ev.preventDefault();
          ev.stopPropagation();
          // The second click of a double click would run the commands twice.
          if (ev.detail > 1) {
            return;
          }
          // Read on the click: the cell may have been edited since.
          const command = blockCommand(code);
          if (command) {
            void inTurn(() => run(command, family));
          }
        });
        // A double click on a markdown cell opens it for editing.
        button.addEventListener('dblclick', ev => ev.stopPropagation());
        pre.classList.add('kg-term-block');
        pre.append(button);
      }
    }

    function watch(panel: NotebookPanel): void {
      const node = panel.content.node;
      let queued = 0;
      // Markdown is drawn after the cell is, and again after each edit.
      const observer = new MutationObserver(() => {
        if (!queued) {
          queued = window.requestAnimationFrame(() => {
            queued = 0;
            decorate(node);
          });
        }
      });
      observer.observe(node, { childList: true, subtree: true });
      panel.disposed.connect(() => observer.disconnect());
      decorate(node);
    }

    // ----- Start -----
    const shells = fetchShells();

    // JupyterLab's terminal extension, where there is one, has started by now.
    void app.restored.then(async () => {
      if (!app.commands.hasCommand(CMD_STOCK_TERMINAL)) {
        return;
      }
      list = await shells;
      // The terminals that came back with the page: the server knows their shells.
      for (const tab of terminals()) {
        const shell = list.terminals[tab.content.session.name];
        if (shell) {
          shellOf.set(tab, shell);
        }
        adopt(tab);
      }
      document.body.dataset.kgTerminal = 'on';
      if (list.shells.length > 1) {
        document.body.dataset.kgShells = 'on';
      }
      tracker.forEach(watch);
      tracker.widgetAdded.connect((_, panel) => watch(panel));
    });
  }
};
