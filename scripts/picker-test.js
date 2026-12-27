#!/usr/bin/env node
// picker-test.js — standalone harness for testing picker removal + follow-up
// rendering against the real TUI components.
//
// Builds a stripped-down replica of the main TUI:
//   Terminal
//     └─ Container.lower_panel (vertical)
//         ├─ HContainer.chat_log      (chat content goes here)
//         ├─ Statusline
//         ├─ TextInput                (the input field)
//         └─ Picker                   (appended *below* the input, like the
//                                      permission prompt)
//
// Sequence: seed some chat lines -> show a picker -> on selection remove the
// picker, refocus the input, redraw, then append follow-up content to the
// HContainer. Run it and watch that the picker's rows are fully erased and
// the new lines land below the input.
//
// Controls:
//   ↑/↓ or 1..N   move / pick in the picker
//   Esc           cancel the picker
//   /quit + Enter exit (the input's onInput handler claims it)
//   ^C            quit (the input doesn't capture ^C; the Terminal lets it
//                 fall through to our SIGINT handler)

const path = require('node:path');

const ROOT = path.join(__dirname, '..');
// Don't litter the repo with debug.log like the real app would.
process.chdir(require('node:os').tmpdir());

const TUI = require(path.join(ROOT, 'src/lib/tui.js'));

const terminal = new TUI.Terminal({ gap: 1 });

const chatLog = new TUI.Container({
  name: 'Container.chat_log',
  gap: 1,
  padding: { right: 1 }
});
const statusline = new TUI.Statusline({
  spinner: new TUI.Spinner({
    id: 'global-spinner',
    animation: 'braille-small',
    loop: false
  })
});
const chatInput = new TUI.TextInput({
  id: 'chat-input',
  prompt: '❯ ',
  state: 'normal',
  onInput: async (value) => {
    const cmd = value.trim();
    chatInput.value = '';
    if (cmd === '/quit') {
      await shutdown();
      return;
    }
    addChatLines([`❯ ${cmd}`, '  (only /quit is wired up in this test harness)']);
  }
});
// The picker gets appended to this panel *after* the input, so it renders
// below it — same relative position as the real permission prompt.
const lowerPanel = new TUI.Container({ name: 'Container.lower' });

terminal.appendChild(chatLog);
terminal.appendChild(lowerPanel);
lowerPanel.appendChild(statusline);
lowerPanel.appendChild(chatInput);

chatInput.focus();
terminal.draw();

const choices = [
  { label: 'Allow once', value: 'once', default: true },
  { label: 'Allow always', value: 'always' },
  { label: 'Deny', value: 'deny' }
];

function showPicker() {
  const picker = new TUI.Picker({
    message: 'Allow `rm -rf build/`?',
    choices,
    inactiveSymbol: ' '
  });
  const fallbackFocus = chatInput;
  return new Promise((resolve) => {
    picker.select = (v) => {
      terminal.removeChild(picker);
      terminal.giveFocus(fallbackFocus);
      picker.log('Drawing without picker');
      terminal.draw();
      resolve(v);
    };
    picker.cancel = () => picker.select(null);
    terminal.appendChild(picker);
    terminal.giveFocus(picker);
    picker.log('Drawing for new picker');
    terminal.draw();
  });
}

function addChatLines(lines) {
  lines.forEach(line => chatLog.appendChild(new TUI.Text({ content: line })));
  terminal.draw();
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearTimeout(keepAlive);
  await terminal.dispose();
  process.exit(0);
}

async function main() {
  addChatLines([
    '❯ please clean the build directory',
    '',
    'I need to run one command to do that. (/quit exits)'
  ]);
  // Keep the spinner visible and spinning for the life of the script: a
  // looping spinner entry, re-armed once at the start. It keeps rendering
  // while the picker is up and after it's removed.
  statusline.showSpinner('picker-test running (type /quit to exit)');

  const choice = await showPicker();

  if (choice == null) {
    addChatLines([
      '✗ Picker cancelled — nothing removed, no follow-up content added.'
    ]);
  } else {
    statusline.showMessage({ text: `picked: ${choice}` }, true);
    addChatLines([
      '✓ Picker was removed and the input was refocused.',
      `✓ Follow-up line 1 (choice: ${choice})`,
      '✓ Follow-up line 2 — if you can read this cleanly,',
      '  picker removal + follow-up rendering works.'
    ]);
  }
}

// Belt-and-braces: if the spinner ever stops ticking (e.g. a fix under test
// breaks the statusline), force a redraw so the UI can't freeze outright.
const keepAlive = setInterval(() => terminal.draw(), 1000);

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch(async (e) => {
  console.error(e);
  await terminal.dispose();
  process.exit(1);
});
