import {
  blockFamily,
  chosenShell,
  commandText,
  fits,
  forPlatform,
  hasPlaceholder,
  IShellList,
  keystrokes,
  NO_SHELLS,
  platformNamed,
  platformOf,
  readShells,
  splitComment,
  terminalFor,
  runningTerminal,
  typedText,
  withoutComments
} from '../src/terminal';

const WINDOWS: IShellList = {
  shells: [
    { id: 'powershell', label: 'PowerShell' },
    { id: 'cmd', label: 'Command Prompt' },
    { id: 'gitbash', label: 'Git Bash' }
  ],
  default: 'powershell',
  terminals: {}
};
const MAC: IShellList = {
  shells: [
    { id: 'zsh', label: 'Zsh' },
    { id: 'bash', label: 'Bash' }
  ],
  default: 'zsh',
  terminals: {}
};

describe('readShells', () => {
  it('takes the server answer', () => {
    expect(readShells({ ...WINDOWS, terminals: { '2': 'gitbash' } })).toEqual({
      ...WINDOWS,
      terminals: { '2': 'gitbash' }
    });
  });

  it('reads anything else as no shells to pick from', () => {
    expect(readShells({ message: 'Not Found' })).toEqual(NO_SHELLS);
    expect(readShells(null)).toEqual(NO_SHELLS);
    expect(readShells('<html>')).toEqual(NO_SHELLS);
  });

  it('drops broken entries and mends a default that is not in the list', () => {
    const list = readShells({
      shells: [{ id: 'zsh', label: 'Zsh' }, { id: 3 }, null, { id: '', label: 'x' }],
      default: 'fish',
      terminals: { '1': 'zsh', '2': 7 }
    });
    expect(list).toEqual({ shells: [{ id: 'zsh', label: 'Zsh' }], default: 'zsh', terminals: { '1': 'zsh' } });
  });
});

describe('chosenShell', () => {
  it("is the learner's pick while that shell is installed", () => {
    expect(chosenShell(WINDOWS, 'gitbash')).toBe('gitbash');
  });

  it("is the computer's default otherwise", () => {
    expect(chosenShell(WINDOWS, null)).toBe('powershell');
    expect(chosenShell(WINDOWS, 'zsh')).toBe('powershell');
  });

  it("is JupyterLab's own terminal where the server lists no shells", () => {
    expect(chosenShell(NO_SHELLS, 'gitbash')).toBeNull();
  });
});

describe('blockFamily', () => {
  it('knows blocks of terminal commands by their language', () => {
    expect(blockFamily('language-bash')).toBe('any');
    expect(blockFamily('cm-s-jupyter language-Shell')).toBe('any');
    expect(blockFamily('language-console')).toBe('any');
    expect(blockFamily('language-powershell')).toBe('powershell');
    expect(blockFamily('language-ps1')).toBe('powershell');
    expect(blockFamily('language-cmd')).toBe('cmd');
    expect(blockFamily('language-bat')).toBe('cmd');
  });

  it('leaves other code alone', () => {
    expect(blockFamily('language-python')).toBeNull();
    expect(blockFamily('language-text')).toBeNull();
    expect(blockFamily('bash')).toBeNull();
    expect(blockFamily('')).toBeNull();
  });
});

describe('commandText', () => {
  it('keeps plain commands as they are', () => {
    expect(commandText('pip install pandas\n')).toBe('pip install pandas');
    expect(commandText('\n\ngit clone x\r\ncd x\n\n')).toBe('git clone x\ncd x');
  });

  it('keeps a file written with a here-document whole', () => {
    const text = 'cat <<EOF > notes.md\n# Title\n\nSome words\nEOF';
    expect(commandText(text)).toBe(text);
  });

  it('drops the prompt and what the commands printed', () => {
    expect(commandText('$ python --version\nPython 3.12.1\n$ pip list')).toBe('python --version\npip list');
  });

  it('follows a prompted command over its continuation lines', () => {
    expect(commandText('$ pip install \\\n    pandas \\\n    numpy\nCollecting pandas')).toBe(
      'pip install \\\n    pandas \\\n    numpy'
    );
  });

  it('knows the PowerShell and Command Prompt prompts', () => {
    expect(commandText('PS> Get-Location\n\nPath\n----')).toBe('Get-Location');
    expect(commandText('PS C:\\course> python app.py')).toBe('python app.py');
    expect(commandText('C:\\course> dir\n Volume in drive C')).toBe('dir');
  });

  it('does not take a PowerShell variable or a redirect for a prompt', () => {
    expect(commandText('$env:FLASK_APP = "app"\nflask run')).toBe('$env:FLASK_APP = "app"\nflask run');
    expect(commandText('echo hi > out.txt')).toBe('echo hi > out.txt');
  });

  it('is empty for a block with nothing to run', () => {
    expect(commandText('  \n\n')).toBe('');
  });
});

