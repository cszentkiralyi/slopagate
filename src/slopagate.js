const process = require('node:process');

const BANNER_LARGE = `
  ██████  ██▓     ▒█████   ██▓███   ▄▄▄        ▄████  ▄▄▄     ▄▄▄█████▓▓█████       ▄▄▄██▀▀▀██████ 
▒██    ▒ ▓██▒    ▒██▒  ██▒▓██░  ██▒▒████▄     ██▒ ▀█▒▒████▄   ▓  ██▒ ▓▒▓█   ▀         ▒██ ▒██    ▒ 
░ ▓██▄   ▒██░    ▒██░  ██▒▓██░ ██▓▒▒██  ▀█▄  ▒██░▄▄▄░▒██  ▀█▄ ▒ ▓██░ ▒░▒███           ░██ ░ ▓██▄   
  ▒   ██▒▒██░    ▒██   ██░▒██▄█▓▒ ▒░██▄▄▄▄██ ░▓█  ██▓░██▄▄▄▄██░ ▓██▓ ░ ▒▓█  ▄      ▓██▄██▓  ▒   ██▒
▒██████▒▒░██████▒░ ████▓▒░▒██▒ ░  ░ ▓█   ▓██▒░▒▓███▀▒ ▓█   ▓██▒ ▒██▒ ░ ░▒████▒ ██▓  ▓███▒ ▒██████▒▒
▒ ▒▓▒ ▒ ░░ ▒░▓  ░░ ▒░▒░▒░ ▒▓▒░ ░  ░ ▒▒   ▓▒█░ ░▒   ▒  ▒▒   ▓▒█░ ▒ ░░   ░░ ▒░ ░ ▒▓▒  ▒▓▒▒░ ▒ ▒▓▒ ▒ ░
░ ░▒  ░ ░░ ░ ▒  ░  ░ ▒ ▒░ ░▒ ░       ▒   ▒▒ ░  ░   ░   ▒   ▒▒ ░   ░     ░ ░  ░ ░▒   ▒ ░▒░ ░ ░▒  ░ ░
░  ░  ░    ░ ░   ░ ░ ░ ▒  ░░         ░   ▒   ░ ░   ░   ░   ▒    ░         ░    ░    ░ ░ ░ ░  ░  ░  
      ░      ░  ░    ░ ░                 ░  ░      ░       ░  ░           ░  ░  ░   ░   ░       ░  
                                                                                ░                  
                                Propagate the slop - slopagate.js

`;
const BANNER_TINY = `
  ██████  ██▓     ▒█████   ██▓███  
▒██    ▒ ▓██▒    ▒██▒  ██▒▓██░  ██▒
░ ▓██▄   ▒██░    ▒██░  ██▒▓██░ ██▓▒
  ▒   ██▒▒██░    ▒██   ██░▒██▄█▓▒ ▒
▒██████▒▒░██████▒░ ████▓▒░▒██▒ ░  ░
▒ ▒▓▒ ▒ ░░ ▒░▓  ░░ ▒░▒░▒░ ▒▓▒░ ░  ░
░ ░▒  ░ ░░ ░ ▒  ░  ░ ▒ ▒░ ░▒ ░     
░  ░  ░    ░ ░   ░ ░ ░ ▒  ░░       
      ░      ░  ░    ░ ░           

  Propagate the slop - slopagate.js                                   

`;

const repl = async () => {
  const Program = require('./core/program.js');

  // Parse --resume [<id>] from argv. A following non-flag token is the
  // session id; bare `--resume` sets pickSession so the app offers a picker.
  const resumeIdx = process.argv.indexOf('--resume');
  let resumeId = null,
      pickSession = false;
  if (resumeIdx !== -1) {
    const next = process.argv[resumeIdx + 1];
    if (next && !next.startsWith('-')) {
      resumeId = next;
    } else {
      pickSession = true;
    }
  }

  // Bare `--resume`: choose a session interactively before the TUI starts.
  if (pickSession) {
    resumeId = await Program.pickResumeSession();
  }

  let p = new Program({
    banner: (process.stdout.columns >= 102) ? BANNER_LARGE : BANNER_TINY,
    resumeId
  });
}

/* Last line of defence for the terminal. Nothing else in the app writes
 * rmcup on an abnormal exit, so an uncaught throw or a rejected startTurn
 * while the scroller owns the screen leaves the shell stranded in the
 * alternate buffer — the user loses the main buffer and all its scrollback,
 * and it does not come back until they reset the terminal by hand. Restore
 * the screen and show the cursor before letting the process die. */
const restoreTerminal = () => {
  try {
    process.stdout.write('\x1B[?1049l\x1B[?25h');
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
  } catch {
    // stdout may already be gone; nothing further we can do.
  }
};

process.on('uncaughtException', (err) => {
  restoreTerminal();
  console.error(err);
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  restoreTerminal();
  console.error(err);
  process.exit(1);
});

repl().catch((err) => {
  restoreTerminal();
  console.error(err);
  process.exit(1);
});