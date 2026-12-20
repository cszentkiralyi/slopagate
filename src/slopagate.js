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

repl();