describe('keystrokes', () => {
  it('presses Enter after each line', () => {
    expect(keystrokes('pip install pandas')).toBe('pip install pandas\r');
    expect(keystrokes('cd x\nls')).toBe('cd x\rls\r');
  });
});

describe('fits', () => {
  it('lets commands for any shell run anywhere', () => {
    expect(fits('any', undefined)).toBe(true);
    expect(fits('any', 'cmd')).toBe(true);
  });

  it('keeps PowerShell and Command Prompt commands to their own shells', () => {
    expect(fits('powershell', 'pwsh')).toBe(true);
    expect(fits('powershell', 'gitbash')).toBe(false);
    expect(fits('powershell', undefined)).toBe(false);
    expect(fits('cmd', 'cmd')).toBe(true);
    expect(fits('cmd', 'powershell')).toBe(false);
  });
});

describe('terminalFor', () => {
  it('sends commands for any shell to the terminal used last', () => {
    const open = [{ name: '2', shell: 'gitbash' }, { name: '1' }];
    expect(terminalFor('any', open, WINDOWS, null)).toEqual({ use: '2' });
  });

  it("opens the learner's shell when no terminal is open", () => {
    expect(terminalFor('any', [], WINDOWS, 'gitbash')).toEqual({ open: 'gitbash' });
    expect(terminalFor('any', [], WINDOWS, null)).toEqual({ open: 'powershell' });
    expect(terminalFor('any', [], NO_SHELLS, null)).toEqual({ open: null });
  });

  it('sends PowerShell commands to a PowerShell terminal, not the one used last', () => {
    const open = [
      { name: '3', shell: 'gitbash' },
      { name: '2', shell: 'powershell' }
    ];
    expect(terminalFor('powershell', open, WINDOWS, 'gitbash')).toEqual({ use: '2' });
  });

  it('opens the right shell for the block when none of that kind is open', () => {
    expect(terminalFor('powershell', [{ name: '1', shell: 'gitbash' }], WINDOWS, 'gitbash')).toEqual({
      open: 'powershell'
    });
    expect(terminalFor('cmd', [{ name: '1' }], WINDOWS, null)).toEqual({ open: 'cmd' });
  });

  it("prefers the learner's PowerShell when two are installed", () => {
    const both: IShellList = {
      ...WINDOWS,
      shells: [...WINDOWS.shells, { id: 'pwsh', label: 'PowerShell 7' }]
    };
    expect(terminalFor('powershell', [], both, 'pwsh')).toEqual({ open: 'pwsh' });
    expect(terminalFor('powershell', [], both, 'gitbash')).toEqual({ open: 'powershell' });
  });

  it('falls back to what there is on a computer without that shell', () => {
    expect(terminalFor('powershell', [{ name: '1', shell: 'zsh' }], MAC, null)).toEqual({ use: '1' });
    expect(terminalFor('cmd', [], MAC, 'bash')).toEqual({ open: 'bash' });
  });
});

describe('hasPlaceholder', () => {
  it('sees a gap the learner has to fill in', () => {
    expect(hasPlaceholder('git clone <repo-url>\ncd your-project')).toBe(true);
    expect(hasPlaceholder('setx OPENAI_API_KEY <your api key>')).toBe(true);
  });

  it('does not take a redirect, a comparison or a comment for one', () => {
    expect(hasPlaceholder('sort <names.txt >sorted.txt')).toBe(false);
    expect(hasPlaceholder('sort <names >sorted')).toBe(false);
    expect(hasPlaceholder('pip freeze > requirements.txt')).toBe(false);
    expect(hasPlaceholder('uv add "httpx>=0.27"')).toBe(false);
    expect(hasPlaceholder('uv sync   # installs <package> versions')).toBe(false);
  });
});

