import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const developmentDesktopId = 'io.github.FilmartGit.GetBitrixLead.Dev';

function desktopValue(value: string) {
  return value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t');
}

function execArgument(value: string) {
  return '"' + desktopValue(value.replace(/["\\`$]/g, '\\$&').replaceAll('%', '%%')) + '"';
}

export async function registerDevelopmentLauncher(executable: string, project: string) {
  const xdgDataHome = process.env.XDG_DATA_HOME;
  const dataHome = xdgDataHome && isAbsolute(xdgDataHome) ? xdgDataHome : join(homedir(), '.local', 'share');
  const applications = join(dataHome, 'applications');
  const launcher = join(applications, developmentDesktopId + '.desktop');
  const contents = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=GetBitrixLead (разработка)',
    'Exec=' + execArgument(executable) + ' ' + execArgument(project),
    'Icon=' + desktopValue(join(project, 'public', 'app.png')),
    'Terminal=false',
    'StartupWMClass=' + developmentDesktopId,
    'Categories=Office;',
    '',
  ].join('\n');

  await mkdir(applications, { recursive: true });
  const existing = await readFile(launcher, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (existing !== contents) await writeFile(launcher, contents, 'utf8');
}