describe('splitComment', () => {
  it('splits a line at its comment', () => {
    expect(splitComment('uv init                    # Creates pyproject.toml')).toEqual([
      'uv init',
      'Creates pyproject.toml'
    ]);
    expect(splitComment('# Add a single package')).toEqual(['', 'Add a single package']);
    expect(splitComment('git status')).toEqual(['git status', null]);
  });

  it('leaves a # inside quotes or inside a word alone', () => {
    expect(splitComment('git commit -m "Fix #12 # really"')).toEqual(['git commit -m "Fix #12 # really"', null]);
    expect(splitComment('curl https://example.com/page#top')).toEqual(['curl https://example.com/page#top', null]);
  });
});

describe('platformNamed and platformOf', () => {
  it('reads the platform a comment names', () => {
    expect(platformNamed('macOS / Linux')).toBe('unix');
    expect(platformNamed('macOS/Linux')).toBe('unix');
    expect(platformNamed('Windows PowerShell')).toBe('windows');
    expect(platformNamed('Windows')).toBe('windows');
  });

  it('names none for an ordinary comment or one naming both', () => {
    expect(platformNamed('Creates pyproject.toml')).toBeNull();
    expect(platformNamed('Windows, macOS and Linux')).toBeNull();
    expect(platformNamed('a machine with commands')).toBeNull();
  });

  it('knows which shells are Windows ones', () => {
    expect(platformOf('powershell', 'unix')).toBe('windows');
    expect(platformOf('cmd', 'unix')).toBe('windows');
    expect(platformOf('gitbash', 'windows')).toBe('unix');
    expect(platformOf('zsh', 'windows')).toBe('unix');
    expect(platformOf(undefined, 'windows')).toBe('windows');
    expect(platformOf(null, 'unix')).toBe('unix');
  });
});

describe('forPlatform', () => {
  // Blocks as they stand in the Python for AI Engineering course.
  const HEADED = [
    '# macOS / Linux',
    'PYTHONPATH=src python -m triage',
    '',
    '# Windows PowerShell',
    '$env:PYTHONPATH = "src"',
    'python -m triage'
  ].join('\n');
  const ONE_LINE = [
    'PYTHONPATH=src python -m triage          # macOS / Linux',
    '# $env:PYTHONPATH = "src"; python -m triage   # Windows PowerShell'
  ].join('\n');
  const SETUP = [
    'python -m venv .venv',
    'source .venv/bin/activate      # macOS/Linux',
    '# .venv\\Scripts\\activate       # Windows',
    'pip install -r requirements.txt'
  ].join('\n');

  it('keeps the lines under the heading for this platform', () => {
    expect(forPlatform(HEADED, 'unix')).toBe('# macOS / Linux\nPYTHONPATH=src python -m triage');
    expect(forPlatform(HEADED, 'windows')).toBe('# Windows PowerShell\n$env:PYTHONPATH = "src"\npython -m triage');
  });

  it('puts back the commented-out line for this platform', () => {
    expect(forPlatform(ONE_LINE, 'unix')).toBe('PYTHONPATH=src python -m triage          # macOS / Linux');
    expect(forPlatform(ONE_LINE, 'windows')).toBe('$env:PYTHONPATH = "src"; python -m triage');
  });

  it('swaps one line in the middle of a block', () => {
    expect(forPlatform(SETUP, 'windows')).toBe(
      'python -m venv .venv\n.venv\\Scripts\\activate\npip install -r requirements.txt'
    );
    expect(forPlatform(SETUP, 'unix')).toBe(
      'python -m venv .venv\nsource .venv/bin/activate      # macOS/Linux\npip install -r requirements.txt'
    );
  });

  it('puts back commands commented out under a heading for this platform', () => {
    const block = [
      'python -m venv .venv',
      '',
      '# Activate:',
      '# macOS/Linux:',
      'source .venv/bin/activate',
      '# Windows:',
      '# .venv\\Scripts\\activate',
      '',
      'pip install python-dotenv rich'
    ].join('\n');
    expect(forPlatform(block, 'windows')).toBe(
      'python -m venv .venv\n\n# Activate:\n# Windows:\n.venv\\Scripts\\activate\n\npip install python-dotenv rich'
    );
    expect(forPlatform(block, 'unix')).toBe(
      'python -m venv .venv\n\n# Activate:\n# macOS/Linux:\nsource .venv/bin/activate\n\npip install python-dotenv rich'
    );
  });

  it('leaves words under a heading as a comment', () => {
    const block = '# Windows:\n# Use the Scripts folder instead\npip list';
    expect(forPlatform(block, 'windows')).toBe(block);
    const prose = 'pip list\n\n# Windows:\n# Use the Scripts folder instead';
    expect(forPlatform(prose, 'windows')).toBe(prose);
  });

  it('leaves a block that names no platform as it is', () => {
    const plain = '# Add a single package\nuv add httpx\n\n# Add several packages\nuv add httpx pandas';
    expect(forPlatform(plain, 'windows')).toBe(plain);
    expect(forPlatform(plain, 'unix')).toBe(plain);
  });

  it('ends a heading at a blank line', () => {
    const block = '# macOS\nbrew install git\n\ngit --version';
    expect(forPlatform(block, 'windows')).toBe('git --version');
    expect(forPlatform(block, 'unix')).toBe(block);
  });

  it('returns a block with nothing for this platform whole', () => {
    expect(forPlatform('# macOS\nbrew install git', 'windows')).toBe('# macOS\nbrew install git');
  });
});

describe('withoutComments', () => {
  it('drops comments, which the Command Prompt would take for commands', () => {
    expect(withoutComments('# Add a single package\nuv add httpx   # the client\n\nuv sync')).toBe(
      'uv add httpx\nuv sync'
    );
    expect(withoutComments('git commit -m "Fix #12"')).toBe('git commit -m "Fix #12"');
  });
});

describe('what the code review found', () => {
  it('reads a drive-path command that redirects as a command, not as a prompt', () => {
    expect(commandText('C:\\Python312\\python.exe app.py > out.txt')).toBe(
      'C:\\Python312\\python.exe app.py > out.txt'
    );
    expect(commandText('C:\\tools\\run.exe 2> errors.txt\necho done')).toBe(
      'C:\\tools\\run.exe 2> errors.txt\necho done'
    );
    // Real prompts are still taken off, with or without spaces in the folder.
    expect(commandText('C:\\course> dir > files.txt\nsample output')).toBe('dir > files.txt');
    expect(commandText('C:\\Program Files\\Git> git status')).toBe('git status');
    expect(commandText('C:\\> dir')).toBe('dir');
  });

  it('takes a comment for a platform label only when it says nothing else', () => {
    expect(platformNamed('installs WSL')).toBeNull();
    expect(platformNamed('starts a Linux container')).toBeNull();
    expect(platformNamed('Install the Windows build tools')).toBeNull();
    expect(platformNamed('On Windows only')).toBe('windows');
    expect(platformNamed('for macOS users')).toBe('unix');
    expect(platformNamed('Windows (PowerShell)')).toBe('windows');
    expect(platformNamed('macOS/Linux:')).toBe('unix');
    expect(platformNamed('Windows: use the Scripts folder')).toBe('windows');
    // The command is for everyone, so it is typed whatever the terminal.
    expect(forPlatform('wsl --install   # installs WSL', 'windows')).toBe('wsl --install   # installs WSL');
    expect(forPlatform('docker run ubuntu   # starts a Linux container', 'windows')).toBe(
      'docker run ubuntu   # starts a Linux container'
    );
  });

  it('types a tab as spaces and leaves out keys that are not text', () => {
    expect(keystrokes('pip install \\\n\tpandas')).toBe('pip install \\\r    pandas\r');
    expect(keystrokes('echo a\x1b[2Jb\x03')).toBe('echo a[2Jb\r');
  });

  it('types a Command Prompt block as it stands', () => {
    expect(typedText('echo Issue #12 fixed >> notes.txt', 'cmd', 'cmd', 'windows')).toBe(
      'echo Issue #12 fixed >> notes.txt'
    );
    // A block for any shell loses its comments there, and only there.
    expect(typedText('pip install x   # the client', 'any', 'cmd', 'windows')).toBe('pip install x');
    expect(typedText('pip install x   # the client', 'any', 'powershell', 'windows')).toBe(
      'pip install x   # the client'
    );
    // A terminal koolGee did not start is taken for this computer's.
    expect(typedText('ls   # macOS/Linux\ndir   # Windows', 'any', undefined, 'windows')).toBe('dir   # Windows');
  });

  it('finds a terminal that is still running with its tab closed', () => {
    const started = { '1': 'powershell', '2': 'gitbash', '4': 'powershell' };
    expect(runningTerminal(['1', '2', '3', '4'], started, 'powershell')).toBe('4');
    expect(runningTerminal(['1', '2', '3'], started, 'gitbash')).toBe('2');
    expect(runningTerminal(['1', '2', '3'], started, 'cmd')).toBeNull();
    // No shell asked for: one of JupyterLab's own.
    expect(runningTerminal(['1', '2', '3'], started, null)).toBe('3');
    expect(runningTerminal([], started, 'powershell')).toBeNull();
  });
});
